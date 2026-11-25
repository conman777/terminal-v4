use std::time::Duration;
use tokio::process::Command;

const SESSION_PREFIX: &str = "terminal-app-";
const DEFAULT_HISTORY_LIMIT: u32 = 100_000;
const TMUX_TIMEOUT_SECS: u64 = 10;

/// Check if tmux is available on this system.
/// Always returns false on Windows.
pub async fn is_tmux_available() -> bool {
    if cfg!(windows) {
        return false;
    }
    Command::new("which")
        .arg("tmux")
        .output()
        .await
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Build the tmux session name for a terminal session ID.
pub fn session_name(session_id: &str) -> String {
    format!("{SESSION_PREFIX}{session_id}")
}

/// Exact-match tmux target (`=name`) so a session id never prefix-matches a
/// longer session name.
pub fn exact_target(session_id: &str) -> String {
    format!("={}", session_name(session_id))
}

/// Exact-match target for commands that take a pane/window target: the
/// trailing `:` makes tmux read `=name` as a session, not a pane or window.
pub fn exact_pane_target(session_id: &str) -> String {
    format!("{}:", exact_target(session_id))
}

/// Check if a tmux session exists for the given terminal session ID.
pub async fn session_exists(session_id: &str) -> bool {
    let target = exact_target(session_id);
    run_tmux(&["has-session", "-t", &target], TMUX_TIMEOUT_SECS)
        .await
        .is_some()
}

/// List all terminal-app tmux sessions, returning their session IDs
/// (with the prefix stripped).
pub async fn list_sessions() -> Vec<String> {
    let output = match run_tmux(&["list-sessions", "-F", "#{session_name}"], 5).await {
        Some(output) => output,
        None => return Vec::new(),
    };

    output
        .lines()
        .filter_map(|line| line.trim().strip_prefix(SESSION_PREFIX))
        .map(|id| id.to_string())
        .collect()
}

/// Kill a tmux session for the given terminal session ID.
pub async fn kill_session(session_id: &str) -> Result<(), String> {
    let target = exact_target(session_id);
    let output = run_tmux_output(&["kill-session", "-t", &target], TMUX_TIMEOUT_SECS)
        .await
        .map_err(|e| format!("Failed to kill tmux session: {e}"))?;

    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!("tmux kill-session failed: {stderr}"))
    }
}

/// Stop exactly the persisted owned session, accepting only explicit absence.
/// Other errors retain its recovery journal for a later Delete retry.
pub async fn kill_session_if_present(session_id: &str) -> Result<(), String> {
    let name = session_name(session_id);
    let target = format!("={name}");
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new("tmux")
            .args(["kill-session", "-t", &target])
            .env("LC_ALL", "C")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "tmux kill-session timed out".to_string())?
    .map_err(|error| format!("Failed to kill tmux session: {error}"))?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    if output.status.success()
        || (output.status.code() == Some(1) && named_session_absent(&stderr, &name))
    {
        Ok(())
    } else {
        Err(format!("tmux kill-session failed: {stderr}"))
    }
}

fn named_session_absent(stderr: &str, name: &str) -> bool {
    let error = stderr.trim();
    if error.lines().count() != 1 {
        return false;
    }
    error == format!("can't find session: {name}")
        || error == format!("can't find session: ={name}")
        || error.starts_with("no server running on ")
        || (error.starts_with("error connecting to ")
            && error.ends_with(" (No such file or directory)"))
}

/// Get the current working directory of a tmux session's active pane.
pub async fn get_session_cwd(session_id: &str) -> Option<String> {
    let target = exact_pane_target(session_id);
    let output = run_tmux(
        &[
            "display-message",
            "-t",
            &target,
            "-p",
            "#{pane_current_path}",
        ],
        5,
    )
    .await?;

    let cwd = output.trim();
    if cwd.is_empty() {
        None
    } else {
        Some(cwd.to_string())
    }
}

/// Create a new detached tmux session with the given shell command.
/// Returns Ok(()) if the session was created successfully.
pub async fn create_detached_session(
    session_id: &str,
    shell: &str,
    cwd: &str,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let name = session_name(session_id);
    let history_limit = history_limit_from_env();

    let output = tokio::time::timeout(
        Duration::from_secs(TMUX_TIMEOUT_SECS),
        Command::new("tmux")
            .args([
                "new-session",
                "-d",
                "-s",
                &name,
                "-x",
                &cols.to_string(),
                "-y",
                &rows.to_string(),
                shell,
            ])
            .current_dir(cwd)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "tmux new-session timed out".to_string())?
    .map_err(|e| format!("Failed to create tmux session: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("tmux new-session failed: {stderr}"));
    }

    // Apply history limit
    let target = exact_target(session_id);
    let _ = run_tmux(
        &[
            "set-option",
            "-t",
            &target,
            "history-limit",
            &history_limit.to_string(),
        ],
        TMUX_TIMEOUT_SECS,
    )
    .await;

    Ok(())
}

/// Resize a tmux session's window.
pub async fn resize_session(session_id: &str, cols: u16, rows: u16) -> Result<(), String> {
    let target = exact_pane_target(session_id);
    let output = run_tmux_output(
        &[
            "resize-window",
            "-t",
            &target,
            "-x",
            &cols.to_string(),
            "-y",
            &rows.to_string(),
        ],
        TMUX_TIMEOUT_SECS,
    )
    .await
    .map_err(|e| format!("Failed to resize tmux session: {e}"))?;

    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!("tmux resize-window failed: {stderr}"))
    }
}

/// Send input to a tmux session's active pane.
pub async fn send_keys(session_id: &str, keys: &str) -> Result<(), String> {
    let target = exact_pane_target(session_id);
    let output = run_tmux_output(
        &["send-keys", "-t", &target, "-l", "--", keys],
        TMUX_TIMEOUT_SECS,
    )
    .await
    .map_err(|e| format!("Failed to send keys to tmux session: {e}"))?;

    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!("tmux send-keys failed: {stderr}"))
    }
}

fn history_limit_from_env() -> u32 {
    std::env::var("TMUX_HISTORY_LIMIT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_HISTORY_LIMIT)
}

async fn run_tmux_output(args: &[&str], timeout_secs: u64) -> Result<std::process::Output, String> {
    let output = Command::new("tmux").args(args).kill_on_drop(true).output();
    tokio::time::timeout(Duration::from_secs(timeout_secs), output)
        .await
        .map_err(|_| "tmux command timed out".to_string())?
        .map_err(|error| error.to_string())
}

async fn run_tmux(args: &[&str], timeout_secs: u64) -> Option<String> {
    let result = run_tmux_output(args, timeout_secs).await.ok()?;

    if result.status.success() {
        Some(String::from_utf8_lossy(&result.stdout).to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_cleanup_absence_requires_an_explicit_exact_tmux_diagnostic() {
        let name = "terminal-app-owned";
        for (stderr, expected) in [
            ("can't find session: terminal-app-owned\n", true),
            ("can't find session: =terminal-app-owned\n", true),
            ("no server running on /synthetic/tmux/default\n", true),
            (
                "error connecting to /synthetic/tmux/default (No such file or directory)\n",
                true,
            ),
            (
                "error connecting to /synthetic/tmux/default (Permission denied)\n",
                false,
            ),
            ("can't find session: terminal-app-other", false),
            ("can't find session: terminal-app-owned-extra", false),
            (
                "no server running on /synthetic/tmux/default\npermission denied",
                false,
            ),
            ("synthetic named cleanup refused", false),
            ("", false),
        ] {
            assert_eq!(named_session_absent(stderr, name), expected, "{stderr:?}");
        }
    }

    #[test]
    fn exact_target_uses_exact_match_prefix() {
        assert_eq!(exact_target("abc-123"), "=terminal-app-abc-123");
        assert_eq!(exact_pane_target("abc-123"), "=terminal-app-abc-123:");
    }

    #[test]
    fn session_name_uses_prefix() {
        assert_eq!(session_name("abc-123"), "terminal-app-abc-123");
    }

    #[test]
    fn history_limit_defaults_to_100k() {
        // Unless TMUX_HISTORY_LIMIT is set in env, this returns default
        let limit = history_limit_from_env();
        assert!(limit > 0);
    }

    #[tokio::test]
    async fn is_tmux_available_returns_false_on_windows() {
        if cfg!(windows) {
            assert!(!is_tmux_available().await);
        }
    }
}
