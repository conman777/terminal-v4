//! Finds a folder's dev server command and runs it in a normal V4 terminal, so the
//! Browser panel can open the app. The first run per folder is confirmed by the user;
//! later runs start by themselves while the confirmed command is unchanged.
use crate::{
    auth::{self, AuthenticatedUser},
    state::{AppState, HistoryQuery},
    terminal::{self, TerminalCreateOptions},
    ApiError,
};
use axum::{
    extract::{Query, State},
    http::StatusCode,
    routing::{get, post},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

/// V4's own server, app, phone gateway and Tailscale Serve ports.
pub(crate) const RESERVED_PORTS: [u16; 4] = [3020, 3030, 3040, 8080];
const PREFERRED_SCRIPTS: [&str; 4] = ["dev", "start", "serve", "preview"];
/// A shell with no child process this long after start means the command already ended.
const EXIT_GRACE: Duration = Duration::from_secs(5);
const LAST_LINES: usize = 12;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/dev-servers", get(status))
        .route("/api/dev-servers/start", post(start))
        .route("/api/dev-servers/stop", post(stop))
        .route("/api/dev-servers/remembered", axum::routing::delete(forget))
}

pub(crate) fn reserved_port(port: u16, own_port: u16) -> bool {
    port == 0 || port == own_port || RESERVED_PORTS.contains(&port)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Suggestion {
    /// What the user confirms, e.g. `npm run dev`.
    pub command: String,
    pub cwd: PathBuf,
    /// `cwd` relative to the thread folder; empty when they are the same.
    pub relative_cwd: String,
    pub port: Option<u16>,
    /// The port was set by a launch config or a `--port` flag rather than guessed.
    pub port_explicit: bool,
    pub source: &'static str,
    pub name: String,
}

impl Suggestion {
    /// The text typed into the terminal. V4's own `PORT` must not leak into the app.
    fn typed(&self) -> String {
        match (self.source, self.port) {
            ("launch.json", Some(port)) => format!("env PORT={port} {}", self.command),
            _ => format!("env -u PORT {}", self.command),
        }
    }

    fn blocked(&self, own_port: u16) -> Option<String> {
        let port = self.port.filter(|_| self.port_explicit)?;
        reserved_port(port, own_port).then(|| {
            format!("This app is set to use port {port}, which V4 needs. Change its port to start it here.")
        })
    }
}

// ---------- Detection ----------

#[derive(Deserialize)]
struct LaunchFile {
    #[serde(default)]
    configurations: Vec<LaunchConfig>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LaunchConfig {
    name: Option<String>,
    runtime_executable: Option<String>,
    #[serde(default)]
    runtime_args: Vec<String>,
    port: Option<u16>,
    cwd: Option<String>,
}

pub(crate) fn suggest(folder: &Path) -> Option<Suggestion> {
    from_launch_config(folder).or_else(|| from_package_json(folder))
}

fn plain_text(value: &str, max: usize) -> bool {
    value.chars().count() <= max && !value.chars().any(char::is_control)
}

pub(crate) fn shell_quote(value: &str) -> String {
    let safe = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-./:=@%+,".contains(c));
    if safe {
        value.to_owned()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

fn inside(folder: &Path, relative: Option<&str>) -> Option<PathBuf> {
    let Some(relative) = relative.filter(|value| !value.trim().is_empty()) else {
        return Some(folder.to_path_buf());
    };
    let candidate = std::fs::canonicalize(folder.join(relative)).ok()?;
    (candidate.starts_with(folder) && candidate.is_dir()).then_some(candidate)
}

fn relative_label(folder: &Path, cwd: &Path) -> String {
    cwd.strip_prefix(folder)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn from_launch_config(folder: &Path) -> Option<Suggestion> {
    let text = std::fs::read(folder.join(".claude").join("launch.json")).ok()?;
    let file: LaunchFile = serde_json::from_slice(&text).ok()?;
    let config = file.configurations.into_iter().find(|config| {
        config
            .runtime_executable
            .as_deref()
            .is_some_and(|exe| !exe.trim().is_empty())
    })?;
    let exe = config.runtime_executable?;
    if !plain_text(&exe, 512)
        || config.runtime_args.len() > 64
        || !config.runtime_args.iter().all(|arg| plain_text(arg, 1000))
    {
        return None;
    }
    let cwd = inside(folder, config.cwd.as_deref())?;
    let command = std::iter::once(exe.trim())
        .chain(config.runtime_args.iter().map(String::as_str))
        .map(shell_quote)
        .collect::<Vec<_>>()
        .join(" ");
    let name = config
        .name
        .filter(|name| plain_text(name, 80) && !name.trim().is_empty())
        .unwrap_or_else(|| command.clone());
    Some(Suggestion {
        relative_cwd: relative_label(folder, &cwd),
        command,
        cwd,
        port: config.port,
        port_explicit: config.port.is_some(),
        source: "launch.json",
        name,
    })
}

fn read_package(dir: &Path) -> Option<Value> {
    let bytes = std::fs::read(dir.join("package.json")).ok()?;
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .filter(Value::is_object)
}

fn script<'a>(package: &'a Value, name: &str) -> Option<&'a str> {
    package["scripts"][name]
        .as_str()
        .filter(|body| !body.trim().is_empty())
}

fn from_package_json(folder: &Path) -> Option<Suggestion> {
    let root = read_package(folder);
    let preferred = root.as_ref().and_then(|package| {
        PREFERRED_SCRIPTS
            .iter()
            .find_map(|name| script(package, name).map(|body| (*name, body.to_owned())))
    });
    let (dir, package, name, body) = match (preferred, root) {
        (Some((name, body)), Some(package)) => (folder.to_path_buf(), package, name, body),
        _ => {
            let mut found = workspace_packages(folder)
                .into_iter()
                .filter_map(|dir| {
                    let package = read_package(&dir)?;
                    let body = script(&package, "dev")?.to_owned();
                    Some((dir, package, body))
                })
                .collect::<Vec<_>>();
            if found.len() != 1 {
                return None;
            }
            let (dir, package, body) = found.remove(0);
            (dir, package, "dev", body)
        }
    };
    let manager = package_manager(folder, &dir, &package);
    let (port, port_explicit) = guess_port(&body, &package);
    Some(Suggestion {
        command: format!("{manager} run {name}"),
        relative_cwd: relative_label(folder, &dir),
        cwd: dir,
        port,
        port_explicit,
        source: "package.json",
        name: name.to_owned(),
    })
}

fn workspace_packages(folder: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    for group in ["apps", "packages"] {
        let Ok(entries) = std::fs::read_dir(folder.join(group)) else {
            continue;
        };
        for entry in entries.flatten().take(200) {
            let path = entry.path();
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                dirs.push(path);
            }
        }
    }
    dirs.sort();
    dirs
}

fn package_manager(folder: &Path, dir: &Path, package: &Value) -> &'static str {
    let declared = [Some(package.clone()), read_package(folder)]
        .into_iter()
        .flatten()
        .find_map(|package| package["packageManager"].as_str().map(str::to_owned));
    if let Some(declared) = declared {
        for manager in ["pnpm", "yarn", "bun", "npm"] {
            if declared.starts_with(&format!("{manager}@")) {
                return manager;
            }
        }
    }
    let mut current = Some(dir);
    while let Some(path) = current {
        for (file, manager) in [
            ("pnpm-lock.yaml", "pnpm"),
            ("yarn.lock", "yarn"),
            ("bun.lockb", "bun"),
            ("bun.lock", "bun"),
            ("package-lock.json", "npm"),
        ] {
            if path.join(file).is_file() {
                return manager;
            }
        }
        if path == folder {
            break;
        }
        current = path.parent();
    }
    "npm"
}

/// The port a script asks for, or the usual one for its framework.
pub(crate) fn guess_port(script: &str, package: &Value) -> (Option<u16>, bool) {
    let tokens: Vec<&str> = script.split_whitespace().collect();
    for (index, token) in tokens.iter().enumerate() {
        let value = if *token == "--port" || *token == "-p" {
            tokens.get(index + 1).copied()
        } else {
            token
                .strip_prefix("--port=")
                .or_else(|| token.strip_prefix("PORT="))
        };
        if let Some(port) = value.and_then(|value| value.parse::<u16>().ok()) {
            return (Some(port), true);
        }
    }
    let names: Vec<&str> = tokens
        .iter()
        .map(|token| token.rsplit('/').next().unwrap_or(token))
        .collect();
    let has = |name: &str| names.contains(&name);
    let framework = if has("vite") && has("preview") {
        Some(4173)
    } else if has("remix") {
        Some(if script.contains("vite") { 5173 } else { 3000 })
    } else if has("vite") || has("svelte-kit") {
        Some(5173)
    } else if has("next") || has("nuxt") || has("nuxi") || has("react-scripts") {
        Some(3000)
    } else if has("astro") {
        Some(4321)
    } else if has("ng") {
        Some(4200)
    } else if has("gatsby") {
        Some(8000)
    } else if has("storybook") {
        Some(6006)
    } else if has("expo") {
        Some(8081)
    } else {
        None
    };
    if framework.is_some() {
        return (framework, false);
    }
    let depends = |name: &str| {
        ["dependencies", "devDependencies"]
            .iter()
            .any(|group| package[group].get(name).is_some())
    };
    let by_dependency = [
        ("next", 3000),
        ("astro", 4321),
        ("nuxt", 3000),
        ("vite", 5173),
        ("react-scripts", 3000),
        ("@angular/cli", 4200),
    ]
    .into_iter()
    .find(|(name, _)| depends(name))
    .map(|(_, port)| port);
    (by_dependency, false)
}

// ---------- Process inspection ----------

/// Every process below `root` in a `pid ppid` table.
pub(crate) fn descendants(root: u32, table: &[(u32, u32)]) -> Vec<u32> {
    let mut found = Vec::new();
    let mut frontier = vec![root];
    while let Some(parent) = frontier.pop() {
        for (pid, ppid) in table {
            if *ppid == parent && *pid != root && !found.contains(pid) {
                found.push(*pid);
                frontier.push(*pid);
            }
        }
    }
    found
}

pub(crate) fn parse_process_table(text: &str) -> Vec<(u32, u32)> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
        })
        .collect()
}

/// Ports from `lsof -F n` output, in order, without repeats (IPv4 and IPv6 both).
pub(crate) fn parse_lsof_ports(text: &str) -> Vec<u16> {
    let mut ports = Vec::new();
    for line in text.lines() {
        let Some(name) = line.strip_prefix('n') else {
            continue;
        };
        if let Some(port) = name
            .rsplit_once(':')
            .and_then(|(_, port)| port.parse::<u16>().ok())
        {
            if !ports.contains(&port) {
                ports.push(port);
            }
        }
    }
    ports
}

/// A port V4 needs that the app's processes took anyway (for example a tool's default 8080).
pub(crate) fn reserved_in_use(ports: &[u16], own_port: u16) -> Option<u16> {
    ports
        .iter()
        .copied()
        .find(|port| reserved_port(*port, own_port))
}

pub(crate) fn choose_port(ports: &[u16], guess: Option<u16>, own_port: u16) -> Option<u16> {
    let usable: Vec<u16> = ports
        .iter()
        .copied()
        .filter(|port| !reserved_port(*port, own_port))
        .collect();
    guess
        .filter(|guess| usable.contains(guess))
        .or_else(|| usable.iter().min().copied())
}

async fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let output = tokio::time::timeout(
        Duration::from_secs(2),
        tokio::process::Command::new(program)
            .args(args)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    String::from_utf8(output.stdout).ok()
}

/// `None` when the table could not be read; never an empty table that would look like an exit.
async fn process_table() -> Option<Vec<(u32, u32)>> {
    command_output("ps", &["-A", "-o", "pid=", "-o", "ppid="])
        .await
        .map(|text| parse_process_table(&text))
        .filter(|table| !table.is_empty())
}

/// `None` when lsof could not run; `Some(empty)` when nothing listens.
pub(crate) async fn listening_ports(pids: &[u32]) -> Option<Vec<u16>> {
    if pids.is_empty() {
        return Some(Vec::new());
    }
    let list = pids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    command_output(
        "lsof",
        &["-nP", "-a", "-p", &list, "-iTCP", "-sTCP:LISTEN", "-Fn"],
    )
    .await
    .map(|text| parse_lsof_ports(&text))
}

/// Terminal output without escape sequences, as its last few non-empty lines.
pub(crate) fn last_lines(text: &str, count: usize) -> Vec<String> {
    let mut plain = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            plain.push(c);
            continue;
        }
        match chars.next() {
            Some('[') => {
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            Some(']') => {
                while let Some(next) = chars.next() {
                    if next == '\u{7}' || (next == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    let lines: Vec<String> = plain
        .split('\n')
        .map(|line| {
            let line = line.trim_end_matches('\r');
            line.rsplit('\r').next().unwrap_or(line)
        })
        .map(|line| line.chars().filter(|c| !c.is_control()).collect::<String>())
        .map(|line| line.trim().to_owned())
        .filter(|line| !line.is_empty())
        .collect();
    lines[lines.len().saturating_sub(count)..].to_vec()
}

// ---------- Remembered confirmations ----------

#[derive(Default, Serialize, Deserialize)]
struct Remembered {
    #[serde(default)]
    folders: BTreeMap<String, Confirmed>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Confirmed {
    command: String,
    cwd: String,
    confirmed_at: i64,
}

fn store_path(state: &AppState, user_id: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    state
        .config()
        .data_dir
        .join("dev-servers")
        .join(format!("{}.json", hex::encode(Sha256::digest(user_id))))
}

fn store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn load_store(path: &Path) -> Remembered {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn update_store(path: &Path, change: impl FnOnce(&mut Remembered)) -> Result<(), ApiError> {
    let _guard = store_lock()
        .lock()
        .map_err(|_| ApiError::internal("Dev server settings are unavailable"))?;
    let mut store = load_store(path);
    change(&mut store);
    let parent = path
        .parent()
        .ok_or_else(|| ApiError::internal("Invalid settings path"))?;
    std::fs::create_dir_all(parent).map_err(|error| ApiError::internal(error.to_string()))?;
    let temp = path.with_extension("json.tmp");
    let bytes =
        serde_json::to_vec_pretty(&store).map_err(|error| ApiError::internal(error.to_string()))?;
    std::fs::write(&temp, bytes).map_err(|error| ApiError::internal(error.to_string()))?;
    std::fs::rename(&temp, path).map_err(|error| ApiError::internal(error.to_string()))
}

fn folder_key(folder: &Path) -> String {
    folder.to_string_lossy().into_owned()
}

fn is_remembered(state: &AppState, user_id: &str, folder: &Path, suggestion: &Suggestion) -> bool {
    load_store(&store_path(state, user_id))
        .folders
        .get(&folder_key(folder))
        .is_some_and(|confirmed| {
            confirmed.command == suggestion.typed()
                && confirmed.cwd == suggestion.cwd.to_string_lossy()
        })
}

// ---------- Runs ----------

#[derive(Clone)]
struct Run {
    session_id: String,
    command: String,
    relative_cwd: String,
    guess: Option<u16>,
    started: Instant,
    started_at: i64,
    port: Option<u16>,
    seen_children: bool,
    exited: Option<Vec<String>>,
}

type RunKey = (PathBuf, String, PathBuf);

fn runs() -> &'static Mutex<HashMap<RunKey, Run>> {
    static RUNS: OnceLock<Mutex<HashMap<RunKey, Run>>> = OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn start_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn run_key(state: &AppState, user_id: &str, folder: &Path) -> RunKey {
    (
        state.config().data_dir.clone(),
        user_id.to_owned(),
        folder.to_path_buf(),
    )
}

fn get_run(key: &RunKey) -> Option<Run> {
    runs().lock().ok()?.get(key).cloned()
}

fn put_run(key: RunKey, run: Run) {
    if let Ok(mut runs) = runs().lock() {
        runs.insert(key, run);
    }
}

fn take_run(key: &RunKey) -> Option<Run> {
    runs().lock().ok()?.remove(key)
}

async fn session_tail(state: &AppState, user_id: &str, session_id: &str) -> Vec<String> {
    let query = HistoryQuery {
        max_history_chars: Some(8000),
        max_history_events: Some(400),
        ..Default::default()
    };
    let Ok(Some(snapshot)) = state
        .terminal_manager()
        .get_session_history(user_id, session_id, &query)
        .await
    else {
        return Vec::new();
    };
    let text: String = snapshot
        .history
        .iter()
        .map(|event| event.text.as_str())
        .collect();
    last_lines(&text, LAST_LINES)
}

/// Re-reads the run's process tree: which port it listens on, or whether it ended.
async fn refresh(state: &AppState, user_id: &str, key: &RunKey) -> Option<Run> {
    let mut run = get_run(key)?;
    if run.exited.is_some() {
        return Some(run);
    }
    let manager = state.terminal_manager();
    let root = if manager.is_active(&run.session_id).await {
        manager.shell_pid(user_id, &run.session_id).await
    } else {
        None
    };
    let pids = match root {
        Some(root) => match process_table().await {
            Some(table) => descendants(root, &table),
            // Unknown is not the same as gone: keep the last answer.
            None => return Some(run),
        },
        None => Vec::new(),
    };
    if pids.is_empty() {
        if root.is_none() || run.seen_children || run.started.elapsed() > EXIT_GRACE {
            run.exited = Some(session_tail(state, user_id, &run.session_id).await);
            run.port = None;
        }
    } else {
        run.seen_children = true;
        let own_port = state.config().port;
        if let Some(ports) = listening_ports(&pids).await {
            if let Some(port) = reserved_in_use(&ports, own_port) {
                let _ = manager.close(user_id, &run.session_id).await;
                run.exited = Some(vec![format!(
                    "Stopped because it took port {port}, which V4 needs. Give it another port to run it here."
                )]);
                run.port = None;
            } else {
                run.port = choose_port(&ports, run.guess, own_port);
            }
        }
    }
    if let Ok(mut runs) = runs().lock() {
        // Keep the newer value if Stop or a new Start replaced the run meanwhile.
        if runs
            .get(key)
            .is_some_and(|current| current.session_id == run.session_id)
        {
            runs.insert(key.clone(), run.clone());
        }
    }
    Some(run)
}

fn run_view(run: &Run) -> Value {
    let status = if run.exited.is_some() {
        "exited"
    } else if run.port.is_some() {
        "running"
    } else {
        "starting"
    };
    json!({
        "status": status,
        "command": run.command,
        "relativeCwd": run.relative_cwd,
        "port": run.port,
        "url": run.port.map(|port| format!("http://localhost:{port}/")),
        "sessionId": run.session_id,
        "startedAt": run.started_at,
        "lastLines": run.exited.clone().unwrap_or_default(),
    })
}

// ---------- Routes ----------

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

#[derive(Deserialize)]
struct StatusQuery {
    path: String,
    /// Also return the terminal's latest output while the server is still running.
    #[serde(default)]
    logs: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartInput {
    path: String,
    #[serde(default)]
    auto: bool,
}

pub(crate) fn canonical_folder(path: &str) -> Result<PathBuf, ApiError> {
    if path.is_empty() || path.len() > 2048 || !Path::new(path).is_absolute() {
        return Err(ApiError::bad_request("An absolute folder path is required"));
    }
    let folder = std::fs::canonicalize(path)
        .map_err(|_| ApiError::bad_request("That folder is not available"))?;
    if !folder.is_dir() {
        return Err(ApiError::bad_request("That path is not a folder"));
    }
    Ok(folder)
}

async fn view(state: &AppState, user_id: &str, folder: &Path) -> Value {
    let suggestion = suggest(folder);
    let blocked = suggestion
        .as_ref()
        .and_then(|suggestion| suggestion.blocked(state.config().port));
    let remembered = suggestion
        .as_ref()
        .is_some_and(|suggestion| is_remembered(state, user_id, folder, suggestion));
    let run = refresh(state, user_id, &run_key(state, user_id, folder)).await;
    json!({
        "folder": folder,
        "suggestion": suggestion,
        "blocked": blocked,
        "remembered": remembered,
        "run": run.as_ref().map(run_view),
    })
}

async fn status(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<StatusQuery>,
) -> Result<Json<Value>, ApiError> {
    let folder = canonical_folder(&query.path)?;
    let mut body = view(&state, &user.user_id, &folder).await;
    if query.logs {
        if let Some(run) = get_run(&run_key(&state, &user.user_id, &folder)) {
            if run.exited.is_none() {
                body["run"]["lastLines"] =
                    json!(session_tail(&state, &user.user_id, &run.session_id).await);
            }
        }
    }
    Ok(Json(body))
}

async fn create_terminal(
    state: &AppState,
    user: &AuthenticatedUser,
    authority: Option<Extension<auth::LocalAuthority>>,
    paired: Option<Extension<auth::PairedInputAuthority>>,
    options: TerminalCreateOptions,
) -> Result<String, ApiError> {
    let intent = terminal::TerminalCreateIntent::default();
    #[cfg(unix)]
    let creation = {
        let lifetime = crate::TerminalRequestLifetime(std::sync::Arc::new(
            std::sync::atomic::AtomicBool::new(false),
        ));
        let cancelled = lifetime.0.clone();
        let app = state.clone();
        let owner = user.user_id.clone();
        let local = authority.map(|Extension(value)| value);
        let paired = paired.map(|Extension(value)| value);
        let result = tokio::spawn(async move {
            app.terminal_manager()
                .create_session_authorized(
                    &owner,
                    options,
                    intent,
                    &app,
                    local.as_ref(),
                    paired.as_ref(),
                    &cancelled,
                )
                .await
        })
        .await
        .map_err(|_| ApiError::internal("Terminal creation outcome is uncertain"))?
        .map_err(crate::terminal_session_error)?;
        drop(lifetime);
        result
    };
    #[cfg(not(unix))]
    let creation = {
        let admission = terminal::credential_admission(
            state,
            &user.user_id,
            authority.as_ref().map(|Extension(value)| value),
            paired.as_ref().map(|Extension(value)| value),
        );
        state
            .terminal_manager()
            .create_session_admitted(&user.user_id, options, intent, Some(&admission))
            .await
            .map_err(crate::terminal_session_error)?
    };
    Ok(creation.session.id)
}

async fn start(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    authority: Option<Extension<auth::LocalAuthority>>,
    paired: Option<Extension<auth::PairedInputAuthority>>,
    Json(input): Json<StartInput>,
) -> Result<Json<Value>, ApiError> {
    let folder = canonical_folder(&input.path)?;
    let suggestion = suggest(&folder)
        .ok_or_else(|| ApiError::not_found("No dev server command found in this folder"))?;
    if let Some(reason) = suggestion.blocked(state.config().port) {
        return Err(ApiError::bad_request(reason));
    }
    if input.auto && !is_remembered(&state, &user.user_id, &folder, &suggestion) {
        return Err(ApiError {
            status: StatusCode::CONFLICT,
            message: "Confirm the command once before it starts by itself".into(),
        });
    }
    let key = run_key(&state, &user.user_id, &folder);
    let _starting = start_lock().lock().await;
    if let Some(run) = refresh(&state, &user.user_id, &key).await {
        if run.exited.is_none() {
            return Ok(Json(view(&state, &user.user_id, &folder).await));
        }
    }
    let typed = suggestion.typed();
    let options = TerminalCreateOptions {
        cwd: Some(suggestion.cwd.to_string_lossy().into_owned()),
        cols: None,
        rows: None,
        title: Some(suggestion.command.chars().take(80).collect()),
        shell: None,
        sandbox_mode: None,
        sandbox_workspace_root: None,
        initial_command: Some(typed.clone()),
    };
    let session_id = create_terminal(&state, &user, authority, paired, options).await?;
    if let Some(previous) = take_run(&key) {
        let _ = state
            .terminal_manager()
            .close(&user.user_id, &previous.session_id)
            .await;
    }
    put_run(
        key,
        Run {
            session_id,
            command: suggestion.command.clone(),
            relative_cwd: suggestion.relative_cwd.clone(),
            guess: suggestion.port,
            started: Instant::now(),
            started_at: crate::v4_agent::interaction::now_ms(),
            port: None,
            seen_children: false,
            exited: None,
        },
    );
    if !input.auto {
        let cwd = suggestion.cwd.to_string_lossy().into_owned();
        update_store(&store_path(&state, &user.user_id), |store| {
            store.folders.insert(
                folder_key(&folder),
                Confirmed {
                    command: typed,
                    cwd,
                    confirmed_at: crate::v4_agent::interaction::now_ms(),
                },
            );
        })?;
    }
    Ok(Json(view(&state, &user.user_id, &folder).await))
}

async fn stop(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<PathQuery>,
) -> Result<Json<Value>, ApiError> {
    let folder = canonical_folder(&input.path)?;
    if let Some(run) = take_run(&run_key(&state, &user.user_id, &folder)) {
        state
            .terminal_manager()
            .close(&user.user_id, &run.session_id)
            .await
            .map_err(crate::terminal_session_error)?;
    }
    Ok(Json(view(&state, &user.user_id, &folder).await))
}

async fn forget(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<PathQuery>,
) -> Result<Json<Value>, ApiError> {
    let folder = canonical_folder(&query.path)?;
    update_store(&store_path(&state, &user.user_id), |store| {
        store.folders.remove(&folder_key(&folder));
    })?;
    Ok(Json(view(&state, &user.user_id, &folder).await))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn folder() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = std::fs::canonicalize(dir.path()).unwrap();
        (dir, path)
    }

    fn summary(suggestion: Option<Suggestion>) -> Option<(String, String, Option<u16>, bool)> {
        suggestion.map(|s| (s.command, s.relative_cwd, s.port, s.port_explicit))
    }

    #[test]
    fn prefers_dev_script_and_detects_package_manager_and_framework_port() {
        let cases = [
            (
                "package-lock.json",
                r#"{"scripts":{"start":"node a","dev":"vite"}}"#,
                "npm run dev",
                Some(5173),
            ),
            (
                "pnpm-lock.yaml",
                r#"{"scripts":{"dev":"next dev"}}"#,
                "pnpm run dev",
                Some(3000),
            ),
            (
                "yarn.lock",
                r#"{"scripts":{"start":"astro dev"}}"#,
                "yarn run start",
                Some(4321),
            ),
            (
                "bun.lockb",
                r#"{"scripts":{"serve":"node server.js"}}"#,
                "bun run serve",
                None,
            ),
            (
                "none",
                r#"{"scripts":{"preview":"vite preview"}}"#,
                "npm run preview",
                Some(4173),
            ),
        ];
        for (lockfile, package, command, port) in cases {
            let (_dir, root) = folder();
            write(&root.join("package.json"), package);
            write(&root.join(lockfile), "");
            assert_eq!(
                summary(suggest(&root)),
                Some((command.to_owned(), String::new(), port, false)),
                "{lockfile}"
            );
        }
    }

    #[test]
    fn explicit_port_flags_win_and_reserved_ones_are_blocked() {
        let package = json!({});
        assert_eq!(guess_port("vite --port 4000", &package), (Some(4000), true));
        assert_eq!(guess_port("next dev -p 3001", &package), (Some(3001), true));
        assert_eq!(
            guess_port("PORT=3030 node server.js", &package),
            (Some(3030), true)
        );
        assert_eq!(
            guess_port("astro dev --port=4400", &package),
            (Some(4400), true)
        );
        assert_eq!(
            guess_port(
                "tsc -p tsconfig.json && node a",
                &json!({"devDependencies":{"vite":"5"}})
            ),
            (Some(5173), false)
        );
        let (_dir, root) = folder();
        write(
            &root.join("package.json"),
            r#"{"scripts":{"dev":"vite --port 3030"}}"#,
        );
        assert!(suggest(&root).unwrap().blocked(3020).is_some());
        write(
            &root.join("package.json"),
            r#"{"scripts":{"dev":"vite --port 3041"}}"#,
        );
        assert_eq!(suggest(&root).unwrap().blocked(3041).is_some(), true);
        assert_eq!(suggest(&root).unwrap().blocked(3020), None);
    }

    #[test]
    fn finds_the_single_workspace_app_with_a_dev_script() {
        let (_dir, root) = folder();
        write(
            &root.join("package.json"),
            r#"{"scripts":{"build":"turbo build"}}"#,
        );
        write(&root.join("pnpm-lock.yaml"), "");
        write(
            &root.join("apps/web/package.json"),
            r#"{"scripts":{"dev":"vite"}}"#,
        );
        write(
            &root.join("packages/ui/package.json"),
            r#"{"scripts":{"build":"tsc"}}"#,
        );
        let suggestion = suggest(&root).unwrap();
        assert_eq!(
            (
                suggestion.command.as_str(),
                suggestion.relative_cwd.as_str(),
                suggestion.cwd.clone()
            ),
            ("pnpm run dev", "apps/web", root.join("apps/web"))
        );
        write(
            &root.join("packages/docs/package.json"),
            r#"{"scripts":{"dev":"astro dev"}}"#,
        );
        assert_eq!(suggest(&root), None);
    }

    #[test]
    fn launch_config_wins_and_its_arguments_are_quoted() {
        let (_dir, root) = folder();
        write(&root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#);
        write(
            &root.join(".claude/launch.json"),
            r#"{"version":"0.0.1","configurations":[{"name":"web","runtimeExecutable":"npm","runtimeArgs":["run","dev","--","--host","it's"],"port":5180}]}"#,
        );
        let suggestion = suggest(&root).unwrap();
        assert_eq!(
            (
                suggestion.command.as_str(),
                suggestion.port,
                suggestion.name.as_str(),
                suggestion.typed()
            ),
            (
                "npm run dev -- --host 'it'\\''s'",
                Some(5180),
                "web",
                "env PORT=5180 npm run dev -- --host 'it'\\''s'".to_owned()
            )
        );
        write(
            &root.join(".claude/launch.json"),
            r#"{"configurations":[{"name":"api","runtimeExecutable":"node","runtimeArgs":["server.js"],"port":8080}]}"#,
        );
        assert!(suggest(&root).unwrap().blocked(3020).is_some());
        write(
            &root.join(".claude/launch.json"),
            r#"{"configurations":[{"runtimeExecutable":"node","runtimeArgs":["a\nrm -rf /"]}]}"#,
        );
        assert_eq!(suggest(&root).map(|s| s.source), Some("package.json"));
    }

    #[test]
    fn process_helpers_follow_the_tree_and_pick_the_app_port() {
        let table = parse_process_table(" 10 1\n 11 10\n 12 11\n 13 1\n 14 12\nbad line\n");
        let mut found = descendants(10, &table);
        found.sort();
        assert_eq!(found, vec![11, 12, 14]);
        let lsof = "p11\nf20\nn*:5174\nf21\nn[::1]:24678\np12\nf9\nn127.0.0.1:5174\n";
        assert_eq!(parse_lsof_ports(lsof), vec![5174, 24678]);
        assert_eq!(choose_port(&[24678, 5174], Some(5173), 3020), Some(5174));
        assert_eq!(choose_port(&[5173, 5174], Some(5174), 3020), Some(5174));
        assert_eq!(choose_port(&[3030, 8080], None, 3020), None);
        assert_eq!(reserved_in_use(&[5173, 8080], 3020), Some(8080));
        assert_eq!(reserved_in_use(&[5173, 24678], 3020), None);
        assert_eq!(reserved_in_use(&[3041], 3041), Some(3041));
    }

    #[test]
    fn last_lines_strip_escape_codes_and_carriage_returns() {
        let text = "\u{1b}[32m> dev\u{1b}[0m\r\n\u{1b}]0;title\u{7}progress 10%\rprogress 100%\r\n\r\nError: EADDRINUSE\r\n";
        assert_eq!(
            last_lines(text, 2),
            vec!["progress 100%".to_owned(), "Error: EADDRINUSE".to_owned()]
        );
    }

    #[tokio::test]
    async fn listening_ports_reads_this_process_listener() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let ports = listening_ports(&[std::process::id()]).await.unwrap();
        assert!(ports.contains(&port), "{ports:?} should include {port}");
    }

    fn router(data: &Path) -> (Router, AppState) {
        let state = AppState::new(terminal_v4_core::AppConfig {
            data_dir: data.into(),
            port: 3041,
            ..Default::default()
        })
        .unwrap();
        let user = AuthenticatedUser {
            user_id: "dev-server-fixture".into(),
            username: "synthetic".into(),
        };
        (
            routes().layer(Extension(user)).with_state(state.clone()),
            state,
        )
    }

    async fn call(app: &Router, method: &str, uri: &str, body: Value) -> (StatusCode, Value) {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    fn encoded(path: &Path) -> String {
        url::form_urlencoded::byte_serialize(path.to_string_lossy().as_bytes()).collect()
    }

    #[tokio::test]
    async fn routes_report_suggestion_and_refuse_unconfirmed_or_blocked_starts() {
        let data = tempfile::tempdir().unwrap();
        let (app, _state) = router(data.path());
        let (_dir, root) = folder();
        write(&root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#);
        let (status, body) = call(
            &app,
            "GET",
            &format!("/api/dev-servers?path={}", encoded(&root)),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            (
                body["suggestion"]["command"].clone(),
                body["suggestion"]["port"].clone(),
                body["remembered"].clone(),
                body["run"].clone(),
                body["blocked"].clone()
            ),
            (
                json!("npm run dev"),
                json!(5173),
                json!(false),
                Value::Null,
                Value::Null
            )
        );
        let (status, _) = call(
            &app,
            "POST",
            "/api/dev-servers/start",
            json!({"path": root, "auto": true}),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        // Without a revalidatable credential the terminal is never created.
        let (status, _) = call(
            &app,
            "POST",
            "/api/dev-servers/start",
            json!({"path": root}),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        write(
            &root.join("package.json"),
            r#"{"scripts":{"dev":"vite --port 3041"}}"#,
        );
        let (status, body) = call(
            &app,
            "POST",
            "/api/dev-servers/start",
            json!({"path": root}),
        )
        .await;
        assert_eq!(
            (
                status,
                body["error"].as_str().is_some_and(|e| e.contains("3041"))
            ),
            (StatusCode::BAD_REQUEST, true)
        );
        let (status, _) = call(
            &app,
            "GET",
            &format!("/api/dev-servers?path={}&logs=true", encoded(&root)),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(&app, "GET", "/api/dev-servers?path=relative", Value::Null).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn forget_removes_the_confirmation() {
        let data = tempfile::tempdir().unwrap();
        let (app, state) = router(data.path());
        let (_dir, root) = folder();
        write(&root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#);
        let suggestion = suggest(&root).unwrap();
        update_store(&store_path(&state, "dev-server-fixture"), |store| {
            store.folders.insert(
                folder_key(&root),
                Confirmed {
                    command: suggestion.typed(),
                    cwd: root.to_string_lossy().into_owned(),
                    confirmed_at: 1,
                },
            );
        })
        .unwrap();
        let uri = format!("/api/dev-servers?path={}", encoded(&root));
        assert_eq!(
            call(&app, "GET", &uri, Value::Null).await.1["remembered"],
            json!(true)
        );
        write(
            &root.join("package.json"),
            r#"{"scripts":{"start":"vite"}}"#,
        );
        assert_eq!(
            call(&app, "GET", &uri, Value::Null).await.1["remembered"],
            json!(false)
        );
        write(&root.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#);
        let (status, body) = call(
            &app,
            "DELETE",
            &format!("/api/dev-servers/remembered?path={}", encoded(&root)),
            Value::Null,
        )
        .await;
        assert_eq!(
            (status, body["remembered"].clone()),
            (StatusCode::OK, json!(false))
        );
    }
}
