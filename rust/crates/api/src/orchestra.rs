//! Orchestra teams run on the server: once the user starts a team plan in the lead thread, the
//! coordinator creates each worker thread on its member's model, runs the plan's waves, watches
//! the workers through their session events, merges worktree branches back and sends the lead
//! one results message. Runs are saved in the data directory and resume after a restart.
//! See docs/features/ORCHESTRA.md.

mod cleanup;
mod git;
mod plan;
mod run;
#[cfg(test)]
mod tests;
mod text;

pub(crate) use cleanup::remove_merged_leftovers;

use crate::{auth::AuthenticatedUser, state::AppState, ApiError};
use async_trait::async_trait;
use axum::{
    extract::{Path as UrlPath, Query, State},
    http::{header, StatusCode},
    routing::{get, post},
    Extension, Json, Router,
};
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

/// A safety net only: workers and the lead wake the run through their session events.
const RECHECK: Duration = Duration::from_secs(60);
const RETRY_DELAY: Duration = Duration::from_secs(15);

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
    async fn live(&self, owner: &str, id: &str) -> Result<bool, String>;
    async fn set_access(&self, owner: &str, id: &str, mode: &str) -> Result<(), String>;
    async fn send(&self, owner: &str, id: &str, text: &str, request_id: &str)
        -> Result<(), String>;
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
}

pub(crate) enum Failure {
    NotFound(&'static str),
    Conflict(String),
    Internal(String),
}

struct Handle {
    run: Mutex<Run>,
    notify: Notify,
    driver: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Handle {
    fn new(run: Run) -> Arc<Self> {
        Arc::new(Self {
            run: Mutex::new(run),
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
}

impl Coordinator {
    pub(crate) fn new(data_dir: PathBuf, host: Arc<dyn Host>) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            host,
            runs: Mutex::new(HashMap::new()),
            stopping: AtomicBool::new(false),
        })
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
        self.lead_runs(owner, lead)
            .await
            .into_iter()
            .take(20)
            .map(|(_, run)| run.view())
            .collect()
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
            return Ok(run.view());
        }
        if plan.reported {
            return Err(Failure::Conflict(
                "This team plan already reported its results".into(),
            ));
        }
        let repository = git::lead_repository(&snapshot.cwd).await;
        let run = Run::new(owner, &snapshot, plan, repository);
        run::save(&self.data_dir, &run).map_err(Failure::Internal)?;
        let view = run.view();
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
        self.handles_for(owner).await;
        let handle = self.runs.lock().await.get(id).cloned();
        let Some(handle) = handle else {
            return Err(Failure::NotFound("Team run not found"));
        };
        let view = {
            let mut run = handle.run.lock().await;
            if run.owner != owner {
                return Err(Failure::NotFound("Team run not found"));
            }
            let mut next = run.clone();
            next.retry(index)
                .map_err(|reason| Failure::Conflict(reason.into()))?;
            next.updated_at = run::now_ms();
            run::save(&self.data_dir, &next).map_err(Failure::Internal)?;
            *run = next;
            run.view()
        };
        handle.notify.notify_one();
        self.ensure_driver(&handle, false);
        Ok(view)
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
        loop {
            if self.stopping() {
                break;
            }
            let current = handle.run.lock().await.clone();
            let result = match run::next_step(&current) {
                Step::Finished => break,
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
                            wait(handle, RECHECK).await;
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
                            wait(handle, RECHECK).await;
                            Ok(())
                        }
                        Err(error) => Err(error),
                    }
                }
            };
            if let Err(error) = result {
                tracing::warn!(%error, run = %current.id, "Team run step will be retried");
                wait(handle, RETRY_DELAY).await;
            }
        }
        watchers.stop();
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
                let access = plan::team_access_mode(&member.agent_id, run.lead_access.as_deref());
                if access != created.access_mode.as_deref().unwrap_or("auto-edit") {
                    if let Err(error) = self.host.set_access(&run.owner, &created.id, &access).await
                    {
                        tracing::warn!(%error, "A team worker kept its default access");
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
        let prompt = text::worker_prompt(
            &run.request,
            &run.plan_tasks(),
            index,
            run.repository.is_some(),
        );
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
        self.update(handle, |run| run.tasks[index].state = TaskState::Working)
            .await
            .map(|_| ())
    }

    /// Records the workers that finished. Returns whether anything changed.
    async fn refresh(
        &self,
        handle: &Handle,
        current: &Run,
        indices: &[usize],
        interrupted: &mut HashSet<usize>,
    ) -> Result<bool, String> {
        let mut outcomes = Vec::new();
        for &index in indices {
            let outcome = match &current.tasks[index].worker_id {
                Some(worker) => match self.host.session(&current.owner, worker).await? {
                    Some(snapshot) => run::worker_outcome(&snapshot),
                    None => Outcome::Failed,
                },
                None => Outcome::Failed,
            };
            let restarted = interrupted.remove(&index);
            if outcome != Outcome::Working {
                outcomes.push((index, outcome, restarted));
            }
        }
        if outcomes.is_empty() || self.stopping() {
            return Ok(false);
        }
        self.update(handle, |run| {
            for (index, outcome, restarted) in outcomes {
                let task = &mut run.tasks[index];
                match outcome {
                    Outcome::Done(reply) => {
                        task.state = TaskState::Done;
                        task.reply = reply;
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
        let outcome = git::merge_worktree(repository, tree, &message)
            .await
            .unwrap_or_else(git::MergeOutcome::Refused);
        match outcome {
            git::MergeOutcome::Merged => {
                self.update(handle, |run| run.tasks[index].merge = MergeState::Merged)
                    .await?;
                git::remove_worktree(&self.data_dir, &current.owner, &current.lead_cwd, tree.id)
                    .await;
                Ok(())
            }
            git::MergeOutcome::Refused(detail) => self
                .update(handle, |run| {
                    run.tasks[index].merge = MergeState::NotMerged;
                    run.attention.push(format!("{label}: {detail}"));
                    for (other, task) in run.tasks.iter_mut().enumerate() {
                        match task.state {
                            TaskState::Waiting => {
                                task.state = TaskState::Skipped;
                                task.error = Some(
                                    "Not started: an earlier task's changes need attention first."
                                        .into(),
                                );
                            }
                            TaskState::Done if task.merge == MergeState::Pending => {
                                task.merge = MergeState::NotMerged;
                                if let Some(tree) = &task.worktree {
                                    run.attention.push(format!(
                                        "Task {} · {}: not merged because an earlier merge needs attention. Its work is on branch {} in {}.",
                                        other + 1,
                                        task.task.title,
                                        tree.branch,
                                        tree.path
                                    ));
                                }
                            }
                            _ => {}
                        }
                    }
                })
                .await
                .map(|_| ()),
        }
    }

    /// Delivers the results to the lead once it is free. Returns false while it has to wait.
    async fn report(&self, handle: &Handle, current: &Run) -> Result<bool, String> {
        let mut run = current.clone();
        if run.report.is_none() {
            let text = format!("{}{}", run.results_text(), run.instructions);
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
        // The lead checks the team's work next, so it needs to be able to ask before running checks.
        let access = plan::team_access_mode(&lead.provider, lead.access_mode.as_deref());
        if access != lead.access_mode.as_deref().unwrap_or("auto-edit") {
            if let Err(error) = self
                .host
                .set_access(&run.owner, &run.lead_id, &access)
                .await
            {
                tracing::warn!(%error, "The team lead kept its access mode");
            }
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
                wait(handle, RETRY_DELAY).await;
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
        .route("/api/orchestra/runs", get(list_runs).post(start_run))
        .route(
            "/api/orchestra/runs/{id}/tasks/{index}/retry",
            post(retry_task),
        )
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
