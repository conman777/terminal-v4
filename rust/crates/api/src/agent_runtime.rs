use std::path::{Path, PathBuf};
use tokio::process::Command;

pub(crate) struct BuiltinCli {
    pub id: &'static str,
    pub label: &'static str,
    pub login: &'static str,
    pub help: &'static str,
}

impl BuiltinCli {
    pub(crate) fn command(&self) -> &'static str {
        match self.id {
            "copilot-cli" => "copilot",
            "pi-cli" => "pi",
            id => id,
        }
    }
}

/// Command-line agents Terminal v4 knows how to find, launch and describe.
pub(crate) const BUILTIN_CLIS: [BuiltinCli; 9] = [
    BuiltinCli {
        id: "codex",
        label: "Codex",
        login: "codex login",
        help: "Uses local Codex. If sign-in is needed, run codex login in a terminal on this computer.",
    },
    BuiltinCli {
        id: "claude",
        label: "Claude Code",
        login: "claude auth login",
        help: "Uses local Claude Code. If sign-in is needed, run claude auth login in a terminal on this computer.",
    },
    BuiltinCli {
        id: "gemini",
        label: "Gemini CLI",
        login: "gemini",
        help: "Uses local Gemini CLI. Run gemini in a terminal on this computer to sign in.",
    },
    BuiltinCli {
        id: "agy",
        label: "Antigravity",
        login: "agy",
        help: "Uses local Antigravity. Run agy in a terminal on this computer to sign in.",
    },
    BuiltinCli {
        id: "opencode",
        label: "OpenCode",
        login: "opencode auth login",
        help: "Uses local OpenCode. Run opencode auth login in a terminal on this computer to add a provider.",
    },
    BuiltinCli {
        id: "grok",
        label: "Grok CLI",
        login: "grok login",
        help: "Uses local Grok. Run grok login in a terminal on this computer to sign in.",
    },
    BuiltinCli {
        id: "copilot-cli",
        label: "GitHub Copilot CLI",
        login: "copilot login",
        help: "Run copilot login on this computer to sign in to GitHub Copilot CLI.",
    },
    BuiltinCli {
        id: "kiro-cli",
        label: "Kiro CLI",
        login: "kiro-cli login",
        help: "Run kiro-cli login on this computer to sign in to Kiro CLI.",
    },
    BuiltinCli {
        id: "pi-cli",
        label: "Pi",
        login: "pi",
        help: "Start Pi on this computer, then enter /login to connect a provider.",
    },
];

pub(crate) fn builtin_cli(id: &str) -> Option<&'static BuiltinCli> {
    BUILTIN_CLIS.iter().find(|cli| cli.id == id)
}

pub(crate) fn supported_task_provider(provider: &str) -> bool {
    ["claude", "codex"].contains(&provider) || crate::v4_agent::supports_tasks(provider)
}

pub(crate) fn task_command(
    provider: &str,
    prompt: &str,
    model: Option<&str>,
    cwd: &Path,
) -> Result<Command, String> {
    if !["claude", "codex"].contains(&provider) {
        return Err("Unsupported task provider".into());
    }
    if prompt.trim().is_empty()
        || prompt.chars().any(|value| value == char::from(0))
        || prompt.chars().count() > 50_000
    {
        return Err("Invalid task prompt".into());
    }
    if model.is_some_and(|model| {
        model.trim().is_empty()
            || model.chars().count() > 200
            || model.chars().any(char::is_control)
    }) {
        return Err("Invalid model".into());
    }
    let command = native_command(provider)
        .ok_or_else(|| format!("{provider} is not installed on this host"))?;
    build_task_command(command, provider, prompt, model, cwd)
}

fn build_task_command(
    mut command: Command,
    provider: &str,
    prompt: &str,
    model: Option<&str>,
    cwd: &Path,
) -> Result<Command, String> {
    command.current_dir(cwd).kill_on_drop(true);
    match provider {
        "claude" => {
            command.args(["-p", "--output-format", "stream-json", "--verbose"]);
            if let Some(model) = model {
                command.args(["--model", model]);
            }
            command.args(["--", prompt]);
        }
        "codex" => {
            command.args(["exec", "--json", "--sandbox", "workspace-write"]);
            if let Some(model) = model {
                command.args(["--model", model]);
            }
            command.args(["--", prompt]);
        }
        _ => unreachable!(),
    }
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_task_commands_preserve_prompt_as_an_argument_and_use_provider_tools() {
        let prompt = "Inspect the repo; literal $(command) & text";
        let directory = Path::new(".");
        let expected = [
            (
                "claude",
                vec![
                    "-p",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--",
                    prompt,
                ],
            ),
            (
                "codex",
                vec![
                    "exec",
                    "--json",
                    "--sandbox",
                    "workspace-write",
                    "--",
                    prompt,
                ],
            ),
        ];
        for (provider, arguments) in expected {
            let command =
                build_task_command(Command::new(provider), provider, prompt, None, directory)
                    .unwrap();
            let actual: Vec<_> = command
                .as_std()
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
            assert_eq!(actual, arguments);
            assert_eq!(command.as_std().get_current_dir(), Some(directory));
        }
    }

    #[test]
    fn native_task_commands_reject_unknown_providers_and_invalid_models() {
        assert!(task_command("shell", "task", None, Path::new(".")).is_err());
        assert!(task_command("codex", "task", Some("bad\nmodel"), Path::new(".")).is_err());
    }
}

pub(crate) fn native_command_in(
    provider: &str,
    directories: &[std::path::PathBuf],
    windows: bool,
) -> Option<Command> {
    let program = if provider == "node" {
        "node"
    } else {
        builtin_cli(provider)?.command()
    };
    let filename = if windows {
        format!("{program}.exe")
    } else {
        program.to_owned()
    };
    for directory in directories {
        let executable = directory.join(&filename);
        if executable.is_file() {
            return Some(Command::new(executable));
        }
    }
    if windows && ["codex", "gemini"].contains(&provider) {
        let relative = if provider == "codex" {
            "node_modules/@openai/codex/bin/codex.js"
        } else {
            "node_modules/@google/gemini-cli/dist/index.js"
        };
        for directory in directories {
            let script = directory.join(relative);
            if script.is_file() {
                let mut command = native_command_in("node", directories, windows)?;
                command.arg(script);
                return Some(command);
            }
        }
    }
    None
}

#[cfg(test)]
mod resolution_tests {
    use super::*;
    #[test]
    fn windows_npm_codex_uses_node_without_a_command_shell() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("node_modules/@openai/codex/bin/codex.js");
        std::fs::create_dir_all(script.parent().unwrap()).unwrap();
        std::fs::write(&script, "// fixture").unwrap();
        std::fs::write(root.path().join("node.exe"), "fixture").unwrap();
        std::fs::write(root.path().join("codex.cmd"), "unsafe shell wrapper").unwrap();
        let command = native_command_in("codex", &[root.path().into()], true).unwrap();
        assert_eq!(command.as_std().get_program(), root.path().join("node.exe"));
        assert_eq!(
            command.as_std().get_args().collect::<Vec<_>>(),
            vec![script.as_os_str()]
        );
    }
    #[test]
    fn windows_does_not_treat_arbitrary_shell_wrappers_as_native_executables() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("hermes.cmd"), "fixture").unwrap();
        std::fs::write(root.path().join("hermes.ps1"), "fixture").unwrap();
        assert!(native_command_in("hermes", &[root.path().into()], true).is_none());
    }
}

/// Where user-level installers put command-line agents when the app was not started from a login shell.
fn common_install_directories(home: Option<&Path>) -> Vec<PathBuf> {
    let mut directories = Vec::new();
    if let Some(home) = home {
        for relative in [".local/bin", ".opencode/bin", ".lmstudio/bin"] {
            directories.push(home.join(relative));
        }
    }
    for absolute in ["/opt/homebrew/bin", "/usr/local/bin"] {
        directories.push(PathBuf::from(absolute));
    }
    directories
}

fn user_home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn search_directories() -> Vec<PathBuf> {
    let mut directories: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|paths| {
            std::env::split_paths(&paths)
                .filter(|path| path.is_absolute())
                .collect()
        })
        .unwrap_or_default();
    for directory in common_install_directories(user_home().as_deref()) {
        if !directories.contains(&directory) {
            directories.push(directory);
        }
    }
    directories
}

fn binary_override(provider: &str) -> Option<PathBuf> {
    let variable = match provider {
        "codex" => "CODEX_BIN",
        "gemini" => "GEMINI_BIN",
        "agy" => "AGY_BIN",
        "opencode" => "OPENCODE_BIN",
        "grok" => "GROK_BIN",
        _ => return None,
    };
    let value = PathBuf::from(std::env::var_os(variable).filter(|value| !value.is_empty())?);
    (provider == "codex" || (value.is_absolute() && value.is_file())).then_some(value)
}

pub(crate) fn native_command(provider: &str) -> Option<Command> {
    if let Some(binary) = binary_override(provider) {
        return Some(Command::new(binary));
    }
    native_command_in(provider, &search_directories(), cfg!(windows))
}

/// Why a user-configured command cannot be launched safely. Only a bare program name or an absolute
/// path passes, and the value is never handed to a shell.
pub(crate) fn validate_command(command: &str) -> Result<(), &'static str> {
    if command.is_empty() || command.chars().count() > 300 {
        return Err("Command must be 1-300 characters");
    }
    if command != command.trim() || command.chars().any(char::is_control) {
        return Err("Command must not have surrounding whitespace or control characters");
    }
    let path = Path::new(command);
    if path.is_absolute() {
        let allowed = |value: char| {
            value.is_alphanumeric()
                || matches!(value, '.' | '_' | '-' | '+' | '/' | ' ' | '@')
                || (cfg!(windows) && matches!(value, '\\' | ':'))
        };
        if !command.chars().all(allowed)
            || path
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return Err("Command path contains unsupported characters");
        }
        return Ok(());
    }
    let name_ok = command
        .chars()
        .all(|value| value.is_ascii_alphanumeric() || matches!(value, '.' | '_' | '-' | '+'));
    if !name_ok || command.starts_with('-') || command == "." || command == ".." {
        return Err("Command must be a program name or an absolute path without shell characters");
    }
    Ok(())
}

pub(crate) fn custom_command_in(
    command: &str,
    directories: &[PathBuf],
    windows: bool,
) -> Option<Command> {
    validate_command(command).ok()?;
    let path = Path::new(command);
    if path.is_absolute() {
        return path.is_file().then(|| Command::new(path));
    }
    let filename = if windows {
        format!("{command}.exe")
    } else {
        command.to_owned()
    };
    directories
        .iter()
        .map(|directory| directory.join(&filename))
        .find(|candidate| candidate.is_file())
        .map(Command::new)
}

pub(crate) fn custom_command(command: &str) -> Option<Command> {
    custom_command_in(command, &search_directories(), cfg!(windows))
}

fn credential_file(path: PathBuf) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() > 2)
}

fn environment_value(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|value| !value.is_empty())
}

/// Reads only small local credential markers and never contacts the provider.
/// `None` means this host cannot tell (keychains and unknown storage count as unknown).
pub(crate) fn local_auth_status(provider: &str) -> Option<bool> {
    local_auth_status_in(provider, user_home().as_deref(), &environment_value)
}

pub(crate) fn local_auth_status_in(
    provider: &str,
    home: Option<&Path>,
    environment: &dyn Fn(&str) -> bool,
) -> Option<bool> {
    let in_home = |relative: &str| home.map(|home| home.join(relative));
    let signed_in = match provider {
        "codex" => {
            environment("OPENAI_API_KEY")
                || in_home(".codex/auth.json").is_some_and(credential_file)
        }
        "claude" => {
            environment("ANTHROPIC_API_KEY")
                || in_home(".claude/.credentials.json").is_some_and(credential_file)
                || in_home(".claude.json").is_some_and(|path| {
                    std::fs::metadata(&path).is_ok_and(|metadata| metadata.len() <= 2_000_000)
                        && std::fs::read_to_string(path)
                            .is_ok_and(|text| text.contains("\"oauthAccount\""))
                })
        }
        "gemini" => {
            environment("GEMINI_API_KEY")
                || environment("GOOGLE_API_KEY")
                || in_home(".gemini/oauth_creds.json").is_some_and(credential_file)
        }
        "opencode" => in_home(".local/share/opencode/auth.json").is_some_and(|path| {
            std::fs::metadata(&path).is_ok_and(|metadata| metadata.len() <= 1_000_000)
                && std::fs::read_to_string(path)
                    .ok()
                    .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                    .and_then(|value| value.as_object().map(|object| !object.is_empty()))
                    .unwrap_or(false)
        }),
        "grok" => {
            environment("XAI_API_KEY") || in_home(".grok/auth.json").is_some_and(credential_file)
        }
        _ => false,
    };
    signed_in.then_some(true)
}

pub(crate) fn native_launch_command(command: &Command) -> Option<String> {
    let parts = std::iter::once(command.as_std().get_program()).chain(command.as_std().get_args());
    let mut quoted = Vec::new();
    for value in parts {
        let value = value.to_str()?;
        if value.chars().any(char::is_control) {
            return None;
        }
        if cfg!(windows) {
            if value.contains(['"', '%', '!']) {
                return None;
            }
            quoted.push(format!("\"{value}\""));
        } else {
            quoted.push(format!("'{}'", value.replace(char::from(39), "'\"'\"'")));
        }
    }
    Some(quoted.join(" "))
}

#[cfg(test)]
mod cli_resolution_tests {
    use super::*;

    fn touch(directory: &Path, name: &str) -> PathBuf {
        let path = directory.join(name);
        std::fs::write(&path, "fixture").unwrap();
        path
    }

    #[test]
    fn built_in_cli_table_lists_agents_with_their_login_commands() {
        assert_eq!(
            BUILTIN_CLIS
                .iter()
                .map(|cli| (cli.id, cli.label, cli.login))
                .collect::<Vec<_>>(),
            vec![
                ("codex", "Codex", "codex login"),
                ("claude", "Claude Code", "claude auth login"),
                ("gemini", "Gemini CLI", "gemini"),
                ("agy", "Antigravity", "agy"),
                ("opencode", "OpenCode", "opencode auth login"),
                ("grok", "Grok CLI", "grok login"),
                ("copilot-cli", "GitHub Copilot CLI", "copilot login"),
                ("kiro-cli", "Kiro CLI", "kiro-cli login"),
                ("pi-cli", "Pi", "pi"),
            ]
        );
        assert!(builtin_cli("grok").is_some() && builtin_cli("hermes").is_none());
    }

    #[test]
    fn every_built_in_cli_resolves_from_an_install_directory_and_unknown_names_do_not() {
        let root = tempfile::tempdir().unwrap();
        for cli in &BUILTIN_CLIS {
            touch(root.path(), cli.login.split_whitespace().next().unwrap());
        }
        touch(root.path(), "hermes");
        for cli in &BUILTIN_CLIS {
            let command = native_command_in(cli.id, &[root.path().into()], false).unwrap();
            assert_eq!(
                command.as_std().get_program(),
                root.path()
                    .join(cli.login.split_whitespace().next().unwrap())
            );
        }
        assert!(native_command_in("hermes", &[root.path().into()], false).is_none());
        assert!(native_command_in("grok", &[], false).is_none());
    }

    #[test]
    fn common_install_directories_cover_user_and_package_manager_locations() {
        assert_eq!(
            common_install_directories(Some(Path::new("/home/u"))),
            vec![
                PathBuf::from("/home/u/.local/bin"),
                PathBuf::from("/home/u/.opencode/bin"),
                PathBuf::from("/home/u/.lmstudio/bin"),
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
            ]
        );
        assert_eq!(
            common_install_directories(None),
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin")
            ]
        );
    }

    #[test]
    fn custom_commands_must_be_safe_names_or_absolute_paths() {
        for valid in [
            "my-tool",
            "tool_1.2+x",
            "/usr/local/bin/tool",
            "/Applications/My App/bin/tool",
        ] {
            assert_eq!(validate_command(valid), Ok(()), "{valid}");
        }
        for invalid in [
            "",
            " tool",
            "tool ",
            "a b",
            "a;b",
            "a&&b",
            "a|b",
            "$(x)",
            "`x`",
            "a>b",
            "a*b",
            "~/tool",
            "./tool",
            "bin/tool",
            "-flag",
            "..",
            "/usr/../bin/x",
            "/tmp/a;b",
            "/tmp/$HOME",
            "a\nb",
        ] {
            assert!(validate_command(invalid).is_err(), "{invalid:?}");
        }
        assert!(validate_command(&"a".repeat(301)).is_err());
    }

    #[test]
    fn custom_commands_resolve_by_name_or_absolute_path_only_when_they_exist() {
        let root = tempfile::tempdir().unwrap();
        let tool = touch(root.path(), "mytool");
        let by_name = custom_command_in("mytool", &[root.path().into()], false).unwrap();
        assert_eq!(by_name.as_std().get_program(), tool.as_os_str());
        let by_path = custom_command_in(tool.to_str().unwrap(), &[], false).unwrap();
        assert_eq!(by_path.as_std().get_program(), tool.as_os_str());
        assert!(custom_command_in("absent", &[root.path().into()], false).is_none());
        assert!(custom_command_in("bad;name", &[root.path().into()], false).is_none());
        assert!(custom_command_in("/no/such/file", &[], false).is_none());
    }

    fn status(provider: &str, home: &Path, environment: &[&str]) -> Option<bool> {
        let environment: Vec<String> = environment.iter().map(|name| name.to_string()).collect();
        local_auth_status_in(provider, Some(home), &|name| {
            environment.iter().any(|set| set == name)
        })
    }

    #[test]
    fn local_auth_status_is_true_only_for_known_credentials_and_unknown_otherwise() {
        let home = tempfile::tempdir().unwrap();
        for provider in [
            "codex", "claude", "gemini", "agy", "opencode", "grok", "custom",
        ] {
            assert_eq!(
                status(provider, home.path(), &[]),
                None,
                "{provider} without credentials"
            );
        }
        assert_eq!(
            status("codex", home.path(), &["OPENAI_API_KEY"]),
            Some(true)
        );
        assert_eq!(
            status("claude", home.path(), &["ANTHROPIC_API_KEY"]),
            Some(true)
        );
        assert_eq!(
            status("gemini", home.path(), &["GEMINI_API_KEY"]),
            Some(true)
        );
        assert_eq!(status("grok", home.path(), &["XAI_API_KEY"]), Some(true));
        assert_eq!(
            status("agy", home.path(), &["OPENAI_API_KEY", "XAI_API_KEY"]),
            None
        );
        let write = |relative: &str, text: &str| {
            let path = home.path().join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(".codex/auth.json", "{\"tokens\":{}}");
        write(".claude/.credentials.json", "{\"claudeAiOauth\":{}}");
        write(".gemini/oauth_creds.json", "{\"access_token\":\"x\"}");
        write(".grok/auth.json", "{\"token\":\"x\"}");
        write(
            ".local/share/opencode/auth.json",
            "{\"openrouter\":{\"type\":\"api\"}}",
        );
        for provider in ["codex", "claude", "gemini", "grok", "opencode"] {
            assert_eq!(status(provider, home.path(), &[]), Some(true), "{provider}");
        }
        assert_eq!(status("agy", home.path(), &[]), None);
    }

    #[test]
    fn auth_markers_that_do_not_prove_a_sign_in_stay_unknown() {
        let home = tempfile::tempdir().unwrap();
        let write = |relative: &str, text: &str| {
            let path = home.path().join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(".grok/auth.json.lock", "");
        write(".grok/config.toml", "model = 'x'");
        write(".local/share/opencode/auth.json", "{}");
        write(".claude.json", "{\"projects\":{}}");
        write(".codex/auth.json", "{}");
        for provider in ["grok", "opencode", "claude", "codex"] {
            assert_eq!(status(provider, home.path(), &[]), None, "{provider}");
        }
        write(
            ".claude.json",
            "{\"oauthAccount\":{\"emailAddress\":\"a@b\"}}",
        );
        assert_eq!(status("claude", home.path(), &[]), Some(true));
    }
}
