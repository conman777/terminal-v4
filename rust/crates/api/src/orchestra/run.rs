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
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

impl Run {
    pub(crate) fn new(
        owner: &str,
        lead: &StructuredSessionSnapshot,
        plan: plan::TeamPlan,
        repository: Result<LeadRepository, String>,
    ) -> Self {
        let tasks = plan
            .tasks
            .iter()
            .enumerate()
            .map(|(index, task)| RunTask {
                member: plan::member_for(&plan.team, task, index).clone(),
                task: task.clone(),
                state: TaskState::Waiting,
                attempt: 0,
                worker_id: None,
                replaces: None,
                prompt_request: None,
                worktree_id: None,
                worktree: None,
                merge: MergeState::Pending,
                reply: String::new(),
                error: None,
            })
            .collect();
        let now = now_ms();
        let (repository, shared_reason) = match repository {
            Ok(repository) => (Some(repository), None),
            Err(reason) => (None, Some(reason)),
        };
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
            attention: Vec::new(),
            report: None,
            reports_sent: 0,
            error: None,
        }
    }

    /// Parallel tasks run together only when each has its own worktree.
    pub(crate) fn waves(&self) -> Vec<Vec<usize>> {
        if self.repository.is_some() {
            let parallel: Vec<_> = self.tasks.iter().map(|task| task.task.parallel).collect();
            plan::team_waves(&parallel)
        } else {
            (0..self.tasks.len()).map(|index| vec![index]).collect()
        }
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
                    _ => task.error.clone().unwrap_or_else(|| WORKER_FAILED.into()),
                },
            })
            .collect();
        text::results_text(&results, &self.attention)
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

    /// Makes a failed task start again with a new worker; later results are reported again.
    pub(crate) fn retry(&mut self, index: usize) -> Result<(), &'static str> {
        let task = self.tasks.get_mut(index).ok_or("Unknown task")?;
        if !matches!(task.state, TaskState::Failed | TaskState::Skipped) {
            return Err("Only a stopped, failed or skipped task can be retried");
        }
        task.replaces = task.worker_id.take().or(task.replaces.take());
        task.state = TaskState::Waiting;
        task.prompt_request = None;
        task.worktree_id = None;
        task.worktree = None;
        task.merge = MergeState::Pending;
        task.reply.clear();
        task.error = None;
        self.status = RunStatus::Running;
        self.report = None;
        self.error = None;
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Step {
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
