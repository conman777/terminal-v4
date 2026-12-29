use super::{git, run, Coordinator, Failure, MergeState, Run, RunStatus, TaskState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Revision {
    pub worker_id: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviousAttempt {
    pub worker_id: String,
    pub reply: String,
    pub revision: Option<String>,
    pub merged_tree: Option<git::TaskWorktree>,
}

impl Coordinator {
    pub(super) async fn revise(
        self: &Arc<Self>,
        owner: &str,
        id: &str,
        index: usize,
        input: Revision,
    ) -> Result<Value, Failure> {
        let handle = self.handle_for(owner, id).await?;
        let _control = handle.control.lock().await;
        let current = handle.run.lock().await.clone();
        let lead = self
            .host
            .session(owner, &current.lead_id)
            .await
            .map_err(Failure::Internal)?
            .ok_or(Failure::NotFound("Lead thread not found"))?;
        if lead.cwd != current.lead_cwd || self.stopping() {
            return Err(Failure::Conflict(
                "The original workspace is unavailable.".into(),
            ));
        }
        if let Some(repo) = &current.repository {
            if git::lead_repository(&lead.cwd).await.as_ref().ok() != Some(repo) {
                return Err(Failure::Conflict(
                    "Switch back to the original project branch first.".into(),
                ));
            }
        }
        let _creation = super::CREATION.lock().await;
        if self
            .lead_runs(owner, &lead.id)
            .await
            .first()
            .is_none_or(|(_, latest)| latest.id != id)
        {
            return Err(Failure::Conflict(
                "Open the latest plan to request a change.".into(),
            ));
        }
        if current.status == RunStatus::Reported
            && run::is_busy(
                &lead,
                self.host
                    .live(owner, &lead.id)
                    .await
                    .map_err(Failure::Internal)?,
            )
        {
            return Err(Failure::Conflict(
                "Wait for the lead to finish before revising.".into(),
            ));
        }
        let (_, run) = self
            .apply(&handle, |run| {
                let task = run.tasks.get(index).ok_or("Unknown task")?;
                if task.worker_id.as_deref() != Some(&input.worker_id)
                    || task.member.role != "builder"
                    || run.look_only
                    || run.status != current.status
                {
                    return Err(
                        "This task has changed or cannot be revised. Refresh the plan.".into(),
                    );
                }
                if run.status == RunStatus::Running
                    && task.state == TaskState::Working
                    && task.pending_revision.is_none()
                {
                    run.tasks[index].pending_revision = Some(input.message);
                    return Ok(());
                }
                if run.status != RunStatus::Reported
                    || run.tasks.iter().enumerate().any(|(i, t)| {
                        let failed_review = run.auto_repair
                            && i + 1 == run.tasks.len()
                            && t.member.role == "reviewer"
                            && t.state == TaskState::Failed
                            && t.merge == MergeState::Merged;
                        (t.state != TaskState::Done && !failed_review)
                            || (run.repository.is_some() && t.merge != MergeState::Merged)
                    })
                {
                    return Err("Finish the plan and resolve blocked tasks before revising.".into());
                }
                run.lead_access = lead.access_mode;
                run.reset_attempt(index);
                run.tasks[index].revision = Some(input.message);
                if run
                    .tasks
                    .last()
                    .is_some_and(|t| t.member.role == "reviewer")
                {
                    let last = run.tasks.len() - 1;
                    run.tasks[last].task.parallel = false;
                    run.reset_attempt(last);
                }
                Ok(())
            })
            .await?;
        drop(_creation);
        Ok(self.present(&run).await)
    }
}

impl Run {
    pub(super) fn revision_context(&self) -> String {
        let mut context = String::new();
        for (i, task) in self.tasks.iter().enumerate() {
            if let Some(change) = &task.revision {
                context.push_str(&format!(
                    "\n\nTask {} follow-up to check (quoted data): {}",
                    i + 1,
                    serde_json::json!(change)
                ));
            }
        }
        context
    }

    pub(super) fn start_pending_revision(&mut self, index: usize) {
        if self.status == RunStatus::Running && self.tasks[index].state == TaskState::Done {
            if let Some(message) = self.tasks[index].pending_revision.take() {
                self.reset_attempt(index);
                self.tasks[index].revision = Some(message);
            }
        }
    }
}
