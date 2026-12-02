//! Which `--permission-mode` an Auto chat launches Claude with.
//!
//! Claude Code's own default is `auto`: routine commands run, anything risky is asked about.
//! Older CLIs only know `acceptEdits`, so the installed CLI's `--help` decides, once per
//! CLI file and version.

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

const HELP_TIMEOUT: Duration = Duration::from_secs(5);
const FAILED_PROBE_RETRY: Duration = Duration::from_secs(60);

#[derive(PartialEq, Eq, Hash, Clone)]
struct CliIdentity {
    bin: String,
    file: Option<(PathBuf, u64, Option<SystemTime>)>,
}

struct Probed {
    supports_auto: bool,
    retry_at: Option<Instant>,
}

/// True when the `--permission-mode` entry of a `claude --help` listing names `auto`.
pub(super) fn help_lists_auto_permission_mode(help: &str) -> bool {
    let mut lines = help.lines();
    let Some(first) = lines.find(|line| line.trim_start().starts_with("--permission-mode")) else {
        return false;
    };
    std::iter::once(first)
        .chain(lines.take_while(|line| {
            let line = line.trim_start();
            !line.starts_with('-') && !line.is_empty()
        }))
        .any(|line| line.contains("\"auto\""))
}

fn cli_identity(bin: &str) -> CliIdentity {
    let candidate = if bin.contains(['/', '\\']) {
        Some(PathBuf::from(bin))
    } else {
        std::env::var_os("PATH").and_then(|paths| {
            std::env::split_paths(&paths)
                .map(|dir| dir.join(bin))
                .find(|path| path.is_file())
        })
    };
    let file = candidate.and_then(|path| {
        let meta = std::fs::metadata(&path).ok()?;
        Some((path, meta.len(), meta.modified().ok()))
    });
    CliIdentity {
        bin: bin.to_owned(),
        file,
    }
}

fn read_help(bin: &str) -> Option<String> {
    let mut child = Command::new(bin)
        .arg("--help")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        stdout.read_to_string(&mut text).ok().map(|_| text)
    });
    let deadline = Instant::now() + HELP_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return reader.join().ok().flatten(),
            Ok(Some(_)) | Err(_) => return None,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

/// `auto` when this Claude CLI supports it, else `acceptEdits`. The CLI is only asked on the
/// first call for a given CLI file and version; a failed probe is retried after a minute.
pub(super) fn default_permission_mode(bin: &str) -> &'static str {
    static CACHE: OnceLock<Mutex<HashMap<CliIdentity, Probed>>> = OnceLock::new();
    let identity = cli_identity(bin);
    let cache = CACHE.get_or_init(Default::default);
    if let Some(known) = cache.lock().ok().and_then(|cache| {
        let probed = cache.get(&identity)?;
        let fresh = probed.retry_at.is_none_or(|at| Instant::now() < at);
        fresh.then_some(probed.supports_auto)
    }) {
        return mode(known);
    }
    let help = read_help(bin);
    let supports_auto = help.as_deref().is_some_and(help_lists_auto_permission_mode);
    if let Ok(mut cache) = cache.lock() {
        cache.insert(
            identity,
            Probed {
                supports_auto,
                retry_at: help.is_none().then(|| Instant::now() + FAILED_PROBE_RETRY),
            },
        );
    }
    mode(supports_auto)
}

fn mode(supports_auto: bool) -> &'static str {
    if supports_auto {
        "auto"
    } else {
        "acceptEdits"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CURRENT: &str = r#"  --output-format <format>              Output format (choices: "text", "json",
                                        "stream-json")
  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: "acceptEdits", "auto",
                                        "bypassPermissions", "manual",
                                        "dontAsk", "plan")
  --permission-prompts <target>         Who answers: "host" or "none"
"#;

    #[test]
    fn auto_listed_in_a_wrapped_permission_mode_entry_is_supported() {
        assert!(help_lists_auto_permission_mode(CURRENT));
    }

    #[test]
    fn older_help_without_auto_is_not_supported() {
        let old = CURRENT.replace("\"auto\",", "");
        assert!(!help_lists_auto_permission_mode(&old));
    }

    #[test]
    fn auto_in_the_next_option_does_not_count() {
        let help = "  --permission-mode <mode>   Mode (choices: \"acceptEdits\", \"plan\")\n  --other <x>   Choose \"auto\" here\n";
        assert!(!help_lists_auto_permission_mode(help));
    }

    #[test]
    fn auto_on_the_same_line_as_the_flag_counts() {
        let help = "  --permission-mode <mode>   Mode (choices: \"acceptEdits\", \"auto\")\n  --other <x>  y\n";
        assert!(help_lists_auto_permission_mode(help));
    }

    #[test]
    fn help_without_the_flag_or_empty_output_is_not_supported() {
        assert_eq!(
            [
                help_lists_auto_permission_mode(""),
                help_lists_auto_permission_mode("  --model <m>  \"auto\"\n"),
            ],
            [false, false]
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_cli_is_asked_once_per_file_and_failures_fall_back_to_accept_edits() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let counter = dir.path().join("calls");
        let script = |name: &str, body: &str| {
            let path = dir.path().join(name);
            std::fs::write(
                &path,
                format!("#!/bin/sh\necho x >> '{}'\n{body}", counter.display()),
            )
            .unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path.to_str().unwrap().to_owned()
        };
        let modern = script("modern", &format!("cat <<'EOF'\n{CURRENT}EOF\n"));
        let broken = script("broken", "exit 3\n");
        let results = [
            default_permission_mode(&modern),
            default_permission_mode(&modern),
            default_permission_mode(&broken),
            default_permission_mode(&broken),
            default_permission_mode("/nonexistent/claude"),
        ];
        let calls = std::fs::read_to_string(&counter).unwrap().lines().count();
        assert_eq!(
            (results, calls),
            (
                ["auto", "auto", "acceptEdits", "acceptEdits", "acceptEdits"],
                2
            )
        );
    }
}
