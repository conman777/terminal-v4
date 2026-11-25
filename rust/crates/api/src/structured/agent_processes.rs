//! Records each agent's process group so that a server killed before its own
//! cleanup (a crash, SIGKILL or power loss) can stop those agents on its next
//! start. A record names the group by its leader's PID and birth time, and the
//! server that started it by the same pair, so neither a reused PID nor a
//! second live server sharing the data directory is ever signalled.
use crate::process_tree::{group_alive, process_birth, ProcessTree};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

const DIRECTORY: &str = "structured-agent-processes";
const MAX_RECORD_BYTES: u64 = 4096;
/// A record outlives its group by at most this long while the server runs.
const WATCH_INTERVAL: Duration = Duration::from_secs(5);
const STOP_GRACE: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentProcessRecord {
    pub(crate) provider: String,
    pub(crate) group: i32,
    pub(crate) born: (u64, u64),
    pub(crate) server_pid: u32,
    pub(crate) server_born: (u64, u64),
}

fn directory(data_dir: &Path) -> PathBuf {
    data_dir.join(DIRECTORY)
}

fn record_path(data_dir: &Path, record: &AgentProcessRecord) -> PathBuf {
    directory(data_dir).join(format!(
        "{}-{}-{}.json",
        record.group, record.born.0, record.born.1
    ))
}

pub(crate) fn write_record(
    data_dir: &Path,
    record: &AgentProcessRecord,
) -> Result<PathBuf, String> {
    let dir = directory(data_dir);
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|error| format!("Could not create the agent process records: {error}"))?;
    let path = record_path(data_dir, record);
    let staged = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
    let body = serde_json::to_vec(record).map_err(|error| error.to_string())?;
    let written = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&staged)
        .and_then(|mut file| file.write_all(&body))
        .and_then(|()| fs::rename(&staged, &path));
    if let Err(error) = written {
        let _ = fs::remove_file(&staged);
        return Err(format!("Could not record the agent process: {error}"));
    }
    Ok(path)
}

/// Records a newly started agent group and removes the record once the group
/// has no members left. Recording is best effort: a failure only loses the
/// crash-recovery sweep for this agent, never the agent itself. The file is
/// written off the caller's path, which holds the session lease.
pub(super) fn track(data_dir: &Path, provider: &str, group: u32) {
    let Ok(group_id) = i32::try_from(group) else {
        return;
    };
    let (Some(born), Some(server_born)) = (process_birth(group), process_birth(std::process::id()))
    else {
        return;
    };
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let record = AgentProcessRecord {
        provider: provider.to_owned(),
        group: group_id,
        born,
        server_pid: std::process::id(),
        server_born,
    };
    let data_dir = data_dir.to_path_buf();
    runtime.spawn(async move {
        let (group, born) = (record.group, record.born);
        let path = match tokio::task::spawn_blocking(move || write_record(&data_dir, &record)).await
        {
            Ok(Ok(path)) => path,
            Ok(Err(error)) => {
                tracing::warn!(%error, "Agent process was not recorded for crash recovery");
                return;
            }
            Err(_) => return,
        };
        loop {
            tokio::time::sleep(WATCH_INTERVAL).await;
            if !group_alive(group, born) {
                let _ = fs::remove_file(&path);
                break;
            }
        }
    });
}

fn read_record(path: &Path) -> Option<AgentProcessRecord> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_RECORD_BYTES {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn recorded_by_live_server(record: &AgentProcessRecord) -> bool {
    process_birth(record.server_pid) == Some(record.server_born)
}

/// Stops agent groups recorded by servers that are no longer running, and
/// returns how many groups were stopped. Groups started by this server or by
/// another live server are left alone.
pub(crate) async fn recover_orphaned(data_dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(directory(data_dir)) else {
        return 0;
    };
    let mut stopped = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let Some(record) = read_record(&path) else {
            let _ = fs::remove_file(&path);
            continue;
        };
        if recorded_by_live_server(&record) {
            continue;
        }
        if let Some(tree) = ProcessTree::adopt_orphaned_group(record.group, record.born) {
            match tree.stop(STOP_GRACE).await {
                Ok(()) => stopped += 1,
                Err(error) => {
                    tracing::warn!(%error, provider = %record.provider, group = record.group, "Leftover agent processes could not be stopped");
                    continue;
                }
            }
        }
        let _ = fs::remove_file(&path);
    }
    stopped
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};

    fn sleeper() -> Child {
        Command::new("sleep")
            .arg("30")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }

    fn record_for(child: &Child, server_pid: u32, server_born: (u64, u64)) -> AgentProcessRecord {
        AgentProcessRecord {
            provider: "claude".into(),
            group: child.id() as i32,
            born: process_birth(child.id()).unwrap(),
            server_pid,
            server_born,
        }
    }

    /// A server identity that is certainly not running: this test process with
    /// a birth time it never had.
    fn dead_server() -> (u32, (u64, u64)) {
        (std::process::id(), (1, 1))
    }

    fn exited_within(child: &mut Child, limit: Duration) -> bool {
        let deadline = std::time::Instant::now() + limit;
        while std::time::Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[tokio::test]
    async fn a_group_left_by_a_dead_server_is_stopped_and_forgotten() {
        let data = tempfile::tempdir().unwrap();
        let mut agent = sleeper();
        let (pid, born) = dead_server();
        let path = write_record(data.path(), &record_for(&agent, pid, born)).unwrap();
        let stopped = recover_orphaned(data.path()).await;
        let exited = exited_within(&mut agent, Duration::from_secs(5));
        assert_eq!((stopped, exited, path.exists()), (1, true, false));
    }

    #[tokio::test]
    async fn a_reused_leader_pid_is_never_signalled() {
        let data = tempfile::tempdir().unwrap();
        let mut agent = sleeper();
        let (pid, born) = dead_server();
        let mut record = record_for(&agent, pid, born);
        record.born.0 = record.born.0.saturating_sub(3600);
        let path = write_record(data.path(), &record).unwrap();
        let stopped = recover_orphaned(data.path()).await;
        let alive = agent.try_wait().unwrap().is_none();
        agent.kill().unwrap();
        agent.wait().unwrap();
        assert_eq!((stopped, alive, path.exists()), (0, true, false));
    }

    #[tokio::test]
    async fn a_group_owned_by_another_live_server_is_left_alone() {
        let data = tempfile::tempdir().unwrap();
        let mut agent = sleeper();
        let mut server = sleeper();
        let record = record_for(&agent, server.id(), process_birth(server.id()).unwrap());
        let path = write_record(data.path(), &record).unwrap();
        let stopped = recover_orphaned(data.path()).await;
        let alive = agent.try_wait().unwrap().is_none();
        for child in [&mut agent, &mut server] {
            child.kill().unwrap();
            child.wait().unwrap();
        }
        assert_eq!((stopped, alive, path.exists()), (0, true, true));
    }

    #[tokio::test]
    async fn a_child_that_outlived_its_leader_is_stopped() {
        let data = tempfile::tempdir().unwrap();
        // The leader starts a same-group child, then exits, as an agent does
        // when it dies while a tool command it started keeps running.
        let marker = data.path().join("child.pid");
        let mut leader = Command::new("sh")
            .arg("-c")
            .arg(format!("sleep 30 & echo $! > {}; exit 0", marker.display()))
            .process_group(0)
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let (pid, born) = dead_server();
        let record = record_for(&leader, pid, born);
        leader.wait().unwrap();
        let child: u32 = fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
        assert!(process_birth(child).is_some());
        write_record(data.path(), &record).unwrap();
        let stopped = recover_orphaned(data.path()).await;
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while process_birth(child).is_some() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!((stopped, process_birth(child)), (1, None));
    }

    #[tokio::test]
    async fn a_tracked_group_is_recorded_for_this_server_and_left_alone_by_its_sweep() {
        let data = tempfile::tempdir().unwrap();
        let mut agent = sleeper();
        track(data.path(), "codex", agent.id());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let record = loop {
            let found = fs::read_dir(directory(data.path()))
                .ok()
                .and_then(|mut entries| entries.next())
                .and_then(|entry| read_record(&entry.ok()?.path()));
            if let Some(record) = found {
                break record;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "no record was written"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let stopped = recover_orphaned(data.path()).await;
        let alive = agent.try_wait().unwrap().is_none();
        agent.kill().unwrap();
        agent.wait().unwrap();
        assert_eq!(
            (record.server_pid, record.group, stopped, alive),
            (std::process::id(), agent.id() as i32, 0, true)
        );
    }

    #[tokio::test]
    async fn malformed_records_are_discarded() {
        let data = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory(data.path())).unwrap();
        let bad = directory(data.path()).join("1-2-3.json");
        fs::write(&bad, b"{not json").unwrap();
        assert_eq!(
            (recover_orphaned(data.path()).await, bad.exists()),
            (0, false)
        );
    }
}
