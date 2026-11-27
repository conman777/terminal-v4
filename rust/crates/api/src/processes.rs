use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Mutex;
use uuid::Uuid;

const MAX_LOGS_PER_PROCESS: usize = 1000;
const MAX_LOG_ENTRY_BYTES: usize = 50 * 1024;
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(500);
const STOP_GRACE: Duration = Duration::from_millis(500);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);
/// Exited processes are kept briefly so their logs stay readable, then evicted.
const EXITED_PROCESS_RETENTION: Duration = Duration::from_secs(30 * 60);
const MAX_EXITED_PROCESSES_PER_OWNER: usize = 25;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub command: String,
    pub cwd: String,
    pub port: Option<u16>,
    pub started_at: String,
    pub exited_at: Option<String>,
    pub exit_code: Option<i32>,
    pub running: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessLogEntry {
    pub id: String,
    pub timestamp: i64,
    pub stream: String,
    pub data: String,
}

#[derive(Debug, Clone, Default)]
pub struct LogCursor {
    pub timestamp: i64,
    pub id: Option<String>,
}

type ProcessTable = Arc<Mutex<HashMap<u32, ManagedProcess>>>;

#[derive(Clone)]
pub struct ProcessManager {
    processes: ProcessTable,
    next_generation: Arc<AtomicU64>,
    closed: Arc<AtomicBool>,
}

struct ManagedProcess {
    /// Unique per start so a recycled PID never inherits an earlier process's tasks or logs.
    generation: u64,
    owner_id: String,
    info: ProcessInfo,
    logs: Vec<ProcessLogEntry>,
    child: Option<tokio::process::Child>,
    tree: Option<crate::process_tree::ProcessTree>,
    stopping: bool,
    exited_at_instant: Option<Instant>,
}

impl ManagedProcess {
    fn mark_exited(&mut self, exit_code: Option<i32>) {
        self.info.running = false;
        self.info.exit_code = exit_code;
        self.info.exited_at = Some(iso_timestamp());
        self.exited_at_instant = Some(Instant::now());
    }
}

/// Everything needed to terminate a process without holding the process table lock.
struct StopTarget {
    pid: u32,
    generation: u64,
    child: tokio::process::Child,
    tree: Option<crate::process_tree::ProcessTree>,
}

enum StopOutcome {
    NotFound,
    NothingToStop,
    Target(StopTarget),
}

impl Default for ProcessManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessManager {
    pub fn new() -> Self {
        Self {
            processes: Arc::new(Mutex::new(HashMap::new())),
            next_generation: Arc::new(AtomicU64::new(1)),
            closed: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Start a process in the given directory on behalf of `owner_id`.
    pub async fn start(
        &self,
        owner_id: &str,
        cwd: &str,
        command: &str,
        args: &[&str],
    ) -> Result<ProcessInfo, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err("Process manager is shutting down".to_string());
        }
        let mut process_command = Command::new(command);
        process_command
            .args(args)
            .current_dir(cwd)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        process_command.process_group(0);
        let mut child = process_command
            .spawn()
            .map_err(|e| format!("Failed to start process: {e}"))?;

        let pid = child.id().ok_or("Process has no PID")?;
        #[cfg(unix)]
        let tree = crate::process_tree::ProcessTree::attach_new_process_group(&child)
            .map_err(|e| format!("Failed to track process tree: {e}"))?;
        #[cfg(not(unix))]
        let tree = crate::process_tree::ProcessTree::attach(&child)
            .map_err(|e| format!("Failed to track process tree: {e}"))?;
        let now = iso_timestamp();

        let info = ProcessInfo {
            pid,
            command: format!("{command} {}", args.join(" ")),
            cwd: cwd.to_string(),
            port: None,
            started_at: now,
            exited_at: None,
            exit_code: None,
            running: true,
        };

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst);
        let managed = ManagedProcess {
            generation,
            owner_id: owner_id.to_string(),
            info: info.clone(),
            logs: Vec::new(),
            child: Some(child),
            tree: Some(tree),
            stopping: false,
            exited_at_instant: None,
        };

        // The entry must exist before any reader runs, or early output and port
        // announcements would find nothing to attach to and be dropped.
        {
            let mut procs = self.processes.lock().await;
            if self.closed.load(Ordering::SeqCst) {
                return Err("Process manager is shutting down".to_string());
            }
            evict_exited(&mut procs, Instant::now());
            procs.insert(pid, managed);
        }

        if let Some(stdout) = stdout {
            let processes = self.processes.clone();
            tokio::spawn(async move {
                read_stream(processes, pid, generation, "stdout", stdout).await;
            });
        }

        if let Some(stderr) = stderr {
            let processes = self.processes.clone();
            tokio::spawn(async move {
                read_stream(processes, pid, generation, "stderr", stderr).await;
            });
        }

        let processes_exit = self.processes.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(EXIT_POLL_INTERVAL).await;

                let mut procs = processes_exit.lock().await;
                let Some(proc) = procs.get_mut(&pid).filter(|p| p.generation == generation) else {
                    break;
                };
                if proc.stopping {
                    continue;
                }
                if !proc.info.running {
                    break;
                }
                let ManagedProcess { child, tree, .. } = &mut *proc;
                let Some(child) = child.as_mut() else {
                    break;
                };
                let status = match tree {
                    Some(tree) => tree.try_wait(child),
                    None => child.try_wait(),
                };
                match status {
                    Ok(Some(status)) => proc.mark_exited(status.code()),
                    Ok(None) => continue,
                    Err(_) => proc.mark_exited(None),
                }
                evict_exited(&mut procs, Instant::now());
                break;
            }
        });

        Ok(info)
    }

    /// Stop a process owned by `owner_id`. Another owner's PID looks like an unknown PID.
    pub async fn stop(&self, owner_id: &str, pid: u32) -> Result<bool, String> {
        let target = match self.begin_stop(Some(owner_id), pid).await {
            StopOutcome::NotFound => return Ok(false),
            StopOutcome::NothingToStop => return Ok(true),
            StopOutcome::Target(target) => target,
        };
        // Detached so a dropped request cannot cancel the stop halfway and strand the process.
        let manager = self.clone();
        tokio::spawn(async move { manager.finish_stop(target).await })
            .await
            .map_err(|e| format!("Stop task failed: {e}"))??;
        Ok(true)
    }

    /// Stop every tracked process and refuse new starts. Called during server shutdown.
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let pids = {
            let procs = self.processes.lock().await;
            procs.keys().copied().collect::<Vec<_>>()
        };
        let mut stops = tokio::task::JoinSet::new();
        for pid in pids {
            if let StopOutcome::Target(target) = self.begin_stop(None, pid).await {
                let manager = self.clone();
                stops.spawn(async move {
                    if let Err(error) = manager.finish_stop(target).await {
                        tracing::warn!(pid, %error, "Failed to stop managed process during shutdown");
                    }
                });
            }
        }
        let drain = async { while stops.join_next().await.is_some() {} };
        if tokio::time::timeout(SHUTDOWN_TIMEOUT, drain).await.is_err() {
            tracing::warn!("Timed out stopping managed processes during shutdown");
        }
    }

    /// Detach the child and tree from the table so the (slow) stop runs without the lock.
    async fn begin_stop(&self, owner_id: Option<&str>, pid: u32) -> StopOutcome {
        let mut procs = self.processes.lock().await;
        let Some(proc) = procs
            .get_mut(&pid)
            .filter(|p| owner_id.is_none_or(|owner| p.owner_id == owner))
        else {
            return StopOutcome::NotFound;
        };
        if proc.stopping {
            return StopOutcome::NothingToStop;
        }
        let Some(child) = proc.child.take() else {
            return StopOutcome::NothingToStop;
        };
        proc.stopping = true;
        StopOutcome::Target(StopTarget {
            pid,
            generation: proc.generation,
            child,
            tree: proc.tree.clone(),
        })
    }

    async fn finish_stop(&self, mut target: StopTarget) -> Result<(), String> {
        let result = async {
            if let Some(tree) = &target.tree {
                tree.stop(STOP_GRACE)
                    .await
                    .map_err(|e| format!("Failed to stop process tree: {e}"))?;
            }
            match &target.tree {
                Some(tree) => tree.wait(&mut target.child).await,
                None => target.child.wait().await,
            }
            .map_err(|e| format!("Failed to reap process: {e}"))
        }
        .await;

        let mut procs = self.processes.lock().await;
        let entry = procs
            .get_mut(&target.pid)
            .filter(|p| p.generation == target.generation);
        match (result, entry) {
            (Ok(status), Some(proc)) => {
                proc.child = Some(target.child);
                proc.stopping = false;
                proc.mark_exited(status.code());
                evict_exited(&mut procs, Instant::now());
                Ok(())
            }
            (Ok(_), None) => Ok(()),
            (Err(error), Some(proc)) => {
                proc.child = Some(target.child);
                proc.stopping = false;
                Err(error)
            }
            (Err(error), None) => Err(error),
        }
    }

    /// Get all tracked processes owned by `owner_id`.
    pub async fn list_all(&self, owner_id: &str) -> Vec<ProcessInfo> {
        let procs = self.processes.lock().await;
        procs
            .values()
            .filter(|p| p.owner_id == owner_id)
            .map(|p| p.info.clone())
            .collect()
    }

    /// Get active (running) processes owned by `owner_id`.
    pub async fn list_active(&self, owner_id: &str) -> Vec<ProcessInfo> {
        let procs = self.processes.lock().await;
        procs
            .values()
            .filter(|p| p.owner_id == owner_id && p.info.running)
            .map(|p| p.info.clone())
            .collect()
    }

    /// Get logs for a process by PID.
    pub async fn get_logs_by_pid(
        &self,
        owner_id: &str,
        pid: u32,
        since: Option<i64>,
    ) -> Option<Vec<ProcessLogEntry>> {
        let procs = self.processes.lock().await;
        let proc = procs.get(&pid).filter(|p| p.owner_id == owner_id)?;
        let logs = if let Some(since) = since {
            proc.logs
                .iter()
                .filter(|l| l.timestamp > since)
                .cloned()
                .collect()
        } else {
            proc.logs.clone()
        };
        Some(logs)
    }

    /// Get logs for a process by port.
    pub async fn get_logs_by_port(
        &self,
        owner_id: &str,
        port: u16,
        since: Option<i64>,
    ) -> Option<Vec<ProcessLogEntry>> {
        let procs = self.processes.lock().await;
        let proc = process_for_port(&procs, owner_id, port)?;
        let logs = if let Some(since) = since {
            proc.logs
                .iter()
                .filter(|l| l.timestamp > since)
                .cloned()
                .collect()
        } else {
            proc.logs.clone()
        };
        Some(logs)
    }

    pub async fn get_logs_by_port_after_cursor(
        &self,
        owner_id: &str,
        port: u16,
        cursor: LogCursor,
    ) -> Option<Vec<ProcessLogEntry>> {
        let procs = self.processes.lock().await;
        let proc = process_for_port(&procs, owner_id, port)?;

        if cursor.timestamp <= 0 {
            return Some(proc.logs.clone());
        }

        let mut result = Vec::new();
        let mut matched_cursor = cursor.id.is_none();

        for entry in &proc.logs {
            if entry.timestamp < cursor.timestamp {
                continue;
            }
            if entry.timestamp > cursor.timestamp {
                result.push(entry.clone());
                continue;
            }
            if matched_cursor {
                result.push(entry.clone());
                continue;
            }
            if cursor.id.as_deref() == Some(entry.id.as_str()) {
                matched_cursor = true;
            }
        }

        if !matched_cursor && cursor.id.is_some() {
            return Some(
                proc.logs
                    .iter()
                    .filter(|entry| entry.timestamp >= cursor.timestamp)
                    .cloned()
                    .collect(),
            );
        }

        Some(result)
    }

    /// Get process info by port.
    pub async fn get_info_by_port(&self, owner_id: &str, port: u16) -> Option<ProcessInfo> {
        let procs = self.processes.lock().await;
        process_for_port(&procs, owner_id, port).map(|p| p.info.clone())
    }

    /// Clear logs for a process.
    pub async fn clear_logs(&self, owner_id: &str, pid: u32) -> bool {
        let mut procs = self.processes.lock().await;
        if let Some(proc) = procs.get_mut(&pid).filter(|p| p.owner_id == owner_id) {
            proc.logs.clear();
            true
        } else {
            false
        }
    }
}

/// Drop exited processes past their retention and keep only the newest few per owner.
fn evict_exited(processes: &mut HashMap<u32, ManagedProcess>, now: Instant) {
    processes.retain(|_, proc| match proc.exited_at_instant {
        Some(exited) if !proc.stopping => {
            now.saturating_duration_since(exited) < EXITED_PROCESS_RETENTION
        }
        _ => true,
    });
    let mut exited = processes
        .iter()
        .filter(|(_, proc)| !proc.stopping)
        .filter_map(|(pid, proc)| {
            proc.exited_at_instant
                .map(|at| (proc.owner_id.clone(), at, *pid))
        })
        .collect::<Vec<_>>();
    exited.sort_by_key(|entry| std::cmp::Reverse(entry.1));
    let mut kept: HashMap<String, usize> = HashMap::new();
    for (owner, _, pid) in exited {
        let count = kept.entry(owner).or_default();
        *count += 1;
        if *count > MAX_EXITED_PROCESSES_PER_OWNER {
            processes.remove(&pid);
        }
    }
}

fn process_for_port<'a>(
    processes: &'a HashMap<u32, ManagedProcess>,
    owner_id: &str,
    port: u16,
) -> Option<&'a ManagedProcess> {
    processes
        .values()
        .filter(|process| process.owner_id == owner_id && process.info.port == Some(port))
        .max_by_key(|process| {
            (
                process.info.running,
                // UTC RFC3339 timestamps may omit the fractional seconds.
                process.info.started_at.trim_end_matches('Z'),
                process.info.pid,
            )
        })
}

/// Port detection patterns matching the Node implementation.
fn detect_port(text: &str) -> Option<u16> {
    let patterns = [
        r"localhost:(\d{1,5})",
        r"127\.0\.0\.1:(\d{1,5})",
        r"0\.0\.0\.0:(\d{1,5})",
        r"(?i)port\s*[=:]\s*(\d{1,5})",
        r"(?i)(?:listening|running|started|server|http).*?(?:on|at|port|:)\s*(\d{1,5})",
    ];

    for pattern in &patterns {
        if let Ok(re) = regex_lite::Regex::new(pattern) {
            if let Some(caps) = re.captures(text) {
                if let Some(m) = caps.get(1) {
                    if let Ok(port) = m.as_str().parse::<u16>() {
                        if (3000..=65535).contains(&port) {
                            return Some(port);
                        }
                    }
                }
            }
        }
    }
    None
}

async fn read_stream(
    processes: ProcessTable,
    pid: u32,
    generation: u64,
    stream_name: &'static str,
    reader: impl tokio::io::AsyncRead + Unpin,
) {
    use tokio::io::AsyncBufReadExt;
    let mut lines = tokio::io::BufReader::new(reader).lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let truncated = if line.len() > MAX_LOG_ENTRY_BYTES {
            format!(
                "{}...(truncated)",
                &line[..line.floor_char_boundary(MAX_LOG_ENTRY_BYTES)]
            )
        } else {
            line.clone()
        };

        let entry = ProcessLogEntry {
            id: Uuid::new_v4().to_string(),
            timestamp: now_millis(),
            stream: stream_name.to_string(),
            data: truncated,
        };

        let mut procs = processes.lock().await;
        match procs.get_mut(&pid) {
            Some(proc) if proc.generation == generation => {
                // Detect port from output
                if proc.info.port.is_none() {
                    if let Some(port) = detect_port(&line) {
                        proc.info.port = Some(port);
                    }
                }

                proc.logs.push(entry);
                if proc.logs.len() > MAX_LOGS_PER_PROCESS {
                    proc.logs.remove(0);
                }
            }
            // Evicted, or the PID now belongs to a newer process: stop reading.
            _ => return,
        }
    }
}

fn iso_timestamp() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .expect("rfc3339 formatting should succeed")
}

fn now_millis() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000)
        .try_into()
        .expect("timestamp should fit in i64")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    const OWNER: &str = "owner-a";

    #[tokio::test]
    async fn port_lookups_prefer_running_then_latest_start_with_stable_pid_ties() {
        const PORT: u16 = 5173;
        for records in [
            vec![
                (11, false, "2026-10-23T11:00:00Z"),
                (12, false, "2026-10-23T11:00:00.5Z"),
            ],
            vec![
                (11, false, "2026-10-23T12:00:00Z"),
                (12, true, "2026-10-23T11:00:00Z"),
            ],
            vec![
                (11, false, "2026-10-23T10:00:00Z"),
                (12, false, "2026-10-23T11:00:00Z"),
            ],
            vec![
                (11, true, "2026-10-23T11:00:00Z"),
                (12, true, "2026-10-23T11:00:00Z"),
            ],
            vec![
                (11, true, "2026-10-23T10:00:00Z"),
                (12, true, "2026-10-23T11:00:00Z"),
            ],
        ] {
            for _ in 0..32 {
                let manager = ProcessManager::new();
                for &(pid, running, started_at) in &records {
                    manager.processes.lock().await.insert(
                        pid,
                        ManagedProcess {
                            generation: u64::from(pid),
                            owner_id: OWNER.into(),
                            stopping: false,
                            exited_at_instant: None,
                            info: ProcessInfo {
                                pid,
                                command: "synthetic".into(),
                                cwd: String::new(),
                                port: Some(PORT),
                                started_at: started_at.into(),
                                exited_at: None,
                                exit_code: None,
                                running,
                            },
                            logs: vec![ProcessLogEntry {
                                id: pid.to_string(),
                                timestamp: 100,
                                stream: "stdout".into(),
                                data: format!("server {pid}"),
                            }],
                            child: None,
                            tree: None,
                        },
                    );
                }
                let pid = manager.get_info_by_port(OWNER, PORT).await.unwrap().pid;
                let logs = manager
                    .get_logs_by_port(OWNER, PORT, Some(99))
                    .await
                    .unwrap();
                let cursor_logs = manager
                    .get_logs_by_port_after_cursor(
                        OWNER,
                        PORT,
                        LogCursor {
                            timestamp: 100,
                            id: Some("old-server-cursor".into()),
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    (
                        pid,
                        logs.iter().map(|log| log.data.as_str()).collect::<Vec<_>>(),
                        cursor_logs
                            .iter()
                            .map(|log| log.data.as_str())
                            .collect::<Vec<_>>()
                    ),
                    (12, vec!["server 12"], vec!["server 12"])
                );
                assert!(manager
                    .get_logs_by_port(OWNER, PORT, Some(100))
                    .await
                    .unwrap()
                    .is_empty());
                assert!(manager.get_info_by_port(OWNER, PORT + 1).await.is_none());
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_terminates_owned_descendants() {
        assert_stop_terminates_owned_descendants("wait").await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_terminates_descendants_after_the_parent_has_been_reaped() {
        assert_stop_terminates_owned_descendants("exit 0").await;
    }

    #[cfg(unix)]
    async fn assert_stop_terminates_owned_descendants(parent_action: &str) {
        let manager = ProcessManager::new();
        let fixture = tempfile::tempdir().unwrap();
        let child_pid_file = fixture.path().join("child.pid");
        let command =
            format!("sleep 60 & child=$!; printf '%s' \"$child\" > \"$1\"; {parent_action}");
        let started = manager
            .start(
                OWNER,
                fixture.path().to_str().unwrap(),
                "sh",
                &["-c", &command, "fixture", child_pid_file.to_str().unwrap()],
            )
            .await
            .unwrap();
        let child_pid: i32 = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(pid) = std::fs::read_to_string(&child_pid_file)
                    .ok()
                    .and_then(|s| s.parse().ok())
                {
                    break pid;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        let stopped = manager.stop(OWNER, started.pid).await;
        let exited = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let state = std::process::Command::new("ps")
                    .args(["-o", "stat=", "-p", &child_pid.to_string()])
                    .output()
                    .unwrap();
                let state = String::from_utf8_lossy(&state.stdout);
                if state.trim().is_empty() || state.trim().starts_with('Z') {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        if exited.is_err() {
            unsafe {
                libc::kill(child_pid, libc::SIGKILL);
            }
        }
        assert!(stopped.unwrap());
        assert!(exited.is_ok(), "Owned descendant survived Stop");
        assert!(manager.list_active(OWNER).await.is_empty());
    }

    #[tokio::test]
    async fn unicode_log_truncation_keeps_subsequent_lines() {
        let processes = Arc::new(Mutex::new(HashMap::new()));
        let pid = 1;
        processes.lock().await.insert(
            pid,
            ManagedProcess {
                generation: 7,
                owner_id: OWNER.into(),
                stopping: false,
                exited_at_instant: None,
                info: ProcessInfo {
                    pid,
                    command: "fixture".into(),
                    cwd: String::new(),
                    port: None,
                    started_at: iso_timestamp(),
                    exited_at: None,
                    exit_code: None,
                    running: false,
                },
                logs: Vec::new(),
                child: None,
                tree: None,
            },
        );
        let prefix = "a".repeat(MAX_LOG_ENTRY_BYTES - 1);
        let input = format!("{prefix}🙂\nListening on localhost:5173\n");
        read_stream(processes.clone(), pid, 7, "stdout", input.as_bytes()).await;
        let procs = processes.lock().await;
        let proc = procs.get(&pid).unwrap();
        assert_eq!(
            (
                proc.logs
                    .iter()
                    .map(|entry| entry.data.as_str())
                    .collect::<Vec<_>>(),
                proc.info.port
            ),
            (
                vec![
                    format!("{prefix}...(truncated)").as_str(),
                    "Listening on localhost:5173"
                ],
                Some(5173)
            )
        );
    }

    #[test]
    fn detect_port_from_localhost() {
        assert_eq!(
            detect_port("Listening on http://localhost:3000"),
            Some(3000)
        );
    }

    #[test]
    fn detect_port_from_127() {
        assert_eq!(detect_port("Server at 127.0.0.1:8080"), Some(8080));
    }

    #[test]
    fn detect_port_from_port_equals() {
        assert_eq!(detect_port("PORT=5173"), Some(5173));
    }

    #[test]
    fn detect_port_rejects_low_ports() {
        assert_eq!(detect_port("localhost:80"), None);
    }

    #[test]
    fn detect_port_no_match() {
        assert_eq!(detect_port("no port here"), None);
    }

    #[tokio::test]
    async fn start_updates_process_state_after_late_exit() {
        let manager = ProcessManager::new();
        let cwd = std::env::temp_dir();
        let cwd = cwd.to_string_lossy().to_string();

        let (command, args): (&str, Vec<&str>) = if cfg!(windows) {
            ("cmd", vec!["/C", "ping 127.0.0.1 -n 4 > NUL"])
        } else {
            ("sh", vec!["-c", "sleep 3"])
        };

        let started = manager
            .start(OWNER, &cwd, command, &args)
            .await
            .expect("process should start");

        tokio::time::sleep(Duration::from_secs(5)).await;

        let process = manager
            .list_all(OWNER)
            .await
            .into_iter()
            .find(|proc| proc.pid == started.pid)
            .expect("started process should be tracked");

        assert!(!process.running);
        assert!(process.exited_at.is_some());
    }

    fn synthetic(owner: &str, pid: u32, generation: u64) -> ManagedProcess {
        ManagedProcess {
            generation,
            owner_id: owner.into(),
            info: ProcessInfo {
                pid,
                command: "synthetic".into(),
                cwd: String::new(),
                port: Some(4000),
                started_at: iso_timestamp(),
                exited_at: None,
                exit_code: None,
                running: true,
            },
            logs: vec![ProcessLogEntry {
                id: pid.to_string(),
                timestamp: 100,
                stream: "stdout".into(),
                data: format!("{owner} log"),
            }],
            child: None,
            tree: None,
            stopping: false,
            exited_at_instant: None,
        }
    }

    #[tokio::test]
    async fn process_operations_are_isolated_by_owner() {
        let manager = ProcessManager::new();
        {
            let mut procs = manager.processes.lock().await;
            procs.insert(11, synthetic("alice", 11, 1));
            procs.insert(12, synthetic("bob", 12, 2));
        }
        let pids = |list: Vec<ProcessInfo>| list.into_iter().map(|p| p.pid).collect::<Vec<_>>();
        assert_eq!(pids(manager.list_all("alice").await), vec![11]);
        assert_eq!(pids(manager.list_active("bob").await), vec![12]);
        assert!(manager.list_all("mallory").await.is_empty());
        assert!(manager.get_logs_by_pid("alice", 12, None).await.is_none());
        assert_eq!(
            manager
                .get_logs_by_pid("bob", 12, None)
                .await
                .unwrap()
                .iter()
                .map(|log| log.data.as_str())
                .collect::<Vec<_>>(),
            vec!["bob log"]
        );
        assert!(manager
            .get_logs_by_port("alice", 4000, None)
            .await
            .unwrap()
            .iter()
            .all(|l| l.data == "alice log"));
        assert!(manager.get_info_by_port("mallory", 4000).await.is_none());
        assert!(!manager.clear_logs("alice", 12).await);
        assert_eq!(manager.stop("alice", 12).await, Ok(false));
        assert_eq!(
            manager
                .get_logs_by_pid("bob", 12, None)
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(manager.clear_logs("bob", 12).await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn output_printed_immediately_before_exit_is_captured_with_its_port() {
        let manager = ProcessManager::new();
        for _ in 0..20 {
            let started = manager
                .start(
                    OWNER,
                    std::env::temp_dir().to_str().unwrap(),
                    "sh",
                    &[
                        "-c",
                        "echo Listening on http://localhost:4321; echo oops >&2",
                    ],
                )
                .await
                .unwrap();
            let logs = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let logs = manager
                        .get_logs_by_pid(OWNER, started.pid, None)
                        .await
                        .unwrap();
                    if logs.len() == 2 {
                        break logs;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("early output must not be dropped");
            let mut data = logs.iter().map(|l| l.data.as_str()).collect::<Vec<_>>();
            data.sort();
            assert_eq!(data, vec!["Listening on http://localhost:4321", "oops"]);
            assert_eq!(
                manager.get_info_by_port(OWNER, 4321).await.map(|p| p.pid),
                Some(started.pid)
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_does_not_hold_the_process_table_while_waiting_for_exit() {
        let manager = ProcessManager::new();
        let started = manager
            .start(
                OWNER,
                std::env::temp_dir().to_str().unwrap(),
                "sh",
                &["-c", "trap '' TERM; while true; do sleep 1; done"],
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let stopper = manager.clone();
        let stop = tokio::spawn(async move { stopper.stop(OWNER, started.pid).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        // The TERM-ignoring process takes the full grace period to die; the table stays usable.
        let listed =
            tokio::time::timeout(Duration::from_millis(250), manager.list_all(OWNER)).await;
        assert!(listed.is_ok(), "process table was locked during stop");
        assert_eq!(stop.await.unwrap(), Ok(true));
        let info = manager.list_all(OWNER).await.pop().unwrap();
        assert!(!info.running);
        assert!(info.exited_at.is_some());
    }

    #[tokio::test]
    async fn exited_processes_are_capped_per_owner_and_expire() {
        let manager = ProcessManager::new();
        // Offsets only move forward from `base`, so a host with a short uptime cannot underflow.
        let base = Instant::now();
        let now = base + EXITED_PROCESS_RETENTION + Duration::from_secs(100);
        let exited_ago = |age: Duration| now - age;
        {
            let mut procs = manager.processes.lock().await;
            for index in 0..(MAX_EXITED_PROCESSES_PER_OWNER as u32 + 5) {
                let mut proc = synthetic("alice", 100 + index, u64::from(index));
                proc.info.running = false;
                proc.exited_at_instant = Some(exited_ago(Duration::from_secs(u64::from(index))));
                procs.insert(100 + index, proc);
            }
            let mut expired = synthetic("bob", 900, 900);
            expired.info.running = false;
            expired.exited_at_instant = Some(exited_ago(
                EXITED_PROCESS_RETENTION + Duration::from_secs(1),
            ));
            procs.insert(900, expired);
            procs.insert(901, synthetic("bob", 901, 901));
            evict_exited(&mut procs, now);
        }
        let mut alice = manager
            .list_all("alice")
            .await
            .into_iter()
            .map(|p| p.pid)
            .collect::<Vec<_>>();
        alice.sort();
        assert_eq!(
            alice,
            (100..100 + MAX_EXITED_PROCESSES_PER_OWNER as u32).collect::<Vec<_>>()
        );
        assert_eq!(
            manager
                .list_all("bob")
                .await
                .into_iter()
                .map(|p| p.pid)
                .collect::<Vec<_>>(),
            vec![901]
        );
    }

    #[tokio::test]
    async fn readers_from_a_recycled_pid_do_not_write_into_the_new_process() {
        let processes: ProcessTable = Arc::new(Mutex::new(HashMap::new()));
        processes.lock().await.insert(5, synthetic("alice", 5, 2));
        processes.lock().await.get_mut(&5).unwrap().logs.clear();
        read_stream(processes.clone(), 5, 1, "stdout", &b"stale line\n"[..]).await;
        assert!(processes.lock().await.get(&5).unwrap().logs.is_empty());
        read_stream(processes.clone(), 5, 2, "stdout", &b"fresh line\n"[..]).await;
        assert_eq!(processes.lock().await.get(&5).unwrap().logs.len(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_stops_running_processes_and_refuses_new_starts() {
        let manager = ProcessManager::new();
        let cwd = std::env::temp_dir();
        let started = manager
            .start(OWNER, cwd.to_str().unwrap(), "sleep", &["60"])
            .await
            .unwrap();
        manager.shutdown().await;
        let info = manager
            .list_all(OWNER)
            .await
            .into_iter()
            .find(|p| p.pid == started.pid)
            .unwrap();
        assert!(!info.running);
        assert!(manager
            .start(OWNER, cwd.to_str().unwrap(), "sleep", &["60"])
            .await
            .is_err());
    }
}
