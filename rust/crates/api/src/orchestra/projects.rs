//! Which project an Orchestra worker's thread belongs to. A worker runs in a private worktree under
//! `<data>/workspace-git/<owner>/<repository>/checkouts/<id>`, but its thread is listed under the
//! lead's project, never under that folder. The session keeps the worktree as its `cwd`.
use super::{run, Host};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};
use std::time::Duration;

const RETRIES: usize = 3;
const RETRY_AFTER: Duration = Duration::from_secs(10);

/// Whether a path is, or lies inside, a worktree the app created for a worker. Only the shape of
/// the path is checked, because these folders are removed once their work is merged.
pub(crate) fn is_managed_checkout(path: &str) -> bool {
    let parts: Vec<_> = Path::new(path)
        .components()
        .filter_map(|part| match part {
            Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .collect();
    parts
        .windows(5)
        .any(|window| window[0] == "workspace-git" && window[3] == "checkouts")
}

/// The project a worker of this lead belongs to: the lead's own project, else the lead's folder.
pub(crate) async fn lead_project(
    host: &dyn Host,
    owner: &str,
    lead_id: &str,
    lead_cwd: Option<&str>,
) -> Option<String> {
    let own = host.project_of(owner, lead_id).await.ok().flatten();
    own.into_iter()
        .chain(lead_cwd.map(str::to_owned))
        .find(|path| !path.is_empty() && !is_managed_checkout(path))
}

struct Worker {
    owner: String,
    id: String,
    lead_id: String,
    lead_cwd: Option<String>,
}

/// Every worker a run record names, plus earlier workers a retry replaced, which only the saved
/// forks of a lead still list. Forks of threads that never led a run are not touched.
fn known_workers(data_dir: &Path) -> Vec<Worker> {
    let runs = run::load_all(data_dir);
    let mut seen = HashSet::new();
    let mut workers = Vec::new();
    let mut owners = HashSet::new();
    let mut leads = HashMap::new();
    for run in runs {
        owners.insert(run.owner.clone());
        leads.insert(
            (run.owner.clone(), run.lead_id.clone()),
            run.lead_cwd.clone(),
        );
        for task in &run.tasks {
            for id in task.worker_id.iter().chain(task.replaces.iter()) {
                if seen.insert((run.owner.clone(), id.clone())) {
                    workers.push(Worker {
                        owner: run.owner.clone(),
                        id: id.clone(),
                        lead_id: run.lead_id.clone(),
                        lead_cwd: Some(run.lead_cwd.clone()),
                    });
                }
            }
        }
    }
    for owner in owners {
        for (child, parent) in crate::thread_lineage::fork_parents(data_dir, &owner) {
            let Some(lead_cwd) = leads.get(&(owner.clone(), parent.clone())) else {
                continue;
            };
            if seen.insert((owner.clone(), child.clone())) {
                workers.push(Worker {
                    owner: owner.clone(),
                    id: child,
                    lead_id: parent,
                    lead_cwd: Some(lead_cwd.clone()),
                });
            }
        }
    }
    workers
}

/// Moves every worker thread still listed under a worktree into its lead's project. Threads the
/// records cannot place are left as they are. Returns how many reads or writes failed.
pub(crate) async fn move_workers_to_lead_projects(host: &dyn Host, data_dir: &Path) -> usize {
    let data = data_dir.to_path_buf();
    let workers = tokio::task::spawn_blocking(move || known_workers(&data))
        .await
        .unwrap_or_default();
    let mut leads: HashMap<(String, String), Option<String>> = HashMap::new();
    let mut failures = 0;
    for worker in workers {
        let current = match host.project_of(&worker.owner, &worker.id).await {
            Ok(Some(path)) => path,
            Ok(None) => continue,
            Err(_) => {
                failures += 1;
                continue;
            }
        };
        if !is_managed_checkout(&current) {
            continue;
        }
        let key = (worker.owner.clone(), worker.lead_id.clone());
        if !leads.contains_key(&key) {
            let project = lead_project(
                host,
                &worker.owner,
                &worker.lead_id,
                worker.lead_cwd.as_deref(),
            )
            .await;
            leads.insert(key.clone(), project);
        }
        let Some(project) = leads[&key].as_deref() else {
            continue;
        };
        if host
            .set_project(&worker.owner, &worker.id, project)
            .await
            .is_err()
        {
            failures += 1;
        }
    }
    failures
}

/// Runs the move once at startup, trying again a few times if the session store was not ready.
pub(crate) async fn move_workers_at_startup(host: &dyn Host, data_dir: &Path) {
    for attempt in 0..RETRIES {
        if move_workers_to_lead_projects(host, data_dir).await == 0 {
            return;
        }
        if attempt + 1 < RETRIES {
            tokio::time::sleep(RETRY_AFTER).await;
        }
    }
    tracing::warn!("Some team worker threads stayed under their worktree folder");
}

#[cfg(test)]
mod tests {
    use super::is_managed_checkout;

    #[test]
    fn recognises_worker_worktrees_by_shape_even_when_the_folder_is_gone() {
        let id = "8f6f641a-d852-49ef-909b-7662db8924e9";
        let cases = [
            (
                format!("/data/workspace-git/ab12/cd34/checkouts/{id}"),
                true,
            ),
            (
                format!("/data/workspace-git/ab12/cd34/checkouts/{id}/src/lib"),
                true,
            ),
            ("/Users/me/Developer/terminal-v4".to_owned(), false),
            ("/Users/me/checkouts/app".to_owned(), false),
            (format!("/data/workspace-git/ab12/checkouts/{id}"), false),
            (String::new(), false),
        ];
        let found: Vec<_> = cases
            .iter()
            .map(|(path, _)| is_managed_checkout(path))
            .collect();
        let expected: Vec<_> = cases.iter().map(|(_, expected)| *expected).collect();
        assert_eq!(found, expected);
    }
}
