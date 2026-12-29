//! `terminal-v4-api rebind-identity --data-dir <dir>`: offline recovery after a data folder has been
//! copied or restored, and the server-lifetime lock that makes "offline" checkable.
//!
//! Several fences record the device and inode of the files they guard, which a copy changes. This
//! command re-stamps them to the files as they are now, under the same lock a running server holds
//! for its whole life, so it refuses to run while one is up. It never invents trust: it only
//! re-records the identity the data folder already carries (or, for an old inode-only record,
//! creates one), and it refuses a lock file that carries a different complete identity.
use crate::lock_identity::{self, Rebound};
use crate::store_lock::LockedFile;
use rusqlite::{Connection, OpenFlags};
use std::{
    fs::OpenOptions,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

pub const INSTANCE_LOCK: &str = "server-instance.lock";

/// Held by a server for as long as it runs on a data folder, and by the rebind command while it works.
pub struct InstanceLock(#[allow(dead_code)] LockedFile);

fn private_directory(data: &Path) -> Result<PathBuf, String> {
    let metadata = std::fs::symlink_metadata(data)
        .map_err(|error| format!("Data folder {} is unavailable: {error}", data.display()))?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o022 != 0
    {
        return Err(format!(
            "Data folder {} must be a real directory owned by you that others cannot write to",
            data.display()
        ));
    }
    data.canonicalize()
        .map_err(|error| format!("Data folder {} is unavailable: {error}", data.display()))
}

fn lock_instance(data: &Path) -> Result<InstanceLock, String> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(data.join(INSTANCE_LOCK))
        .map_err(|error| format!("Cannot open {INSTANCE_LOCK}: {error}"))?;
    match file.try_lock() {
        Ok(()) => Ok(InstanceLock(LockedFile::held(file))),
        Err(std::fs::TryLockError::WouldBlock) => Err(
            "Another Terminal V4 server (or a rebind) is using this data folder. Stop it first"
                .into(),
        ),
        Err(_) => Err(format!("Cannot lock {INSTANCE_LOCK}")),
    }
}

/// A server calls this once at startup and keeps the result alive until it exits. A second new-version
/// server on the same data folder is refused (SAFE_UPDATE rule 1). Servers older than this check do not
/// take the lock, so stop those before running a rebind.
pub fn hold_instance_lock(data: &Path) -> Result<InstanceLock, String> {
    std::fs::create_dir_all(data)
        .map_err(|error| format!("Cannot create data folder {}: {error}", data.display()))?;
    lock_instance(data)
}

fn owner_lock(data: &Path, name: &str) -> Result<(LockedFile, (u64, u64)), String> {
    let path = data.join(name);
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&path)
        .map_err(|error| format!("Cannot open {name}: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("Cannot inspect {name}: {error}"))?;
    if !metadata.is_file()
        || metadata.nlink() != 1
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(format!("{name} is not a private regular file"));
    }
    file.try_lock()
        .map_err(|_| format!("{name} is locked by a running process; stop the server first"))?;
    Ok((LockedFile::held(file), (metadata.dev(), metadata.ino())))
}

fn short(owner_hash: &str) -> &str {
    &owner_hash[..owner_hash.len().min(8)]
}

fn rebind_owners(
    db: &Connection,
    data: &Path,
    table: &str,
    prefix: &str,
    label: &str,
    report: &mut Vec<String>,
) -> Result<(), String> {
    let exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [table],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if !exists {
        report.push(format!("{label}: not installed, nothing to do"));
        return Ok(());
    }
    let owners: Vec<String> = db
        .prepare(&format!(
            "SELECT owner_hash FROM {table} ORDER BY owner_hash"
        ))
        .and_then(|mut statement| statement.query_map([], |row| row.get(0))?.collect())
        .map_err(|error| error.to_string())?;
    for owner_hash in owners {
        if owner_hash.len() != 64 || !owner_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(format!("{label}: row {owner_hash:?} is not an owner hash"));
        }
        let (file, current) = owner_lock(data, &format!("{prefix}{owner_hash}.lock"))?;
        let outcome =
            lock_identity::rebind(db, table, &owner_hash, &file, current).map_err(|refusal| {
                match refusal {
                    lock_identity::Refusal::Identity(reason) => {
                        format!("{label} {}: {reason}", short(&owner_hash))
                    }
                    lock_identity::Refusal::Database(error) => error.to_string(),
                    lock_identity::Refusal::Io(error) => error.to_string(),
                }
            })?;
        let what = match outcome {
            Some(Rebound::Refreshed) => "identity kept, location refreshed",
            Some(Rebound::Upgraded) => "identity created from the current lock file",
            Some(Rebound::Restored) => "identity kept, lock file rewritten",
            None => continue,
        };
        report.push(format!("{label} {}: {what}", short(&owner_hash)));
    }
    Ok(())
}

/// Re-stamps every inode-bound fence this command covers. The caller holds the instance lock.
pub fn rebind_locked(data: &Path) -> Result<Vec<String>, String> {
    let data = private_directory(data)?;
    let database = data.join("terminal.db");
    if !std::fs::symlink_metadata(&database)
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
    {
        return Err(format!("{} has no terminal.db", data.display()));
    }
    let mut db = Connection::open_with_flags(
        &database,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|error| error.to_string())?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|error| error.to_string())?;
    let mut report = Vec::new();
    report.push(format!(
        "authentication admission: {}",
        crate::state::restamp_auth_admission(&data, &mut db)?
    ));
    let transaction = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    rebind_owners(
        &transaction,
        &data,
        lock_identity::VAULT,
        "vault-admission-",
        "vault lock",
        &mut report,
    )?;
    rebind_owners(
        &transaction,
        &data,
        lock_identity::OWNER_INPUT,
        "auth-input-",
        "owner input lock",
        &mut report,
    )?;
    transaction.commit().map_err(|error| error.to_string())?;
    drop(db);
    report.push(format!(
        "delegation outbox: {}",
        crate::v4_agent::delegation_outbox::restamp_outbox_guard(&data)?
    ));
    Ok(report)
}

pub fn rebind(data: &Path) -> Result<Vec<String>, String> {
    let data = private_directory(data)?;
    let _instance = lock_instance(&data)?;
    rebind_locked(&data)
}

/// Entry point for `terminal-v4-api rebind-identity [--data-dir <dir>]`. Returns the exit code.
pub fn run(arguments: &[String], default_data_dir: &Path) -> i32 {
    let mut data = default_data_dir.to_path_buf();
    let mut remaining = arguments.iter();
    while let Some(argument) = remaining.next() {
        match (argument.as_str(), remaining.next()) {
            ("--data-dir", Some(value)) => data = PathBuf::from(value),
            _ => {
                eprintln!("Usage: terminal-v4-api rebind-identity [--data-dir <data folder>]");
                return 2;
            }
        }
    }
    println!("Re-stamping identity records in {}", data.display());
    match rebind(&data) {
        Ok(report) => {
            for line in report {
                println!("  {line}");
            }
            println!("Done. The data folder can be used by this build or an earlier one.");
            0
        }
        Err(error) => {
            eprintln!("Rebind stopped, nothing further was changed: {error}");
            eprintln!("It is safe to fix the problem and run the command again.");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use sha2::{Digest, Sha256};
    use terminal_v4_core::AppConfig;

    fn config(path: &Path) -> AppConfig {
        AppConfig {
            data_dir: path.into(),
            jwt_secret: "rebind-fixture".into(),
            ..Default::default()
        }
    }

    fn copy_folder(from: &Path, to: &Path) {
        let status = std::process::Command::new("cp")
            .arg("-Rp")
            .arg(format!("{}/.", from.display()))
            .arg(to)
            .status()
            .unwrap();
        assert!(status.success());
    }

    fn started_folder() -> tempfile::TempDir {
        let original = tempfile::tempdir().unwrap();
        let state = AppState::new(config(original.path())).unwrap();
        drop(state);
        drop(crate::vault_admission::exclusive(original.path(), "alice").unwrap());
        original
    }

    #[test]
    fn a_copied_data_folder_is_refused_until_rebind_then_starts_and_admits() {
        let original = started_folder();
        let copy = tempfile::tempdir().unwrap();
        copy_folder(original.path(), copy.path());
        let refused = AppState::new(config(copy.path()));
        let report = rebind(copy.path()).unwrap();
        let reopened = AppState::new(config(copy.path()));
        let admitted = crate::vault_admission::exclusive(copy.path(), "alice");
        assert_eq!(
            (
                refused.is_err(),
                reopened.is_ok(),
                admitted.is_ok(),
                report
                    .iter()
                    .any(|line| line.starts_with("vault lock") && line.contains("identity kept"))
            ),
            (true, true, true, true)
        );
    }

    #[test]
    fn rebind_writes_the_location_an_earlier_build_checks_so_rollback_works() {
        let original = started_folder();
        let copy = tempfile::tempdir().unwrap();
        copy_folder(original.path(), copy.path());
        rebind(copy.path()).unwrap();
        let hash = hex::encode(Sha256::digest(b"alice"));
        let lock =
            std::fs::metadata(copy.path().join(format!("vault-admission-{hash}.lock"))).unwrap();
        let db = Connection::open(copy.path().join("terminal.db")).unwrap();
        let earlier_build_admits: bool = db
            .query_row(
                "SELECT device = ?2 AND inode = ?3 FROM vault_owner_fences WHERE owner_hash = ?1",
                rusqlite::params![hash, lock.dev().to_string(), lock.ino().to_string()],
                |row| row.get(0),
            )
            .unwrap();
        assert!(earlier_build_admits);
    }

    #[test]
    fn rebind_is_idempotent_and_keeps_every_identity() {
        let original = started_folder();
        let copy = tempfile::tempdir().unwrap();
        copy_folder(original.path(), copy.path());
        let read = |root: &Path| {
            let hash = hex::encode(Sha256::digest(b"alice"));
            (
                std::fs::read(root.join(format!("vault-admission-{hash}.lock"))).unwrap(),
                std::fs::read(root.join("auth-admission.identity")).unwrap()[8..24].to_vec(),
            )
        };
        rebind(copy.path()).unwrap();
        let first = read(copy.path());
        rebind(copy.path()).unwrap();
        assert_eq!(
            (read(copy.path()), first),
            (read(original.path()), read(original.path()))
        );
    }

    #[test]
    fn a_copied_delegation_outbox_reopens_after_rebind() {
        let original = tempfile::tempdir().unwrap();
        let data = original.path().canonicalize().unwrap();
        drop(AppState::new(config(&data)).unwrap());
        drop(crate::v4_agent::delegation_outbox::provision_supervisor(&data).unwrap());
        let copy = tempfile::tempdir().unwrap();
        copy_folder(&data, copy.path());
        let copied = copy.path().canonicalize().unwrap();
        let refused =
            crate::v4_agent::delegation_outbox::open_existing_supervisor(&copied).is_err();
        let report = rebind(&copied).unwrap();
        let reopened =
            crate::v4_agent::delegation_outbox::open_existing_supervisor(&copied).is_ok();
        let current_again = rebind(&copied).unwrap();
        assert_eq!(
            (
                refused,
                reopened,
                report
                    .iter()
                    .any(|line| line == "delegation outbox: re-stamped"),
                current_again
                    .iter()
                    .any(|line| line == "delegation outbox: already current")
            ),
            (true, true, true, true)
        );
    }

    #[test]
    fn rebind_refuses_while_the_server_lock_is_held() {
        let root = started_folder();
        let server = hold_instance_lock(root.path()).unwrap();
        let refused = rebind(root.path());
        drop(server);
        assert_eq!(
            (refused.is_err(), rebind(root.path()).is_ok()),
            (true, true)
        );
    }

    #[test]
    fn a_second_server_on_one_data_folder_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let first = hold_instance_lock(root.path()).unwrap();
        let second = hold_instance_lock(root.path());
        drop(first);
        assert_eq!(
            (second.is_err(), hold_instance_lock(root.path()).is_ok()),
            (true, true)
        );
    }

    #[test]
    fn a_stopped_server_frees_its_data_folder_while_a_started_program_still_has_the_lock_open() {
        let root = tempfile::tempdir().unwrap();
        let server = hold_instance_lock(root.path()).unwrap();
        let _inherited = server.0.try_clone().unwrap();
        drop(server);
        assert!(hold_instance_lock(root.path()).is_ok());
    }

    #[test]
    #[ignore = "subprocess fixture"]
    fn child_holds_the_server_lock() {
        let root = std::env::var_os("V4_REBIND_TEST_ROOT").unwrap();
        let _server = hold_instance_lock(Path::new(&root)).unwrap();
        std::fs::write(Path::new(&root).join("child-ready"), b"1").unwrap();
        while !Path::new(&root).join("child-release").exists() {
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn rebind_refuses_while_another_process_holds_the_server_lock() {
        let root = started_folder();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "rebind::tests::child_holds_the_server_lock",
                "--ignored",
            ])
            .env("V4_REBIND_TEST_ROOT", root.path())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let started = std::time::Instant::now();
        while !root.path().join("child-ready").exists() {
            assert!(
                started.elapsed() < Duration::from_secs(20),
                "child never took the lock"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        let during = rebind(root.path());
        let second_server = hold_instance_lock(root.path());
        std::fs::write(root.path().join("child-release"), b"1").unwrap();
        child.wait().unwrap();
        assert_eq!(
            (
                during.is_err(),
                second_server.is_err(),
                rebind(root.path()).is_ok()
            ),
            (true, true, true)
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_copied_data_folder_starts_the_full_runtime_only_after_rebind() {
        let original = tempfile::tempdir().unwrap();
        let data = original.path().canonicalize().unwrap();
        drop(AppState::new_runtime(config(&data)).unwrap());
        let copy = tempfile::tempdir().unwrap();
        copy_folder(&data, copy.path());
        let copied = copy.path().canonicalize().unwrap();
        let refused = AppState::new_runtime(config(&copied)).is_err();
        rebind(&copied).unwrap();
        assert_eq!(
            (refused, AppState::new_runtime(config(&copied)).is_ok()),
            (true, true)
        );
    }
}
