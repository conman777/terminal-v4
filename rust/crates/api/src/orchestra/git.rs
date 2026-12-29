//! Worker isolation: each task of a team in a Git project gets its own managed worktree, and
//! its branch is merged back into the lead's branch, in plan order, when its wave finishes.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use uuid::Uuid;

const GIT_TIMEOUT: Duration = Duration::from_secs(120);

/// Where the lead works: the repository, the branch workers merge into and the lead's folder
/// inside the repository.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LeadRepository {
    pub root: PathBuf,
    pub branch: String,
    pub relative: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskWorktree {
    pub id: Uuid,
    pub path: String,
    pub branch: String,
    pub cwd: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MergeOutcome {
    Merged,
    /// Git refused the merge; nothing was forced and the lead's branch is unchanged.
    Refused(Refusal),
}

/// Why a merge was refused, told twice: `detail` names the branch and folder for the lead, which
/// may repair it, and `note` is the short plain reason the canvas shows the user.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub detail: String,
    pub note: String,
}

struct Output {
    success: bool,
    stdout: String,
    stderr: String,
}

async fn git(dir: &Path, args: &[&str]) -> Result<Output, String> {
    let output = tokio::time::timeout(
        GIT_TIMEOUT,
        tokio::process::Command::new("git")
            .current_dir(dir)
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
            ])
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Git timed out".to_owned())?
    .map_err(|_| "Git is unavailable on this host".to_owned())?;
    Ok(Output {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).trim().to_owned(),
        stderr: String::from_utf8_lossy(&output.stderr)
            .trim()
            .chars()
            .take(600)
            .collect(),
    })
}

async fn git_ok(dir: &Path, args: &[&str]) -> Result<String, String> {
    let output = git(dir, args).await?;
    if output.success {
        Ok(output.stdout)
    } else {
        Err(if output.stderr.is_empty() {
            format!("git {} failed", args.first().copied().unwrap_or_default())
        } else {
            output.stderr
        })
    }
}

/// The lead's repository when its folder can host worktrees, or why it cannot.
pub(crate) async fn lead_repository(lead_cwd: &str) -> Result<LeadRepository, String> {
    let root = crate::workspace_git::repository(lead_cwd)
        .await
        .map_err(|_| "The lead's folder is not a Git project".to_owned())?;
    let branch = git_ok(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .await
        .map_err(|_| "The lead's folder is not on a branch".to_owned())?;
    git_ok(&root, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .await
        .map_err(|_| "The lead's branch has no commits yet".to_owned())?;
    let cwd = std::fs::canonicalize(lead_cwd).map_err(|_| "The lead's folder is unavailable")?;
    let relative = cwd
        .strip_prefix(&root)
        .map(Path::to_path_buf)
        .unwrap_or_default();
    Ok(LeadRepository {
        root,
        branch,
        relative,
    })
}

/// Creates (or, after a restart, finds) the task's worktree from the lead branch as it is now.
pub(crate) async fn create_worktree(
    data_dir: &Path,
    owner: &str,
    lead_cwd: &str,
    lead: &LeadRepository,
    name: &str,
    id: Uuid,
) -> Result<TaskWorktree, String> {
    let tree = crate::workspace_git::create_managed_worktree_with_id(
        data_dir,
        owner,
        lead_cwd,
        name,
        &lead.branch,
        id,
    )
    .await
    .map_err(|error| error.message)?;
    let inside = Path::new(&tree.path).join(&lead.relative);
    let cwd = if inside.is_dir() {
        inside
    } else {
        PathBuf::from(&tree.path)
    };
    Ok(TaskWorktree {
        id,
        path: tree.path,
        branch: tree.branch,
        cwd: cwd.to_string_lossy().into_owned(),
    })
}

/// The verifier must be looking at the current merged commit, with no edits of its own.
/// Never run git add, commit or merge on a verification worktree.
pub(super) async fn matches_for_review(
    lead: &LeadRepository,
    tree: &TaskWorktree,
) -> Result<bool, String> {
    let _guard = crate::workspace_git::lock_mutations().await;
    let checkout = Path::new(&tree.path);
    let branch = ["symbolic-ref", "--quiet", "--short", "HEAD"];
    let head = ["rev-parse", "--verify", "HEAD"];
    Ok(git_ok(&lead.root, &branch).await? == lead.branch
        && git_ok(checkout, &branch).await? == tree.branch
        && git_ok(
            checkout,
            &["status", "--porcelain", "--untracked-files=normal"],
        )
        .await?
        .is_empty()
        && git_ok(checkout, &head).await? == git_ok(&lead.root, &head).await?)
}

/// Commits what the worker left in its worktree, then merges its branch into the lead's branch.
/// Any refusal is aborted and reported, never forced.
pub(crate) async fn merge_worktree(
    lead: &LeadRepository,
    tree: &TaskWorktree,
    message: &str,
) -> Result<MergeOutcome, String> {
    let _guard = crate::workspace_git::lock_mutations().await;
    let checkout = Path::new(&tree.path);
    git_ok(checkout, &["add", "-A"]).await?;
    if !git(checkout, &["diff", "--cached", "--quiet"])
        .await?
        .success
    {
        if let Err(error) = git_ok(checkout, &["commit", "--no-verify", "-m", message]).await {
            return Ok(MergeOutcome::Refused(Refusal {
                detail: format!(
                    "Its changes could not be committed in {}: {error}",
                    tree.path
                ),
                note: "Git could not save its changes.".into(),
            }));
        }
    }
    let current = git_ok(&lead.root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .await
        .unwrap_or_default();
    if current != lead.branch {
        let now = if current.is_empty() {
            "no branch"
        } else {
            &current
        };
        return Ok(MergeOutcome::Refused(Refusal {
            detail: format!(
                "The lead's folder is now on {now}, not {}. Branch {} was not merged.",
                lead.branch, tree.branch
            ),
            note: format!("The project folder is now on {now}, not {}.", lead.branch),
        }));
    }
    if git(
        &lead.root,
        &["merge-base", "--is-ancestor", &tree.branch, "HEAD"],
    )
    .await?
    .success
    {
        return Ok(MergeOutcome::Merged);
    }
    let merge = git(
        &lead.root,
        &[
            "merge",
            "--no-ff",
            "--no-edit",
            "-m",
            &format!("Merge {message}"),
            &tree.branch,
        ],
    )
    .await?;
    if merge.success {
        return Ok(MergeOutcome::Merged);
    }
    let conflicted = git_ok(&lead.root, &["diff", "--name-only", "--diff-filter=U"])
        .await
        .unwrap_or_default();
    if git(&lead.root, &["rev-parse", "-q", "--verify", "MERGE_HEAD"])
        .await?
        .success
    {
        git_ok(&lead.root, &["merge", "--abort"])
            .await
            .map_err(|error| {
                format!(
                "Merging {} stopped with a conflict and could not be undone: {error}. Check {}.",
                tree.branch,
                lead.root.display()
            )
            })?;
    }
    let files: Vec<_> = conflicted.lines().filter(|line| !line.is_empty()).collect();
    Ok(MergeOutcome::Refused(if files.is_empty() {
        let reason = if merge.stderr.is_empty() {
            merge.stdout
        } else {
            merge.stderr
        };
        Refusal {
            detail: format!(
                "Git could not merge branch {} into {}: {reason}",
                tree.branch, lead.branch
            ),
            note: format!("Git could not add it: {reason}"),
        }
    } else {
        let files = files.join(", ");
        Refusal {
            detail: format!(
                "Branch {} conflicts with {} in {files}. The merge was undone; its work is still in {}.",
                tree.branch, lead.branch, tree.path
            ),
            note: format!("It clashes with other changes in {files}."),
        }
    }))
}

/// Whether everything in the task's worktree is already in the lead's branch, for example because
/// the lead merged it itself. Anything uncommitted, or a branch that is gone, counts as not merged.
pub(crate) async fn is_merged(lead: &LeadRepository, tree: &TaskWorktree) -> bool {
    let clean = git_ok(Path::new(&tree.path), &["status", "--porcelain"])
        .await
        .is_ok_and(|status| status.is_empty());
    clean
        && git(
            &lead.root,
            &["merge-base", "--is-ancestor", &tree.branch, &lead.branch],
        )
        .await
        .is_ok_and(|output| output.success)
}

pub(crate) async fn remove_worktree(data_dir: &Path, owner: &str, lead_cwd: &str, id: Uuid) {
    if let Err(error) =
        crate::workspace_git::remove_managed_worktree(data_dir, owner, lead_cwd, id).await
    {
        tracing::warn!(error = %error.message, "A merged team worktree was left in place");
    }
}

/// What happened to a worktree an earlier attempt left behind.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Disposition {
    Removed,
    /// It still holds work (commits or uncommitted files) that exists nowhere else.
    Kept,
}

/// Removes an abandoned attempt's worktree and branch when they hold nothing: no files changed
/// and no commits beyond the lead's branch. Workers are told not to commit, so a worktree that
/// was used usually has uncommitted files, and those count as work too.
pub(crate) async fn discard_unused_worktree(
    data_dir: &Path,
    owner: &str,
    lead_cwd: &str,
    lead: &LeadRepository,
    tree: &TaskWorktree,
) -> Disposition {
    let checkout = Path::new(&tree.path);
    if !checkout.exists() {
        remove_worktree(data_dir, owner, lead_cwd, tree.id).await;
        return Disposition::Removed;
    }
    let clean = git_ok(checkout, &["status", "--porcelain"])
        .await
        .is_ok_and(|status| status.is_empty());
    let ahead = git_ok(
        &lead.root,
        &[
            "rev-list",
            "--count",
            &format!("{}..{}", lead.branch, tree.branch),
        ],
    )
    .await
    .ok()
    .and_then(|count| count.parse::<u64>().ok());
    if !clean || ahead != Some(0) {
        return Disposition::Kept;
    }
    remove_worktree(data_dir, owner, lead_cwd, tree.id).await;
    if checkout.exists() {
        Disposition::Kept
    } else {
        Disposition::Removed
    }
}
