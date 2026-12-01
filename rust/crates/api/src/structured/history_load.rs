//! Pieces of loading one owner's saved conversations that must never let a single bad file
//! decide the fate of the rest: choosing which files to load, setting aside files that cannot
//! be read, and counting both for the thread list.

use super::*;
use std::time::SystemTime;

/// Most conversation files loaded per owner. Older files stay on disk, untouched and unloaded.
pub(super) const MAX_LOADED_SESSION_FILES: usize = 2000;
/// Most directory entries looked at, so a flooded folder cannot stall a load.
pub(super) const MAX_SCANNED_ENTRIES: usize = 100_000;

/// What the thread list may tell the owner about conversations that were not loaded.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryNotice {
    /// Files that could not be read and were moved to a `quarantine/` folder.
    pub quarantined: usize,
    /// Older files beyond the load limit, or files shadowed by one that was not loaded.
    pub archived: usize,
    /// Files that could not be loaded and were left where they are.
    pub unreadable: usize,
}

impl HistoryNotice {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// Why one file could not be turned into a conversation.
#[derive(Debug)]
pub(super) enum LoadError {
    /// Reading the disk failed; the whole load is retried on the next request.
    Fatal(String),
    /// The file's content is not a valid conversation; it is set aside.
    Invalid(String),
    /// The file cannot be loaded now (a newer version wrote it, or it cannot be brought up to
    /// date) but is not known to be corrupt; it is left where it is so nothing is lost.
    Left(String),
}

impl From<String> for LoadError {
    fn from(message: String) -> Self {
        Self::Invalid(message)
    }
}

impl From<&str> for LoadError {
    fn from(message: &str) -> Self {
        Self::Invalid(message.into())
    }
}

pub(super) struct Candidate {
    pub path: PathBuf,
    pub is_legacy: bool,
    modified: SystemTime,
}

impl Candidate {
    pub fn new(path: PathBuf, is_legacy: bool) -> Self {
        let modified = fs::symlink_metadata(&path)
            .and_then(|metadata| metadata.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        Self {
            path,
            is_legacy,
            modified,
        }
    }
}

/// One file read successfully. `cursor` is set when the file on disk is already exactly what
/// recovery produced, so it is not rewritten; otherwise the loader rewrites it.
pub(super) struct LoadedFile {
    pub snapshot: StructuredSessionSnapshot,
    pub incarnation: Option<SessionIncarnation>,
    pub cursor: Option<storage::Cursor>,
}

pub(super) enum FileRead {
    Loaded(Box<LoadedFile>),
    /// A legacy copy of a conversation that already loaded from the current folder.
    Duplicate,
}

/// Work left for after every file has been read.
pub(super) struct Pending {
    pub path: PathBuf,
    pub is_legacy: bool,
    pub id: Option<String>,
    pub cursor: Option<storage::Cursor>,
}

/// Keeps the `limit` most recently modified files and says how many older ones were left out.
/// Files in the current folder come before legacy ones so duplicates resolve the same way.
pub(super) fn newest_first(mut files: Vec<Candidate>, limit: usize) -> (Vec<Candidate>, usize) {
    files.sort_by(|left, right| {
        right
            .modified
            .cmp(&left.modified)
            .then_with(|| left.path.cmp(&right.path))
    });
    let archived = files.len().saturating_sub(limit);
    files.truncate(limit);
    files.sort_by_key(|candidate| candidate.is_legacy);
    (files, archived)
}

/// Reads a regular file without following a symlink, failing if it changes while being read.
pub(super) fn read_regular_file(path: &Path) -> Result<(Vec<u8>, fs::Metadata), LoadError> {
    let io = |error: std::io::Error| LoadError::Fatal(error.to_string());
    use std::io::Read;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(io)?;
    let before = file.metadata().map_err(io)?;
    if !before.is_file() || before.len() > MAX_STRUCTURED_FILE_BYTES as u64 {
        return Err(LoadError::Invalid(
            "Invalid structured history file or size".into(),
        ));
    }
    let mut bytes = Vec::with_capacity(before.len() as usize);
    (&file)
        .take(MAX_STRUCTURED_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io)?;
    let after = file.metadata().map_err(io)?;
    if before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
        || bytes.len() as u64 != after.len()
    {
        return Err(LoadError::Fatal(
            "Structured history changed while it was being read".into(),
        ));
    }
    Ok((bytes, after))
}

/// Moves a file that cannot be loaded into a sibling `quarantine/` folder, keeping its name and
/// adding the time. Nothing is deleted, and a symlink is moved as itself, never followed.
pub(super) fn quarantine(path: &Path) -> Result<PathBuf, String> {
    let folder = path
        .parent()
        .ok_or("Structured history file has no folder")?
        .join("quarantine");
    match fs::symlink_metadata(&folder) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
        Ok(_) => return Err("Quarantine folder is not a plain directory".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(&folder).map_err(|error| error.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&folder, fs::Permissions::from_mode(0o700))
                    .map_err(|error| error.to_string())?;
            }
        }
        Err(error) => return Err(error.to_string()),
    }
    let name = path
        .file_name()
        .ok_or("Structured history file has no name")?
        .to_string_lossy()
        .into_owned();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis());
    for attempt in 0..100 {
        let suffix = if attempt == 0 {
            String::new()
        } else {
            format!("-{attempt}")
        };
        let target = folder.join(format!("{name}.{stamp}{suffix}"));
        if fs::symlink_metadata(&target).is_err() {
            fs::rename(path, &target).map_err(|error| error.to_string())?;
            return Ok(target);
        }
    }
    Err("Quarantine folder already holds this file".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(name: &str, is_legacy: bool, seconds: u64) -> Candidate {
        Candidate {
            path: PathBuf::from(name),
            is_legacy,
            modified: SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(seconds),
        }
    }

    #[test]
    fn newest_first_keeps_the_newest_files_and_counts_the_rest() {
        let files = vec![
            candidate("old.json", false, 1),
            candidate("legacy.json", true, 9),
            candidate("mid.json", false, 5),
            candidate("new.json", false, 8),
        ];
        let (kept, archived) = newest_first(files, 3);
        let names: Vec<_> = kept
            .iter()
            .map(|candidate| candidate.path.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            (names, archived),
            (
                vec![
                    "new.json".to_owned(),
                    "mid.json".into(),
                    "legacy.json".into()
                ],
                1
            )
        );
    }

    #[test]
    fn quarantine_moves_the_file_without_deleting_it() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ss-bad.json");
        fs::write(&path, b"not json").unwrap();
        let target = quarantine(&path).unwrap();
        assert_eq!(
            (
                path.exists(),
                fs::read(&target).unwrap(),
                target.parent().unwrap().file_name().unwrap().to_owned(),
                target
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("ss-bad.json.")
            ),
            (false, b"not json".to_vec(), "quarantine".into(), true)
        );
    }

    #[cfg(unix)]
    #[test]
    fn quarantine_refuses_a_symlinked_folder_and_moves_symlinks_as_themselves() {
        let directory = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let path = directory.path().join("ss-bad.json");
        fs::write(&path, b"x").unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), directory.path().join("quarantine")).unwrap();
        assert!(quarantine(&path).is_err());
        fs::remove_file(directory.path().join("quarantine")).unwrap();

        let secret = elsewhere.path().join("secret.txt");
        fs::write(&secret, b"secret").unwrap();
        let link = directory.path().join("ss-link.json");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        let target = quarantine(&link).unwrap();
        assert_eq!(
            (
                fs::symlink_metadata(&target)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                fs::read(&secret).unwrap(),
                link.exists()
            ),
            (true, b"secret".to_vec(), false)
        );
    }
}
