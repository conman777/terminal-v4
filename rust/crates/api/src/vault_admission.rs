use crate::store_lock::LockedFile;
use sha2::{Digest, Sha256};
use std::{
    fs::OpenOptions,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    time::Duration,
};

pub(crate) const BUSY: &str = "Credential storage is busy; retry shortly";

pub(crate) fn database_error(error: rusqlite::Error) -> String {
    match &error {
        rusqlite::Error::SqliteFailure(failure, _)
            if matches!(
                failure.code,
                rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
            ) =>
        {
            BUSY.into()
        }
        _ => error.to_string(),
    }
}

pub(crate) fn api_database_error(error: rusqlite::Error, fallback: &str) -> crate::ApiError {
    let error = database_error(error);
    if error == BUSY {
        api_error(error)
    } else {
        crate::ApiError::internal(fallback)
    }
}

pub(crate) fn api_error(error: String) -> crate::ApiError {
    if error == BUSY {
        crate::ApiError {
            status: axum::http::StatusCode::CONFLICT,
            message: error,
        }
    } else {
        crate::ApiError::internal(error)
    }
}

pub(crate) struct Lease(LockedFile);

fn refused(refusal: crate::lock_identity::Refusal, owner_hash: &str) -> String {
    use crate::lock_identity::Refusal;
    match refusal {
        Refusal::Database(error) => database_error(error),
        Refusal::Io(_) => "Credential admission is unavailable".into(),
        Refusal::Identity(reason) => {
            tracing::error!(owner = owner_hash, "Credential admission refused: {reason}");
            format!(
                "Credential admission is unavailable: this data folder's lock identity does not match its database. With the server stopped, run `{}`",
                crate::lock_identity::REBIND_COMMAND
            )
        }
    }
}

pub(crate) fn shared(data: &Path, owner: &str) -> Result<Lease, String> {
    acquire(data, owner, libc::LOCK_SH)
}

pub(crate) fn exclusive(data: &Path, owner: &str) -> Result<Lease, String> {
    acquire(data, owner, libc::LOCK_EX)
}

fn acquire(data: &Path, owner: &str, mode: libc::c_int) -> Result<Lease, String> {
    let unavailable = || "Credential admission is unavailable".to_string();
    let root = std::fs::symlink_metadata(data).map_err(|_| unavailable())?;
    if !root.is_dir()
        || root.file_type().is_symlink()
        || root.uid() != unsafe { libc::geteuid() }
        || root.mode() & 0o022 != 0
    {
        return Err(unavailable());
    }
    let canonical = data.canonicalize().map_err(|_| unavailable())?;
    let data = canonical.as_path();
    let owner_hash = hex::encode(Sha256::digest(owner.as_bytes()));
    let path = data.join(format!("vault-admission-{owner_hash}.lock"));
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&path)
        .map_err(|_| unavailable())?;
    if unsafe { libc::flock(std::os::fd::AsRawFd::as_raw_fd(&file), mode | libc::LOCK_NB) } != 0 {
        let error = std::io::Error::last_os_error();
        return Err(if error.kind() == std::io::ErrorKind::WouldBlock {
            BUSY.into()
        } else {
            unavailable()
        });
    }
    let lease = Lease(LockedFile::held(file));
    let opened = lease.0.metadata().map_err(|_| unavailable())?;
    let current = std::fs::symlink_metadata(&path).map_err(|_| unavailable())?;
    if !opened.is_file()
        || current.file_type().is_symlink()
        || opened.nlink() != 1
        || opened.uid() != unsafe { libc::geteuid() }
        || opened.mode() & 0o077 != 0
        || (opened.dev(), opened.ino()) != (current.dev(), current.ino())
    {
        return Err(unavailable());
    }
    let database_path = data.join("terminal.db");
    let before = std::fs::symlink_metadata(&database_path).map_err(|_| unavailable())?;
    if !before.is_file() || before.file_type().is_symlink() {
        return Err(unavailable());
    }
    let mut db = rusqlite::Connection::open_with_flags(
        &database_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(database_error)?;
    db.busy_timeout(Duration::from_millis(200))
        .map_err(database_error)?;
    let identity = (opened.dev(), opened.ino());
    match crate::lock_identity::check(
        &db,
        crate::lock_identity::VAULT,
        &owner_hash,
        &lease.0,
        identity,
    )
    .map_err(|refusal| refused(refusal, &owner_hash))?
    {
        crate::lock_identity::Check::Admitted => {}
        crate::lock_identity::Check::NeedsBind => {
            let transaction = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(database_error)?;
            crate::lock_identity::bind(
                &transaction,
                crate::lock_identity::VAULT,
                &owner_hash,
                &lease.0,
                identity,
            )
            .map_err(|refusal| refused(refusal, &owner_hash))?;
            transaction.commit().map_err(database_error)?;
        }
    }
    let after = std::fs::symlink_metadata(&database_path).map_err(|_| unavailable())?;
    let current = std::fs::symlink_metadata(&path).map_err(|_| unavailable())?;
    let root_after = std::fs::symlink_metadata(data).map_err(|_| unavailable())?;
    if (before.dev(), before.ino()) != (after.dev(), after.ino())
        || (opened.dev(), opened.ino()) != (current.dev(), current.ino())
        || (root.dev(), root.ino()) != (root_after.dev(), root_after.ino())
    {
        return Err(unavailable());
    }
    Ok(lease)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database(path: &Path) {
        let db = rusqlite::Connection::open(path.join("terminal.db")).unwrap();
        db.execute_batch("CREATE TABLE vault_owner_fences(owner_hash TEXT PRIMARY KEY, device TEXT NOT NULL, inode TEXT NOT NULL)").unwrap();
    }

    #[test]
    fn same_owner_mutation_is_busy_until_shared_request_ends() {
        let root = tempfile::tempdir().unwrap();
        database(root.path());
        let request = shared(root.path(), "alice").unwrap();
        assert!(matches!(exclusive(root.path(), "alice"), Err(error) if error == BUSY));
        assert!(exclusive(root.path(), "bob").is_ok());
        drop(request);
        assert!(exclusive(root.path(), "alice").is_ok());
    }

    #[test]
    fn a_finished_request_frees_the_owner_while_a_started_program_still_has_the_lock_open() {
        let root = tempfile::tempdir().unwrap();
        database(root.path());
        let request = shared(root.path(), "alice").unwrap();
        let _inherited = request.0.try_clone().unwrap();
        drop(request);
        assert!(exclusive(root.path(), "alice").is_ok());
    }

    #[test]
    fn unrelated_database_writer_does_not_block_established_owner_and_new_owner_is_busy() {
        let root = tempfile::tempdir().unwrap();
        database(root.path());
        drop(exclusive(root.path(), "alice").unwrap());
        let db = rusqlite::Connection::open(root.path().join("terminal.db")).unwrap();
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert!(exclusive(root.path(), "alice").is_ok());
        assert!(matches!(exclusive(root.path(), "bob"), Err(error) if error == BUSY));
        db.execute_batch("ROLLBACK").unwrap();
        assert!(exclusive(root.path(), "bob").is_ok());
    }

    #[test]
    fn replaced_lock_file_never_creates_a_second_admission_domain() {
        let root = tempfile::tempdir().unwrap();
        database(root.path());
        let request = shared(root.path(), "alice").unwrap();
        let path = root.path().join(format!(
            "vault-admission-{}.lock",
            hex::encode(Sha256::digest(b"alice"))
        ));
        std::fs::remove_file(path).unwrap();
        assert!(exclusive(root.path(), "alice").is_err());
        drop(request);
        assert!(exclusive(root.path(), "alice").is_err());
    }

    fn lock_path(root: &Path, owner: &str) -> std::path::PathBuf {
        root.join(format!(
            "vault-admission-{}.lock",
            hex::encode(Sha256::digest(owner.as_bytes()))
        ))
    }

    fn copy_folder(from: &Path, to: &Path) {
        assert!(std::process::Command::new("cp")
            .arg("-Rp")
            .arg(format!("{}/.", from.display()))
            .arg(to)
            .status()
            .unwrap()
            .success());
    }

    /// What an earlier build left behind: an inode-only row for a lock file with no identity in it.
    fn earlier_build_row(root: &Path, owner: &str) {
        let path = lock_path(root, owner);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(&path)
            .unwrap();
        let metadata = file.metadata().unwrap();
        rusqlite::Connection::open(root.join("terminal.db"))
            .unwrap()
            .execute(
                "INSERT INTO vault_owner_fences(owner_hash, device, inode) VALUES (?1, ?2, ?3)",
                rusqlite::params![
                    hex::encode(Sha256::digest(owner.as_bytes())),
                    metadata.dev().to_string(),
                    metadata.ino().to_string()
                ],
            )
            .unwrap();
    }

    fn recorded_identity(root: &Path, owner: &str) -> Option<String> {
        rusqlite::Connection::open(root.join("terminal.db"))
            .unwrap()
            .query_row(
                "SELECT identity FROM vault_owner_fences WHERE owner_hash=?1",
                [hex::encode(Sha256::digest(owner.as_bytes()))],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[test]
    fn earlier_row_with_the_same_inode_upgrades_in_place_and_admits() {
        let root = tempfile::tempdir().unwrap();
        database(root.path());
        earlier_build_row(root.path(), "alice");
        assert!(exclusive(root.path(), "alice").is_ok());
        let identity = recorded_identity(root.path(), "alice").unwrap();
        assert_eq!(
            std::fs::read_to_string(lock_path(root.path(), "alice")).unwrap(),
            format!("{identity}\n")
        );
        assert!(shared(root.path(), "alice").is_ok());
    }

    #[test]
    fn upgraded_store_survives_a_copy_to_new_inodes() {
        let original = tempfile::tempdir().unwrap();
        database(original.path());
        earlier_build_row(original.path(), "alice");
        drop(exclusive(original.path(), "alice").unwrap());
        let copy = tempfile::tempdir().unwrap();
        copy_folder(original.path(), copy.path());
        assert_ne!(
            std::fs::metadata(lock_path(original.path(), "alice"))
                .unwrap()
                .ino(),
            std::fs::metadata(lock_path(copy.path(), "alice"))
                .unwrap()
                .ino()
        );
        assert!(exclusive(copy.path(), "alice").is_ok());
        assert!(shared(copy.path(), "bob").is_ok());
    }

    #[test]
    fn earlier_row_for_another_inode_is_refused_naming_the_rebind_command_and_rebind_fixes_it() {
        let original = tempfile::tempdir().unwrap();
        database(original.path());
        earlier_build_row(original.path(), "alice");
        let copy = tempfile::tempdir().unwrap();
        copy_folder(original.path(), copy.path());
        let refused = exclusive(copy.path(), "alice").err().unwrap();
        let untouched = std::fs::read(lock_path(copy.path(), "alice")).unwrap();
        crate::rebind::rebind(copy.path()).unwrap();
        assert_eq!(
            (
                refused.contains("rebind-identity"),
                untouched.is_empty(),
                exclusive(copy.path(), "alice").is_ok(),
                recorded_identity(copy.path(), "alice").is_some()
            ),
            (true, true, true, true)
        );
    }

    #[test]
    fn crash_between_the_lock_file_write_and_the_row_update_recovers() {
        let root = tempfile::tempdir().unwrap();
        database(root.path());
        earlier_build_row(root.path(), "alice");
        let file = OpenOptions::new()
            .write(true)
            .open(lock_path(root.path(), "alice"))
            .unwrap();
        crate::lock_identity::write(&file, &crate::lock_identity::generate()).unwrap();
        let written = std::fs::read_to_string(lock_path(root.path(), "alice")).unwrap();
        assert!(exclusive(root.path(), "alice").is_ok());
        assert_eq!(
            recorded_identity(root.path(), "alice").map(|identity| format!("{identity}\n")),
            Some(written)
        );
        let half = tempfile::tempdir().unwrap();
        database(half.path());
        earlier_build_row(half.path(), "alice");
        std::fs::write(lock_path(half.path(), "alice"), b"7f3a").unwrap();
        assert!(exclusive(half.path(), "alice").is_ok());
        assert_eq!(
            std::fs::read_to_string(lock_path(half.path(), "alice"))
                .unwrap()
                .trim_end(),
            recorded_identity(half.path(), "alice").unwrap()
        );
    }

    #[test]
    fn swapped_lock_file_with_a_wrong_identity_is_refused() {
        let root = tempfile::tempdir().unwrap();
        database(root.path());
        drop(exclusive(root.path(), "alice").unwrap());
        let path = lock_path(root.path(), "alice");
        let original = std::fs::read(&path).unwrap();
        std::fs::write(&path, format!("{}\n", crate::lock_identity::generate())).unwrap();
        let wrong_value = exclusive(root.path(), "alice").is_err();
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, format!("{}\n", crate::lock_identity::generate())).unwrap();
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))
            .unwrap();
        let wrong_file = exclusive(root.path(), "alice").is_err();
        std::fs::write(&path, original).unwrap();
        assert_eq!(
            (
                wrong_value,
                wrong_file,
                exclusive(root.path(), "alice").is_ok()
            ),
            (true, true, true)
        );
    }

    #[test]
    fn restored_database_without_its_lock_file_is_refused_until_rebind() {
        let original = tempfile::tempdir().unwrap();
        database(original.path());
        drop(shared(original.path(), "alice").unwrap());
        let restored = tempfile::tempdir().unwrap();
        std::fs::copy(
            original.path().join("terminal.db"),
            restored.path().join("terminal.db"),
        )
        .unwrap();
        assert!(exclusive(restored.path(), "alice").is_err());
        crate::rebind::rebind(restored.path()).unwrap();
        assert_eq!(
            (
                exclusive(restored.path(), "alice").is_ok(),
                std::fs::read(lock_path(restored.path(), "alice")).unwrap()
                    == std::fs::read(lock_path(original.path(), "alice")).unwrap()
            ),
            (true, true)
        );
    }

    #[test]
    #[ignore = "subprocess fixture"]
    fn child_attempts_mutation() {
        let path = std::env::var_os("V4_VAULT_TEST_ROOT").unwrap();
        assert!(matches!(exclusive(Path::new(&path), "alice"), Err(error) if error == BUSY));
        assert!(exclusive(Path::new(&path), "bob").is_ok());
    }

    #[test]
    fn another_process_observes_the_owner_request_lease() {
        let root = tempfile::tempdir().unwrap();
        database(root.path());
        let _request = shared(root.path(), "alice").unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "vault_admission::tests::child_attempts_mutation",
                "--ignored",
            ])
            .env("V4_VAULT_TEST_ROOT", root.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
