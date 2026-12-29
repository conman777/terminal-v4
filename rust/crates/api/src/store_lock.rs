//! Locks for stores kept in files under the data directory: one mutex per directory for the
//! threads of this process, and an advisory file lock against other processes.
use std::{
    collections::BTreeMap,
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::Mutex,
};

pub(crate) struct DirectoryLocks(Mutex<BTreeMap<PathBuf, &'static Mutex<()>>>);

impl DirectoryLocks {
    pub(crate) const fn new() -> Self {
        Self(Mutex::new(BTreeMap::new()))
    }

    /// The lock for the stores of one data directory. A process serves one directory, so the
    /// locks are kept for its lifetime.
    pub(crate) fn for_directory(&self, directory: &Path) -> &'static Mutex<()> {
        let directory = directory
            .canonicalize()
            .unwrap_or_else(|_| directory.to_path_buf());
        let mut locks = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        locks
            .entry(directory)
            .or_insert_with(|| Box::leak(Box::default()))
    }
}

/// A locked file that is unlocked as soon as it is dropped. Closing it is not enough: a program
/// started meanwhile can briefly hold a copy of the open file, and the lock with it.
#[derive(Debug)]
pub(crate) struct LockedFile(std::fs::File);

impl LockedFile {
    pub(crate) fn wait(file: std::fs::File) -> std::io::Result<Self> {
        file.lock()?;
        Ok(Self::held(file))
    }

    pub(crate) fn try_new(file: std::fs::File) -> std::io::Result<Self> {
        file.try_lock()?;
        Ok(Self::held(file))
    }

    /// Takes over a file that the caller locks itself. Unlocking one that never got its lock does nothing.
    pub(crate) fn held(file: std::fs::File) -> Self {
        Self(file)
    }
}

impl Deref for LockedFile {
    type Target = std::fs::File;
    fn deref(&self) -> &std::fs::File {
        &self.0
    }
}

impl DerefMut for LockedFile {
    fn deref_mut(&mut self) -> &mut std::fs::File {
        &mut self.0
    }
}

impl Drop for LockedFile {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_directory_is_locked_whatever_path_names_it_and_other_directories_stay_free() {
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let locks = DirectoryLocks::new();
        let _held = locks.for_directory(first.path()).lock().unwrap();
        let busy = [
            first.path().to_path_buf(),
            first.path().canonicalize().unwrap(),
            first.path().join("."),
            second.path().to_path_buf(),
        ]
        .map(|path| locks.for_directory(&path).try_lock().is_err());
        assert_eq!(busy, [true, true, true, false]);
    }

    #[test]
    fn dropping_the_lock_frees_the_file_while_a_started_program_still_has_it_open() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let held = LockedFile::try_new(file.reopen().unwrap()).unwrap();
        // A program being started holds a copy of every open file until it runs.
        let _inherited = held.try_clone().unwrap();
        assert!(LockedFile::try_new(file.reopen().unwrap()).is_err());
        drop(held);
        assert!(LockedFile::try_new(file.reopen().unwrap()).is_ok());
    }
}
