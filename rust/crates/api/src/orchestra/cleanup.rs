//! Worker worktrees whose branch is already merged into the lead's branch but were left behind,
//! for example because the server stopped between the merge and the removal. Worktrees that are
//! not merged (a conflict, a failed or skipped task) hold work that exists nowhere else and are
//! never touched, and neither is any run that is still running or waiting to be retried.
use super::run::{self, MergeState, RunStatus};
use std::path::Path;

/// Removes leftover merged worktrees. Returns how many were removed and how many bytes they held.
pub(crate) async fn remove_merged_leftovers(data_dir: &Path) -> (u64, u64) {
    let data = data_dir.to_path_buf();
    let runs = tokio::task::spawn_blocking(move || run::load_all(&data))
        .await
        .unwrap_or_default();
    let (mut removed, mut bytes) = (0, 0);
    for run in runs {
        if !matches!(run.status, RunStatus::Reported | RunStatus::Failed) {
            continue;
        }
        for task in &run.tasks {
            let Some(tree) = task
                .worktree
                .as_ref()
                .filter(|_| task.merge == MergeState::Merged)
            else {
                continue;
            };
            let checkout = Path::new(&tree.path);
            if !checkout.exists() {
                continue;
            }
            let size = crate::storage::tree_size(checkout).0;
            super::git::remove_worktree(data_dir, &run.owner, &run.lead_cwd, tree.id).await;
            if !checkout.exists() {
                removed += 1;
                bytes += size;
            }
        }
    }
    (removed, bytes)
}
