//! One team run: its saved state, the next step it takes, and how a worker's turn ended.

use super::git::{LeadRepository, TaskWorktree};
use super::plan::{self, Member, PlanTask, Team};
use super::text;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use terminal_v4_core::{StructuredSessionEvent, StructuredSessionSnapshot};
use uuid::Uuid;

const VERSION: u8 = 1;
pub(crate) const RESTART_STOP: &str = "Stopped when the server restarted.";
pub(crate) const WORKER_FAILED: &str = "Worker failed or stopped without a complete reply.";
pub(crate) const MAX_REPORT_ATTEMPTS: u32 = 5;
/// The same step failing this many times in a row stops the run (the user can resume it).
pub(crate) const MAX_STEP_FAILURES: u32 = 5;
/// A task whose worker shows no activity for this long is stopped.
pub(crate) const IDLE_LIMIT_MS: i64 = 20 * 60 * 1000;
/// A task that has been running for this long in total is stopped.
pub(crate) const TOTAL_LIMIT_MS: i64 = 2 * 60 * 60 * 1000;
pub(crate) const STOPPED_BY_USER: &str = "Stopped by you";
pub(crate) const IDLE_TIMEOUT: &str = "No activity for 20 minutes, so V4 stopped it.";
pub(crate) const TOTAL_TIMEOUT: &str = "Ran for 2 hours, so V4 stopped it.";
pub(crate) const RUN_STOPPED: &str = "You stopped the run. Retry a task to carry on.";
const SKIPPED_BY_STOP: &str = "Not started: you stopped the run.";
const SKIPPED_BY_MERGE: &str = "Not started: an earlier task's changes need attention first.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RunStatus {
    /// Starting, watching or merging tasks, or delivering the results.
    Running,
    /// The lead has the results.
    Reported,
    /// The server stopped while workers were busy; retrying the stopped tasks continues it.
    Interrupted,
    /// The results could not be delivered.
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TaskState {
    Waiting,
    Starting,
    Working,
    Done,
    Failed,
    /// Not started because an earlier step needs the user.
    Skipped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MergeState {
    Pending,
    Merged,
    NotMerged,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunTask {
    #[serde(flatten)]
    pub task: PlanTask,
    pub member: Member,
    pub state: TaskState,
    #[serde(default)]
    pub attempt: u32,
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub pending_revision: Option<String>,
    #[serde(default)]
    pub previous: Vec<super::revision::PreviousAttempt>,
    #[serde(default)]
    pub worker_id: Option<String>,
    /// The worker this attempt replaces, for the thread link.
    #[serde(default)]
    pub replaces: Option<String>,
    #[serde(default)]
    pub prompt_request: Option<String>,
    #[serde(default)]
    pub worktree_id: Option<Uuid>,
    #[serde(default)]
    pub worktree: Option<TaskWorktree>,
    pub merge: MergeState,
    #[serde(default)]
    pub reply: String,
    /// What the lead is told instead of a reply when the task did not finish.
    #[serde(default)]
    pub error: Option<String>,
    /// When the current worker started its turn; the two deadlines count from here.
    #[serde(default)]
    pub started_at: Option<i64>,
    /// The earlier task whose failure or unmerged changes made the run skip this one.
    #[serde(default)]
    pub skipped_because: Option<usize>,
    /// Why Git refused to merge this finished task.
    #[serde(default)]
    pub merge_note: Option<String>,
}

/// A worktree an earlier attempt left behind because it still holds work.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Leftover {
    pub task: usize,
    pub id: Uuid,
    pub path: String,
    pub branch: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    pub request_id: String,
    pub text: String,
    pub sent: bool,
    #[serde(default)]
    pub attempts: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Run {
    pub version: u8,
    pub id: String,
    pub owner: String,
    pub lead_id: String,
    pub lead_cwd: String,
    #[serde(default)]
    pub lead_access: Option<String>,
    pub start_seq: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub status: RunStatus,
    pub request: String,
    pub instructions: String,
    pub team: Team,
    pub tasks: Vec<RunTask>,
    /// Set when each task gets its own worktree; otherwise tasks share the lead's folder.
    #[serde(default)]
    pub repository: Option<LeadRepository>,
    #[serde(default)]
    pub shared_reason: Option<String>,
    #[serde(default)]
    pub attention: Vec<String>,
    #[serde(default)]
    pub report: Option<Report>,
    #[serde(default)]
    pub reports_sent: u32,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub leftovers: Vec<Leftover>,
    /// Look-only run: workers read the lead's folder in their provider's read-only mode, with no
    /// worktrees, commits or merges.
    #[serde(default)]
    pub look_only: bool,
    #[serde(default)]
    pub auto_repair: bool,
    /// One-based task number. This is also the durable limit of one repair per run.
    #[serde(default)]
    pub repair_task: Option<usize>,
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// A member without its own reasoning level works at the lead's, when its model accepts that.
/// Codex levels depend on the model, so another Codex model keeps its own default.
fn with_reasoning(member: &Member, lead: &StructuredSessionSnapshot) -> Member {
    let mut member = member.clone();
    let Some(level) = lead.reasoning.as_deref() else {
        return member;
    };
    let (agent, model) = (member.agent_id.as_str(), member.model.as_str());
    if member.reasoning.is_empty()
        && agent == lead.provider
        && (model == lead.model.as_deref().unwrap_or_default()
            || crate::structured::accepts_reasoning(agent, model, level))
    {
        member.reasoning = level.into();
    }
    member
}

impl Run {
    pub(crate) fn new(
        owner: &str,
        lead: &StructuredSessionSnapshot,
        plan: plan::TeamPlan,
        repository: Result<LeadRepository, String>,
    ) -> Self {
        let mut tasks: Vec<_> = plan
            .tasks
            .iter()
            .enumerate()
            .map(|(index, task)| RunTask {
                member: with_reasoning(plan::member_for(&plan.team, task, index), lead),
                task: task.clone(),
                state: TaskState::Waiting,
                attempt: 0,
                revision: None,
                pending_revision: None,
                previous: Vec::new(),
                worker_id: None,
                replaces: None,
                prompt_request: None,
                worktree_id: None,
                worktree: None,
                merge: MergeState::Pending,
                reply: String::new(),
                error: None,
                started_at: None,
                skipped_because: None,
                merge_note: None,
            })
            .collect();
        let now = now_ms();
        let look_only = plan.look_only;
        let (repository, shared_reason) = match repository {
            _ if look_only => (None, None),
            Ok(repository) => (Some(repository), None),
            Err(reason) => (None, Some(reason)),
        };
        let mut attention = Vec::new();
        let mut auto_repair = false;
        if plan.auto_repair && !look_only {
            if repository.is_none() {
                attention.push("Verification: Automatic repair requires an isolated Git worktree. The plan will run without automatic repair.".into());
            } else if let Some((review, builders)) = tasks.split_last_mut() {
                auto_repair = review.member.role == "reviewer"
                    && !builders.is_empty()
                    && builders.iter().all(|task| task.member.role == "builder");
                if auto_repair {
                    review.task.parallel = false;
                } else {
                    attention.push("Verification: Automatic repair requires a single final reviewer after the builders.".into());
                }
            }
        }
        Self {
            version: VERSION,
            id: Uuid::new_v4().to_string(),
            owner: owner.into(),
            lead_id: lead.id.clone(),
            lead_cwd: lead.cwd.clone(),
            lead_access: lead.access_mode.clone(),
            start_seq: plan.start_seq,
            created_at: now,
            updated_at: now,
            status: RunStatus::Running,
            request: plan.request,
            instructions: plan.instructions,
            team: plan.team,
            tasks,
            repository,
            shared_reason,
            attention,
            report: None,
            reports_sent: 0,
            error: None,
            leftovers: Vec::new(),
            look_only,
            auto_repair,
            repair_task: None,
        }
    }

    /// Parallel tasks run together when each has its own worktree, or when nobody writes.
    pub(crate) fn waves(&self) -> Vec<Vec<usize>> {
        if self.repository.is_some() || self.look_only {
            return self.plan_waves();
        }
        (0..self.tasks.len()).map(|index| vec![index]).collect()
    }

    /// The plan's waves (neighbouring parallel tasks), whatever the folder: a failure only holds
    /// back later waves, never the tasks of its own wave.
    pub(crate) fn plan_waves(&self) -> Vec<Vec<usize>> {
        let parallel: Vec<_> = self.tasks.iter().map(|task| task.task.parallel).collect();
        plan::team_waves(&parallel)
    }

    pub(crate) fn plan_tasks(&self) -> Vec<PlanTask> {
        self.tasks.iter().map(|task| task.task.clone()).collect()
    }

    pub(crate) fn results_text(&self) -> String {
        let results: Vec<_> = self
            .tasks
            .iter()
            .map(|task| text::TaskResult {
                title: &task.task.title,
                member: &task.member,
                reply: match task.state {
                    TaskState::Done => task.reply.clone(),
                    _ => {
                        let error = task.error.as_deref().unwrap_or(WORKER_FAILED);
                        if self.auto_repair || task.reply.is_empty() {
                            error.into()
                        } else {
                            // A review that found a problem: the lead needs its report too.
                            format!("{error}\n\n{}", task.reply)
                        }
                    }
                },
            })
            .collect();
        let mut message = text::results_text(&results, &self.attention, self.look_only);
        message.push_str(&self.revision_context());
        if self.reports_sent > 0 {
            message.push_str(&format!(
                "\n\nUpdated team report #{}.",
                self.reports_sent + 1
            ));
        }
        if self.auto_repair
            && self
                .tasks
                .iter()
                .any(|task| task.state != TaskState::Done || task.merge != MergeState::Merged)
        {
            message.push_str("\n\nAutomatic verification stopped. Do not make more edits, merge changes or retry tasks on your own. Report what is still unresolved and wait for the user.");
        }
        message
    }

    /// What the canvas shows: the run without its owner or hidden instructions.
    pub(crate) fn view(&self) -> Value {
        let mut value = serde_json::to_value(self).unwrap_or_default();
        if let Some(fields) = value.as_object_mut() {
            fields.remove("owner");
            fields.remove("instructions");
            if let Some(report) = fields.get_mut("report").and_then(Value::as_object_mut) {
                report.remove("text");
                report.remove("requestId");
            }
        }
        value
    }

    /// The earlier-wave task that has to be sorted out before this one can run again.
    fn blocker_before(&self, index: usize) -> Option<String> {
        let waves = self.plan_waves();
        let own = waves.iter().position(|wave| wave.contains(&index))?;
        waves[..own].iter().flatten().find_map(|&earlier| {
            let task = &self.tasks[earlier];
            if task.state == TaskState::Failed {
                Some(format!(
                    "Retry task {} first: this task was skipped because it failed.",
                    earlier + 1
                ))
            } else if is_unmerged(task) {
                Some(format!(
                    "Merge task {} again first: this task is waiting on its changes.",
                    earlier + 1
                ))
            } else {
                None
            }
        })
    }

    /// Lets the tasks skipped because of `index` run again; `next_step` skips them once more if
    /// the cause is still there.
    pub(crate) fn unskip_dependents(&mut self, index: usize) {
        for task in &mut self.tasks {
            if task.state == TaskState::Skipped && task.skipped_because == Some(index) {
                task.state = TaskState::Waiting;
                task.skipped_because = None;
                task.error = None;
            }
        }
    }

    /// Makes a failed task start again with a new worker; later results are reported again.
    /// Returns the worktree the earlier attempt leaves behind, for the caller to clear or keep.
    pub(crate) fn retry(&mut self, index: usize) -> Result<Option<TaskWorktree>, String> {
        let state = self.tasks.get(index).ok_or("Unknown task")?.state;
        if !matches!(state, TaskState::Failed | TaskState::Skipped) {
            return Err("Only a stopped, failed or skipped task can be retried".into());
        }
        if state == TaskState::Skipped {
            if let Some(blocker) = self.blocker_before(index) {
                return Err(blocker);
            }
        }
        Ok(self.reset_attempt(index))
    }

    pub(crate) fn reset_attempt(&mut self, index: usize) -> Option<TaskWorktree> {
        if index + 1 == self.tasks.len() {
            let own_note = super::verification::note(self.tasks[index].error.as_deref());
            self.attention.retain(|note| {
                *note != own_note && !(self.auto_repair && note.starts_with("Verification: "))
            });
        }
        let task = &mut self.tasks[index];
        if let Some(worker_id) = &task.worker_id {
            task.previous.push(super::revision::PreviousAttempt {
                worker_id: worker_id.clone(),
                reply: task
                    .error
                    .as_ref()
                    .unwrap_or(&task.reply)
                    .chars()
                    .take(1200)
                    .collect(),
                revision: task.revision.clone(),
                merged_tree: task
                    .worktree
                    .clone()
                    .filter(|_| task.merge == MergeState::Merged),
            });
            if task.previous.len() > 10 {
                task.previous.remove(0);
            }
        }
        task.pending_revision = None;
        let abandoned = task
            .worktree
            .take()
            .filter(|_| task.merge != MergeState::Merged);
        task.replaces = task.worker_id.take().or(task.replaces.take());
        task.state = TaskState::Waiting;
        task.prompt_request = None;
        task.worktree_id = None;
        task.worktree = None;
        task.merge = MergeState::Pending;
        task.merge_note = None;
        task.reply.clear();
        task.error = None;
        task.started_at = None;
        task.skipped_because = None;
        self.unskip_dependents(index);
        self.status = RunStatus::Running;
        self.report = None;
        self.error = None;
        abandoned
    }

    /// Tries a refused merge again: the task's worktree is still there with its work in it.
    pub(crate) fn remerge(&mut self, index: usize) -> Result<(), String> {
        let task = self.tasks.get_mut(index).ok_or("Unknown task")?;
        if self.repository.is_none() || !is_unmerged(task) {
            return Err("Only a finished task whose merge was refused can be merged again".into());
        }
        task.merge = MergeState::Pending;
        task.merge_note = None;
        let label = format!("Task {} · {}: ", index + 1, task.task.title);
        self.attention.retain(|note| !note.starts_with(&label));
        self.unskip_dependents(index);
        self.status = RunStatus::Running;
        self.report = None;
        self.error = None;
        Ok(())
    }

    /// The finished tasks whose work Git refused to merge, with where that work is.
    pub(crate) fn unmerged(&self) -> Vec<(usize, TaskWorktree)> {
        self.tasks
            .iter()
            .enumerate()
            .filter(|(_, task)| is_unmerged(task))
            .filter_map(|(index, task)| Some((index, task.worktree.clone()?)))
            .collect()
    }

    /// Records that a refused task's work reached the lead's branch without V4 merging it. The
    /// tasks skipped because of it stay skipped, but can be retried now.
    pub(crate) fn merged_by_the_lead(&mut self, index: usize) {
        if !is_unmerged(&self.tasks[index]) {
            return;
        }
        let task = &mut self.tasks[index];
        task.merge = MergeState::Merged;
        task.merge_note = None;
        let label = format!("Task {} · {}: ", index + 1, task.task.title);
        self.attention.retain(|note| !note.starts_with(&label));
        for task in &mut self.tasks {
            if task.state == TaskState::Skipped && task.skipped_because == Some(index) {
                task.skipped_because = None;
                task.error = Some(format!(
                    "Not started: it was waiting for task {}, which is in the project now. Retry runs it.",
                    index + 1
                ));
            }
        }
    }

    /// Stops one working task. Returns its worker, to be interrupted once the stop is saved.
    pub(crate) fn stop_task(&mut self, index: usize) -> Result<Option<String>, String> {
        if self.status != RunStatus::Running {
            return Err("This team run is not running".into());
        }
        let task = self.tasks.get_mut(index).ok_or("Unknown task")?;
        match task.state {
            TaskState::Working => {}
            TaskState::Starting => {
                return Err("This task is still starting. Try again in a moment.".into())
            }
            _ => return Err("Only a running task can be stopped".into()),
        }
        task.state = TaskState::Failed;
        task.error = Some(STOPPED_BY_USER.into());
        Ok(task.worker_id.clone())
    }

    /// Stops the whole run: running tasks fail, tasks that never started are skipped, finished
    /// work that was not merged yet is kept for "Merge again". Returns the workers to interrupt.
    pub(crate) fn stop_all(&mut self) -> Result<Vec<String>, String> {
        if self.status != RunStatus::Running {
            return Err("This team run is not running".into());
        }
        if !self.tasks.iter().any(|task| {
            matches!(
                task.state,
                TaskState::Working | TaskState::Starting | TaskState::Waiting
            )
        }) {
            return Err("Nothing is left to stop: every task has finished".into());
        }
        let waves = self.plan_waves();
        let wave_of = |index: usize| waves.iter().position(|wave| wave.contains(&index));
        let stopped = self
            .tasks
            .iter()
            .position(|task| matches!(task.state, TaskState::Working | TaskState::Starting));
        let mut workers = Vec::new();
        for (index, task) in self.tasks.iter_mut().enumerate() {
            match task.state {
                TaskState::Working | TaskState::Starting => {
                    task.state = TaskState::Failed;
                    task.error = Some(STOPPED_BY_USER.into());
                    workers.extend(task.worker_id.clone());
                }
                TaskState::Waiting => {
                    task.state = TaskState::Skipped;
                    task.error = Some(SKIPPED_BY_STOP.into());
                    // Tasks of later waves come back when the stopped task is retried.
                    task.skipped_because = stopped.filter(|first| wave_of(index) > wave_of(*first));
                }
                _ => {}
            }
        }
        for index in 0..self.tasks.len() {
            let task = &mut self.tasks[index];
            if task.state == TaskState::Done && task.merge == MergeState::Pending {
                if let Some(tree) = task.worktree.clone() {
                    task.merge = MergeState::NotMerged;
                    task.merge_note = Some("You stopped the run before it was merged.".into());
                    self.attention.push(format!(
                        "Task {} · {}: Not merged because you stopped the run. Its work is on branch {} in {}.",
                        index + 1,
                        task.task.title,
                        tree.branch,
                        tree.path
                    ));
                }
            }
        }
        self.status = RunStatus::Interrupted;
        self.error = Some(RUN_STOPPED.into());
        self.report = None;
        Ok(workers)
    }

    /// Lets a run that stopped on repeated step errors carry on.
    pub(crate) fn resume_failed(&mut self) -> Result<(), String> {
        if self.status != RunStatus::Failed {
            return Err("Only a stopped team run can be resumed".into());
        }
        self.status = RunStatus::Running;
        self.error = None;
        if let Some(report) = self.report.as_mut() {
            report.attempts = 0;
        }
        Ok(())
    }

    /// The tasks to skip now, and why: a failed task or an unmerged one holds back every later wave.
    pub(crate) fn skip_plan(&self) -> Option<(Vec<usize>, SkipCause)> {
        let waves = self.plan_waves();
        for (position, wave) in waves.iter().enumerate() {
            let cause = wave
                .iter()
                .find(|index| self.tasks[**index].state == TaskState::Failed)
                .map(|index| SkipCause::Failed(*index))
                .or_else(|| {
                    wave.iter()
                        .find(|index| is_unmerged(&self.tasks[**index]))
                        .map(|index| SkipCause::Unmerged(*index))
                });
            let Some(cause) = cause else { continue };
            let later: Vec<usize> = waves[position + 1..]
                .iter()
                .flatten()
                .copied()
                .filter(|index| self.tasks[*index].state == TaskState::Waiting)
                .collect();
            if !later.is_empty() {
                return Some((later, cause));
            }
        }
        None
    }
}

/// A finished task whose work sits in a worktree because Git refused to merge it.
fn is_unmerged(task: &RunTask) -> bool {
    task.state == TaskState::Done && task.merge == MergeState::NotMerged && task.worktree.is_some()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SkipCause {
    Failed(usize),
    Unmerged(usize),
}

impl SkipCause {
    pub(crate) fn task(self) -> usize {
        match self {
            Self::Failed(index) | Self::Unmerged(index) => index,
        }
    }
    pub(crate) fn reason(self) -> String {
        match self {
            Self::Failed(index) => format!("Skipped because task {} failed", index + 1),
            Self::Unmerged(_) => SKIPPED_BY_MERGE.into(),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Step {
    /// Later tasks that cannot run because of an earlier one.
    Skip(Vec<usize>, SkipCause),
    Start(usize),
    Watch(Vec<usize>),
    Merge(usize),
    Report,
    Finished,
}

/// The next thing a run does. Waves run in order: a wave starts once every earlier wave has
/// settled and, with worktrees, been merged.
pub(crate) fn next_step(run: &Run) -> Step {
    if run.status != RunStatus::Running {
        return Step::Finished;
    }
    if let Some((indices, cause)) = run.skip_plan() {
        return Step::Skip(indices, cause);
    }
    for wave in run.waves() {
        let state = |index: &&usize| run.tasks[**index].state;
        if let Some(&index) = wave
            .iter()
            .find(|index| matches!(state(index), TaskState::Waiting | TaskState::Starting))
        {
            return Step::Start(index);
        }
        let working: Vec<_> = wave
            .iter()
            .copied()
            .filter(|index| run.tasks[*index].state == TaskState::Working)
            .collect();
        if !working.is_empty() {
            return Step::Watch(working);
        }
        if run.repository.is_some() {
            if let Some(&index) = wave.iter().find(|index| {
                let task = &run.tasks[**index];
                task.state == TaskState::Done && task.merge == MergeState::Pending
            }) {
                return Step::Merge(index);
            }
        }
    }
    if run.report.as_ref().is_some_and(|report| report.sent) {
        Step::Finished
    } else {
        Step::Report
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    Working,
    Done(String),
    Failed,
}

pub(crate) fn user_text(event: &StructuredSessionEvent) -> Option<&str> {
    match event {
        StructuredSessionEvent::UserMessageAccepted { content, .. } => Some(content),
        StructuredSessionEvent::MessageCompleted { role, content, .. } if role == "user" => {
            Some(content)
        }
        _ => None,
    }
}

/// How long a worker may take to close a finished turn before it counts as stuck.
const CLOSING_LIMIT_MS: i64 = 30_000;

/// Whether the worker's turn ended a moment ago and is still being closed. Its thread asks for
/// cleanup until then, which means a failure only when it stays that way.
pub(crate) fn is_closing(snapshot: &StructuredSessionSnapshot, now: i64) -> bool {
    snapshot.status.as_deref() == Some("cleanup_required")
        && snapshot
            .events
            .last()
            .and_then(event_time)
            .is_some_and(|last| now - last < CLOSING_LIMIT_MS)
}

/// How the turn for the session's latest user message went. A turn is over only on an explicit
/// end: Claude ends its run (`session_ended`), V4 and Codex complete the turn, V4 also goes idle.
pub(crate) fn worker_outcome(snapshot: &StructuredSessionSnapshot) -> Outcome {
    if matches!(
        snapshot.status.as_deref(),
        Some("cleanup_required" | "reconciliation_required")
    ) {
        return Outcome::Failed;
    }
    let Some(last_user) = snapshot
        .events
        .iter()
        .rposition(|event| user_text(event).is_some())
    else {
        return Outcome::Working;
    };
    let mut ended: Option<bool> = None;
    let mut errored = false;
    let mut reply = None;
    for event in &snapshot.events[last_user + 1..] {
        match event {
            StructuredSessionEvent::MessageCompleted { role, content, .. }
                if role == "assistant" && !content.trim().is_empty() =>
            {
                reply = Some(content.clone());
            }
            StructuredSessionEvent::Error { .. } => errored = true,
            StructuredSessionEvent::TurnCompleted { status, .. } => {
                ended = Some(ended.unwrap_or(true) && status == "completed");
            }
            StructuredSessionEvent::SessionEnded { reason, .. } => {
                ended = Some(ended.unwrap_or(true) && reason == "completed");
            }
            StructuredSessionEvent::Status { status, .. } if status == "idle" => {
                ended = ended.or(Some(true));
            }
            _ => {}
        }
    }
    match (ended, reply) {
        (None, _) => Outcome::Working,
        (Some(true), Some(reply)) if !errored => Outcome::Done(reply),
        _ => Outcome::Failed,
    }
}

/// What a working task's worker has been doing, read from its session events.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Activity {
    /// The time of the worker's latest event, never earlier than when the task started.
    pub last_at: Option<i64>,
    /// Since when the worker has been waiting for the user's approval or answer.
    pub approval_since: Option<i64>,
}

fn event_time(event: &StructuredSessionEvent) -> Option<i64> {
    serde_json::to_value(event).ok()?["ts"].as_i64()
}

/// An approval or question the worker raised that nobody has answered yet: the same idea as the
/// session manager's pending-request check, with the time it was raised.
fn waiting_since(events: &[StructuredSessionEvent]) -> Option<i64> {
    let mut open: Vec<(String, i64)> = Vec::new();
    let mut input: Option<i64> = None;
    for event in events {
        match event {
            StructuredSessionEvent::ApprovalRequired {
                approval_id,
                seq,
                ts,
                ..
            } => {
                let key = approval_id
                    .clone()
                    .unwrap_or_else(|| format!("legacy-{seq}"));
                if !open.iter().any(|(known, _)| *known == key) {
                    open.push((key, *ts));
                }
            }
            StructuredSessionEvent::ApprovalResolved { approval_id, .. }
            | StructuredSessionEvent::ApprovalDecisionReviewed { approval_id, .. } => {
                open.retain(|(known, _)| known != approval_id);
            }
            StructuredSessionEvent::InputRequired { ts, .. } => input = Some(*ts),
            StructuredSessionEvent::TurnCompleted { .. }
            | StructuredSessionEvent::UserMessageAccepted { .. } => {
                open.clear();
                input = None;
            }
            StructuredSessionEvent::Status { status, .. } if status == "idle" => {
                open.clear();
                input = None;
            }
            _ => {}
        }
    }
    open.iter().map(|(_, ts)| *ts).chain(input).min()
}

pub(crate) fn worker_activity(
    snapshot: &StructuredSessionSnapshot,
    started_at: Option<i64>,
) -> Activity {
    let latest = snapshot.events.last().and_then(event_time);
    let last_at = match (latest, started_at) {
        (Some(latest), Some(started)) => Some(latest.max(started)),
        (latest, started) => latest.or(started),
    };
    let last_user = snapshot
        .events
        .iter()
        .rposition(|event| user_text(event).is_some())
        .map_or(0, |position| position + 1);
    Activity {
        last_at,
        approval_since: waiting_since(&snapshot.events[last_user..]),
    }
}

/// Why a working task has to be stopped now, if it does. A worker waiting for the user's approval
/// is not idle, so only the total limit applies to it. Tasks without a start time (saved before
/// the deadlines existed) have no deadline.
pub(crate) fn deadline_reason(
    started_at: Option<i64>,
    activity: &Activity,
    now: i64,
) -> Option<&'static str> {
    let started = started_at?;
    if now - started >= TOTAL_LIMIT_MS {
        return Some(TOTAL_TIMEOUT);
    }
    if activity.approval_since.is_none()
        && now - activity.last_at.unwrap_or(started) >= IDLE_LIMIT_MS
    {
        return Some(IDLE_TIMEOUT);
    }
    None
}

/// Claude turns record no turn events, so a live provider process is what shows a busy lead.
pub(crate) fn is_busy(snapshot: &StructuredSessionSnapshot, live: bool) -> bool {
    live || matches!(snapshot.status.as_deref(), Some("accepted" | "running"))
}

/// Whether the session already holds this exact user message (a send that was cut short).
pub(crate) fn has_user_message(snapshot: &StructuredSessionSnapshot, text: &str) -> bool {
    snapshot
        .events
        .iter()
        .filter_map(user_text)
        .any(|content| content.trim() == text.trim())
}

fn owner_directory(data: &Path, owner: &str) -> PathBuf {
    data.join("orchestra-runs")
        .join(hex::encode(<sha2::Sha256 as sha2::Digest>::digest(
            owner.as_bytes(),
        )))
}

pub(crate) fn save(data: &Path, run: &Run) -> Result<(), String> {
    let directory = owner_directory(data, &run.owner);
    std::fs::create_dir_all(&directory).map_err(|_| "Cannot prepare team run storage")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for path in [
            directory.as_path(),
            directory.parent().unwrap_or(&directory),
        ] {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
        }
    }
    let bytes = serde_json::to_vec(run).map_err(|_| "Cannot encode the team run")?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(&directory).map_err(|_| "Cannot save the team run")?;
    temporary
        .write_all(&bytes)
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|_| "Cannot save the team run")?;
    temporary
        .persist(directory.join(format!("{}.json", run.id)))
        .map_err(|_| "Cannot save the team run")?;
    Ok(())
}

fn read_directory(directory: &Path, owner: Option<&str>) -> Vec<Run> {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| {
            let meta = std::fs::symlink_metadata(entry.path()).ok()?;
            if !meta.is_file() || meta.len() > 8 * 1024 * 1024 {
                return None;
            }
            let run: Run = serde_json::from_slice(&std::fs::read(entry.path()).ok()?).ok()?;
            (run.version == VERSION
                && owner.is_none_or(|owner| run.owner == owner)
                && owner_directory(directory.parent()?.parent()?, &run.owner) == directory)
                .then_some(run)
        })
        .collect()
}

pub(crate) fn load_owner(data: &Path, owner: &str) -> Vec<Run> {
    read_directory(&owner_directory(data, owner), Some(owner))
}

pub(crate) fn load_all(data: &Path) -> Vec<Run> {
    let Ok(entries) = std::fs::read_dir(data.join("orchestra-runs")) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .flat_map(|entry| read_directory(&entry.path(), None))
        .collect()
}
