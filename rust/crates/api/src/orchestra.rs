//! Orchestra teams run on the server: once the user starts a team plan in the lead thread, the
//! coordinator creates each worker thread on its member's model, runs the plan's waves, watches
//! the workers through their session events, merges worktree branches back and sends the lead
//! one results message. Runs are saved in the data directory and resume after a restart.
//! See docs/features/ORCHESTRA.md.

mod cleanup;
mod git;
mod plan;
mod project_map;
mod projects;
mod revision;
mod run;
#[cfg(test)]
mod tests;
mod text;
mod verification;

pub(crate) use cleanup::remove_merged_leftovers;
pub(crate) use run::load_owner as load_owner_runs;

use crate::{auth::AuthenticatedUser, state::AppState, ApiError};
use async_trait::async_trait;
use axum::{
    extract::{Path as UrlPath, Query, State},
    http::{header, StatusCode},
    routing::{get, post},
    Extension, Json, Router,
};
use revision::Revision;
use run::{MergeState, Outcome, Run, RunStatus, Step, TaskState};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use terminal_v4_core::{StructuredSessionEvent, StructuredSessionSnapshot};
use tokio::sync::{broadcast, Mutex, Notify};
use uuid::Uuid;

/// A safety net only: workers and the lead wake the run through their session events. It is also
/// how often the idle and total deadlines are checked.
const RECHECK: Duration = Duration::from_secs(60);
const RETRY_DELAY: Duration = Duration::from_secs(15);

/// The pacing and the clock of a coordinator. Tests shorten the waits and move the clock.
#[derive(Clone)]
pub(crate) struct Timing {
    pub recheck: Duration,
    pub retry_delay: Duration,
    pub clock: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            recheck: RECHECK,
            retry_delay: RETRY_DELAY,
            clock: Arc::new(run::now_ms),
        }
    }
}

/// What the coordinator needs from the session manager. Tests use a fake.
#[async_trait]
pub(crate) trait Host: Send + Sync {
    async fn session(
        &self,
        owner: &str,
        id: &str,
    ) -> Result<Option<StructuredSessionSnapshot>, String>;
    async fn subscribe(
        &self,
        owner: &str,
        id: &str,
    ) -> Result<broadcast::Receiver<StructuredSessionEvent>, String>;
    async fn create(
        &self,
        owner: &str,
        cwd: &str,
        provider: &str,
        model: &str,
        reasoning: Option<&str>,
        title: &str,
    ) -> Result<StructuredSessionSnapshot, String>;
    /// Whether a provider process is still working on the session's turn.
    /// The project a thread is listed under: its own project, else its folder.
    async fn project_of(&self, owner: &str, id: &str) -> Result<Option<String>, String>;
    /// Lists a thread under a project without touching its folder or its activity time.
    async fn set_project(&self, owner: &str, id: &str, project: &str) -> Result<(), String>;
    async fn live(&self, owner: &str, id: &str) -> Result<bool, String>;
    async fn set_access(&self, owner: &str, id: &str, mode: &str) -> Result<(), String>;
    async fn send(&self, owner: &str, id: &str, text: &str, request_id: &str)
        -> Result<(), String>;
    /// Stops the worker's current turn, the same way the Stop button does.
    async fn interrupt(&self, owner: &str, id: &str) -> Result<(), String>;
}

struct ManagerHost(crate::structured::StructuredSessionManager);

#[async_trait]
impl Host for ManagerHost {
    async fn session(
        &self,
        owner: &str,
        id: &str,
    ) -> Result<Option<StructuredSessionSnapshot>, String> {
        self.0.get_session(owner, id).await
    }
    async fn subscribe(
        &self,
        owner: &str,
        id: &str,
    ) -> Result<broadcast::Receiver<StructuredSessionEvent>, String> {
        self.0.subscribe(owner, id).await.map(|(_, live)| live)
    }
    async fn create(
        &self,
        owner: &str,
        cwd: &str,
        provider: &str,
        model: &str,
        reasoning: Option<&str>,
        title: &str,
    ) -> Result<StructuredSessionSnapshot, String> {
        self.0
            .create_with_options(
                owner,
                cwd,
                Some(provider),
                Some(model),
                reasoning,
                None,
                Some(title),
            )
            .await
    }
    async fn project_of(&self, owner: &str, id: &str) -> Result<Option<String>, String> {
        self.0.thread_project(owner, id).await
    }
    async fn set_project(&self, owner: &str, id: &str, project: &str) -> Result<(), String> {
        self.0
            .set_thread_project(owner, id, project)
            .await
            .map(|_| ())
    }
    async fn live(&self, owner: &str, id: &str) -> Result<bool, String> {
        self.0.has_live_turn(owner, id).await
    }
    async fn set_access(&self, owner: &str, id: &str, mode: &str) -> Result<(), String> {
        #[cfg(unix)]
        return self
            .0
            .update_access_mode(owner, id, mode)
            .await
            .map(|_| ())
            .map_err(|error| error.message);
        #[cfg(not(unix))]
        {
            let _ = (owner, id, mode);
            Ok(())
        }
    }
    async fn send(
        &self,
        owner: &str,
        id: &str,
        text: &str,
        request_id: &str,
    ) -> Result<(), String> {
        self.0
            .submit(owner, id, text, Some(request_id))
            .await
            .map(|_| ())
            .map_err(|error| error.message)
    }
    async fn interrupt(&self, owner: &str, id: &str) -> Result<(), String> {
        self.0.interrupt(owner, id).await
    }
}

/// Whether a provider can run a turn read-only. A provider that cannot is refused for look-only
/// runs rather than started with write access: every one listed reads the plan marker that
/// `worker_prompt` starts the prompt with and switches to its own plan or read-only mode.
fn has_look_only_mode(provider: &str) -> bool {
    crate::structured::cli_providers::is_structured_cli(provider)
        || crate::v4_agent::supports(provider)
}

pub(crate) enum Failure {
    NotFound(&'static str),
    Conflict(String),
    Internal(String),
}

struct Handle {
    run: Mutex<Run>,
    /// Held by the user's actions (retry, stop, merge again, resume) so two of them never overlap.
    control: Mutex<()>,
    notify: Notify,
    driver: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Handle {
    fn new(run: Run) -> Arc<Self> {
        Arc::new(Self {
            run: Mutex::new(run),
            control: Mutex::new(()),
            notify: Notify::new(),
            driver: std::sync::Mutex::new(None),
        })
    }
}

pub(crate) struct Coordinator {
    data_dir: PathBuf,
    host: Arc<dyn Host>,
    runs: Mutex<HashMap<String, Arc<Handle>>>,
    stopping: AtomicBool,
    timing: Timing,
}

impl Coordinator {
    pub(crate) fn new(data_dir: PathBuf, host: Arc<dyn Host>) -> Arc<Self> {
        Self::with_timing(data_dir, host, Timing::default())
    }

    pub(crate) fn with_timing(data_dir: PathBuf, host: Arc<dyn Host>, timing: Timing) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            host,
            runs: Mutex::new(HashMap::new()),
            stopping: AtomicBool::new(false),
            timing,
        })
    }

    fn now(&self) -> i64 {
        (self.timing.clock)()
    }

    /// What the canvas shows: the saved run plus what each working task's worker is doing now,
    /// which is read from its session rather than saved on every event.
    async fn present(&self, run: &Run) -> Value {
        let mut value = run.view();
        for (index, task) in run.tasks.iter().enumerate() {
            let (TaskState::Working | TaskState::Starting, Some(worker)) =
                (task.state, task.worker_id.as_deref())
            else {
                continue;
            };
            let Ok(Some(snapshot)) = self.host.session(&run.owner, worker).await else {
                continue;
            };
            let activity = run::worker_activity(&snapshot, task.started_at);
            if let Some(entry) = value["tasks"].get_mut(index) {
                entry["lastActivityAt"] = json!(activity.last_at);
                entry["waitingForApprovalSince"] = json!(activity.approval_since);
            }
        }
        value
    }

    async fn handle_for(&self, owner: &str, id: &str) -> Result<Arc<Handle>, Failure> {
        self.handles_for(owner).await;
        let handle = self.runs.lock().await.get(id).cloned();
        let Some(handle) = handle else {
            return Err(Failure::NotFound("Team run not found"));
        };
        if handle.run.lock().await.owner != owner {
            return Err(Failure::NotFound("Team run not found"));
        }
        Ok(handle)
    }

    /// Saves a change to the run if `change` accepts it, then wakes the driver.
    async fn apply<T>(
        self: &Arc<Self>,
        handle: &Arc<Handle>,
        change: impl FnOnce(&mut Run) -> Result<T, String>,
    ) -> Result<(T, Run), Failure> {
        let mut run = handle.run.lock().await;
        let mut next = run.clone();
        let output = change(&mut next).map_err(Failure::Conflict)?;
        next.updated_at = run::now_ms();
        run::save(&self.data_dir, &next).map_err(Failure::Internal)?;
        *run = next;
        let saved = run.clone();
        drop(run);
        handle.notify.notify_one();
        self.ensure_driver(handle, false);
        Ok((output, saved))
    }

    fn stopping(&self) -> bool {
        self.stopping.load(Ordering::Acquire)
    }

    async fn handles_for(&self, owner: &str) -> Vec<Arc<Handle>> {
        let mut runs = self.runs.lock().await;
        for run in run::load_owner(&self.data_dir, owner) {
            runs.entry(run.id.clone())
                .or_insert_with(|| Handle::new(run));
        }
        let handles: Vec<_> = runs.values().cloned().collect();
        drop(runs);
        let mut owned = Vec::new();
        for handle in handles {
            if handle.run.lock().await.owner == owner {
                owned.push(handle);
            }
        }
        owned
    }

    async fn lead_runs(&self, owner: &str, lead: &str) -> Vec<(Arc<Handle>, Run)> {
        let mut runs = Vec::new();
        for handle in self.handles_for(owner).await {
            let run = handle.run.lock().await.clone();
            if run.lead_id == lead {
                runs.push((handle, run));
            }
        }
        runs.sort_by_key(|(_, run)| std::cmp::Reverse(run.start_seq));
        runs
    }

    /// The runs of a lead thread, newest first.
    pub(crate) async fn list(&self, owner: &str, lead: &str) -> Vec<Value> {
        let mut views = Vec::new();
        for (handle, run) in self.lead_runs(owner, lead).await.into_iter().take(20) {
            let run = self.settle_merges(&handle, run).await;
            views.push(self.present(&run).await);
        }
        views
    }

    /// The lead is asked to sort out refused merges and may merge them itself, which V4 does not
    /// see happen, so a run that is not working any more is compared with Git when it is read.
    async fn settle_merges(&self, handle: &Handle, run: Run) -> Run {
        let Some(repository) = run
            .repository
            .as_ref()
            .filter(|_| run.status != RunStatus::Running)
        else {
            return run;
        };
        let mut merged = Vec::new();
        for (index, tree) in run.unmerged() {
            if git::is_merged(repository, &tree).await {
                merged.push(index);
            }
        }
        // A user's action on this run is changing it right now; the next read settles it.
        let Ok(_control) = handle.control.try_lock() else {
            return run;
        };
        if merged.is_empty() {
            return run;
        }
        let settled = self
            .update(handle, |run| {
                for &index in &merged {
                    run.merged_by_the_lead(index);
                }
            })
            .await;
        settled.unwrap_or_else(|error| {
            tracing::warn!(%error, "A merge made by the lead was not recorded");
            run
        })
    }

    /// Starts the team plan the lead thread last started, once; later calls return the same run.
    pub(crate) async fn start(self: &Arc<Self>, owner: &str, lead: &str) -> Result<Value, Failure> {
        if self.stopping() {
            return Err(Failure::Conflict("The server is shutting down".into()));
        }
        let snapshot = self
            .host
            .session(owner, lead)
            .await
            .map_err(Failure::Internal)?
            .ok_or(Failure::NotFound("Lead thread not found"))?;
        let plan = plan::started_plan(&snapshot.events)
            .map_err(|reason| Failure::Conflict(reason.into()))?;
        let _creation = CREATION.lock().await;
        if let Some((_, run)) = self
            .lead_runs(owner, lead)
            .await
            .into_iter()
            .find(|(_, run)| run.start_seq == plan.start_seq)
        {
            return Ok(self.present(&run).await);
        }
        if plan.reported {
            return Err(Failure::Conflict(
                "This team plan already reported its results".into(),
            ));
        }
        // A look-only run never uses Git: nothing is written, so there is nothing to isolate or merge.
        let repository = if plan.look_only {
            Err("Look only".into())
        } else {
            git::lead_repository(&snapshot.cwd).await
        };
        let run = Run::new(owner, &snapshot, plan, repository);
        run::save(&self.data_dir, &run).map_err(Failure::Internal)?;
        let view = self.present(&run).await;
        let handle = Handle::new(run.clone());
        self.runs.lock().await.insert(run.id, handle.clone());
        self.ensure_driver(&handle, false);
        Ok(view)
    }

    pub(crate) async fn retry(
        self: &Arc<Self>,
        owner: &str,
        id: &str,
        index: usize,
    ) -> Result<Value, Failure> {
        let handle = self.handle_for(owner, id).await?;
        let _control = handle.control.lock().await;
        let (abandoned, lead_cwd, repository) = {
            let run = handle.run.lock().await;
            let abandoned = run.clone().retry(index).map_err(Failure::Conflict)?;
            (abandoned, run.lead_cwd.clone(), run.repository.clone())
        };
        // The new attempt gets its own worktree. The old one goes only if nothing is in it.
        let leftover = match (abandoned, repository) {
            (Some(tree), Some(repository)) => {
                match git::discard_unused_worktree(
                    &self.data_dir,
                    owner,
                    &lead_cwd,
                    &repository,
                    &tree,
                )
                .await
                {
                    git::Disposition::Removed => None,
                    git::Disposition::Kept => Some(run::Leftover {
                        task: index,
                        id: tree.id,
                        path: tree.path,
                        branch: tree.branch,
                    }),
                }
            }
            _ => None,
        };
        let (_, run) = self
            .apply(&handle, |run| {
                run.retry(index)?;
                run.leftovers.extend(leftover);
                Ok(())
            })
            .await?;
        Ok(self.present(&run).await)
    }

    /// Stops one running task: its worker's turn is interrupted and the task fails with
    /// "Stopped by you"; the run goes on by the usual rules.
    pub(crate) async fn stop_task(
        self: &Arc<Self>,
        owner: &str,
        id: &str,
        index: usize,
    ) -> Result<Value, Failure> {
        let handle = self.handle_for(owner, id).await?;
        let _control = handle.control.lock().await;
        // Saved first, so the driver reading the interrupted worker cannot record another reason.
        let (worker, run) = self.apply(&handle, |run| run.stop_task(index)).await?;
        if let Some(worker) = worker {
            if let Err(error) = self.host.interrupt(owner, &worker).await {
                if !error.contains("not found") {
                    self.update(&handle, |run| {
                        let task = &mut run.tasks[index];
                        if run.status == RunStatus::Running
                            && task.state == TaskState::Failed
                            && task.error.as_deref() == Some(run::STOPPED_BY_USER)
                        {
                            task.state = TaskState::Working;
                            task.error = None;
                            run.unskip_dependents(index);
                        }
                    })
                    .await
                    .map_err(Failure::Internal)?;
                    handle.notify.notify_one();
                    return Err(Failure::Conflict(format!(
                        "Could not stop the worker: {error}"
                    )));
                }
            }
        }
        Ok(self.present(&run).await)
    }

    /// Stops every running worker and skips what never started. No report goes to the lead.
    pub(crate) async fn stop_run(
        self: &Arc<Self>,
        owner: &str,
        id: &str,
    ) -> Result<Value, Failure> {
        let handle = self.handle_for(owner, id).await?;
        let _control = handle.control.lock().await;
        let (workers, run) = self.apply(&handle, Run::stop_all).await?;
        for worker in workers {
            if let Err(error) = self.host.interrupt(owner, &worker).await {
                tracing::warn!(%error, "A team worker could not be interrupted when the run was stopped");
            }
        }
        Ok(self.present(&run).await)
    }

    /// Merges a finished task's branch again after Git refused it.
    pub(crate) async fn merge_again(
        self: &Arc<Self>,
        owner: &str,
        id: &str,
        index: usize,
    ) -> Result<Value, Failure> {
        let handle = self.handle_for(owner, id).await?;
        let _control = handle.control.lock().await;
        let (_, run) = self.apply(&handle, |run| run.remerge(index)).await?;
        Ok(self.present(&run).await)
    }

    /// Carries on a run that stopped after its steps kept failing.
    pub(crate) async fn restart_run(
        self: &Arc<Self>,
        owner: &str,
        id: &str,
    ) -> Result<Value, Failure> {
        let handle = self.handle_for(owner, id).await?;
        let _control = handle.control.lock().await;
        let (_, run) = self.apply(&handle, Run::resume_failed).await?;
        Ok(self.present(&run).await)
    }

    /// Picks up every unfinished run after a restart.
    pub(crate) async fn resume(self: &Arc<Self>) {
        let mut runs = self.runs.lock().await;
        let mut resumed = Vec::new();
        for run in run::load_all(&self.data_dir) {
            if run.status != RunStatus::Running || runs.contains_key(&run.id) {
                continue;
            }
            let handle = Handle::new(run.clone());
            runs.insert(run.id, handle.clone());
            resumed.push(handle);
        }
        drop(runs);
        for handle in resumed {
            self.ensure_driver(&handle, true);
        }
    }

    /// Stops every run before the sessions shut down, so none reads their shutdown as a failure.
    pub(crate) async fn shutdown(&self) {
        self.stopping.store(true, Ordering::Release);
        for handle in self.runs.lock().await.values() {
            if let Some(driver) = handle
                .driver
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                driver.abort();
            }
        }
    }

    fn ensure_driver(self: &Arc<Self>, handle: &Arc<Handle>, resumed: bool) {
        if self.stopping() {
            return;
        }
        let mut driver = handle.driver.lock().unwrap_or_else(|e| e.into_inner());
        if driver.as_ref().is_some_and(|task| !task.is_finished()) {
            return;
        }
        let coordinator = self.clone();
        let target = handle.clone();
        *driver = Some(tokio::spawn(async move {
            coordinator.drive(&target, resumed).await;
        }));
    }

    async fn update(&self, handle: &Handle, change: impl FnOnce(&mut Run)) -> Result<Run, String> {
        let mut run = handle.run.lock().await;
        let mut next = run.clone();
        change(&mut next);
        next.updated_at = run::now_ms();
        run::save(&self.data_dir, &next)?;
        *run = next;
        Ok(run.clone())
    }

    async fn drive(self: &Arc<Self>, handle: &Arc<Handle>, resumed: bool) {
        let mut watchers = Watchers::default();
        // Workers that were busy when the server stopped: their turns did not survive it.
        let mut interrupted: HashSet<usize> = if resumed {
            let run = handle.run.lock().await;
            (0..run.tasks.len())
                .filter(|index| run.tasks[*index].state == TaskState::Working)
                .collect()
        } else {
            HashSet::new()
        };
        // The step that keeps failing and how many times in a row.
        let mut failing: Option<(String, u32)> = None;
        loop {
            if self.stopping() {
                break;
            }
            let current = handle.run.lock().await.clone();
            let step = run::next_step(&current);
            let label = format!("{step:?}");
            let result = match step {
                Step::Finished => break,
                Step::Skip(indices, cause) => self.skip_tasks(handle, &indices, cause).await,
                Step::Start(index) => self.start_task(handle, &current, index).await,
                Step::Watch(indices) => {
                    // Subscribe before reading, so a turn that ends in between still wakes the run.
                    for index in &indices {
                        if let Some(id) = &current.tasks[*index].worker_id {
                            watchers.watch(self, handle, &current.owner, id).await;
                        }
                    }
                    match self
                        .refresh(handle, &current, &indices, &mut interrupted)
                        .await
                    {
                        Ok(true) => Ok(()),
                        Ok(false) => {
                            wait(handle, self.timing.recheck).await;
                            Ok(())
                        }
                        Err(error) => Err(error),
                    }
                }
                Step::Merge(index) => self.merge_task(handle, &current, index).await,
                Step::Report => {
                    watchers
                        .watch(self, handle, &current.owner, &current.lead_id)
                        .await;
                    match self.report(handle, &current).await {
                        Ok(true) => Ok(()),
                        Ok(false) => {
                            wait(handle, self.timing.recheck).await;
                            Ok(())
                        }
                        Err(error) => Err(error),
                    }
                }
            };
            match result {
                Ok(()) => failing = None,
                Err(error) => {
                    let count = match failing.take() {
                        Some((previous, count)) if previous == label => count + 1,
                        _ => 1,
                    };
                    tracing::warn!(%error, run = %current.id, attempt = count, "Team run step will be retried");
                    if count >= run::MAX_STEP_FAILURES {
                        let _ = self
                            .update(handle, |run| {
                                run.status = RunStatus::Failed;
                                run.error = Some(format!(
                                    "The team stopped after {count} failed attempts at the same step: {error}"
                                ));
                            })
                            .await;
                        break;
                    }
                    failing = Some((label, count));
                    wait(handle, self.timing.retry_delay).await;
                }
            }
        }
        watchers.stop();
    }

    async fn skip_tasks(
        &self,
        handle: &Handle,
        indices: &[usize],
        cause: run::SkipCause,
    ) -> Result<(), String> {
        self.update(handle, |run| {
            // The plan was made from an earlier read: a stop that was undone since must not skip.
            let still = run.skip_plan().map(|(now, _)| now).unwrap_or_default();
            for &index in indices.iter().filter(|index| still.contains(index)) {
                let task = &mut run.tasks[index];
                if task.state == TaskState::Waiting {
                    task.state = TaskState::Skipped;
                    task.error = Some(cause.reason());
                    task.skipped_because = Some(cause.task());
                }
            }
        })
        .await
        .map(|_| ())
    }

    async fn fail_task(&self, handle: &Handle, index: usize, error: String) -> Result<(), String> {
        self.update(handle, |run| {
            let task = &mut run.tasks[index];
            task.state = TaskState::Failed;
            task.error = Some(error);
        })
        .await
        .map(|_| ())
    }

    async fn start_task(&self, handle: &Handle, current: &Run, index: usize) -> Result<(), String> {
        let mut run = current.clone();
        if run.look_only && !has_look_only_mode(&run.tasks[index].member.agent_id) {
            let label = run.tasks[index].member.label.clone();
            return self
                .fail_task(
                    handle,
                    index,
                    format!("Could not start: {label} has no look-only mode."),
                )
                .await;
        }
        if run.tasks[index].state == TaskState::Waiting {
            run = self
                .update(handle, |run| {
                    let task = &mut run.tasks[index];
                    task.state = TaskState::Starting;
                    task.attempt += 1;
                })
                .await?;
        }
        let task = run.tasks[index].clone();
        let cwd = if let Some(repository) = &run.repository {
            match &task.worktree {
                Some(tree) => tree.cwd.clone(),
                None => {
                    let id = match task.worktree_id {
                        Some(id) => id,
                        None => {
                            let id = Uuid::new_v4();
                            self.update(handle, |run| run.tasks[index].worktree_id = Some(id))
                                .await?;
                            id
                        }
                    };
                    let name = text::worktree_name(index, &task.task.title);
                    match git::create_worktree(
                        &self.data_dir,
                        &run.owner,
                        &run.lead_cwd,
                        repository,
                        &name,
                        id,
                    )
                    .await
                    {
                        Ok(tree) => {
                            let cwd = tree.cwd.clone();
                            self.update(handle, |run| run.tasks[index].worktree = Some(tree))
                                .await?;
                            cwd
                        }
                        Err(error) => {
                            return self
                                .fail_task(
                                    handle,
                                    index,
                                    format!("Could not start: its worktree could not be created. {error}"),
                                )
                                .await;
                        }
                    }
                }
            }
        } else {
            run.lead_cwd.clone()
        };
        let worker = match &task.worker_id {
            Some(id) => id.clone(),
            None => {
                let title = text::worker_title(index, &task.task.title);
                let member = &task.member;
                let reasoning = (!member.reasoning.is_empty()).then_some(member.reasoning.as_str());
                let created = match self
                    .host
                    .create(
                        &run.owner,
                        &cwd,
                        &member.agent_id,
                        &member.model,
                        reasoning,
                        &title,
                    )
                    .await
                {
                    Ok(created) => created,
                    Err(error) => {
                        return self
                            .fail_task(handle, index, format!("Could not start: {error}"))
                            .await;
                    }
                };
                self.update(handle, |run| {
                    run.tasks[index].worker_id = Some(created.id.clone())
                })
                .await?;
                if let Some(project) = projects::lead_project(
                    self.host.as_ref(),
                    &run.owner,
                    &run.lead_id,
                    Some(&run.lead_cwd),
                )
                .await
                {
                    if let Err(error) = self
                        .host
                        .set_project(&run.owner, &created.id, &project)
                        .await
                    {
                        tracing::warn!(%error, "A team worker was not listed under its lead's project");
                    }
                }
                let key = format!("orchestra:{}:task:{index}", run.id);
                if let Err(error) = crate::thread_lineage::record_orchestra_worker(
                    &self.data_dir,
                    &run.owner,
                    &created.id,
                    &run.lead_id,
                    &key,
                    task.replaces.as_deref(),
                ) {
                    tracing::warn!(%error, "A team worker was not linked to its lead");
                }
                let access = run.lead_access.as_deref().unwrap_or("auto-edit");
                // A look-only turn starts in the provider's plan mode, which never asks for reads.
                if !run.look_only && access != created.access_mode.as_deref().unwrap_or("auto-edit")
                {
                    if let Err(error) = self.host.set_access(&run.owner, &created.id, access).await
                    {
                        return self
                            .fail_task(
                                handle,
                                index,
                                format!(
                                    "Could not start: Unable to apply team permissions. {error}"
                                ),
                            )
                            .await;
                    }
                }
                created.id
            }
        };
        let request = match &task.prompt_request {
            Some(request) => request.clone(),
            None => {
                let request = Uuid::new_v4().to_string();
                self.update(handle, |run| {
                    run.tasks[index].prompt_request = Some(request.clone())
                })
                .await?;
                request
            }
        };
        let workspace = if run.look_only {
            text::Workspace::LookOnly
        } else if run.auto_repair && index + 1 == run.tasks.len() {
            text::Workspace::Verification
        } else if run.repository.is_some() {
            text::Workspace::Worktree
        } else {
            text::Workspace::Shared
        };
        let prompt = text::worker_prompt(&run.request, &run.plan_tasks(), index, workspace);
        let prompt = match &task.revision {
            Some(change) => format!("{prompt}\n\nThe initial work is already in the project. Revise only this task according to this follow-up, preserve the other tasks and check the result:\n{change}"),
            None if task.member.role == "reviewer" => format!("{prompt}{}", run.revision_context()),
            None => prompt,
        };
        let prompt = run.verification_prompt(index, prompt);
        if handle.run.lock().await.tasks[index].state != TaskState::Starting {
            // Stopped while it was starting: the worker must not get its prompt.
            if let Err(error) = self.host.interrupt(&run.owner, &worker).await {
                tracing::warn!(%error, "A stopped team worker could not be interrupted");
            }
            return Ok(());
        }
        let delivered = match self.host.session(&run.owner, &worker).await {
            Ok(Some(snapshot)) => run::has_user_message(&snapshot, &prompt),
            Ok(None) => {
                return self
                    .fail_task(
                        handle,
                        index,
                        "Could not start: the worker thread is gone.".into(),
                    )
                    .await;
            }
            Err(error) => return Err(error),
        };
        if !delivered {
            if let Err(error) = self.host.send(&run.owner, &worker, &prompt, &request).await {
                return self
                    .fail_task(
                        handle,
                        index,
                        format!(
                            "Could not start: {} did not accept the task. {error}",
                            task.member.label
                        ),
                    )
                    .await;
            }
        }
        let started = self.now();
        self.update(handle, |run| {
            let task = &mut run.tasks[index];
            if task.state == TaskState::Starting {
                task.state = TaskState::Working;
                task.started_at = Some(started);
            }
        })
        .await
        .map(|_| ())
    }

    /// Records the workers that finished or ran out of time. Returns whether anything changed.
    async fn refresh(
        &self,
        handle: &Handle,
        current: &Run,
        indices: &[usize],
        interrupted: &mut HashSet<usize>,
    ) -> Result<bool, String> {
        let now = self.now();
        let mut outcomes = Vec::new();
        let mut expired = Vec::new();
        for &index in indices {
            let task = &current.tasks[index];
            let snapshot = match &task.worker_id {
                Some(worker) => self.host.session(&current.owner, worker).await?,
                None => None,
            };
            let restarted = interrupted.remove(&index);
            let outcome = match &snapshot {
                Some(snapshot) if !restarted && run::is_closing(snapshot, now) => Outcome::Working,
                Some(snapshot) => run::worker_outcome(snapshot),
                None => Outcome::Failed,
            };
            if outcome != Outcome::Working {
                let declined = current.auto_repair
                    && snapshot
                        .as_ref()
                        .is_some_and(verification::approval_declined);
                outcomes.push((index, outcome, restarted, declined));
            } else if let Some(snapshot) = &snapshot {
                let activity = run::worker_activity(snapshot, task.started_at);
                if let Some(reason) = run::deadline_reason(task.started_at, &activity, now) {
                    expired.push((index, reason));
                }
            }
        }
        if (outcomes.is_empty() && expired.is_empty()) || self.stopping() {
            return Ok(false);
        }
        for (index, reason) in &expired {
            if let Some(worker) = &current.tasks[*index].worker_id {
                if let Err(error) = self.host.interrupt(&current.owner, worker).await {
                    tracing::warn!(%error, reason, "A team worker that ran out of time could not be interrupted");
                }
            }
        }
        self.update(handle, |run| {
            // A stop from the user may have landed since `current` was read: only working tasks change.
            for (index, outcome, restarted, declined) in outcomes {
                let task = &mut run.tasks[index];
                if task.state != TaskState::Working
                    || task.worker_id != current.tasks[index].worker_id
                {
                    continue;
                }
                match outcome {
                    Outcome::Done(_) if declined => {
                        task.state = TaskState::Failed;
                        task.error = Some(
                            "An action was declined. Review the worker before retrying.".into(),
                        );
                    }
                    Outcome::Done(reply) => {
                        task.state = TaskState::Done;
                        task.reply = reply;
                        if run.repository.is_none() {
                            run.finish_verification(index);
                            run.start_pending_revision(index);
                        }
                    }
                    _ => {
                        task.state = TaskState::Failed;
                        task.error = Some(if restarted {
                            run::RESTART_STOP.into()
                        } else {
                            run::WORKER_FAILED.into()
                        });
                        if restarted {
                            run.status = RunStatus::Interrupted;
                        }
                    }
                }
            }
            for (index, reason) in expired {
                let task = &mut run.tasks[index];
                if task.state == TaskState::Working
                    && task.worker_id == current.tasks[index].worker_id
                {
                    task.state = TaskState::Failed;
                    task.error = Some(reason.into());
                }
            }
        })
        .await?;
        Ok(true)
    }

    async fn merge_task(&self, handle: &Handle, current: &Run, index: usize) -> Result<(), String> {
        let task = &current.tasks[index];
        let label = format!("Task {} · {}", index + 1, task.task.title);
        let (Some(repository), Some(tree)) = (&current.repository, &task.worktree) else {
            return self
                .update(handle, |run| run.tasks[index].merge = MergeState::NotMerged)
                .await
                .map(|_| ());
        };
        let message = format!("Task {}: {}", index + 1, task.task.title);
        let outcome = if current.auto_repair && index + 1 == current.tasks.len() {
            if !git::matches_for_review(repository, tree)
                .await
                .unwrap_or(false)
            {
                return self.update(handle, |run| {
                    let task = &mut run.tasks[index];
                    if run.status != RunStatus::Running || task.state != TaskState::Done || task.merge != MergeState::Pending {
                        return;
                    }
                    let issue = "The review copy changed or could not be verified. It was kept separate. Check the files before retrying.";
                    task.state = TaskState::Failed;
                    task.merge = MergeState::NotMerged;
                    task.error = Some(issue.into());
                    run.attention.push(format!("Verification: {issue}"));
                }).await.map(|_| ());
            }
            git::MergeOutcome::Merged
        } else {
            git::merge_worktree(repository, tree, &message)
                .await
                .unwrap_or_else(|error| {
                    git::MergeOutcome::Refused(git::Refusal {
                        note: format!("Git could not add it: {error}"),
                        detail: error,
                    })
                })
        };
        match outcome {
            git::MergeOutcome::Merged => {
                self.update(handle, |run| {
                    // A stop that landed during the merge may have left a "not merged" note.
                    run.tasks[index].merge = MergeState::Merged;
                    run.tasks[index].merge_note = None;
                    let prefix = format!("{label}: ");
                    run.attention.retain(|note| !note.starts_with(&prefix));
                    run.finish_verification(index);
                    run.start_pending_revision(index);
                })
                .await?;
                git::remove_worktree(&self.data_dir, &current.owner, &current.lead_cwd, tree.id)
                    .await;
                Ok(())
            }
            git::MergeOutcome::Refused(git::Refusal { detail, note }) => self
                .update(handle, |run| {
                    // Only this task: the others still merge if they can, and the tasks of later
                    // waves are skipped by the next step because this one is unmerged.
                    run.tasks[index].merge = MergeState::NotMerged;
                    run.tasks[index].merge_note = Some(note);
                    run.attention.push(format!("{label}: {detail}"));
                })
                .await
                .map(|_| ()),
        }
    }

    /// Delivers the results to the lead once it is free. Returns false while it has to wait.
    async fn report(&self, handle: &Handle, current: &Run) -> Result<bool, String> {
        let mut run = current.clone();
        if run.report.is_none() {
            let text = if run.auto_repair {
                let team = serde_json::json!(&run.team);
                format!("{}\n\n<orchestra-mode>\nReport the verification outcome and evidence in an Orchestra done card. State unresolved issues clearly. Do not run tools, change the project or start further repairs.\nTeam: {team}\n</orchestra-mode>", run.results_text())
            } else {
                format!("{}{}", run.results_text(), run.instructions)
            };
            run = self
                .update(handle, |run| {
                    run.report = Some(run::Report {
                        request_id: Uuid::new_v4().to_string(),
                        text,
                        sent: false,
                        attempts: 0,
                    })
                })
                .await?;
        }
        let report = run.report.clone().expect("report prepared");
        let Some(lead) = self.host.session(&run.owner, &run.lead_id).await? else {
            self.update(handle, |run| {
                run.status = RunStatus::Failed;
                run.error =
                    Some("The lead thread is gone, so the results were not delivered.".into());
            })
            .await?;
            return Ok(true);
        };
        if run::has_user_message(&lead, &report.text) {
            self.mark_reported(handle).await?;
            return Ok(true);
        }
        let live = self.host.live(&run.owner, &run.lead_id).await?;
        if run::is_busy(&lead, live) {
            return Ok(false);
        }
        match self
            .host
            .send(&run.owner, &run.lead_id, &report.text, &report.request_id)
            .await
        {
            Ok(()) => {
                self.mark_reported(handle).await?;
                Ok(true)
            }
            Err(error) => {
                self.update(handle, |run| {
                    let report = run.report.as_mut().expect("report prepared");
                    report.attempts += 1;
                    run.error = Some(format!("The results could not be delivered yet: {error}"));
                    if report.attempts >= run::MAX_REPORT_ATTEMPTS {
                        run.status = RunStatus::Failed;
                    }
                })
                .await?;
                wait(handle, self.timing.retry_delay).await;
                Ok(true)
            }
        }
    }

    async fn mark_reported(&self, handle: &Handle) -> Result<(), String> {
        self.update(handle, |run| {
            if let Some(report) = run.report.as_mut() {
                report.sent = true;
            }
            run.status = RunStatus::Reported;
            run.reports_sent += 1;
            run.error = None;
        })
        .await
        .map(|_| ())
    }
}

static CREATION: Mutex<()> = Mutex::const_new(());

async fn wait(handle: &Handle, limit: Duration) {
    let _ = tokio::time::timeout(limit, handle.notify.notified()).await;
}

/// Session event subscriptions that wake a run when a worker or the lead changes.
#[derive(Default)]
struct Watchers(HashMap<String, tokio::task::JoinHandle<()>>);

impl Watchers {
    async fn watch(
        &mut self,
        coordinator: &Coordinator,
        handle: &Arc<Handle>,
        owner: &str,
        id: &str,
    ) {
        if self.0.get(id).is_some_and(|task| !task.is_finished()) {
            return;
        }
        let Ok(mut events) = coordinator.host.subscribe(owner, id).await else {
            return;
        };
        let target = Arc::downgrade(handle);
        self.0.insert(
            id.to_owned(),
            tokio::spawn(async move {
                loop {
                    let closed = matches!(
                        events.recv().await,
                        Err(broadcast::error::RecvError::Closed)
                    );
                    let Some(handle) = target.upgrade() else {
                        return;
                    };
                    handle.notify.notify_one();
                    if closed {
                        return;
                    }
                }
            }),
        );
    }

    fn stop(self) {
        for task in self.0.into_values() {
            task.abort();
        }
    }
}

static COORDINATORS: LazyLock<std::sync::Mutex<HashMap<PathBuf, Arc<Coordinator>>>> =
    LazyLock::new(Default::default);

fn coordinator(state: &AppState) -> Arc<Coordinator> {
    let data_dir = state.config().data_dir.clone();
    COORDINATORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(data_dir.clone())
        .or_insert_with(|| {
            Coordinator::new(
                data_dir,
                Arc::new(ManagerHost(state.structured_session_manager())),
            )
        })
        .clone()
}

pub(crate) fn start(state: &AppState) {
    let coordinator = coordinator(state);
    let tidy = coordinator.clone();
    tokio::spawn(async move {
        projects::move_workers_at_startup(tidy.host.as_ref(), &tidy.data_dir).await
    });
    tokio::spawn(async move { coordinator.resume().await });
}

pub(crate) async fn shutdown(state: &AppState) {
    let existing = COORDINATORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&state.config().data_dir)
        .cloned();
    if let Some(coordinator) = existing {
        coordinator.shutdown().await;
    }
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/orchestra/project-map", get(project_map::list))
        .route("/api/orchestra/runs", get(list_runs).post(start_run))
        .route(
            "/api/orchestra/runs/{id}/tasks/{index}/retry",
            post(retry_task),
        )
        .route(
            "/api/orchestra/runs/{id}/tasks/{index}/cancel",
            post(cancel_task),
        )
        .route(
            "/api/orchestra/runs/{id}/tasks/{index}/merge",
            post(merge_task),
        )
        .route(
            "/api/orchestra/runs/{id}/tasks/{index}/revise",
            post(revise_task),
        )
        .route("/api/orchestra/runs/{id}/cancel", post(cancel_run))
        .route("/api/orchestra/runs/{id}/resume", post(resume_run))
}

fn fail(failure: Failure) -> ApiError {
    match failure {
        Failure::NotFound(message) => ApiError {
            status: StatusCode::NOT_FOUND,
            message: message.into(),
        },
        Failure::Conflict(message) => ApiError {
            status: StatusCode::CONFLICT,
            message,
        },
        Failure::Internal(message) => ApiError::internal(message),
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}

type Reply = ([(header::HeaderName, &'static str); 1], Json<Value>);

fn reply(value: Value) -> Reply {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(value))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LeadQuery {
    lead_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartInput {
    lead_id: String,
}

async fn list_runs(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<LeadQuery>,
) -> Result<Reply, ApiError> {
    if !valid_id(&query.lead_id) {
        return Err(ApiError::bad_request("Invalid lead thread"));
    }
    let runs = coordinator(&state)
        .list(&user.user_id, &query.lead_id)
        .await;
    Ok(reply(json!({ "runs": runs })))
}

async fn start_run(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<StartInput>,
) -> Result<Reply, ApiError> {
    if !valid_id(&input.lead_id) {
        return Err(ApiError::bad_request("Invalid lead thread"));
    }
    let run = coordinator(&state)
        .start(&user.user_id, &input.lead_id)
        .await
        .map_err(fail)?;
    Ok(reply(json!({ "run": run })))
}

async fn revise_task(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    UrlPath((id, index)): UrlPath<(String, usize)>,
    Json(mut input): Json<Revision>,
) -> Result<Reply, ApiError> {
    input.message = input.message.trim().to_owned();
    if !valid_id(&id)
        || !valid_id(&input.worker_id)
        || input.message.is_empty()
        || input.message.chars().count() > 2000
        || input.message.contains('\0')
    {
        return Err(ApiError::bad_request(
            "Enter a task revision of 1 to 2000 characters.",
        ));
    }
    let run = coordinator(&state)
        .revise(&user.user_id, &id, index, input)
        .await
        .map_err(fail)?;
    Ok(reply(json!({ "run": run })))
}

async fn retry_task(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    UrlPath((id, index)): UrlPath<(String, usize)>,
) -> Result<Reply, ApiError> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("Invalid team run"));
    }
    let run = coordinator(&state)
        .retry(&user.user_id, &id, index)
        .await
        .map_err(fail)?;
    Ok(reply(json!({ "run": run })))
}

async fn cancel_task(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    UrlPath((id, index)): UrlPath<(String, usize)>,
) -> Result<Reply, ApiError> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("Invalid team run"));
    }
    let run = coordinator(&state)
        .stop_task(&user.user_id, &id, index)
        .await
        .map_err(fail)?;
    Ok(reply(json!({ "run": run })))
}

async fn merge_task(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    UrlPath((id, index)): UrlPath<(String, usize)>,
) -> Result<Reply, ApiError> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("Invalid team run"));
    }
    let run = coordinator(&state)
        .merge_again(&user.user_id, &id, index)
        .await
        .map_err(fail)?;
    Ok(reply(json!({ "run": run })))
}

async fn cancel_run(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    UrlPath(id): UrlPath<String>,
) -> Result<Reply, ApiError> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("Invalid team run"));
    }
    let run = coordinator(&state)
        .stop_run(&user.user_id, &id)
        .await
        .map_err(fail)?;
    Ok(reply(json!({ "run": run })))
}

async fn resume_run(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    UrlPath(id): UrlPath<String>,
) -> Result<Reply, ApiError> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("Invalid team run"));
    }
    let run = coordinator(&state)
        .restart_run(&user.user_id, &id)
        .await
        .map_err(fail)?;
    Ok(reply(json!({ "run": run })))
}
