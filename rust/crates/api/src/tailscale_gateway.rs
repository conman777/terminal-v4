//! Owner-only phone gateway behind private Tailscale Serve, ported from
//! `scripts/tailscale-local-proxy.mjs` so the Mac app no longer runs a Node process for it.
//!
//! Identity headers are trustworthy only behind Tailscale Serve on loopback:
//! https://tailscale.com/docs/features/tailscale-serve#identity-headers
//! Serve may expose the gateway on several own-device origins (for example HTTPS on 8443 beside
//! the older private HTTP on 8080); each request must use one of them consistently. Accepted
//! requests are forwarded over loopback TCP, so the API sees the same peer, Host and Origin it
//! saw behind the Node gateway.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, Response};
use axum::http::{StatusCode, Version};
use axum::Router;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};

/// Set to the loopback address the gateway listens on (e.g. `127.0.0.1:3040`) to turn it on.
pub const BIND_VAR: &str = "TAILSCALE_GATEWAY_BIND";
/// Read once at start and then removed, so a server started from a V4 terminal does not inherit
/// the gateway. `TAILSCALE_APP_ORIGIN` stays: CORS and the welcome screen read it.
const GATEWAY_ONLY_VARS: [&str; 5] = [
    BIND_VAR,
    "TAILSCALE_ALLOWED_LOGIN",
    "TAILSCALE_EXTERNAL_HOST",
    "TAILSCALE_APP_ORIGINS",
    "TAILSCALE_UPSTREAM_PORT",
];
const UPGRADE_TIMEOUT: Duration = Duration::from_secs(15);
const BIND_RETRY_MAX: Duration = Duration::from_secs(60);

const HOP_HEADERS: [&str; 9] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];
const UNTRUSTED_REQUEST_HEADERS: [&str; 7] = [
    "host",
    "origin",
    "forwarded",
    "x-real-ip",
    "x-http-method-override",
    "x-method-override",
    "x-terminal-preview-controller-origin",
];
const UNTRUSTED_REQUEST_PREFIXES: [&str; 5] = [
    "x-forwarded-",
    "x-original-",
    "x-rewrite-",
    "tailscale-",
    "proxy-",
];
const CONTROLLER_ORIGIN: &str = "x-terminal-preview-controller-origin";

#[derive(Debug, Clone, PartialEq)]
struct AllowedOrigin {
    origin: String,
    authority: String,
    proto: &'static str,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GatewayConfig {
    allowed_login: String,
    /// Keyed by the exact `Host` header Serve sends for that origin.
    origins: HashMap<String, AllowedOrigin>,
    bind: SocketAddr,
    upstream_port: Option<u16>,
}

impl GatewayConfig {
    pub fn new(
        allowed_login: &str,
        external_host: &str,
        external_origin: Option<&str>,
        external_origins: &[&str],
        bind: SocketAddr,
    ) -> Result<Self, String> {
        if allowed_login.is_empty()
            || allowed_login != allowed_login.trim()
            || allowed_login.chars().any(|c| c <= '\x1f' || c == '\x7f')
        {
            return Err("Set a valid TAILSCALE_ALLOWED_LOGIN".into());
        }
        if !valid_external_host(external_host) {
            return Err("Set TAILSCALE_EXTERNAL_HOST to the own-device Tailscale DNS name".into());
        }
        if bind.ip() != IpAddr::V4(Ipv4Addr::LOCALHOST) {
            return Err(format!("{BIND_VAR} must be a 127.0.0.1 address"));
        }
        let default_origin = format!("https://{external_host}");
        let mut origins = HashMap::new();
        for candidate in std::iter::once(external_origin.unwrap_or(&default_origin))
            .chain(external_origins.iter().copied())
        {
            let allowed = own_device_origin(candidate, external_host).ok_or(
                "TAILSCALE_APP_ORIGIN must be own-device HTTPS (443 or 8443) or private HTTP port 8080",
            )?;
            origins.insert(allowed.authority.clone(), allowed);
        }
        Ok(Self {
            allowed_login: allowed_login.to_owned(),
            origins,
            bind,
            upstream_port: None,
        })
    }

    /// The gateway settings in `vars`, or `None` when `TAILSCALE_GATEWAY_BIND` is not set.
    pub fn from_vars(vars: impl Fn(&str) -> Option<String>) -> Option<Result<Self, String>> {
        let bind = vars(BIND_VAR).filter(|value| !value.trim().is_empty())?;
        Some((|| {
            let bind: SocketAddr = bind
                .trim()
                .parse()
                .map_err(|_| format!("{BIND_VAR} must be a 127.0.0.1 address with a port"))?;
            let origins = vars("TAILSCALE_APP_ORIGINS").unwrap_or_default();
            let origins: Vec<&str> = origins
                .split(',')
                .map(str::trim)
                .filter(|origin| !origin.is_empty())
                .collect();
            let mut config = Self::new(
                &vars("TAILSCALE_ALLOWED_LOGIN").unwrap_or_default(),
                &vars("TAILSCALE_EXTERNAL_HOST").unwrap_or_default(),
                vars("TAILSCALE_APP_ORIGIN").as_deref(),
                &origins,
                bind,
            )?;
            config.upstream_port = match vars("TAILSCALE_UPSTREAM_PORT") {
                Some(port) => Some(
                    port.trim()
                        .parse::<u16>()
                        .ok()
                        .filter(|port| *port != 0)
                        .ok_or("Gateway ports must be valid TCP ports")?,
                ),
                None => None,
            };
            Ok(config)
        })())
    }

    /// Reads the gateway settings and removes the gateway-only variables from the environment.
    /// Call before any thread starts.
    pub fn take_from_env() -> Option<Result<Self, String>> {
        let config = Self::from_vars(|name| std::env::var(name).ok());
        for name in GATEWAY_ONLY_VARS {
            std::env::remove_var(name);
        }
        config
    }

    pub fn bind_addr(&self) -> SocketAddr {
        self.bind
    }

    /// `TAILSCALE_UPSTREAM_PORT`, used by the standalone `tailscale-gateway` command.
    pub fn upstream_port(&self) -> Option<u16> {
        self.upstream_port
    }
}

fn valid_external_host(host: &str) -> bool {
    let Some(name) = host.strip_suffix(".ts.net") else {
        return false;
    };
    let bytes = name.as_bytes();
    let edge = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    !bytes.is_empty()
        && bytes.first().is_some_and(edge)
        && bytes.last().is_some_and(edge)
        && bytes
            .iter()
            .all(|byte| edge(byte) || *byte == b'.' || *byte == b'-')
        && !host.contains("..")
}

fn own_device_origin(candidate: &str, external_host: &str) -> Option<AllowedOrigin> {
    let parsed = url::Url::parse(candidate).ok()?;
    let proto = match (parsed.scheme(), parsed.port()) {
        ("https", None | Some(8443)) => "https",
        ("http", Some(8080)) => "http",
        _ => return None,
    };
    let exact = parsed.host_str() == Some(external_host)
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.path() == "/"
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && parsed.origin().ascii_serialization() == candidate;
    exact.then(|| AllowedOrigin {
        origin: candidate.to_owned(),
        authority: match parsed.port() {
            Some(port) => format!("{external_host}:{port}"),
            None => external_host.to_owned(),
        },
        proto,
    })
}

/// Where the gateway reaches the API: loopback when the API listens on every interface.
pub fn upstream_for(api: SocketAddr) -> SocketAddr {
    if api.ip().is_unspecified() {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), api.port())
    } else {
        api
    }
}

struct Gateway {
    allowed_login: String,
    origins: HashMap<String, AllowedOrigin>,
    upstream: SocketAddr,
}

#[derive(Debug)]
struct Authority {
    path: String,
    resource_only: bool,
    origin: AllowedOrigin,
    /// The request's own Origin matched, so the API may treat it as the controlling page.
    controller: bool,
}

/// The header's value when it appears exactly once.
fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?;
    values
        .next()
        .is_none()
        .then(|| value.to_str().ok())
        .flatten()
}

fn connection_tokens(headers: &HeaderMap) -> HashSet<String> {
    headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|token| token.trim().to_ascii_lowercase())
        .filter(|token| !token.is_empty())
        .collect()
}

fn is_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(header::UPGRADE) && connection_tokens(headers).contains("upgrade")
}

/// The request target when it is plain origin-form: no scheme or authority, no `//` start, no
/// backslash and no spaces or control characters.
fn origin_form_target(uri: &axum::http::Uri) -> Option<&str> {
    if uri.scheme().is_some() || uri.authority().is_some() {
        return None;
    }
    let target = uri.path_and_query()?.as_str();
    let clean = target.starts_with('/')
        && !target.starts_with("//")
        && !target.contains('\\')
        && !target.bytes().any(|byte| byte <= 0x20 || byte == 0x7f);
    clean.then_some(target)
}

fn jwt_shaped(value: &str) -> bool {
    let mut parts = 0;
    for part in value.split('.') {
        parts += 1;
        if part.is_empty()
            || !part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        {
            return false;
        }
    }
    parts == 3
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn preview_resource_ticket(ticket: &str) -> bool {
    use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
    use base64::Engine;
    const LENIENT_URL_SAFE: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::URL_SAFE,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    ticket.len() <= 16384
        && jwt_shaped(ticket)
        && ticket
            .split('.')
            .nth(1)
            .and_then(|payload| LENIENT_URL_SAFE.decode(payload).ok())
            .and_then(|payload| serde_json::from_slice::<serde_json::Value>(&payload).ok())
            .is_some_and(|claims| claims["token_kind"] == "preview-resource")
}

/// For an opaque-origin (`Origin: null`) read of a preview resource: the path to forward, with
/// broad `token` credentials removed. This only selects the read-only carrier; the API still
/// verifies the ticket's signature and scope.
fn opaque_resource_path(method: &Method, target: &str) -> Option<String> {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return None;
    }
    let mut parsed = url::Url::parse("http://gateway.invalid/")
        .ok()?
        .join(target)
        .ok()?;
    let full_path = parsed.path().to_owned();
    let path = full_path
        .strip_prefix("/api/environments/")
        .and_then(|rest| Some((rest.get(..36)?, rest.get(36..)?)))
        .filter(|(id, _)| is_uuid(id))
        .and_then(|(_, rest)| rest.strip_prefix("/proxy"))
        .filter(|rest| rest.starts_with('/'))
        .unwrap_or(&full_path);
    let preview_port = path.strip_prefix("/preview/").and_then(|rest| {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        let (port, after) = rest.split_at(digits);
        (digits > 0 && (after.is_empty() || after.starts_with('/')))
            .then(|| port.parse::<u64>().ok())
            .flatten()
    });
    if !preview_port.is_some_and(|port| (1..=65535).contains(&port))
        && !["/api/preview", "/api/proxy-external"].contains(&path)
    {
        return None;
    }
    let pairs: Vec<(String, String)> = parsed.query_pairs().into_owned().collect();
    let mut tickets = pairs.iter().filter(|(name, _)| name == "previewToken");
    let ticket = tickets.next()?;
    if tickets.next().is_some() || !preview_resource_ticket(&ticket.1) {
        return None;
    }
    let kept: Vec<&(String, String)> = pairs
        .iter()
        .filter(|(name, value)| {
            name != "token" || !(value.starts_with("tv4pair.") || jwt_shaped(value))
        })
        .collect();
    parsed.set_query(None);
    parsed.set_fragment(None);
    if !kept.is_empty() {
        parsed
            .query_pairs_mut()
            .extend_pairs(kept.iter().map(|(name, value)| (name, value)));
    }
    Some(match parsed.query() {
        Some(query) => format!("{}?{query}", parsed.path()),
        None => parsed.path().to_owned(),
    })
}

impl Gateway {
    fn authorize<B>(
        &self,
        request: &Request<B>,
        peer: SocketAddr,
        websocket: bool,
    ) -> Option<Authority> {
        let headers = request.headers();
        if !matches!(request.version(), Version::HTTP_10 | Version::HTTP_11)
            || peer.ip() != IpAddr::V4(Ipv4Addr::LOCALHOST)
            || single(headers, "tailscale-user-login") != Some(self.allowed_login.as_str())
        {
            return None;
        }
        let origin = self.origins.get(single(headers, "host")?)?;
        let target = origin_form_target(request.uri())?;
        let supplied = single(headers, "origin");
        if supplied == Some("null") && !websocket {
            return opaque_resource_path(request.method(), target).map(|path| Authority {
                path,
                resource_only: true,
                origin: origin.clone(),
                controller: false,
            });
        }
        let exact = supplied == Some(origin.origin.as_str());
        // Presence, not a single parsed value: a duplicated or unreadable Origin is refused.
        if headers.contains_key(header::ORIGIN) && !exact {
            return None;
        }
        if (websocket || !matches!(*request.method(), Method::GET | Method::HEAD)) && !exact {
            return None;
        }
        if headers
            .get_all("sec-fetch-site")
            .iter()
            .any(|value| value.as_bytes() == b"cross-site")
        {
            return None;
        }
        if matches!(*request.method(), Method::CONNECT | Method::TRACE) {
            return None;
        }
        Some(Authority {
            path: target.to_owned(),
            resource_only: false,
            origin: origin.clone(),
            controller: exact,
        })
    }

    fn upstream_headers(&self, headers: &HeaderMap, authority: &Authority) -> HeaderMap {
        let nominated = connection_tokens(headers);
        let mut forwarded = HeaderMap::new();
        for (name, value) in headers {
            let name_text = name.as_str();
            let dropped = HOP_HEADERS.contains(&name_text)
                || nominated.contains(name_text)
                || UNTRUSTED_REQUEST_HEADERS.contains(&name_text)
                || UNTRUSTED_REQUEST_PREFIXES
                    .iter()
                    .any(|prefix| name_text.starts_with(prefix))
                || (authority.resource_only
                    && (*name == header::AUTHORIZATION || *name == header::COOKIE));
            if !dropped {
                forwarded.append(name.clone(), value.clone());
            }
        }
        let upstream = self.upstream.to_string();
        let fixed = [
            (header::HOST, upstream.clone()),
            (header::ORIGIN, format!("http://{upstream}")),
            (
                HeaderName::from_static("x-forwarded-host"),
                authority.origin.authority.clone(),
            ),
            (
                HeaderName::from_static("x-forwarded-proto"),
                authority.origin.proto.to_owned(),
            ),
        ];
        for (name, value) in fixed {
            if let Ok(value) = HeaderValue::from_str(&value) {
                forwarded.insert(name, value);
            }
        }
        if authority.controller {
            if let Ok(value) = HeaderValue::from_str(&authority.origin.origin) {
                forwarded.insert(HeaderName::from_static(CONTROLLER_ORIGIN), value);
            }
        }
        forwarded
    }

    async fn send(
        &self,
        request: Request<Body>,
    ) -> Result<Response<hyper::body::Incoming>, Box<dyn std::error::Error + Send + Sync>> {
        let stream = tokio::net::TcpStream::connect(self.upstream).await?;
        let (mut sender, connection) =
            hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
        tokio::spawn(async move {
            let _ = connection.with_upgrades().await;
        });
        Ok(sender.send_request(request).await?)
    }

    async fn forward(&self, request: Request<Body>, authority: Authority) -> Response<Body> {
        let (parts, body) = request.into_parts();
        let mut outgoing = Request::new(body);
        *outgoing.method_mut() = parts.method;
        *outgoing.version_mut() = Version::HTTP_11;
        *outgoing.headers_mut() = self.upstream_headers(&parts.headers, &authority);
        let Ok(uri) = authority.path.parse() else {
            return forbidden();
        };
        *outgoing.uri_mut() = uri;
        match self.send(outgoing).await {
            Ok(response) => {
                let (mut parts, body) = response.into_parts();
                parts.headers = response_headers(&parts.headers);
                parts.version = Version::HTTP_11;
                Response::from_parts(parts, Body::new(body))
            }
            Err(_) => plain(StatusCode::BAD_GATEWAY, "Upstream unavailable\n", false),
        }
    }

    async fn upgrade(&self, mut request: Request<Body>, authority: Authority) -> Response<Body> {
        let headers = request.headers();
        let valid = *request.method() == Method::GET
            && single(headers, "upgrade")
                .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
            && single(headers, "sec-websocket-version") == Some("13")
            && single(headers, "sec-websocket-key").is_some_and(valid_websocket_key)
            && connection_tokens(headers).contains("upgrade");
        if !valid {
            return plain(StatusCode::BAD_REQUEST, "Invalid upgrade\n", true);
        }
        let mut upstream_headers = self.upstream_headers(request.headers(), &authority);
        upstream_headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        upstream_headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        let Ok(uri) = authority.path.parse() else {
            return forbidden();
        };
        let client = hyper::upgrade::on(&mut request);
        let mut outgoing = Request::new(Body::empty());
        *outgoing.uri_mut() = uri;
        *outgoing.headers_mut() = upstream_headers;
        let response = match tokio::time::timeout(UPGRADE_TIMEOUT, self.send(outgoing)).await {
            Ok(Ok(response)) => response,
            _ => return plain(StatusCode::BAD_GATEWAY, "Upstream unavailable\n", true),
        };
        let mut headers = response_headers(response.headers());
        if response.status() == StatusCode::SWITCHING_PROTOCOLS {
            headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
            headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
            let upstream = hyper::upgrade::on(response);
            tokio::spawn(async move {
                if let (Ok(client), Ok(upstream)) = tokio::join!(client, upstream) {
                    tunnel(TokioIo::new(client), TokioIo::new(upstream)).await;
                }
            });
            let mut switching = Response::new(Body::empty());
            *switching.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
            *switching.headers_mut() = headers;
            return switching;
        }
        headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
        let (mut parts, body) = response.into_parts();
        parts.headers = headers;
        parts.version = Version::HTTP_11;
        Response::from_parts(parts, Body::new(body))
    }
}

fn valid_websocket_key(key: &str) -> bool {
    use base64::Engine;
    let engine = base64::engine::general_purpose::STANDARD;
    engine
        .decode(key)
        .is_ok_and(|bytes| bytes.len() == 16 && engine.encode(&bytes) == key)
}

fn response_headers(headers: &HeaderMap) -> HeaderMap {
    let nominated = connection_tokens(headers);
    let mut kept = HeaderMap::new();
    for (name, value) in headers {
        if !HOP_HEADERS.contains(&name.as_str()) && !nominated.contains(name.as_str()) {
            kept.append(name.clone(), value.clone());
        }
    }
    kept
}

/// Copies both ways until either side ends, then closes both, so no half-open tunnel lingers.
async fn tunnel<C, U>(client: C, upstream: U)
where
    C: AsyncRead + AsyncWrite + Unpin,
    U: AsyncRead + AsyncWrite + Unpin,
{
    let (mut client_read, mut client_write) = tokio::io::split(client);
    let (mut upstream_read, mut upstream_write) = tokio::io::split(upstream);
    tokio::select! {
        _ = tokio::io::copy(&mut client_read, &mut upstream_write) => {}
        _ = async {
            let _ = tokio::io::copy(&mut upstream_read, &mut client_write).await;
            let _ = client_write.shutdown().await;
        } => {}
    }
}

fn plain(status: StatusCode, message: &'static str, close: bool) -> Response<Body> {
    let mut response = Response::new(Body::from(message));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    if close {
        headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    response
}

/// Also what the Mac app's `gateway_is_healthy_on` probe expects: 403, `Forbidden\n`, then EOF.
fn forbidden() -> Response<Body> {
    plain(StatusCode::FORBIDDEN, "Forbidden\n", true)
}

async fn handle(
    State(gateway): State<Arc<Gateway>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request<Body>,
) -> Response<Body> {
    let websocket = is_upgrade(request.headers());
    let Some(authority) = gateway.authorize(&request, peer, websocket) else {
        return forbidden();
    };
    if websocket {
        gateway.upgrade(request, authority).await
    } else {
        gateway.forward(request, authority).await
    }
}

/// Serves the gateway on `listener`, forwarding accepted requests to the API at `upstream`.
pub async fn serve(
    listener: tokio::net::TcpListener,
    config: &GatewayConfig,
    upstream: SocketAddr,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let gateway = Arc::new(Gateway {
        allowed_login: config.allowed_login.clone(),
        origins: config.origins.clone(),
        upstream,
    });
    let app = Router::new().fallback(handle).with_state(gateway);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
}

/// Runs the gateway beside the API until `shutdown` turns true. A busy port is retried with
/// backoff (at most a minute apart), since the gateway is optional and must not stop the API.
pub fn spawn(
    config: GatewayConfig,
    upstream: SocketAddr,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut delay = Duration::from_secs(1);
        let mut warned = false;
        loop {
            if *shutdown.borrow() {
                return;
            }
            match tokio::net::TcpListener::bind(config.bind).await {
                Ok(listener) => {
                    tracing::info!(address = %config.bind, "Tailscale app gateway listening");
                    let mut stop = shutdown.clone();
                    let stopped = async move {
                        let _ = stop.wait_for(|stopping| *stopping).await;
                    };
                    if let Err(error) = serve(listener, &config, upstream, stopped).await {
                        tracing::warn!(%error, "Tailscale app gateway stopped");
                    }
                    return;
                }
                Err(error) => {
                    if !warned {
                        tracing::warn!(address = %config.bind, %error, "Tailscale app gateway could not listen; retrying");
                        warned = true;
                    }
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                changed = shutdown.changed() => if changed.is_err() { return; },
            }
            delay = (delay * 2).min(BIND_RETRY_MAX);
        }
    })
}

#[cfg(test)]
#[path = "tailscale_gateway_tests.rs"]
mod tests;
