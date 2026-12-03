//! Short-lived phone links: a plain TCP forward from this computer's Tailscale address to a
//! local dev server, so the app opens in the phone's real Safari. Off until asked for, bound
//! only to the Tailscale IPv4 address (never 0.0.0.0, never Funnel), and gone after 30 minutes.
use crate::{
    auth::{self, AuthenticatedUser},
    dev_servers::reserved_port,
    state::AppState,
    ApiError,
};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::{delete, get},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::watch,
    task::JoinSet,
    time::Instant,
};
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(30 * 60);
const MAX_SHARES: usize = 4;
const MAX_CONNECTIONS: usize = 128;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/tailnet-shares", get(list).post(create))
        .route("/api/tailnet-shares/{id}", delete(stop))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareView {
    id: Uuid,
    target_port: u16,
    url: String,
    expires_at: i64,
}

struct Share {
    owner: String,
    view: ShareView,
    deadline: Arc<Mutex<Instant>>,
    stop: watch::Sender<bool>,
}

type Registry = HashMap<PathBuf, Vec<Share>>;

fn registry() -> &'static Mutex<Registry> {
    static SHARES: OnceLock<Mutex<Registry>> = OnceLock::new();
    SHARES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn create_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub(crate) fn shutdown(state: &AppState) {
    if let Ok(mut shares) = registry().lock() {
        for share in shares.remove(&state.config().data_dir).unwrap_or_default() {
            let _ = share.stop.send(true);
        }
    }
}

// ---------- Tailscale address ----------

pub(crate) fn is_tailnet(ip: Ipv4Addr) -> bool {
    let [first, second, ..] = ip.octets();
    first == 100 && (second & 0xc0) == 64
}

/// The Tailscale address among this computer's interfaces: a 100.64.0.0/10 address,
/// preferring Tailscale's own interface (`utun*` on macOS, `tailscale*` on Linux).
pub(crate) fn select_tailscale_ip(interfaces: &[(String, Ipv4Addr)]) -> Option<Ipv4Addr> {
    let tailnet = || interfaces.iter().filter(|(_, ip)| is_tailnet(*ip));
    tailnet()
        .find(|(name, _)| name.starts_with("utun") || name.starts_with("tailscale"))
        .or_else(|| tailnet().next())
        .map(|(_, ip)| *ip)
}

#[cfg(unix)]
fn interface_ipv4s() -> Vec<(String, Ipv4Addr)> {
    let mut found = Vec::new();
    // getifaddrs returns a linked list this function owns until freeifaddrs.
    unsafe {
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut head) != 0 {
            return found;
        }
        let mut cursor = head;
        while let Some(entry) = cursor.as_ref() {
            if !entry.ifa_addr.is_null()
                && i32::from((*entry.ifa_addr).sa_family) == libc::AF_INET
                && !entry.ifa_name.is_null()
            {
                let address = &*(entry.ifa_addr as *const libc::sockaddr_in);
                found.push((
                    std::ffi::CStr::from_ptr(entry.ifa_name)
                        .to_string_lossy()
                        .into_owned(),
                    Ipv4Addr::from(u32::from_be(address.sin_addr.s_addr)),
                ));
            }
            cursor = entry.ifa_next;
        }
        libc::freeifaddrs(head);
    }
    found
}

#[cfg(not(unix))]
fn interface_ipv4s() -> Vec<(String, Ipv4Addr)> {
    Vec::new()
}

async fn tailscale_cli_ip() -> Option<Ipv4Addr> {
    for program in [
        "tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ] {
        let Ok(Ok(output)) = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::process::Command::new(program)
                .args(["ip", "-4"])
                .kill_on_drop(true)
                .output(),
        )
        .await
        else {
            continue;
        };
        let found = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| line.trim().parse::<Ipv4Addr>().ok())
            .find(|ip| is_tailnet(*ip));
        if found.is_some() {
            return found;
        }
    }
    None
}

async fn tailscale_ip() -> Option<Ipv4Addr> {
    match select_tailscale_ip(&interface_ipv4s()) {
        Some(ip) => Some(ip),
        None => tailscale_cli_ip().await,
    }
}

// ---------- Forwarding ----------

async fn connect_local(port: u16) -> Option<TcpStream> {
    for ip in [
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ] {
        if let Ok(Ok(stream)) = tokio::time::timeout(
            CONNECT_TIMEOUT,
            TcpStream::connect(SocketAddr::new(ip, port)),
        )
        .await
        {
            return Some(stream);
        }
    }
    None
}

async fn forward(mut inbound: TcpStream, target_port: u16) {
    let Some(mut outbound) = connect_local(target_port).await else {
        return;
    };
    let _ = inbound.set_nodelay(true);
    let _ = outbound.set_nodelay(true);
    let _ = tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await;
}

/// Accepts connections until stopped or past the deadline; open connections end with it.
pub(crate) async fn serve(
    listener: TcpListener,
    target_port: u16,
    mut stop: watch::Receiver<bool>,
    deadline: Arc<Mutex<Instant>>,
) {
    let current = |deadline: &Arc<Mutex<Instant>>| {
        deadline
            .lock()
            .map(|value| *value)
            .unwrap_or_else(|_| Instant::now())
    };
    let mut connections = JoinSet::new();
    loop {
        let until = current(&deadline);
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    break;
                }
            }
            _ = tokio::time::sleep_until(until) => {
                if current(&deadline) <= Instant::now() {
                    break;
                }
            }
            accepted = listener.accept() => {
                if let Ok((socket, _)) = accepted {
                    if connections.len() < MAX_CONNECTIONS {
                        connections.spawn(forward(socket, target_port));
                    }
                }
            }
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
        }
    }
    connections.abort_all();
}

// ---------- Routes ----------

fn now_ms() -> i64 {
    crate::v4_agent::interaction::now_ms()
}

fn expires_at_ms() -> i64 {
    now_ms() + i64::try_from(TTL.as_millis()).unwrap_or(i64::MAX)
}

fn owned(state: &AppState, user_id: &str) -> Vec<ShareView> {
    registry()
        .lock()
        .ok()
        .and_then(|shares| {
            shares.get(&state.config().data_dir).map(|list| {
                list.iter()
                    .filter(|share| share.owner == user_id)
                    .map(|share| share.view.clone())
                    .collect()
            })
        })
        .unwrap_or_default()
}

async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
) -> Json<Vec<ShareView>> {
    Json(owned(&state, &user.user_id))
}

#[derive(Deserialize)]
struct CreateInput {
    port: u16,
}

fn refuse(status: StatusCode, message: impl Into<String>) -> ApiError {
    ApiError {
        status,
        message: message.into(),
    }
}

async fn create(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    authority: Option<Extension<auth::LocalAuthority>>,
    Json(input): Json<CreateInput>,
) -> Result<Json<ShareView>, ApiError> {
    let port = input.port;
    if reserved_port(port, state.config().port) {
        return Err(ApiError::bad_request(format!(
            "Port {port} belongs to V4 itself and can't be shared"
        )));
    }
    if authority.is_none() {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "Open V4 on this computer's own address to share to your phone",
        ));
    }
    let _creating = create_lock().lock().await;
    let data_dir = state.config().data_dir.clone();
    {
        let mut shares = registry()
            .lock()
            .map_err(|_| ApiError::internal("Phone links are unavailable"))?;
        let list = shares.entry(data_dir.clone()).or_default();
        if let Some(share) = list
            .iter_mut()
            .find(|share| share.owner == user.user_id && share.view.target_port == port)
        {
            if let Ok(mut deadline) = share.deadline.lock() {
                *deadline = Instant::now() + TTL;
            }
            share.view.expires_at = expires_at_ms();
            return Ok(Json(share.view.clone()));
        }
        if list.len() >= MAX_SHARES {
            return Err(refuse(
                StatusCode::TOO_MANY_REQUESTS,
                format!("Up to {MAX_SHARES} phone links at once. Stop one first."),
            ));
        }
    }
    if connect_local(port).await.is_none() {
        return Err(refuse(
            StatusCode::CONFLICT,
            format!("Nothing is answering on port {port} yet"),
        ));
    }
    let ip = tailscale_ip().await.ok_or_else(|| {
        refuse(
            StatusCode::CONFLICT,
            "Tailscale isn't connected on this computer",
        )
    })?;
    let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(ip), 0))
        .await
        .map_err(|error| ApiError::internal(format!("Could not open a phone link: {error}")))?;
    let local = listener
        .local_addr()
        .map_err(|error| ApiError::internal(error.to_string()))?;
    let view = ShareView {
        id: Uuid::new_v4(),
        target_port: port,
        url: format!("http://{ip}:{}/", local.port()),
        expires_at: expires_at_ms(),
    };
    let deadline = Arc::new(Mutex::new(Instant::now() + TTL));
    let (stop_tx, stop_rx) = watch::channel(false);
    let id = view.id;
    let task_deadline = deadline.clone();
    let task_dir = data_dir.clone();
    tokio::spawn(async move {
        serve(listener, port, stop_rx, task_deadline).await;
        if let Ok(mut shares) = registry().lock() {
            if let Some(list) = shares.get_mut(&task_dir) {
                list.retain(|share| share.view.id != id);
            }
        }
    });
    registry()
        .lock()
        .map_err(|_| ApiError::internal("Phone links are unavailable"))?
        .entry(data_dir)
        .or_default()
        .push(Share {
            owner: user.user_id,
            view: view.clone(),
            deadline,
            stop: stop_tx,
        });
    Ok(Json(view))
}

async fn stop(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let mut shares = registry()
        .lock()
        .map_err(|_| ApiError::internal("Phone links are unavailable"))?;
    let list = shares.entry(state.config().data_dir.clone()).or_default();
    let index = list
        .iter()
        .position(|share| share.view.id == id && share.owner == user.user_id)
        .ok_or_else(|| ApiError::not_found("That phone link already ended"))?;
    let _ = list.remove(index).stop.send(true);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tower::ServiceExt;

    #[test]
    fn picks_the_tailscale_address_and_ignores_others() {
        let ip = |text: &str| text.parse::<Ipv4Addr>().unwrap();
        let interfaces = vec![
            ("lo0".to_owned(), ip("127.0.0.1")),
            ("en0".to_owned(), ip("192.168.1.20")),
            ("en5".to_owned(), ip("100.64.0.9")),
            ("utun4".to_owned(), ip("100.77.116.11")),
        ];
        assert_eq!(select_tailscale_ip(&interfaces), Some(ip("100.77.116.11")));
        assert_eq!(
            select_tailscale_ip(&interfaces[..3]),
            Some(ip("100.64.0.9"))
        );
        assert_eq!(select_tailscale_ip(&interfaces[..2]), None);
        assert_eq!(
            [
                "100.63.255.255",
                "100.64.0.0",
                "100.127.255.255",
                "100.128.0.0",
                "10.0.0.1"
            ]
            .map(|value| is_tailnet(ip(value))),
            [false, true, true, false, false]
        );
    }

    #[test]
    fn refuses_v4_ports() {
        assert_eq!(
            [0, 3020, 3030, 3040, 8080, 3045, 5173].map(|port| reserved_port(port, 3045)),
            [true, true, true, true, true, true, false]
        );
    }

    async fn http_server() -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let mut buffer = [0u8; 1024];
                    let read = socket.read(&mut buffer).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buffer[..read]).into_owned();
                    let path = request.split_whitespace().nth(1).unwrap_or("").to_owned();
                    let body = format!("hello from {path}");
                    let _ = socket
                        .write_all(
                            format!(
                                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                                body.len()
                            )
                            .as_bytes(),
                        )
                        .await;
                });
            }
        });
        (port, task)
    }

    async fn get(port: u16, path: &str) -> std::io::Result<String> {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
        stream
            .write_all(format!("GET {path} HTTP/1.1\r\nhost: 100.77.116.11\r\n\r\n").as_bytes())
            .await?;
        let mut response = String::new();
        stream.read_to_string(&mut response).await?;
        Ok(response)
    }

    async fn forwarder(
        target: u16,
        ttl: Duration,
    ) -> (
        u16,
        watch::Sender<bool>,
        Arc<Mutex<Instant>>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (stop, stop_rx) = watch::channel(false);
        let deadline = Arc::new(Mutex::new(Instant::now() + ttl));
        let task = tokio::spawn(serve(listener, target, stop_rx, deadline.clone()));
        (port, stop, deadline, task)
    }

    #[tokio::test]
    async fn forwards_http_unchanged_and_stops_on_request() {
        let (target, server) = http_server().await;
        let (port, stop, _deadline, task) = forwarder(target, TTL).await;
        let response = get(port, "/hello?x=1").await.unwrap();
        assert!(
            response.starts_with("HTTP/1.1 200 OK") && response.ends_with("hello from /hello?x=1"),
            "{response}"
        );
        stop.send(true).unwrap();
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap();
        assert!(get(port, "/").await.is_err());
        server.abort();
    }

    #[tokio::test]
    async fn reaches_a_dev_server_listening_only_on_ipv6_loopback() {
        let Ok(target) = TcpListener::bind("[::1]:0").await else {
            return;
        };
        let target_port = target.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = target.accept().await.unwrap();
            let mut buffer = [0u8; 64];
            let read = socket.read(&mut buffer).await.unwrap();
            socket.write_all(&buffer[..read]).await.unwrap();
        });
        let (port, stop, _deadline, task) = forwarder(target_port, TTL).await;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(b"ping over ipv6").await.unwrap();
        let mut reply = [0u8; 14];
        stream.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"ping over ipv6");
        stop.send(true).unwrap();
        task.await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn expires_at_the_deadline_unless_extended() {
        let (target, server) = http_server().await;
        let (port, _stop, deadline, task) = forwarder(target, Duration::from_millis(300)).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        *deadline.lock().unwrap() = Instant::now() + Duration::from_millis(400);
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(get(port, "/still")
            .await
            .unwrap()
            .ends_with("hello from /still"));
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap();
        assert!(get(port, "/").await.is_err());
        server.abort();
    }

    #[tokio::test]
    async fn create_refuses_v4_ports_and_logins_without_local_authority() {
        let data = tempfile::tempdir().unwrap();
        let state = AppState::new(terminal_v4_core::AppConfig {
            data_dir: data.path().into(),
            port: 3046,
            ..Default::default()
        })
        .unwrap();
        let app = routes()
            .layer(Extension(AuthenticatedUser {
                user_id: "share-fixture".into(),
                username: "synthetic".into(),
            }))
            .with_state(state.clone());
        let post = |port: u16| {
            Request::builder()
                .method("POST")
                .uri("/api/tailnet-shares")
                .header("content-type", "application/json")
                .body(Body::from(format!("{{\"port\":{port}}}")))
                .unwrap()
        };
        for (port, status) in [
            (3030, StatusCode::BAD_REQUEST),
            (8080, StatusCode::BAD_REQUEST),
            (3046, StatusCode::BAD_REQUEST),
            (5173, StatusCode::FORBIDDEN),
        ] {
            let response = app.clone().oneshot(post(port)).await.unwrap();
            assert_eq!(response.status(), status, "port {port}");
        }
        assert!(owned(&state, "share-fixture").is_empty());
    }
}
