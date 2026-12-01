//! Stored identity for per-owner lock files (vault admission, owner input).
//!
//! A lock file carries a random 256-bit identity that the SQLite row for the owner records too.
//! Admission compares that value, so copying or restoring the whole data folder keeps working,
//! while a replaced, emptied or swapped lock file (a second admission domain) is refused. The
//! device and inode columns are still written but are advisory: a change is logged, never refused.
//! The OS file lock stays the only guard against two live processes.
//!
//! Upgrade from the old inode-only rows is in place and recoverable: the lock file is written and
//! synced first, and the SQLite row is the commit point. Whatever a crash leaves behind is adopted
//! or overwritten on the next start, but only while the old row still matches the lock file's inode.
use rusqlite::{Connection, OptionalExtension};
use std::{
    collections::HashSet,
    fs::File,
    os::unix::fs::FileExt,
    sync::{Mutex, OnceLock},
};

pub(crate) const VAULT: &str = "vault_owner_fences";
pub(crate) const OWNER_INPUT: &str = "owner_input_locks";
pub(crate) const REBIND_COMMAND: &str = "terminal-v4-api rebind-identity --data-dir <data folder>";

const IDENTITY_BYTES: usize = 32;
const FILE_LEN: usize = IDENTITY_BYTES * 2 + 1;

#[derive(Debug)]
pub(crate) enum Refusal {
    /// The lock file does not carry the identity recorded for this owner.
    Identity(&'static str),
    Database(rusqlite::Error),
    Io(std::io::Error),
}

impl From<rusqlite::Error> for Refusal {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl From<std::io::Error> for Refusal {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

/// What the lock file holds: nothing, a well-formed identity, or something else (such as the
/// remains of an interrupted write).
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Content {
    Empty,
    Identity(String),
    Invalid,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Check {
    Admitted,
    /// The owner needs a first binding or an upgrade, which takes a write transaction.
    NeedsBind,
}

pub(crate) fn generate() -> String {
    use rand::RngCore;
    let mut bytes = [0_u8; IDENTITY_BYTES];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub(crate) fn read(file: &File) -> std::io::Result<Content> {
    let mut buffer = [0_u8; FILE_LEN + 1];
    let mut length = 0;
    while length < buffer.len() {
        match file.read_at(&mut buffer[length..], length as u64)? {
            0 => break,
            count => length += count,
        }
    }
    let bytes = &buffer[..length];
    if bytes.is_empty() {
        return Ok(Content::Empty);
    }
    let well_formed = bytes.len() == FILE_LEN
        && bytes[FILE_LEN - 1] == b'\n'
        && bytes[..FILE_LEN - 1]
            .iter()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    Ok(if well_formed {
        Content::Identity(String::from_utf8_lossy(&bytes[..FILE_LEN - 1]).into_owned())
    } else {
        Content::Invalid
    })
}

pub(crate) fn write(file: &File, identity: &str) -> std::io::Result<()> {
    let mut bytes = identity.as_bytes().to_vec();
    bytes.push(b'\n');
    file.write_all_at(&bytes, 0)?;
    file.set_len(bytes.len() as u64)?;
    file.sync_all()
}

fn has_identity_column(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='identity')",
        [table],
        |row| row.get(0),
    )
}

type Row = (String, String, Option<String>);

fn row(
    db: &Connection,
    table: &str,
    owner_hash: &str,
    has_column: bool,
) -> rusqlite::Result<Option<Row>> {
    let identity = if has_column { "identity" } else { "NULL" };
    db.query_row(
        &format!("SELECT device, inode, {identity} FROM {table} WHERE owner_hash=?1"),
        [owner_hash],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()
}

fn note_moved(table: &str, owner_hash: &str, recorded: (&str, &str), current: (u64, u64)) {
    if (recorded.0, recorded.1) == (&current.0.to_string()[..], &current.1.to_string()[..]) {
        return;
    }
    static SEEN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    let first = SEEN
        .get_or_init(Default::default)
        .lock()
        .map(|mut seen| seen.insert(format!("{table}:{owner_hash}")))
        .unwrap_or(false);
    if first {
        tracing::warn!(
            table,
            recorded_device = recorded.0,
            recorded_inode = recorded.1,
            device = current.0,
            inode = current.1,
            "Lock file location changed since it was recorded (data folder copied or restored); identity still matches"
        );
    }
}

/// Read-only. Admits an owner whose lock file carries the recorded identity, refuses one whose
/// file does not, and reports when a first binding or an upgrade needs a write transaction.
pub(crate) fn check(
    db: &Connection,
    table: &str,
    owner_hash: &str,
    file: &File,
    current: (u64, u64),
) -> Result<Check, Refusal> {
    let has_column = has_identity_column(db, table)?;
    match row(db, table, owner_hash, has_column)? {
        Some((device, inode, Some(stored))) => {
            if read(file)? != Content::Identity(stored) {
                return Err(Refusal::Identity(
                    "the lock file does not carry the identity recorded for this owner",
                ));
            }
            note_moved(table, owner_hash, (&device, &inode), current);
            Ok(Check::Admitted)
        }
        Some((device, inode, None)) => {
            if (device, inode) == (current.0.to_string(), current.1.to_string()) {
                Ok(Check::NeedsBind)
            } else {
                Err(Refusal::Identity(
                    "the lock file is not the one an earlier version recorded for this owner",
                ))
            }
        }
        None => Ok(Check::NeedsBind),
    }
}

/// Binds a first-time owner or upgrades an old inode-only row. Must run inside a write
/// transaction, and the caller holds the lock file's OS lock. Idempotent: whatever an interrupted
/// run left behind is adopted or overwritten, and an owner that is already bound is just checked.
pub(crate) fn bind(
    db: &Connection,
    table: &str,
    owner_hash: &str,
    file: &File,
    current: (u64, u64),
) -> Result<(), Refusal> {
    if !has_identity_column(db, table)? {
        db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN identity TEXT"))?;
    }
    let (device, inode) = (current.0.to_string(), current.1.to_string());
    match check(db, table, owner_hash, file, current)? {
        Check::Admitted => return Ok(()),
        Check::NeedsBind => {}
    }
    let identity = match read(file)? {
        Content::Identity(identity) => identity,
        Content::Empty | Content::Invalid => {
            let identity = generate();
            write(file, &identity)?;
            identity
        }
    };
    let updated = db.execute(
        &format!("UPDATE {table} SET identity=?2, device=?3, inode=?4 WHERE owner_hash=?1 AND identity IS NULL"),
        rusqlite::params![owner_hash, identity, device, inode],
    )?;
    if updated == 0 {
        db.execute(
            &format!("INSERT OR IGNORE INTO {table}(owner_hash, device, inode, identity) VALUES (?1, ?2, ?3, ?4)"),
            rusqlite::params![owner_hash, device, inode, identity],
        )?;
    }
    match check(db, table, owner_hash, file, current)? {
        Check::Admitted => Ok(()),
        Check::NeedsBind => Err(Refusal::Identity(
            "the owner identity could not be recorded",
        )),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Rebound {
    /// The row and the lock file already agreed; only the advisory location was refreshed.
    Refreshed,
    /// An old inode-only row now carries an identity.
    Upgraded,
    /// The lock file was missing or empty and has been given back the recorded identity.
    Restored,
}

/// Offline recovery for one owner (the caller holds the lock file exclusively and the server is
/// stopped). Adopts the lock file as it stands and keeps the recorded identity when there is one.
/// A lock file that carries a different complete identity is refused rather than overwritten.
/// An owner with no row is left alone.
pub(crate) fn rebind(
    db: &Connection,
    table: &str,
    owner_hash: &str,
    file: &File,
    current: (u64, u64),
) -> Result<Option<Rebound>, Refusal> {
    if !has_identity_column(db, table)? {
        db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN identity TEXT"))?;
    }
    let Some((_, _, stored)) = row(db, table, owner_hash, true)? else {
        return Ok(None);
    };
    let content = read(file)?;
    let (identity, outcome) = match (stored, content) {
        (Some(stored), Content::Identity(found)) if found == stored => (stored, Rebound::Refreshed),
        (Some(_), Content::Identity(_)) => {
            return Err(Refusal::Identity(
                "the lock file carries a different identity; remove that lock file and run the command again",
            ))
        }
        (Some(stored), Content::Empty | Content::Invalid) => {
            write(file, &stored)?;
            (stored, Rebound::Restored)
        }
        (None, Content::Identity(found)) => (found, Rebound::Upgraded),
        (None, Content::Empty | Content::Invalid) => {
            let identity = generate();
            write(file, &identity)?;
            (identity, Rebound::Upgraded)
        }
    };
    db.execute(
        &format!("UPDATE {table} SET identity=?2, device=?3, inode=?4 WHERE owner_hash=?1"),
        rusqlite::params![
            owner_hash,
            identity,
            current.0.to_string(),
            current.1.to_string()
        ],
    )?;
    Ok(Some(outcome))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;

    fn fixture() -> (tempfile::TempDir, Connection, File) {
        let root = tempfile::tempdir().unwrap();
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE vault_owner_fences(owner_hash TEXT PRIMARY KEY, device TEXT NOT NULL, inode TEXT NOT NULL)",
        )
        .unwrap();
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.path().join("lock"))
            .unwrap();
        (root, db, file)
    }

    fn current(file: &File) -> (u64, u64) {
        let metadata = file.metadata().unwrap();
        (metadata.dev(), metadata.ino())
    }

    #[test]
    fn generated_identities_are_256_random_bits_in_lowercase_hex() {
        let (first, second) = (generate(), generate());
        assert_eq!(
            (
                first.len(),
                first
                    .chars()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
                first == second
            ),
            (64, true, false)
        );
    }

    #[test]
    fn read_distinguishes_empty_well_formed_and_interrupted_content() {
        let (_root, _db, file) = fixture();
        let identity = generate();
        let mut seen = vec![read(&file).unwrap()];
        write(&file, &identity).unwrap();
        seen.push(read(&file).unwrap());
        file.write_all_at(b"abc", 0).unwrap();
        file.set_len(3).unwrap();
        seen.push(read(&file).unwrap());
        assert_eq!(
            seen,
            [
                Content::Empty,
                Content::Identity(identity),
                Content::Invalid
            ]
        );
    }

    #[test]
    fn first_use_binds_then_admits_without_writing() {
        let (_root, db, file) = fixture();
        assert_eq!(
            check(&db, VAULT, "o", &file, current(&file)).unwrap(),
            Check::NeedsBind
        );
        bind(&db, VAULT, "o", &file, current(&file)).unwrap();
        db.execute_batch("CREATE TRIGGER no_writes BEFORE UPDATE ON vault_owner_fences BEGIN SELECT RAISE(ABORT, 'write'); END").unwrap();
        assert_eq!(
            check(&db, VAULT, "o", &file, current(&file)).unwrap(),
            Check::Admitted
        );
    }

    #[test]
    fn a_different_location_with_the_same_identity_is_admitted() {
        let (_root, db, file) = fixture();
        bind(&db, VAULT, "o", &file, current(&file)).unwrap();
        assert_eq!(
            check(&db, VAULT, "o", &file, (1, 2)).unwrap(),
            Check::Admitted
        );
    }

    #[test]
    fn a_wrong_empty_or_interrupted_lock_file_is_refused_once_an_identity_is_recorded() {
        let (_root, db, file) = fixture();
        bind(&db, VAULT, "o", &file, current(&file)).unwrap();
        let mut refused = Vec::new();
        for content in [generate().into_bytes(), b"half".to_vec(), Vec::new()] {
            file.set_len(0).unwrap();
            file.write_all_at(&content, 0).unwrap();
            refused.push(matches!(
                check(&db, VAULT, "o", &file, current(&file)),
                Err(Refusal::Identity(_))
            ));
        }
        assert_eq!(refused, [true, true, true]);
    }

    #[test]
    fn an_old_row_with_the_same_inode_upgrades_in_place() {
        let (_root, db, file) = fixture();
        let (device, inode) = current(&file);
        db.execute(
            "INSERT INTO vault_owner_fences VALUES ('o', ?1, ?2)",
            [device.to_string(), inode.to_string()],
        )
        .unwrap();
        bind(&db, VAULT, "o", &file, (device, inode)).unwrap();
        let stored: String = db
            .query_row(
                "SELECT identity FROM vault_owner_fences WHERE owner_hash='o'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(read(&file).unwrap(), Content::Identity(stored));
    }

    #[test]
    fn a_crash_between_the_file_write_and_the_row_update_is_adopted_or_overwritten() {
        let (_root, db, file) = fixture();
        let (device, inode) = current(&file);
        db.execute(
            "INSERT INTO vault_owner_fences VALUES ('o', ?1, ?2)",
            [device.to_string(), inode.to_string()],
        )
        .unwrap();
        let written = generate();
        write(&file, &written).unwrap();
        bind(&db, VAULT, "o", &file, (device, inode)).unwrap();
        let adopted: String = db
            .query_row(
                "SELECT identity FROM vault_owner_fences WHERE owner_hash='o'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        db.execute("UPDATE vault_owner_fences SET identity=NULL", [])
            .unwrap();
        file.set_len(0).unwrap();
        file.write_all_at(b"half a wri", 0).unwrap();
        bind(&db, VAULT, "o", &file, (device, inode)).unwrap();
        let overwritten: String = db
            .query_row(
                "SELECT identity FROM vault_owner_fences WHERE owner_hash='o'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            (
                adopted,
                read(&file).unwrap() == Content::Identity(overwritten.clone())
            ),
            (written, true)
        );
    }

    #[test]
    fn an_old_row_for_another_inode_is_refused_not_adopted() {
        let (_root, db, file) = fixture();
        db.execute("INSERT INTO vault_owner_fences VALUES ('o', '1', '2')", [])
            .unwrap();
        assert!(matches!(
            bind(&db, VAULT, "o", &file, current(&file)),
            Err(Refusal::Identity(_))
        ));
        assert_eq!(read(&file).unwrap(), Content::Empty);
    }

    #[test]
    fn rebind_keeps_a_recorded_identity_and_refuses_a_different_one() {
        let (_root, db, file) = fixture();
        bind(&db, VAULT, "o", &file, current(&file)).unwrap();
        let recorded = match read(&file).unwrap() {
            Content::Identity(identity) => identity,
            other => panic!("{other:?}"),
        };
        file.set_len(0).unwrap();
        let restored = rebind(&db, VAULT, "o", &file, (5, 6)).unwrap();
        write(&file, &generate()).unwrap();
        let different = rebind(&db, VAULT, "o", &file, (5, 6));
        assert_eq!(
            (
                restored,
                matches!(different, Err(Refusal::Identity(_))),
                read(&file).unwrap() == Content::Identity(recorded)
            ),
            (Some(Rebound::Restored), true, false)
        );
    }
}
