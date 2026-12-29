//! How much disk space each kind of saved data uses.
use super::Roots;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::Path;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DiskSpace {
    total_bytes: u64,
    available_bytes: u64,
}

pub(super) fn disk_space(data: &Path) -> Option<DiskSpace> {
    let path = data.canonicalize().ok()?;
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let disk = disks
        .iter()
        .filter(|disk| path.starts_with(disk.mount_point()) && disk.total_space() > 0)
        .max_by_key(|disk| disk.mount_point().components().count())?;
    Some(DiskSpace {
        total_bytes: disk.total_space(),
        available_bytes: disk.available_space(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct TeamWorktree {
    project: String,
    task: usize,
    title: String,
    bytes: u64,
}

// The only paths measured come from walking the managed checkout root. Saved runs supply
// display labels for the signed-in owner, never a path to scan.
fn team_sizes(
    data: &Path,
    owner: &str,
    mut sizes: std::collections::HashMap<Uuid, u64>,
) -> Vec<TeamWorktree> {
    let mut result = Vec::new();
    if sizes.is_empty() {
        return result;
    }
    for run in crate::orchestra::load_owner_runs(data, owner) {
        for (index, task) in run.tasks.iter().enumerate() {
            let Some(bytes) = task
                .worktree
                .as_ref()
                .and_then(|tree| sizes.remove(&tree.id))
            else {
                continue;
            };
            let project = Path::new(&run.lead_cwd)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("Project");
            result.push(TeamWorktree {
                project: project.into(),
                task: index + 1,
                title: task.task.title.clone(),
                bytes,
            });
        }
    }
    result.sort_by_key(|tree| std::cmp::Reverse(tree.bytes));
    result.truncate(10);
    result
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Category {
    pub id: &'static str,
    pub label: &'static str,
    pub bytes: u64,
    pub files: u64,
    /// "Clean up now" trims this category by its retention rule.
    pub cleanable: bool,
}

struct Kind {
    id: &'static str,
    label: &'static str,
    cleanable: bool,
}

pub(super) const KIND_COUNT: usize = 14;

const KINDS: [Kind; KIND_COUNT] = [
    Kind {
        id: "conversations",
        label: "Conversations",
        cleanable: false,
    },
    Kind {
        id: "images",
        label: "Conversation images",
        cleanable: false,
    },
    Kind {
        id: "turn-changes",
        label: "Turn changes",
        cleanable: true,
    },
    Kind {
        id: "terminals",
        label: "Terminal history",
        cleanable: false,
    },
    Kind {
        id: "tasks",
        label: "Tasks and schedules",
        cleanable: true,
    },
    Kind {
        id: "worktrees",
        label: "Git worktrees and checkpoints",
        cleanable: true,
    },
    Kind {
        id: "teams",
        label: "Team runs",
        cleanable: false,
    },
    Kind {
        id: "browser",
        label: "Browser data",
        cleanable: false,
    },
    Kind {
        id: "transfers",
        label: "File transfers",
        cleanable: true,
    },
    Kind {
        id: "screenshots",
        label: "Screenshots",
        cleanable: true,
    },
    Kind {
        id: "recordings",
        label: "Recordings",
        cleanable: true,
    },
    Kind {
        id: "ideas",
        label: "Ideas",
        cleanable: true,
    },
    Kind {
        id: "database",
        label: "Accounts and settings",
        cleanable: false,
    },
    Kind {
        id: "other",
        label: "Everything else",
        cleanable: false,
    },
];

/// Which category a top-level entry of the data folder belongs to.
fn kind_of(name: &str) -> &'static str {
    match name {
        "structured-sessions"
        | "native-history"
        | "thread-lineage"
        | "thread-order"
        | "composer-drafts"
        | "followup-queues"
        | "structured-native-requests"
        | "structured-ownership"
        | "structured-agent-processes"
        | "structured-session-leases"
        | "structured-owner-live"
        | "recall-index" => "conversations",
        "v4-agent-artifacts" | "v4-user-image-staging" => "images",
        "structured-turn-changes" => "turn-changes",
        "users" => "terminals",
        "workspace-tasks" | "delegation-outbox" | "background-processes" => "tasks",
        "workspace-git" => "worktrees",
        "orchestra-runs" => "teams",
        "v4-browser" | "native-helpers" => "browser",
        "file-transfers" => "transfers",
        "session-recordings" => "recordings",
        "workspace-ideas" => "ideas",
        name if name.starts_with("terminal.db")
            || name.starts_with("stats-history")
            || name.starts_with("provider-connections")
            || name.starts_with("vault-")
            || name.starts_with("auth-")
            || name == "web-push"
            || name == "agent-mcp" =>
        {
            "database"
        }
        _ => "other",
    }
}

/// Bytes and file count under `path`. Symbolic links count as themselves and are never followed.
pub(crate) fn tree_size(path: &Path) -> (u64, u64) {
    measure_tree(path, |_| None)
}

fn measure_tree(path: &Path, mut checkout: impl FnMut(&Path) -> Option<(u64, u64)>) -> (u64, u64) {
    let mut total = (0, 0);
    let mut pending = vec![path.to_path_buf()];
    while let Some(next) = pending.pop() {
        let Ok(meta) = std::fs::symlink_metadata(&next) else {
            continue;
        };
        if meta.is_dir() {
            if let Some((bytes, files)) = checkout(&next) {
                total.0 += bytes;
                total.1 += files;
            } else if let Ok(entries) = std::fs::read_dir(&next) {
                pending.extend(entries.flatten().map(|entry| entry.path()));
            }
        } else {
            total.0 += meta.len();
            total.1 += 1;
        }
    }
    total
}

pub(super) fn measure(roots: &Roots, owner: &str) -> (Vec<Category>, Vec<TeamWorktree>) {
    let mut checkouts = std::collections::HashMap::new();
    let mut sizes: std::collections::HashMap<&'static str, (u64, u64)> = Default::default();
    let mut add = |kind: &'static str, (bytes, files): (u64, u64)| {
        let entry = sizes.entry(kind).or_default();
        entry.0 += bytes;
        entry.1 += files;
    };
    if let Ok(entries) = std::fs::read_dir(&roots.data) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let size = if name == "workspace-git" {
                let owner_root = path.join(&hex::encode(Sha256::digest(owner.as_bytes()))[..32]);
                measure_tree(&path, |dir| {
                    let parent = dir.parent()?;
                    if parent.file_name()? != "checkouts"
                        || parent.parent()?.parent()? != owner_root
                    {
                        return None;
                    }
                    let id = Uuid::parse_str(dir.file_name()?.to_str()?).ok()?;
                    let size = tree_size(dir);
                    checkouts.insert(id, size.0);
                    Some(size)
                })
            } else {
                tree_size(&path)
            };
            add(kind_of(&name), size);
        }
    }
    add("screenshots", tree_size(&roots.screenshots));
    add("recordings", tree_size(&roots.recordings));
    let categories = KINDS
        .iter()
        .map(|kind| {
            let (bytes, files) = sizes.get(kind.id).copied().unwrap_or_default();
            Category {
                id: kind.id,
                label: kind.label,
                bytes,
                files,
                cleanable: kind.cleanable,
            }
        })
        .collect();
    (categories, team_sizes(&roots.data, owner, checkouts))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, bytes: usize) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, vec![b'x'; bytes]).unwrap();
    }

    fn sizes(categories: &[Category]) -> Vec<(&'static str, u64, u64)> {
        categories
            .iter()
            .filter(|category| category.files > 0)
            .map(|category| (category.id, category.bytes, category.files))
            .collect()
    }

    #[test]
    fn sorts_every_folder_into_its_category_and_counts_the_outside_folders() {
        let data = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        write(&data.path().join("structured-sessions/a/ss-1.json"), 100);
        write(&data.path().join("structured-sessions/a/ss-2.json"), 50);
        write(&data.path().join("workspace-tasks/a.json"), 30);
        write(&data.path().join("terminal.db"), 20);
        write(&data.path().join("mystery/file"), 7);
        write(&outside.path().join("shots/owners/a/one.png"), 400);
        write(&outside.path().join("clips/owners/a/rec/clip.webm"), 900);
        let roots = Roots {
            data: data.path().to_path_buf(),
            screenshots: outside.path().join("shots"),
            recordings: outside.path().join("clips"),
        };

        assert_eq!(
            sizes(&measure(&roots, "owner").0),
            vec![
                ("conversations", 150, 2),
                ("tasks", 30, 1),
                ("screenshots", 400, 1),
                ("recordings", 900, 1),
                ("database", 20, 1),
                ("other", 7, 1),
            ]
        );
    }

    #[test]
    fn missing_folders_measure_as_empty_and_every_category_is_listed() {
        let nowhere = tempfile::tempdir().unwrap().path().join("gone");
        let roots = Roots {
            data: nowhere.join("data"),
            screenshots: nowhere.join("shots"),
            recordings: nowhere.join("clips"),
        };

        let categories = measure(&roots, "owner").0;

        assert_eq!(
            (
                categories.len(),
                categories.iter().map(|c| c.bytes).sum::<u64>()
            ),
            (KINDS.len(), 0)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_counts_as_itself_and_is_not_followed() {
        let data = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        write(&outside.path().join("big"), 10_000);
        std::os::unix::fs::symlink(outside.path(), data.path().join("link")).unwrap();

        let (bytes, files) = tree_size(data.path());

        assert_eq!(files, 1);
        assert!(bytes < 10_000);
    }
}
