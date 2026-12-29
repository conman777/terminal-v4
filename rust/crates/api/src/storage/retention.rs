//! Retention rules for files the server leaves behind. Every rule works on explicit folders and
//! an explicit clock, removes only its own kind of file inside the folder it is given, never
//! follows a symbolic link, and treats a missing or locked file as "leave it for next time".
use super::usage::tree_size;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const DAY: Duration = Duration::from_secs(24 * 60 * 60);
pub(super) const SCREENSHOTS_KEPT: usize = 50;
pub(super) const SCREENSHOT_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub(super) const RECORDINGS_KEPT: usize = 5;
pub(super) const RECORDING_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub(super) const QUARANTINE_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub(super) const STAGING_AGE: Duration = DAY;
pub(super) const TRANSFER_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
pub(super) const TURN_CHANGES_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub(super) const BROWSER_PROFILE_AGE: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Removed {
    pub files: u64,
    pub bytes: u64,
}

impl Removed {
    pub(super) fn add(&mut self, other: Removed) {
        self.files += other.files;
        self.bytes += other.bytes;
    }
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::symlink_metadata(path).ok()?.modified().ok()
}

fn older_than(path: &Path, age: Duration, now: SystemTime) -> bool {
    modified(path).is_some_and(|time| now.duration_since(time).is_ok_and(|elapsed| elapsed > age))
}

fn is_real_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
}

fn is_real_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file())
}

fn children(directory: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(directory)
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect())
        .unwrap_or_default()
}

fn name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

pub(super) enum Action {
    // A staged transfer may also qualify as abandoned. Cleanup removes it only once.
    Preview(std::collections::HashSet<PathBuf>),
    Remove,
}

impl Action {
    fn file(&mut self, path: &Path) -> Removed {
        if let Self::Preview(seen) = self {
            if !seen.insert(path.to_path_buf()) {
                return Removed::default();
            }
            return std::fs::symlink_metadata(path)
                .map(|meta| Removed {
                    files: 1,
                    bytes: meta.len(),
                })
                .unwrap_or_default();
        }
        let bytes = std::fs::symlink_metadata(path)
            .map(|meta| meta.len())
            .unwrap_or_default();
        match std::fs::remove_file(path) {
            Ok(()) => Removed { files: 1, bytes },
            Err(_) => Removed::default(),
        }
    }

    fn tree(&self, path: &Path) -> Removed {
        let (bytes, files) = tree_size(path);
        if let Self::Preview(_) = self {
            return Removed { bytes, files };
        }
        match std::fs::remove_dir_all(path) {
            Ok(()) => Removed { files, bytes },
            Err(_) => {
                let (left_bytes, left_files) = tree_size(path);
                Removed {
                    files: files.saturating_sub(left_files),
                    bytes: bytes.saturating_sub(left_bytes),
                }
            }
        }
    }
}

fn newest_first(mut paths: Vec<PathBuf>) -> Vec<PathBuf> {
    paths.sort_by_key(|path| std::cmp::Reverse((modified(path), name(path))));
    paths
}

/// Screenshots: each account keeps its newest ones, and older ones go after 30 days.
/// `root` is the screenshot folder that holds `owners/<account>/*.png`.
pub(super) fn prune_screenshots(root: &Path, now: SystemTime, action: &mut Action) -> Removed {
    let mut removed = Removed::default();
    for owner in children(&root.join("owners"))
        .into_iter()
        .filter(|p| is_real_dir(p))
    {
        let shots = children(&owner)
            .into_iter()
            .filter(|path| name(path).ends_with(".png") && is_real_file(path))
            .collect();
        for path in newest_first(shots).into_iter().skip(SCREENSHOTS_KEPT) {
            if older_than(&path, SCREENSHOT_AGE, now) {
                removed.add(action.file(&path));
            }
        }
    }
    removed
}

/// Recordings: each account keeps its newest few, and older ones go after 30 days. A recording
/// is a folder; it counts as old only when everything inside it is old.
/// `root` is the recording folder that holds `owners/<account>/<recording>/`.
pub(super) fn prune_recordings(root: &Path, now: SystemTime, action: &mut Action) -> Removed {
    let mut removed = Removed::default();
    for owner in children(&root.join("owners"))
        .into_iter()
        .filter(|p| is_real_dir(p))
    {
        let recordings = children(&owner)
            .into_iter()
            .filter(|path| is_real_dir(path))
            .collect();
        for path in newest_first(recordings).into_iter().skip(RECORDINGS_KEPT) {
            let settled = older_than(&path, RECORDING_AGE, now)
                && children(&path)
                    .iter()
                    .all(|file| older_than(file, RECORDING_AGE, now));
            if settled {
                removed.add(action.tree(&path));
            }
        }
    }
    removed
}

/// Unreadable Ideas files and statistics history that the server set aside are kept for
/// 30 days in case the owner wants to repair them by hand, then removed.
pub(super) fn prune_quarantined(data: &Path, now: SystemTime, action: &mut Action) -> Removed {
    let mut removed = Removed::default();
    let stale = |path: &Path| is_real_file(path) && older_than(path, QUARANTINE_AGE, now);
    for owner in children(&data.join("workspace-ideas"))
        .into_iter()
        .filter(|p| is_real_dir(p))
    {
        for file in children(&owner) {
            if name(&file).contains(".corrupt-") && stale(&file) {
                removed.add(action.file(&file));
            }
        }
    }
    let history = data.join("stats-history.corrupt.json");
    if stale(&history) {
        removed.add(action.file(&history));
    }
    removed
}

fn is_staged_leftover(file_name: &str) -> bool {
    file_name.starts_with(".tmp") || (file_name.starts_with('.') && file_name.ends_with(".tmp"))
}

/// Half-written files left beside saved data by a crash, once a day has passed.
pub(super) fn prune_staged_files(data: &Path, now: SystemTime, action: &mut Action) -> Removed {
    const FOLDERS: [&str; 8] = [
        "users",
        "structured-sessions",
        "structured-turn-changes",
        "workspace-tasks",
        "workspace-ideas",
        "orchestra-runs",
        "file-transfers",
        "thread-lineage",
    ];
    let mut removed = Removed::default();
    for folder in FOLDERS {
        let mut pending = vec![(data.join(folder), 0usize)];
        while let Some((directory, depth)) = pending.pop() {
            for path in children(&directory) {
                if is_real_dir(&path) {
                    if depth < 3 {
                        pending.push((path, depth + 1));
                    }
                } else if is_real_file(&path)
                    && is_staged_leftover(&name(&path))
                    && older_than(&path, STAGING_AGE, now)
                {
                    removed.add(action.file(&path));
                }
            }
        }
    }
    removed
}

/// Uploads and downloads nobody finished in a week: the partial file and its record.
pub(super) fn prune_abandoned_transfers(
    data: &Path,
    now: SystemTime,
    action: &mut Action,
) -> Removed {
    let mut removed = Removed::default();
    for owner in children(&data.join("file-transfers"))
        .into_iter()
        .filter(|p| is_real_dir(p))
    {
        for file in children(&owner) {
            if is_real_file(&file) && older_than(&file, TRANSFER_AGE, now) {
                removed.add(action.file(&file));
            }
        }
    }
    removed
}

/// Turn-change records of conversations that no longer exist. An account is skipped when its
/// conversation folder cannot be listed, so a missing or moved folder never looks like
/// "everything was deleted".
pub(super) fn prune_orphaned_turn_changes(
    data: &Path,
    now: SystemTime,
    action: &mut Action,
) -> Removed {
    let mut removed = Removed::default();
    for owner in children(&data.join("structured-turn-changes"))
        .into_iter()
        .filter(|p| is_real_dir(p))
    {
        let sessions = data.join("structured-sessions").join(name(&owner));
        if std::fs::read_dir(&sessions).is_err() {
            continue;
        }
        for file in children(&owner) {
            let file_name = name(&file);
            let Some(session) = file_name.strip_suffix(".json") else {
                continue;
            };
            if is_real_file(&file)
                && older_than(&file, TURN_CHANGES_AGE, now)
                && std::fs::symlink_metadata(sessions.join(format!("{session}.json")))
                    .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            {
                removed.add(action.file(&file));
            }
        }
    }
    removed
}

/// Disposable browser profiles an earlier run could not delete. Run once at startup, before any
/// browser session of this process exists.
pub(crate) fn prune_leftover_browser_profiles(data: &Path, now: SystemTime) -> Removed {
    let mut removed = Removed::default();
    for owner in children(&data.join("v4-browser"))
        .into_iter()
        .filter(|p| is_real_dir(p))
    {
        for workspace in children(&owner.join("profiles"))
            .into_iter()
            .filter(|p| is_real_dir(p))
        {
            for profile in children(&workspace) {
                if name(&profile).starts_with("isolated-")
                    && is_real_dir(&profile)
                    && older_than(&profile, BROWSER_PROFILE_AGE, now)
                {
                    removed.add(Action::Remove.tree(&profile));
                }
            }
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    const NOW_OFFSET: u64 = 400 * 24 * 60 * 60;

    fn now() -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(NOW_OFFSET)
    }

    fn aged(path: &Path, age: Duration) {
        File::open(path).unwrap().set_modified(now() - age).unwrap();
    }

    fn file(path: &Path, bytes: usize, age: Duration) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, vec![b'x'; bytes]).unwrap();
        aged(path, age);
    }

    fn days(count: u64) -> Duration {
        Duration::from_secs(count * 24 * 60 * 60)
    }

    fn exists(path: &Path) -> bool {
        std::fs::symlink_metadata(path).is_ok()
    }

    #[test]
    fn screenshots_keep_the_newest_and_anything_recent() {
        let root = tempfile::tempdir().unwrap();
        let owner = root.path().join("owners/a");
        for index in 0..SCREENSHOTS_KEPT + 2 {
            file(
                &owner.join(format!("old-{index:03}.png")),
                10,
                days(100 + index as u64),
            );
        }
        file(&owner.join("recent.png"), 10, days(1));
        file(&owner.join("notes.txt"), 10, days(100));
        file(&root.path().join("owners/b/only.png"), 10, days(200));

        let removed = prune_screenshots(root.path(), now(), &mut Action::Remove);

        assert_eq!(
            (
                removed,
                exists(&owner.join("recent.png")),
                exists(&owner.join("old-000.png")),
                exists(&owner.join(format!("old-{:03}.png", SCREENSHOTS_KEPT + 1))),
                exists(&owner.join("notes.txt")),
                exists(&root.path().join("owners/b/only.png")),
            ),
            (
                Removed {
                    files: 3,
                    bytes: 30
                },
                true,
                true,
                false,
                true,
                true
            )
        );
    }

    #[test]
    fn screenshots_younger_than_the_limit_stay_even_beyond_the_kept_count() {
        let root = tempfile::tempdir().unwrap();
        let owner = root.path().join("owners/a");
        for index in 0..SCREENSHOTS_KEPT + 10 {
            file(&owner.join(format!("shot-{index:03}.png")), 1, days(2));
        }

        assert_eq!(
            prune_screenshots(root.path(), now(), &mut Action::Remove),
            Removed::default()
        );
    }

    #[test]
    fn recordings_remove_whole_old_folders_but_not_ones_with_recent_files() {
        let root = tempfile::tempdir().unwrap();
        let owner = root.path().join("owners/a");
        for index in 0..RECORDINGS_KEPT {
            file(
                &owner.join(format!("keep-{index}/clip.webm")),
                100,
                days(40 + index as u64),
            );
        }
        file(&owner.join("stale/clip.webm"), 100, days(90));
        file(&owner.join("stale/frame.png"), 50, days(90));
        aged(&owner.join("stale"), days(90));
        file(&owner.join("growing/clip.webm"), 100, days(1));
        aged(&owner.join("growing"), days(95));

        let removed = prune_recordings(root.path(), now(), &mut Action::Remove);

        assert_eq!(
            (
                removed,
                exists(&owner.join("stale")),
                exists(&owner.join("growing")),
                exists(&owner.join("keep-0"))
            ),
            (
                Removed {
                    files: 2,
                    bytes: 150
                },
                false,
                true,
                true
            )
        );
    }

    #[test]
    fn quarantined_files_go_after_thirty_days_and_nothing_else_does() {
        let data = tempfile::tempdir().unwrap();
        let ideas = data.path().join("workspace-ideas/owner");
        file(&ideas.join("project.json.corrupt-1"), 10, days(31));
        file(&ideas.join("project.json.corrupt-2"), 10, days(5));
        file(&ideas.join("project.json"), 10, days(90));
        file(
            &data.path().join("stats-history.corrupt.json"),
            20,
            days(45),
        );
        file(&data.path().join("stats-history.json"), 20, days(45));
        file(
            &data.path().join("elsewhere/project.json.corrupt-1"),
            10,
            days(90),
        );

        let removed = prune_quarantined(data.path(), now(), &mut Action::Remove);

        assert_eq!(
            (
                removed,
                exists(&ideas.join("project.json.corrupt-1")),
                exists(&ideas.join("project.json.corrupt-2")),
                exists(&ideas.join("project.json")),
                exists(&data.path().join("stats-history.json")),
                exists(&data.path().join("elsewhere/project.json.corrupt-1")),
            ),
            (
                Removed {
                    files: 2,
                    bytes: 30
                },
                false,
                true,
                true,
                true,
                true
            )
        );
    }

    #[test]
    fn staged_leftovers_go_after_a_day_only_inside_saved_data_folders() {
        let data = tempfile::tempdir().unwrap();
        file(&data.path().join("users/a/sessions/.tmpAbC123"), 5, days(2));
        file(
            &data.path().join("users/a/sessions/.pty-1.0f.tmp"),
            5,
            days(2),
        );
        file(
            &data.path().join("users/a/sessions/.tmpFresh"),
            5,
            Duration::from_secs(60),
        );
        file(
            &data.path().join("users/a/sessions/pty-1.json"),
            5,
            days(90),
        );
        file(&data.path().join("workspace-tasks/.tmpXyz"), 5, days(3));
        file(&data.path().join("somewhere-else/.tmpXyz"), 5, days(3));

        let removed = prune_staged_files(data.path(), now(), &mut Action::Remove);

        assert_eq!(
            (
                removed,
                exists(&data.path().join("users/a/sessions/.tmpFresh")),
                exists(&data.path().join("users/a/sessions/pty-1.json")),
                exists(&data.path().join("somewhere-else/.tmpXyz")),
            ),
            (
                Removed {
                    files: 3,
                    bytes: 15
                },
                true,
                true,
                true
            )
        );
    }

    #[test]
    fn abandoned_transfers_go_after_a_week() {
        let data = tempfile::tempdir().unwrap();
        let owner = data.path().join("file-transfers/a");
        file(&owner.join("old.json"), 10, days(8));
        file(&owner.join("old.part"), 1000, days(8));
        file(&owner.join("active.part"), 1000, days(1));

        let removed = prune_abandoned_transfers(data.path(), now(), &mut Action::Remove);

        assert_eq!(
            (removed, exists(&owner.join("active.part"))),
            (
                Removed {
                    files: 2,
                    bytes: 1010
                },
                true
            )
        );
    }

    #[test]
    fn turn_changes_of_deleted_conversations_go_but_live_and_recent_ones_stay() {
        let data = tempfile::tempdir().unwrap();
        file(
            &data.path().join("structured-sessions/h/ss-live.json"),
            1,
            days(1),
        );
        let changes = data.path().join("structured-turn-changes/h");
        file(&changes.join("ss-live.json"), 10, days(90));
        file(&changes.join("ss-gone.json"), 10, days(90));
        file(&changes.join("ss-just-deleted.json"), 10, days(2));
        file(
            &data
                .path()
                .join("structured-turn-changes/unlisted/ss-gone.json"),
            10,
            days(90),
        );

        let removed = prune_orphaned_turn_changes(data.path(), now(), &mut Action::Remove);

        assert_eq!(
            (
                removed,
                exists(&changes.join("ss-live.json")),
                exists(&changes.join("ss-just-deleted.json")),
                exists(
                    &data
                        .path()
                        .join("structured-turn-changes/unlisted/ss-gone.json")
                ),
            ),
            (
                Removed {
                    files: 1,
                    bytes: 10
                },
                true,
                true,
                true
            )
        );
    }

    #[test]
    fn leftover_browser_profiles_go_but_fresh_or_unrelated_folders_stay() {
        let data = tempfile::tempdir().unwrap();
        let profiles = data.path().join("v4-browser/owner/profiles/workspace");
        file(&profiles.join("isolated-old/Default/Cookies"), 100, days(3));
        aged(&profiles.join("isolated-old"), days(3));
        file(
            &profiles.join("isolated-fresh/Default/Cookies"),
            100,
            Duration::from_secs(30),
        );
        file(&profiles.join("keep-me/data"), 100, days(30));
        aged(&profiles.join("keep-me"), days(30));
        file(
            &data.path().join("v4-browser/owner/settings.lock"),
            0,
            days(30),
        );

        let removed = prune_leftover_browser_profiles(data.path(), now());

        assert_eq!(
            (
                removed.bytes,
                exists(&profiles.join("isolated-old")),
                exists(&profiles.join("isolated-fresh")),
                exists(&profiles.join("keep-me")),
                exists(&data.path().join("v4-browser/owner/settings.lock")),
            ),
            (100, false, true, true, true)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_is_never_followed_out_of_the_folder() {
        let data = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        file(&outside.path().join("precious.png"), 10, days(500));
        file(&outside.path().join("owners/a/precious.png"), 10, days(500));
        std::fs::create_dir_all(data.path().join("owners")).unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("owners/a"),
            data.path().join("owners/a"),
        )
        .unwrap();

        let removed = prune_screenshots(data.path(), now(), &mut Action::Remove);

        assert_eq!(
            (
                removed,
                exists(&outside.path().join("owners/a/precious.png"))
            ),
            (Removed::default(), true)
        );
    }

    #[test]
    fn missing_folders_and_unremovable_files_are_skipped_without_error() {
        let nowhere = tempfile::tempdir().unwrap().path().join("gone");
        assert_eq!(
            [
                prune_screenshots(&nowhere, now(), &mut Action::Remove),
                prune_recordings(&nowhere, now(), &mut Action::Remove),
                prune_quarantined(&nowhere, now(), &mut Action::Remove),
                prune_staged_files(&nowhere, now(), &mut Action::Remove),
                prune_abandoned_transfers(&nowhere, now(), &mut Action::Remove),
                prune_orphaned_turn_changes(&nowhere, now(), &mut Action::Remove),
                prune_leftover_browser_profiles(&nowhere, now()),
            ],
            [Removed::default(); 7]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_written_keeps_its_files() {
        use std::os::unix::fs::PermissionsExt;
        let data = tempfile::tempdir().unwrap();
        let owner = data.path().join("file-transfers/a");
        file(&owner.join("old.part"), 10, days(30));
        std::fs::set_permissions(&owner, std::fs::Permissions::from_mode(0o500)).unwrap();

        let removed = prune_abandoned_transfers(data.path(), now(), &mut Action::Remove);

        std::fs::set_permissions(&owner, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            (removed, exists(&owner.join("old.part"))),
            (Removed::default(), true)
        );
    }
}
