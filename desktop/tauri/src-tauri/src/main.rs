#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod file_clipboard;
use std::env;
use std::ffi::OsString;
use std::io::{Error, ErrorKind, Read, Result, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

const DESKTOP_LOOPBACK_HOST: &str = "127.0.0.1";
const DESKTOP_LAN_HOST: &str = "0.0.0.0";
// The same port and data folder as the browser-hosted app, so both show the same threads.
const DESKTOP_PORT: u16 = 3030;
const SHARED_DATA_FOLDER: &str = "terminal-v4";
const GATEWAY_PORT: u16 = 3040;
const RESTART_DELAY_MAX: Duration = Duration::from_secs(30);
const HEALTHY_UPTIME: Duration = Duration::from_secs(60);
const BACKEND_WAIT_TIMEOUT: Duration = Duration::from_secs(20);
const BACKEND_POLL_INTERVAL: Duration = Duration::from_millis(250);
/// Only used when the platform cannot block on a child's exit.
const FALLBACK_POLL_INTERVAL: Duration = Duration::from_millis(500);
/// A wedged Tailscale CLI must not hold up starting the server.
const TAILSCALE_CLI_TIMEOUT: Duration = Duration::from_secs(5);

/// Processes the app owns, like T3 Code's desktop app: the API server, which also runs the
/// Tailscale phone gateway, and a gateway-only process when the app uses a server it did not start.
struct BackendProcess {
    server: Mutex<Option<Child>>,
    gateway: Mutex<Option<Child>>,
    stopping: AtomicBool,
}

/// True while the window is hidden, so a page that reloads in the meantime is told again.
static WINDOW_HIDDEN: AtomicBool = AtomicBool::new(false);

/// Set only when tray construction succeeds.
static TRAY_AVAILABLE: AtomicBool = AtomicBool::new(false);

/// Closing the window only hides it when there is a way to bring it back: the macOS dock icon,
/// or a usable tray icon. Without the tray icon, closing the window quits the app.
fn close_hides_window(needs_tray: bool, tray_available: bool) -> bool {
    !needs_tray || tray_available
}

/// The page (see `frontend/src/utils/desktopVisibility.js`) turns this into a hidden-tab state.
fn visibility_script(visible: bool) -> String {
    format!("window.__v4DesktopVisibility && window.__v4DesktopVisibility({visible});")
}

/// The one way the window is shown or hidden: the close button, the macOS dock icon and the
/// tray icon all come through here, so the page always learns about it.
fn set_window_visible<R: tauri::Runtime>(app: &AppHandle<R>, visible: bool) {
    WINDOW_HIDDEN.store(!visible, Ordering::SeqCst);
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if visible {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    } else {
        let _ = window.hide();
    }
    let _ = window.eval(visibility_script(visible));
}

// Some Linux desktops accept an indicator even with no visible tray host.
fn usable_tray() -> bool {
    if !TRAY_AVAILABLE.load(Ordering::SeqCst) {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("/usr/bin/gdbus")
            .args([
                "call",
                "--session",
                "--timeout",
                "1",
                "--dest",
                "org.kde.StatusNotifierWatcher",
                "--object-path",
                "/StatusNotifierWatcher",
                "--method",
                "org.freedesktop.DBus.Properties.Get",
                "org.kde.StatusNotifierWatcher",
                "IsStatusNotifierHostRegistered",
            ])
            .output()
            .is_ok_and(|result| result.status.success() && result.stdout.starts_with(b"(<true>,)"))
    }
    #[cfg(not(target_os = "linux"))]
    true
}

fn build_tray<R: tauri::Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show V4", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit V4", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("V4")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => set_window_visible(app, true),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                set_window_visible(tray.app_handle(), true);
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    TRAY_AVAILABLE.store(true, Ordering::SeqCst);
    Ok(())
}

fn io_error(message: impl Into<String>) -> Error {
    Error::other(message.into())
}

/// Keeps a child process from opening its own console window on Windows (no-op elsewhere).
fn hide_console(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn parse_env_file(contents: &str) -> Vec<(String, String)> {
    contents
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let (key, value) = line.split_once('=')?;
            let key = key.trim();
            if key.is_empty() {
                return None;
            }

            let value = value.trim();
            let value = value
                .strip_prefix('"')
                .and_then(|trimmed| trimmed.strip_suffix('"'))
                .or_else(|| {
                    value
                        .strip_prefix('\'')
                        .and_then(|trimmed| trimmed.strip_suffix('\''))
                })
                .unwrap_or(value)
                .to_string();

            Some((key.to_string(), value))
        })
        .collect()
}

/// Settings for the packaged app's server, e.g. `TERMINAL_DATA_DIR`, `JWT_SECRET_FILE` and
/// `TERMINAL_V4_API_BINARY`: `~/Library/Application Support/com.conor.terminalv4/server.env`.
fn load_desktop_env_file<R: tauri::Runtime>(
    app_handle: &AppHandle<R>,
) -> Result<Vec<(String, String)>> {
    match app_handle.path().app_config_dir() {
        Ok(dir) => load_env_file(&dir.join("server.env")),
        Err(_) => Ok(Vec::new()),
    }
}

fn load_backend_env_file(repo_root: &Path) -> Result<Vec<(String, String)>> {
    load_env_file(&repo_root.join("backend").join(".env"))
}

fn load_env_file(env_path: &Path) -> Result<Vec<(String, String)>> {
    match std::fs::read_to_string(env_path) {
        Ok(contents) => Ok(parse_env_file(&contents)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(io_error(format!(
            "Failed to read backend env file at {}: {error}",
            env_path.display()
        ))),
    }
}

fn env_value_from_sources(key: &str, backend_env: &[(String, String)]) -> Option<String> {
    env::var(key).ok().or_else(|| {
        backend_env
            .iter()
            .find_map(|(env_key, env_value)| (env_key == key).then(|| env_value.clone()))
    })
}

fn resolve_repo_root() -> Result<PathBuf> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .parent()
        .and_then(|path| path.parent())
        .and_then(|path| path.parent())
        .map(|path| path.to_path_buf())
        .ok_or_else(|| io_error("Failed to resolve repository root from CARGO_MANIFEST_DIR"))
}

fn desktop_backend_mode(value: Option<&str>) -> Result<bool> {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        None | Some("owned") => Ok(false),
        Some("attach") => Ok(true),
        Some(_) => Err(io_error("TERMINAL_V4_BACKEND_MODE must be owned or attach")),
    }
}

fn normalize_share_mode(value: Option<String>) -> String {
    value
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "off".to_string())
}

fn desktop_share_mode(backend_env: &[(String, String)]) -> String {
    normalize_share_mode(env_value_from_sources(
        "TERMINAL_V4_SHARE_MODE",
        backend_env,
    ))
}

fn desktop_backend_host(share_mode: &str) -> &'static str {
    if share_mode == "lan" {
        DESKTOP_LAN_HOST
    } else {
        DESKTOP_LOOPBACK_HOST
    }
}

fn desktop_health_host() -> &'static str {
    DESKTOP_LOOPBACK_HOST
}

/// A named `JWT_SECRET_FILE` that cannot be read (or is empty) stops the server start, so a
/// broken setting never falls back to another signing key and signs everyone out silently.
fn desktop_jwt_secret(
    share_mode: &str,
    backend_env: &[(String, String)],
) -> Result<Option<String>> {
    let configured = match env_value_from_sources("JWT_SECRET", backend_env)
        .filter(|value| !value.trim().is_empty())
    {
        Some(secret) => Some(secret),
        None => match env_value_from_sources("JWT_SECRET_FILE", backend_env) {
            Some(path) => {
                let secret = std::fs::read_to_string(&path).map_err(|error| {
                    io_error(format!("Cannot read JWT_SECRET_FILE at {path}: {error}"))
                })?;
                if secret.trim().is_empty() {
                    return Err(io_error(format!("JWT_SECRET_FILE at {path} is empty")));
                }
                Some(secret)
            }
            None => None,
        },
    }
    .map(|value| value.trim().to_string())
    .filter(|value| !value.is_empty());

    if configured.is_some() || share_mode != "lan" {
        return Ok(configured);
    }

    Ok(lan_fallback_jwt_secret())
}

/// Random per app process, so it stays the same when the supervisor restarts the backend.
fn lan_fallback_jwt_secret() -> Option<String> {
    static SECRET: OnceLock<String> = OnceLock::new();
    if let Some(secret) = SECRET.get() {
        return Some(secret.clone());
    }
    let generated = random_hex_secret()?;
    Some(SECRET.get_or_init(|| generated).clone())
}

fn random_hex_secret() -> Option<String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).ok()?;
    Some(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn spawn_backend<R: tauri::Runtime>(app_handle: &AppHandle<R>) -> Result<Child> {
    assert_backend_port_available()?;

    let repo_root = resolve_repo_root()?;
    let backend_env = if cfg!(debug_assertions) {
        load_backend_env_file(&repo_root)?
    } else {
        load_desktop_env_file(app_handle)?
    };
    let configured = |key: &str| env_value_from_sources(key, &backend_env).is_some();
    let rust_bin = find_rust_binary(app_handle, &repo_root, &backend_env).ok_or_else(|| {
    io_error(
      "Rust backend binary not found. Build it with `cargo build -p terminal-v4-api --manifest-path rust/Cargo.toml` before launching the desktop app.",
    )
  })?;
    let data_dir = resolve_data_dir(app_handle, &backend_env)?;
    let share_mode = desktop_share_mode(&backend_env);
    let backend_host = desktop_backend_host(&share_mode);
    let jwt_secret = desktop_jwt_secret(&share_mode, &backend_env)?;

    std::fs::create_dir_all(&data_dir)
        .map_err(|err| io_error(format!("Failed to create desktop data directory: {err}")))?;

    eprintln!("[tauri] Starting Rust backend: {}", rust_bin.display());
    let mut command = Command::new(&rust_bin);
    hide_console(&mut command);
    for (key, value) in &backend_env {
        if env::var_os(key).is_none() {
            command.env(key, value);
        }
    }
    command
        .env("HOST", backend_host)
        .env("PORT", DESKTOP_PORT.to_string())
        .env("TERMINAL_DATA_DIR", &data_dir)
        .env("TERMINAL_V4_DESKTOP", "true")
        .env("TERMINAL_V4_SHARE_MODE", &share_mode)
        // Username sign-in (e.g. "conor") on this Mac and through the Tailscale gateway.
        .env(
            "TERMINAL_V4_LOCAL_TESTING",
            if share_mode == "lan" { "0" } else { "1" },
        )
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .stdin(Stdio::null());

    if let Some(secret) = jwt_secret {
        command.env("JWT_SECRET", secret);
    }
    // The server runs the phone gateway itself unless another healthy gateway already has the port.
    if gateway_is_healthy_on(GATEWAY_PORT) {
        eprintln!("[tauri] Using the existing Tailscale gateway");
    } else {
        match resolve_gateway_settings() {
            Ok(settings) => {
                eprintln!(
                    "[tauri] Serving the Tailscale gateway for {}",
                    settings.origin
                );
                command.envs(gateway_env(&settings, GATEWAY_PORT));
            }
            Err(error) => eprintln!("[tauri] Phone access via Tailscale is off: {error}"),
        }
    }
    // Prefer the checkout's build so a rebuilt frontend shows without rebuilding the app.
    let checkout_frontend = repo_root.join("frontend").join("dist");
    let frontend_configured = configured("TERMINAL_V4_FRONTEND_DIR");
    if checkout_frontend.join("index.html").is_file() && !frontend_configured {
        command.env("TERMINAL_V4_FRONTEND_DIR", &checkout_frontend);
    }
    if let Ok(resources) = app_handle.path().resource_dir() {
        let frontend = resources.join("frontend").join("dist");
        if frontend.join("index.html").is_file()
            && !checkout_frontend.join("index.html").is_file()
            && !frontend_configured
        {
            command.env("TERMINAL_V4_FRONTEND_DIR", frontend);
        }
        if (resources.join("scripts").is_dir() || resources.join("browser-runtime").is_dir())
            && !configured("TERMINAL_V4_RUNTIME_ROOT")
        {
            command.env("TERMINAL_V4_RUNTIME_ROOT", &resources);
        }
    }
    let resources = app_handle.path().resource_dir().ok();
    let executable = env::current_exe().ok();
    let explicit_browser =
        env_value_from_sources("TERMINAL_V4_BROWSER_RUNTIME_DIR", &backend_env).map(PathBuf::from);
    let browser_root = select_browser_runtime(
        explicit_browser.as_deref(),
        resources.as_deref(),
        executable.as_deref().and_then(Path::parent),
        &repo_root,
    );
    configure_browser_runtime(
        &mut command,
        &browser_root?,
        Some(desktop_runtime_path(
            env::var_os("PATH"),
            env::var_os("HOME"),
        )?),
    )?;

    command
        .spawn()
        .map_err(|err| io_error(format!("Failed to launch Rust backend: {err}")))
}

fn browser_node(root: &Path) -> PathBuf {
    root.join(if cfg!(windows) {
        "node/node.exe"
    } else {
        "node/bin/node"
    })
}

fn select_browser_runtime(
    explicit: Option<&Path>,
    resources: Option<&Path>,
    executable_dir: Option<&Path>,
    repo_root: &Path,
) -> Result<PathBuf> {
    let candidates: Vec<PathBuf> = if let Some(root) = explicit {
        if root.as_os_str().is_empty() {
            return Err(io_error("TERMINAL_V4_BROWSER_RUNTIME_DIR is empty"));
        }
        vec![root.to_path_buf()]
    } else {
        resources
            .map(|root| root.join("browser-runtime"))
            .into_iter()
            .chain(executable_dir.map(|root| root.join("browser-runtime")))
            .chain(std::iter::once(repo_root.join(".runtime/browser")))
            .collect()
    };
    for root in candidates {
        if explicit.is_some() || root.try_exists()? {
            if root.join("runtime.json").is_file() && browser_node(&root).is_file() {
                return Ok(root);
            }
            return Err(io_error(format!("Incomplete app-owned browser runtime at {}. Run `npm run browser:install` or reinstall the desktop app.", root.display())));
        }
    }
    Err(io_error("App-owned browser runtime missing. Run `npm run browser:install` or reinstall the desktop app."))
}

fn configure_browser_runtime(
    command: &mut Command,
    root: &Path,
    inherited_path: Option<OsString>,
) -> Result<()> {
    let node = browser_node(root);
    let mut paths = vec![node
        .parent()
        .ok_or_else(|| io_error("Invalid owned Node path"))?
        .to_path_buf()];
    paths.extend(
        inherited_path
            .as_deref()
            .map(env::split_paths)
            .into_iter()
            .flatten(),
    );
    command
        .env("TERMINAL_V4_BROWSER_RUNTIME_DIR", root)
        .env("PLAYWRIGHT_NODE_BIN", node)
        .env("PLAYWRIGHT_BROWSERS_PATH", root.join("browsers"))
        .env(
            "PATH",
            env::join_paths(paths).map_err(|error| io_error(error.to_string()))?,
        );
    Ok(())
}

fn desktop_runtime_path(inherited: Option<OsString>, home: Option<OsString>) -> Result<OsString> {
    let mut paths: Vec<PathBuf> = inherited
        .as_deref()
        .map(env::split_paths)
        .into_iter()
        .flatten()
        .filter(|path| path.is_absolute())
        .collect();
    #[cfg(unix)]
    {
        let mut candidates = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ];
        if let Some(home) = home {
            candidates.insert(0, PathBuf::from(&home).join(".local/bin"));
            candidates.push(PathBuf::from(home).join(".cargo/bin"));
        }
        for path in candidates {
            if path.is_dir() && !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    #[cfg(not(unix))]
    let _ = home;
    env::join_paths(paths)
        .map_err(|error| io_error(format!("Invalid desktop runtime PATH: {error}")))
}

fn resolve_data_dir<R: tauri::Runtime>(
    app_handle: &AppHandle<R>,
    backend_env: &[(String, String)],
) -> Result<PathBuf> {
    if let Some(path) = resolve_data_dir_override(backend_env) {
        return Ok(PathBuf::from(path));
    }

    app_handle
        .path()
        .data_dir()
        .map(|base| shared_data_dir(&base))
        .map_err(|_| io_error("Failed to resolve the desktop app data directory"))
}

/// `~/Library/Application Support/terminal-v4` on macOS: the folder the server always uses.
fn shared_data_dir(base: &Path) -> PathBuf {
    base.join(SHARED_DATA_FOLDER)
}

fn resolve_data_dir_override(backend_env: &[(String, String)]) -> Option<OsString> {
    env::var_os("TERMINAL_DATA_DIR").or_else(|| {
        backend_env
            .iter()
            .find_map(|(key, value)| (key == "TERMINAL_DATA_DIR").then(|| OsString::from(value)))
    })
}

fn repository_binary_candidates(
    repo_root: &Path,
    binary_name: &str,
    development: bool,
) -> [PathBuf; 2] {
    let profiles = if development {
        ["debug", "release"]
    } else {
        ["release", "debug"]
    };
    profiles.map(|profile| {
        repo_root
            .join("rust")
            .join("target")
            .join(profile)
            .join(binary_name)
    })
}

fn find_rust_binary<R: tauri::Runtime>(
    app_handle: &AppHandle<R>,
    repo_root: &Path,
    backend_env: &[(String, String)],
) -> Option<PathBuf> {
    let binary_name = if cfg!(windows) {
        "terminal-v4-api.exe"
    } else {
        "terminal-v4-api"
    };

    let mut candidates = Vec::new();

    if let Some(path) = env_value_from_sources("TERMINAL_V4_API_BINARY", backend_env) {
        candidates.push(PathBuf::from(path));
    }

    // The checkout's release build comes first, so `cargo build --release` plus a server
    // restart (the app restarts it automatically) picks up backend changes during development.
    if !cfg!(debug_assertions) {
        candidates.push(
            repo_root
                .join("rust")
                .join("target")
                .join("release")
                .join(binary_name),
        );
    }

    if let Ok(resource_dir) = app_handle.path().resource_dir() {
        candidates.push(resource_dir.join(binary_name));
        candidates.push(resource_dir.join("bin").join(binary_name));
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            candidates.push(exe_dir.join(binary_name));
            candidates.push(exe_dir.join("bin").join(binary_name));
        }
    }

    candidates.extend(repository_binary_candidates(
        repo_root,
        binary_name,
        cfg!(debug_assertions),
    ));

    candidates.into_iter().find(|path| path.exists())
}

fn backend_is_healthy() -> bool {
    let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), DESKTOP_PORT);
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(500)) else {
        return false;
    };

    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));

    if stream
        .write_all(
            format!(
                "GET /api/health HTTP/1.1\r\nHost: {}:{DESKTOP_PORT}\r\nConnection: close\r\n\r\n",
                desktop_health_host()
            )
            .as_bytes(),
        )
        .is_err()
    {
        return false;
    }

    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return false;
    }

    response.starts_with("HTTP/1.1 200") && response.contains("\"status\":\"ok\"")
}

fn gateway_is_healthy_on(port: u16) -> bool {
    let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    if stream
        .write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut response = String::new();
    stream.read_to_string(&mut response).is_ok()
        && response.starts_with("HTTP/1.1 403")
        && response.contains("Forbidden\n")
}

fn assert_backend_port_available() -> Result<()> {
    let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), DESKTOP_PORT);
    if TcpStream::connect_timeout(&address, Duration::from_millis(250)).is_ok() {
        return Err(io_error(format!(
      "Desktop backend port {DESKTOP_PORT} is already in use on {}. Stop the existing service before launching the desktop app.",
      desktop_health_host()
    )));
    }

    Ok(())
}

fn wait_for_backend() -> Result<()> {
    let start = Instant::now();

    loop {
        if backend_is_healthy() {
            return Ok(());
        }

        if start.elapsed() >= BACKEND_WAIT_TIMEOUT {
            return Err(io_error(format!(
                "Backend did not become ready at http://{}:{DESKTOP_PORT} within {} seconds",
                desktop_health_host(),
                BACKEND_WAIT_TIMEOUT.as_secs()
            )));
        }

        std::thread::sleep(BACKEND_POLL_INTERVAL);
    }
}

fn stop_backend(state: &BackendProcess) {
    state.stopping.store(true, Ordering::SeqCst);
    for slot in [&state.gateway, &state.server] {
        if let Some(mut child) = slot.lock().ok().and_then(|mut guard| guard.take()) {
            stop_backend_child(&mut child);
        }
    }
}

/// Checks `stopping` while holding the slot lock, so a child started during shutdown is stopped
/// here instead of being stored after `stop_backend` has already emptied the slot.
fn store_child_unless_stopping(
    stopping: &AtomicBool,
    slot: &Mutex<Option<Child>>,
    child: Child,
) -> bool {
    let rejected = match slot.lock() {
        Ok(mut guard) if !stopping.load(Ordering::SeqCst) => {
            *guard = Some(child);
            None
        }
        _ => Some(child),
    };
    match rejected {
        Some(mut child) => {
            stop_backend_child(&mut child);
            false
        }
        None => true,
    }
}

/// Blocks until a child process exits without polling. On Unix it waits with `WNOWAIT`, so the
/// child stays unreaped and `Child::try_wait` (or `stop_backend`) still collects its status.
struct ExitWatch {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    handle: *mut std::ffi::c_void,
}

#[cfg(unix)]
impl ExitWatch {
    fn new(pid: u32) -> Option<Self> {
        Some(Self { pid })
    }

    /// True once the child exited; false when it cannot be waited on (e.g. already reaped).
    fn wait(self) -> bool {
        loop {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT,
                )
            };
            if result == 0 {
                return true;
            }
            if Error::last_os_error().kind() != ErrorKind::Interrupted {
                return false;
            }
        }
    }
}

#[cfg(windows)]
mod win32 {
    use std::ffi::c_void;
    pub const SYNCHRONIZE: u32 = 0x0010_0000;
    pub const INFINITE: u32 = 0xFFFF_FFFF;
    pub const WAIT_OBJECT_0: u32 = 0;
    #[link(name = "kernel32")]
    extern "system" {
        pub fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        pub fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        pub fn CloseHandle(handle: *mut c_void) -> i32;
    }
}

#[cfg(windows)]
impl ExitWatch {
    /// Call while the `Child` is still held, so the process id cannot have been reused.
    fn new(pid: u32) -> Option<Self> {
        let handle = unsafe { win32::OpenProcess(win32::SYNCHRONIZE, 0, pid) };
        (!handle.is_null()).then_some(Self { handle })
    }

    fn wait(self) -> bool {
        unsafe { win32::WaitForSingleObject(self.handle, win32::INFINITE) == win32::WAIT_OBJECT_0 }
    }
}

#[cfg(windows)]
impl Drop for ExitWatch {
    fn drop(&mut self) {
        unsafe {
            win32::CloseHandle(self.handle);
        }
    }
}

#[cfg(not(any(unix, windows)))]
impl ExitWatch {
    fn new(_pid: u32) -> Option<Self> {
        None
    }

    fn wait(self) -> bool {
        false
    }
}

/// Waits 1, 2, 4… seconds (at most 30) between restarts after repeated failures.
fn restart_delay(failures: u32) -> Duration {
    Duration::from_secs(1u64 << failures.min(5)).min(RESTART_DELAY_MAX)
}

/// Blocks until the process in `slot` has exited or been taken out of it. Returns false when the
/// app is stopping (or the slot is unusable), so the supervisor should end instead of restarting.
fn wait_until_exited(stopping: &AtomicBool, slot: &Mutex<Option<Child>>) -> bool {
    loop {
        if stopping.load(Ordering::SeqCst) {
            return false;
        }
        let watch = match slot.lock() {
            Ok(mut guard) => match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(None) => Some(ExitWatch::new(child.id())),
                    _ => None,
                },
                None => None,
            },
            Err(_) => return false,
        };
        let Some(watch) = watch else {
            return true;
        };
        // Blocks until the child exits; `stop_backend` also ends the wait by stopping it.
        if !watch.is_some_and(ExitWatch::wait) {
            std::thread::sleep(FALLBACK_POLL_INTERVAL);
        }
    }
}

/// Restarts a process whenever it exits until the app quits, backing off while it keeps failing.
fn keep_running<R: tauri::Runtime>(
    app: AppHandle<R>,
    name: &'static str,
    slot: fn(&BackendProcess) -> &Mutex<Option<Child>>,
    start: fn(&AppHandle<R>) -> Result<Child>,
) {
    std::thread::spawn(move || {
        let mut failures = 0u32;
        loop {
            let state = app.state::<BackendProcess>();
            let watching_since = Instant::now();
            if !wait_until_exited(&state.stopping, slot(&state)) {
                return;
            }
            if watching_since.elapsed() >= HEALTHY_UPTIME {
                failures = 0;
            }
            let delay = restart_delay(failures);
            failures = failures.saturating_add(1);
            eprintln!("[tauri] {name} stopped; restarting in {}s", delay.as_secs());
            std::thread::sleep(delay);
            if state.stopping.load(Ordering::SeqCst) {
                return;
            }
            match start(&app) {
                Ok(child) => {
                    store_child_unless_stopping(&state.stopping, slot(&state), child);
                }
                Err(error) => eprintln!("[tauri] {name} could not restart: {error}"),
            }
        }
    });
}

/// Where the phone reaches the app: Tailscale Serve forwards to the gateway, which checks the
/// Tailscale identity before passing requests to the server.
#[derive(Debug, PartialEq)]
struct GatewaySettings {
    allowed_login: String,
    external_host: String,
    /// The preferred origin: HTTPS when Serve offers it, since phones need a secure context.
    origin: String,
    /// Other Serve routes to the gateway that keep working (e.g. the older HTTP port).
    other_origins: Vec<String>,
}

fn gateway_settings(
    status: &serde_json::Value,
    serve: &serde_json::Value,
    gateway_port: u16,
) -> Option<GatewaySettings> {
    let own = &status["Self"];
    let host = own["DNSName"].as_str()?.trim_end_matches('.').to_string();
    let user_id = own["UserID"].as_u64()?.to_string();
    let allowed_login = status["User"][&user_id]["LoginName"].as_str()?.to_string();
    let target = format!("http://127.0.0.1:{gateway_port}");
    let mut origins: Vec<(u8, String)> = serve["Web"]
        .as_object()?
        .iter()
        .filter(|(_, web)| {
            web["Handlers"].as_object().is_some_and(|handlers| {
                handlers
                    .values()
                    .any(|handler| handler["Proxy"] == target.as_str())
            })
        })
        .filter_map(|(served, _)| {
            let (served_host, port) = served.rsplit_once(':')?;
            if served_host != host {
                return None;
            }
            match port {
                "443" => Some((0, format!("https://{host}"))),
                "8443" => Some((1, format!("https://{host}:8443"))),
                "8080" => Some((2, format!("http://{host}:8080"))),
                _ => None,
            }
        })
        .collect();
    origins.sort();
    let mut origins = origins.into_iter().map(|(_, origin)| origin);
    let origin = origins.next()?;
    Some(GatewaySettings {
        allowed_login,
        external_host: host,
        origin,
        other_origins: origins.collect(),
    })
}

/// Where the Tailscale app installs its CLI; `tailscale` on the PATH is the fallback.
fn tailscale_cli_locations() -> Vec<PathBuf> {
    if cfg!(windows) {
        vec![PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe")]
    } else {
        vec![PathBuf::from(
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        )]
    }
}

fn tailscale_json(args: &[&str]) -> Option<serde_json::Value> {
    let cli = tailscale_cli_locations()
        .into_iter()
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| PathBuf::from("tailscale"));
    let mut command = Command::new(cli);
    let mut child = hide_console(&mut command)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut output = Vec::new();
        let _ = stdout.read_to_end(&mut output);
        output
    });
    let deadline = Instant::now() + TAILSCALE_CLI_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let output = reader.join().ok()?;
    status?
        .success()
        .then(|| serde_json::from_slice(&output).ok())
        .flatten()
}

fn resolve_gateway_settings() -> Result<GatewaySettings> {
    gateway_settings(
        &tailscale_json(&["status", "--json"])
            .ok_or_else(|| io_error("Tailscale is not running"))?,
        &tailscale_json(&["serve", "status", "--json"])
            .ok_or_else(|| io_error("Tailscale Serve status is unavailable"))?,
        GATEWAY_PORT,
    )
    .ok_or_else(|| io_error("Tailscale Serve does not forward to the app gateway"))
}

/// What `terminal-v4-api` needs to run the gateway (see `rust/crates/api/src/tailscale_gateway.rs`).
fn gateway_env(settings: &GatewaySettings, gateway_port: u16) -> Vec<(&'static str, String)> {
    vec![
        (
            "TAILSCALE_GATEWAY_BIND",
            format!("127.0.0.1:{gateway_port}"),
        ),
        ("TAILSCALE_ALLOWED_LOGIN", settings.allowed_login.clone()),
        ("TAILSCALE_EXTERNAL_HOST", settings.external_host.clone()),
        ("TAILSCALE_APP_ORIGIN", settings.origin.clone()),
        ("TAILSCALE_APP_ORIGINS", settings.other_origins.join(",")),
    ]
}

const GATEWAY_SCRIPT: &str = "tailscale-local-proxy.mjs";

/// The bundled script in packaged builds, the checkout's in dev builds. No longer used to start
/// the gateway, which now runs inside `terminal-v4-api`; kept with its test for now.
#[cfg_attr(not(test), allow(dead_code))]
fn select_gateway_script(resources: Option<&Path>, repo_root: &Path) -> Option<PathBuf> {
    resources
        .map(|resources| resources.join("scripts").join(GATEWAY_SCRIPT))
        .into_iter()
        .chain([repo_root.join("scripts").join(GATEWAY_SCRIPT)])
        .find(|script| script.is_file())
}

/// Gateway-only `terminal-v4-api` for a server the app attached to instead of starting.
fn spawn_gateway<R: tauri::Runtime>(app_handle: &AppHandle<R>) -> Result<Child> {
    let settings = resolve_gateway_settings()?;
    let repo_root = resolve_repo_root()?;
    let backend_env = if cfg!(debug_assertions) {
        load_backend_env_file(&repo_root)?
    } else {
        load_desktop_env_file(app_handle)?
    };
    let rust_bin = find_rust_binary(app_handle, &repo_root, &backend_env)
        .ok_or_else(|| io_error("Rust backend binary not found for the Tailscale gateway"))?;
    eprintln!("[tauri] Starting Tailscale gateway for {}", settings.origin);
    let mut command = Command::new(rust_bin);
    hide_console(&mut command)
        .arg("tailscale-gateway")
        .envs(gateway_env(&settings, GATEWAY_PORT))
        .env("TAILSCALE_UPSTREAM_PORT", DESKTOP_PORT.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| io_error(format!("Failed to start the Tailscale gateway: {err}")))
}

fn stop_backend_child(child: &mut Child) {
    stop_backend_child_with_grace(child, Duration::from_secs(15));
}

fn stop_backend_child_with_grace(child: &mut Child, grace: Duration) {
    #[cfg(not(unix))]
    let _ = grace;
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(child.id() as i32, libc::SIGTERM);
        }
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn main() {
    tauri::Builder::default()
        .manage(file_clipboard::FileClipboard::default())
        .invoke_handler(tauri::generate_handler![file_clipboard::copy_file])
        .manage(BackendProcess {
            server: Mutex::new(None),
            gateway: Mutex::new(None),
            stopping: AtomicBool::new(false),
        })
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) && WINDOW_HIDDEN.load(Ordering::SeqCst) {
                let _ = webview.eval(visibility_script(false));
            }
        })
        .setup(|app| {
            let app_handle = app.handle().clone();
            if cfg!(any(windows, target_os = "linux")) {
                if let Err(error) = build_tray(app) {
                    eprintln!("[tauri] The tray icon could not be created: {error}");
                }
            }
            if desktop_backend_mode(env::var("TERMINAL_V4_BACKEND_MODE").ok().as_deref())? {
                wait_for_backend()?;
                eprintln!("[tauri] Attached to existing backend; desktop exit leaves it running");
                return Ok(());
            }
            let state = app.state::<BackendProcess>();
            if !backend_is_healthy() {
                // The server it starts runs the Tailscale gateway too (see `spawn_backend`).
                let mut child = spawn_backend(&app_handle)?;
                if let Err(err) = wait_for_backend() {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(err.into());
                }
                *state.server.lock().map_err(|_| io_error("Failed to lock backend process state"))? = Some(child);
                keep_running(app_handle.clone(), "server", |state| &state.server, spawn_backend);
                return Ok(());
            }
            eprintln!("[tauri] A server is already running on port {DESKTOP_PORT}; using it without supervising it.");
            if gateway_is_healthy_on(GATEWAY_PORT) {
                eprintln!("[tauri] Using the existing Tailscale gateway");
                return Ok(());
            }

            match spawn_gateway(&app_handle) {
                Ok(gateway) => {
                    if let Ok(mut guard) = state.gateway.lock() {
                        *guard = Some(gateway);
                    }
                    keep_running(
                        app_handle,
                        "Tailscale gateway",
                        |state| &state.gateway,
                        spawn_gateway,
                    );
                }
                Err(error) => eprintln!("[tauri] Phone access via Tailscale is off: {error}"),
            }

            Ok(())
        })
        // Like T3 Code: closing the window keeps the app (and its server) running until you quit.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if close_hides_window(cfg!(any(windows, target_os = "linux")), usable_tray()) {
                    api.prevent_close();
                    set_window_visible(window.app_handle(), false);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app_handle, event| match event {
            RunEvent::ExitRequested { .. } | RunEvent::Exit => {
                let state = app_handle.state::<BackendProcess>();
                app_handle.state::<file_clipboard::FileClipboard>().clear_staging();
                stop_backend(&state);
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => set_window_visible(app_handle, true),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::{
        desktop_backend_mode, desktop_jwt_secret, desktop_runtime_path, parse_env_file,
        resolve_data_dir_override,
    };
    use super::{
        desktop_share_mode, lan_fallback_jwt_secret, normalize_share_mode, select_gateway_script,
        store_child_unless_stopping,
    };
    use super::{gateway_env, gateway_settings, restart_delay, shared_data_dir, GatewaySettings};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::AtomicBool;
    use std::sync::Mutex;

    #[test]
    fn recognizes_an_existing_gateway_without_starting_a_child() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 1024];
            assert!(stream.read(&mut request).unwrap() > 0);
            stream.write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 10\r\n\r\nForbidden\n").unwrap();
        });
        assert!(super::gateway_is_healthy_on(port));
        server.join().unwrap();
        assert!(!super::gateway_is_healthy_on(port));
    }

    #[test]
    fn restarts_back_off_up_to_thirty_seconds() {
        assert_eq!(
            [0, 1, 2, 4, 5, 9].map(|failures| restart_delay(failures).as_secs()),
            [1, 2, 4, 16, 30, 30]
        );
    }

    #[test]
    fn uses_the_same_data_folder_as_the_server() {
        assert_eq!(
            shared_data_dir(Path::new("/Users/me/Library/Application Support")),
            PathBuf::from("/Users/me/Library/Application Support/terminal-v4")
        );
    }

    #[test]
    fn finds_the_phone_gateway_from_tailscale_serve() {
        let status = serde_json::json!({
            "Self": {"DNSName": "mac.tail1.ts.net.", "UserID": 42},
            "User": {"42": {"LoginName": "me@example.com"}}
        });
        let serve = serde_json::json!({"Web": {
            "mac.tail1.ts.net:3000": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}},
            "mac.tail1.ts.net:8080": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3040"}}}
        }});
        let unserved = serde_json::json!({"Web": {}});
        assert_eq!(
            (
                gateway_settings(&status, &serve, 3040),
                gateway_settings(&status, &unserved, 3040)
            ),
            (
                Some(GatewaySettings {
                    allowed_login: "me@example.com".into(),
                    external_host: "mac.tail1.ts.net".into(),
                    origin: "http://mac.tail1.ts.net:8080".into(),
                    other_origins: vec![],
                }),
                None
            )
        );
    }

    #[test]
    fn the_server_gets_every_gateway_setting_with_a_loopback_bind() {
        let settings = GatewaySettings {
            allowed_login: "me@example.com".into(),
            external_host: "mac.tail1.ts.net".into(),
            origin: "https://mac.tail1.ts.net:8443".into(),
            other_origins: vec![
                "http://mac.tail1.ts.net:8080".into(),
                "https://mac.tail1.ts.net".into(),
            ],
        };
        assert_eq!(
            gateway_env(&settings, 3040),
            vec![
                ("TAILSCALE_GATEWAY_BIND", "127.0.0.1:3040".to_string()),
                ("TAILSCALE_ALLOWED_LOGIN", "me@example.com".into()),
                ("TAILSCALE_EXTERNAL_HOST", "mac.tail1.ts.net".into()),
                (
                    "TAILSCALE_APP_ORIGIN",
                    "https://mac.tail1.ts.net:8443".into()
                ),
                (
                    "TAILSCALE_APP_ORIGINS",
                    "http://mac.tail1.ts.net:8080,https://mac.tail1.ts.net".into()
                ),
            ]
        );
    }

    #[test]
    fn prefers_https_serve_and_keeps_the_http_route_working_during_migration() {
        let status = serde_json::json!({
            "Self": {"DNSName": "mac.tail1.ts.net.", "UserID": 42},
            "User": {"42": {"LoginName": "me@example.com"}}
        });
        let serve = serde_json::json!({"Web": {
            "mac.tail1.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:9000"}}},
            "mac.tail1.ts.net:8080": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3040"}}},
            "mac.tail1.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3040"}}},
            "other.tail1.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3040"}}}
        }});
        assert_eq!(
            gateway_settings(&status, &serve, 3040),
            Some(GatewaySettings {
                allowed_login: "me@example.com".into(),
                external_host: "mac.tail1.ts.net".into(),
                origin: "https://mac.tail1.ts.net:8443".into(),
                other_origins: vec!["http://mac.tail1.ts.net:8080".into()],
            })
        );
    }

    #[test]
    fn desktop_browser_runtime_prefers_explicit_then_bundle_then_sibling_then_checkout() {
        let root = std::env::temp_dir().join(format!("v4-desktop-browser-{}", std::process::id()));
        let resources = root.join("Resources");
        let executable_dir = root.join("bin");
        let checkout = root.join("checkout");
        let dev = checkout.join(".runtime/browser");
        let sibling = executable_dir.join("browser-runtime");
        let bundled = resources.join("browser-runtime");
        let custom = root.join("custom browser");
        for candidate in [&dev, &sibling, &bundled, &custom] {
            let node = super::browser_node(candidate);
            std::fs::create_dir_all(node.parent().unwrap()).unwrap();
            std::fs::write(node, "fixture").unwrap();
            std::fs::write(candidate.join("runtime.json"), "{}").unwrap();
        }
        assert_eq!(
            super::select_browser_runtime(None, None, None, &checkout).unwrap(),
            dev
        );
        assert_eq!(
            super::select_browser_runtime(None, None, Some(&executable_dir), &checkout).unwrap(),
            sibling
        );
        assert_eq!(
            super::select_browser_runtime(None, Some(&resources), Some(&executable_dir), &checkout)
                .unwrap(),
            bundled
        );
        assert_eq!(
            super::select_browser_runtime(
                Some(&custom),
                Some(&resources),
                Some(&executable_dir),
                &checkout
            )
            .unwrap(),
            custom
        );
        assert!(super::select_browser_runtime(
            Some(&root.join("missing")),
            Some(&resources),
            None,
            &checkout
        )
        .is_err());
        std::fs::remove_file(bundled.join("runtime.json")).unwrap();
        assert!(super::select_browser_runtime(None, Some(&resources), None, &checkout).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn desktop_child_uses_owned_node_and_browser_root_without_host_node() {
        let root = std::path::Path::new("runtime");
        let mut command = std::process::Command::new("api");
        super::configure_browser_runtime(&mut command, root, Some(OsString::from("/host/bin")))
            .unwrap();
        let values: std::collections::HashMap<_, _> = command
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().into_owned(),
                    value.unwrap().to_os_string(),
                )
            })
            .collect();
        assert_eq!(values["TERMINAL_V4_BROWSER_RUNTIME_DIR"], root.as_os_str());
        assert_eq!(
            values["PLAYWRIGHT_NODE_BIN"],
            super::browser_node(root).as_os_str()
        );
        assert_eq!(
            values["PLAYWRIGHT_BROWSERS_PATH"],
            root.join("browsers").as_os_str()
        );
        assert_eq!(
            std::env::split_paths(&values["PATH"]).next().unwrap(),
            super::browser_node(root).parent().unwrap()
        );
    }

    #[test]
    fn development_prefers_debug_backend_and_packaged_build_prefers_release() {
        let root = std::path::Path::new("repo");
        let binary = "terminal-v4-api";
        let debug = root.join("rust/target/debug").join(binary);
        let release = root.join("rust/target/release").join(binary);
        assert_eq!(
            super::repository_binary_candidates(root, binary, true),
            [debug.clone(), release.clone()]
        );
        assert_eq!(
            super::repository_binary_candidates(root, binary, false),
            [release, debug]
        );
    }

    #[cfg(unix)]
    #[test]
    fn desktop_path_keeps_system_tools_and_discovers_user_cli_directory() {
        let root = std::env::temp_dir().join(format!("v4-path-{}", std::process::id()));
        let bin = root.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let resolved = desktop_runtime_path(
            Some("/usr/bin:/bin".into()),
            Some(root.clone().into_os_string()),
        )
        .unwrap();
        let paths: Vec<_> = std::env::split_paths(&resolved).collect();
        assert_eq!(
            &paths[..2],
            &[
                std::path::PathBuf::from("/usr/bin"),
                std::path::PathBuf::from("/bin")
            ]
        );
        assert!(paths.contains(&bin));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn backend_shutdown_allows_cleanup_before_forced_termination() {
        use std::io::Read;
        let mut child = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "trap 'exit 23' TERM; printf ready; while :; do sleep 0.1; done",
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = [0; 5];
        child.stdout.take().unwrap().read_exact(&mut ready).unwrap();
        assert_eq!(&ready, b"ready");
        super::stop_backend_child(&mut child);
        assert_eq!(child.wait().unwrap().code(), Some(23));
    }
    #[cfg(unix)]
    #[test]
    fn backend_shutdown_allows_worker_cleanup_longer_than_five_seconds() {
        use std::io::Read;
        let mut child = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "trap 'sleep 6; exit 23' TERM; printf ready; while :; do sleep 0.1; done",
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = [0; 5];
        child.stdout.take().unwrap().read_exact(&mut ready).unwrap();
        assert_eq!(&ready, b"ready");
        super::stop_backend_child(&mut child);
        assert_eq!(
            child.wait().unwrap().code(),
            Some(23),
            "Desktop forced termination before worker cleanup could finish"
        );
    }
    #[cfg(unix)]
    #[test]
    fn backend_shutdown_forces_a_noncooperating_child_after_its_deadline() {
        use std::{io::Read, os::unix::process::ExitStatusExt};
        let mut child = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "trap '' TERM; printf ready; while :; do sleep 0.1; done",
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = [0; 5];
        child.stdout.take().unwrap().read_exact(&mut ready).unwrap();
        assert_eq!(&ready, b"ready");
        let started = std::time::Instant::now();
        super::stop_backend_child_with_grace(&mut child, std::time::Duration::from_millis(150));
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }
    #[cfg(unix)]
    #[test]
    fn exit_watch_blocks_until_the_child_exits_and_leaves_it_reapable() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 0.6"])
            .spawn()
            .unwrap();
        let started = std::time::Instant::now();
        let watch = super::ExitWatch::new(child.id()).unwrap();
        assert!(watch.wait());
        let blocked_for = started.elapsed();
        let status = child.try_wait().unwrap();
        assert_eq!(
            (
                blocked_for >= std::time::Duration::from_millis(500),
                status.map(|s| s.code())
            ),
            (true, Some(Some(0)))
        );
    }

    #[test]
    fn closing_requires_a_usable_tray_on_windows_and_linux() {
        assert_eq!(
            [
                super::close_hides_window(false, false),
                super::close_hides_window(true, true),
                super::close_hides_window(true, false),
            ],
            [true, true, false]
        );
    }

    #[test]
    fn the_page_is_told_whether_the_window_is_visible() {
        assert_eq!(
            [
                super::visibility_script(false),
                super::visibility_script(true)
            ],
            [
                "window.__v4DesktopVisibility && window.__v4DesktopVisibility(false);",
                "window.__v4DesktopVisibility && window.__v4DesktopVisibility(true);",
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn supervisor_wait_ends_when_the_child_exits_and_when_it_is_stopped() {
        use std::process::{Command, Stdio};
        let spawn = |seconds: &str| {
            Command::new("sleep")
                .arg(seconds)
                .stdin(Stdio::null())
                .spawn()
                .unwrap()
        };
        let running = AtomicBool::new(false);

        let exits_by_itself = Mutex::new(Some(spawn("0.5")));
        let started = std::time::Instant::now();
        let by_itself = super::wait_until_exited(&running, &exits_by_itself);
        let waited_for_exit = started.elapsed() >= std::time::Duration::from_millis(400);

        let stopped_slot = Mutex::new(Some(spawn("30")));
        let stopping = AtomicBool::new(false);
        let (stopped_early, by_stop) = std::thread::scope(|scope| {
            let waiter = scope.spawn(|| super::wait_until_exited(&stopping, &stopped_slot));
            std::thread::sleep(std::time::Duration::from_millis(200));
            stopping.store(true, std::sync::atomic::Ordering::SeqCst);
            let mut child = stopped_slot.lock().unwrap().take().unwrap();
            let started = std::time::Instant::now();
            super::stop_backend_child(&mut child);
            (
                started.elapsed() < std::time::Duration::from_secs(5),
                waiter.join().unwrap(),
            )
        });
        let _ = exits_by_itself
            .lock()
            .unwrap()
            .take()
            .map(|mut child| child.wait());

        assert_eq!(
            (by_itself, waited_for_exit, stopped_early, by_stop),
            (true, true, true, false)
        );
    }

    #[cfg(unix)]
    #[test]
    fn exit_watch_returns_at_once_for_a_child_that_was_already_reaped() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        let started = std::time::Instant::now();
        let waited = super::ExitWatch::new(pid).map(super::ExitWatch::wait);
        assert!(started.elapsed() < std::time::Duration::from_millis(200));
        assert_ne!(waited, Some(true));
    }

    use std::ffi::OsString;

    #[test]
    fn attach_mode_is_explicit_and_unknown_modes_fail() {
        assert!(!desktop_backend_mode(None).unwrap());
        assert!(!desktop_backend_mode(Some("owned")).unwrap());
        assert!(desktop_backend_mode(Some("attach")).unwrap());
        assert!(desktop_backend_mode(Some("typo")).is_err());
    }

    #[test]
    fn parse_env_file_reads_plain_and_quoted_pairs() {
        let parsed = parse_env_file(
            r#"
            # comment
            STORAGE_DATABASE_URL=postgres://db.example/app
            TERMINAL_DATA_DIR="C:\Users\conor\AppData\Local\terminal-v4"
            EMPTY=
            "#,
        );

        assert_eq!(
            parsed,
            vec![
                (
                    "STORAGE_DATABASE_URL".to_string(),
                    "postgres://db.example/app".to_string()
                ),
                (
                    "TERMINAL_DATA_DIR".to_string(),
                    r"C:\Users\conor\AppData\Local\terminal-v4".to_string()
                ),
                ("EMPTY".to_string(), "".to_string()),
            ]
        );
    }

    #[test]
    fn jwt_secret_can_come_from_a_file_named_in_the_settings() {
        let path = std::env::temp_dir().join(format!("v4-desktop-jwt-{}", std::process::id()));
        std::fs::write(&path, "saved-secret\n").unwrap();
        let backend_env = vec![(
            "JWT_SECRET_FILE".to_string(),
            path.to_string_lossy().into_owned(),
        )];

        let secret = desktop_jwt_secret("off", &backend_env).unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(secret, Some("saved-secret".to_string()));
    }

    #[test]
    fn an_unreadable_or_empty_jwt_secret_file_stops_the_server_start() {
        if std::env::var_os("JWT_SECRET").is_some() || std::env::var_os("JWT_SECRET_FILE").is_some()
        {
            return;
        }
        let missing =
            std::env::temp_dir().join(format!("v4-desktop-missing-{}", std::process::id()));
        let empty = std::env::temp_dir().join(format!("v4-desktop-empty-{}", std::process::id()));
        std::fs::write(&empty, " \n").unwrap();
        let settings = |path: &Path| {
            vec![(
                "JWT_SECRET_FILE".to_string(),
                path.to_string_lossy().into_owned(),
            )]
        };

        let missing_result = desktop_jwt_secret("off", &settings(&missing));
        let empty_result = desktop_jwt_secret("lan", &settings(&empty));
        let _ = std::fs::remove_file(&empty);

        let missing_error = missing_result.unwrap_err().to_string();
        let empty_error = empty_result.unwrap_err().to_string();
        assert!(missing_error.contains("JWT_SECRET_FILE"), "{missing_error}");
        assert!(missing_error.contains(&missing.display().to_string()));
        assert!(empty_error.contains("empty"), "{empty_error}");
    }

    #[test]
    fn resolve_data_dir_override_uses_backend_env_when_process_env_missing() {
        let backend_env = vec![(
            "TERMINAL_DATA_DIR".to_string(),
            r"C:\Users\conor\AppData\Local\terminal-v4".to_string(),
        )];

        let resolved = resolve_data_dir_override(&backend_env);

        assert_eq!(
            resolved,
            Some(OsString::from(r"C:\Users\conor\AppData\Local\terminal-v4"))
        );
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("v4-desktop-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("scripts")).unwrap();
        dir
    }

    #[test]
    fn gateway_script_prefers_the_bundled_copy_and_falls_back_to_the_checkout() {
        let resources = scratch_dir("gateway-resources");
        let repo = scratch_dir("gateway-repo");
        let script = "tailscale-local-proxy.mjs";
        std::fs::write(repo.join("scripts").join(script), "").unwrap();
        let checkout_only = select_gateway_script(Some(&resources), &repo);
        std::fs::write(resources.join("scripts").join(script), "").unwrap();
        let bundled = select_gateway_script(Some(&resources), &repo);
        let no_resources = select_gateway_script(None, &repo);
        std::fs::remove_file(repo.join("scripts").join(script)).unwrap();
        let missing = select_gateway_script(Some(&repo), &repo);
        let _ = std::fs::remove_dir_all(&resources);
        let _ = std::fs::remove_dir_all(&repo);

        assert_eq!(
            (checkout_only, bundled, no_resources, missing),
            (
                Some(repo.join("scripts").join(script)),
                Some(resources.join("scripts").join(script)),
                Some(repo.join("scripts").join(script)),
                None
            )
        );
    }

    #[test]
    fn share_mode_comes_from_the_settings_and_defaults_to_off() {
        assert_eq!(
            (
                normalize_share_mode(Some(" LAN\n".to_string())),
                normalize_share_mode(Some("  ".to_string())),
                normalize_share_mode(None),
            ),
            ("lan".to_string(), "off".to_string(), "off".to_string())
        );
        if std::env::var_os("TERMINAL_V4_SHARE_MODE").is_none() {
            let backend_env = vec![("TERMINAL_V4_SHARE_MODE".to_string(), "lan".to_string())];
            assert_eq!(desktop_share_mode(&backend_env), "lan");
            assert_eq!(desktop_share_mode(&[]), "off");
        }
    }

    #[test]
    fn lan_mode_without_a_configured_secret_gets_a_stable_random_one() {
        if std::env::var_os("JWT_SECRET").is_some() || std::env::var_os("JWT_SECRET_FILE").is_some()
        {
            return;
        }
        let first = desktop_jwt_secret("lan", &[]).unwrap().unwrap();
        let second = desktop_jwt_secret("lan", &[]).unwrap().unwrap();

        assert_eq!(first, second);
        assert_eq!(first, lan_fallback_jwt_secret().unwrap());
        assert_eq!(first.len(), 64);
        assert!(first.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(desktop_jwt_secret("off", &[]).unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_child_started_during_shutdown_is_stopped_instead_of_stored() {
        use std::process::{Command, Stdio};
        let spawn = || {
            Command::new("sleep")
                .arg("30")
                .stdin(Stdio::null())
                .spawn()
                .unwrap()
        };
        let running_slot = Mutex::new(None);
        let stopped_slot = Mutex::new(None);

        let stored = store_child_unless_stopping(&AtomicBool::new(false), &running_slot, spawn());
        let rejected = store_child_unless_stopping(&AtomicBool::new(true), &stopped_slot, spawn());
        let mut kept = running_slot.lock().unwrap().take().unwrap();
        let still_running = matches!(kept.try_wait(), Ok(None));
        let _ = kept.kill();
        let _ = kept.wait();

        assert_eq!(
            (
                stored,
                still_running,
                rejected,
                stopped_slot.lock().unwrap().is_none()
            ),
            (true, true, false, true)
        );
    }
}
