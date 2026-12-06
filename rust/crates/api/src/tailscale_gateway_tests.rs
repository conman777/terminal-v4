//! Ports of `scripts/tailscale-local-proxy.test.mjs` and its adversarial suite, driven with raw
//! TCP so duplicate and mixed-case headers reach the gateway as written.

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const LOGIN: &str = "synthetic-owner";
const HOST: &str = "synthetic-device.synthetic-tail.ts.net";

fn https() -> String {
    format!("https://{HOST}")
}

type Headers = Vec<(String, String)>;

fn trusted(host: &str, origin: &str) -> Headers {
    vec![
        ("Host".into(), host.into()),
        ("Tailscale-User-Login".into(), LOGIN.into()),
        ("Origin".into(), origin.into()),
    ]
}

fn valid() -> Headers {
    trusted(HOST, &https())
}

fn with(mut headers: Headers, name: &str, value: &str) -> Headers {
    match headers
        .iter_mut()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
    {
        Some(entry) => entry.1 = value.into(),
        None => headers.push((name.into(), value.into())),
    }
    headers
}

fn without(mut headers: Headers, name: &str) -> Headers {
    headers.retain(|(key, _)| !key.eq_ignore_ascii_case(name));
    headers
}

fn plus(mut headers: Headers, extra: &[(&str, &str)]) -> Headers {
    headers.extend(
        extra
            .iter()
            .map(|(name, value)| ((*name).into(), (*value).into())),
    );
    headers
}

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    url: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(|value| value.to_str().unwrap())
    }
}

type Reply = fn(&Seen) -> Response<Body>;

struct Upstream {
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Upstream {
    fn hits(&self) -> usize {
        self.seen.lock().unwrap().len()
    }

    fn last(&self) -> Seen {
        self.seen
            .lock()
            .unwrap()
            .last()
            .cloned()
            .expect("no upstream request")
    }
}

fn echo(seen: &Seen) -> Response<Body> {
    Response::new(Body::from(seen.body.clone()))
}

fn ok(_seen: &Seen) -> Response<Body> {
    Response::new(Body::from("ok"))
}

async fn upstream(reply: Reply) -> Upstream {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let app = Router::new().fallback(move |request: Request<Body>| {
        let record = record.clone();
        async move {
            let (parts, body) = request.into_parts();
            let body = axum::body::to_bytes(body, usize::MAX)
                .await
                .unwrap_or_default()
                .to_vec();
            let item = Seen {
                method: parts.method.to_string(),
                url: parts.uri.to_string(),
                headers: parts.headers,
                body,
            };
            let response = reply(&item);
            record.lock().unwrap().push(item);
            response
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Upstream { port, seen }
}

fn config(origin: Option<&str>, others: &[&str]) -> GatewayConfig {
    GatewayConfig::new(LOGIN, HOST, origin, others, "127.0.0.1:0".parse().unwrap()).unwrap()
}

async fn gateway_with(upstream_port: u16, config: GatewayConfig) -> u16 {
    let listener = TcpListener::bind(config.bind_addr()).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let upstream = SocketAddr::from(([127, 0, 0, 1], upstream_port));
    tokio::spawn(async move {
        serve(listener, &config, upstream, std::future::pending())
            .await
            .unwrap()
    });
    port
}

async fn gateway(upstream_port: u16) -> u16 {
    gateway_with(upstream_port, config(None, &[])).await
}

fn request_bytes(method: &str, target: &str, headers: &Headers, body: &str) -> Vec<u8> {
    let mut text = format!("{method} {target} HTTP/1.1\r\n");
    for (name, value) in headers {
        text.push_str(&format!("{name}: {value}\r\n"));
    }
    if !body.is_empty() {
        text.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    text.push_str("Connection: close\r\n\r\n");
    text.push_str(body);
    text.into_bytes()
}

async fn exchange(port: u16, bytes: &[u8]) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(bytes).await.unwrap();
    let mut response = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut response))
        .await
        .expect("gateway response did not end");
    let response = String::from_utf8_lossy(&response).into_owned();
    let status = response
        .split(' ')
        .nth(1)
        .and_then(|status| status.parse().ok())
        .unwrap_or(0);
    (status, response)
}

async fn send(port: u16, method: &str, target: &str, headers: &Headers) -> (u16, String) {
    exchange(port, &request_bytes(method, target, headers, "")).await
}

async fn status(port: u16, method: &str, target: &str, headers: &Headers) -> u16 {
    send(port, method, target, headers).await.0
}

fn body(response: &str) -> &str {
    response.split_once("\r\n\r\n").map_or("", |(_, body)| body)
}

/// A minimal upstream that accepts every upgrade and echoes masked client frames unmasked.
async fn websocket_upstream() -> (u16, Arc<Mutex<Vec<String>>>, Arc<AtomicUsize>) {
    let heads = Arc::new(Mutex::new(Vec::new()));
    let record = heads.clone();
    let closed = Arc::new(AtomicUsize::new(0));
    let closes = closed.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let record = record.clone();
            let closes = closes.clone();
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                let end = loop {
                    if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                        break end;
                    }
                    match socket.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(read) => buffer.extend_from_slice(&chunk[..read]),
                    }
                };
                record
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buffer[..end]).into_owned());
                buffer.drain(..end + 4);
                let switching = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: synthetic\r\n\r\n";
                if socket.write_all(switching.as_bytes()).await.is_err() {
                    return;
                }
                loop {
                    while buffer.len() >= 6 && buffer.len() >= 6 + (buffer[1] & 0x7f) as usize {
                        let size = (buffer[1] & 0x7f) as usize;
                        let mask = [buffer[2], buffer[3], buffer[4], buffer[5]];
                        let mut frame = vec![buffer[0], size as u8];
                        frame.extend(
                            buffer[6..6 + size]
                                .iter()
                                .enumerate()
                                .map(|(index, byte)| byte ^ mask[index % 4]),
                        );
                        buffer.drain(..6 + size);
                        if socket.write_all(&frame).await.is_err() {
                            return;
                        }
                    }
                    match socket.read(&mut chunk).await {
                        Ok(0) | Err(_) => {
                            closes.fetch_add(1, Ordering::SeqCst);
                            return;
                        }
                        Ok(read) => buffer.extend_from_slice(&chunk[..read]),
                    }
                }
            });
        }
    });
    (port, heads, closed)
}

/// Sends the upgrade request and its first frame in one write, as browsers may.
async fn websocket(
    port: u16,
    target: &str,
    headers: &Headers,
    payload: &[u8],
    opcode: u8,
) -> (u16, Vec<u8>) {
    let mask = [2u8, 4, 6, 8];
    let mut bytes = format!("GET {target} HTTP/1.1\r\n");
    for (name, value) in headers {
        bytes.push_str(&format!("{name}: {value}\r\n"));
    }
    bytes.push_str("Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
    let mut bytes = bytes.into_bytes();
    bytes.extend([opcode, 0x80 | payload.len() as u8]);
    bytes.extend(mask);
    bytes.extend(
        payload
            .iter()
            .enumerate()
            .map(|(index, byte)| byte ^ mask[index % 4]),
    );
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(&bytes).await.unwrap();
    let mut received = Vec::new();
    let mut chunk = [0u8; 4096];
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Some(end) = received.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&received[..end]).into_owned();
                let status: u16 = head.split(' ').nth(1).unwrap().parse().unwrap();
                let rest = received[end + 4..].to_vec();
                if status != 101 || rest.len() >= payload.len() + 2 {
                    return (status, rest);
                }
            }
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => {
                    let text = String::from_utf8_lossy(&received).into_owned();
                    let status = text.split(' ').nth(1).and_then(|s| s.parse().ok());
                    return (status.unwrap_or(0), Vec::new());
                }
                Ok(read) => received.extend_from_slice(&chunk[..read]),
            }
        }
    })
    .await
    .expect("WebSocket fixture timed out")
}

fn resource_ticket(kind: &str) -> String {
    use base64::Engine;
    let encode = |text: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(text);
    format!(
        "{}.{}.synthetic-signature",
        encode(r#"{"alg":"HS256"}"#),
        encode(&format!(r#"{{"token_kind":"{kind}"}}"#))
    )
}

#[tokio::test]
async fn forwards_an_authorized_request_with_fixed_trusted_headers_only() {
    let api = upstream(echo).await;
    let port = gateway(api.port).await;
    let headers = plus(
        valid(),
        &[
            ("Content-Type", "application/json"),
            ("Cookie", "app=cookie"),
            ("Authorization", "Bearer synthetic-app-token"),
            ("Forwarded", "for=attacker"),
            ("X-Forwarded-For", "attacker"),
            ("X-Forwarded-Host", "attacker.test"),
            ("X-Forwarded-Proto", "http"),
            ("X-Real-IP", "attacker"),
            ("X-Original-URL", "/admin"),
            ("X-HTTP-Method-Override", "DELETE"),
            ("Proxy-Authorization", "Basic attacker"),
            ("Tailscale-User-Name", "private display name"),
            ("Connection", "keep-alive, x-smuggled"),
            ("X-Smuggled", "no"),
        ],
    );
    let payload = r#"{"username":"synthetic"}"#;
    let (code, response) = exchange(
        port,
        &request_bytes(
            "POST",
            "/api/auth/local-testing?business=kept",
            &headers,
            payload,
        ),
    )
    .await;
    assert_eq!((code, body(&response)), (200, payload));
    let seen = api.last();
    let upstream = format!("127.0.0.1:{}", api.port);
    let upstream_origin = format!("http://{upstream}");
    let origin = https();
    assert_eq!(
        (
            seen.url.as_str(),
            seen.header("host"),
            seen.header("origin"),
            seen.header("x-forwarded-host"),
            seen.header("x-forwarded-proto"),
            seen.header("authorization"),
            seen.header("cookie"),
            seen.header(CONTROLLER_ORIGIN),
        ),
        (
            "/api/auth/local-testing?business=kept",
            Some(upstream.as_str()),
            Some(upstream_origin.as_str()),
            Some(HOST),
            Some("https"),
            Some("Bearer synthetic-app-token"),
            Some("app=cookie"),
            Some(origin.as_str()),
        )
    );
    for name in [
        "forwarded",
        "x-forwarded-for",
        "x-real-ip",
        "x-original-url",
        "x-http-method-override",
        "proxy-authorization",
        "tailscale-user-login",
        "tailscale-user-name",
        "x-smuggled",
    ] {
        assert_eq!(seen.header(name), None, "{name}");
    }
}

#[tokio::test]
async fn controller_origin_is_rebuilt_after_validation_and_never_inherited() {
    let origin = format!("http://{HOST}:8080");
    let api = upstream(ok).await;
    let port = gateway_with(api.port, config(Some(&origin), &[])).await;
    let headers = plus(
        trusted(&format!("{HOST}:8080"), &origin),
        &[
            (
                "X-Terminal-Preview-Controller-Origin",
                "https://attacker.synthetic.invalid",
            ),
            ("Connection", "x-terminal-preview-controller-origin"),
            ("Authorization", "Bearer synthetic-owner"),
        ],
    );
    assert_eq!(
        status(port, "POST", "/api/preview/resource-auth", &headers).await,
        200
    );
    assert_eq!(api.last().header(CONTROLLER_ORIGIN), Some(origin.as_str()));
    assert_eq!(
        status(port, "GET", "/", &without(headers.clone(), "Origin")).await,
        200
    );
    assert_eq!(api.last().header(CONTROLLER_ORIGIN), None);
    let ticket = resource_ticket("preview-resource");
    let opaque = with(headers.clone(), "Origin", "null");
    let target = format!("/preview/4173/main.js?previewToken={ticket}");
    assert_eq!(status(port, "GET", &target, &opaque).await, 200);
    let seen = api.last();
    assert_eq!(
        (seen.header(CONTROLLER_ORIGIN), seen.header("authorization")),
        (None, None)
    );
    let hits = api.hits();
    assert_eq!(status(port, "POST", "/", &opaque).await, 403);
    let foreign = with(headers, "Origin", "http://attacker.synthetic.invalid:8080");
    assert_eq!(status(port, "POST", "/", &foreign).await, 403);
    assert_eq!(api.hits(), hits);
}

#[tokio::test]
async fn rejects_bad_identity_host_origin_and_unsafe_missing_origin_before_forwarding() {
    let api = upstream(ok).await;
    let port = gateway(api.port).await;
    let origin = https();
    let cases = [
        with(valid(), "Tailscale-User-Login", ""),
        with(valid(), "Tailscale-User-Login", "other-owner"),
        plus(valid(), &[("Tailscale-User-Login", LOGIN)]),
        without(valid(), "Tailscale-User-Login"),
        with(valid(), "Host", "attacker.test"),
        with(valid(), "Origin", &format!("http://{HOST}")),
        with(valid(), "Origin", &format!("{origin}.attacker.test")),
        with(valid(), "Origin", "null"),
        plus(valid(), &[("Sec-Fetch-Site", "cross-site")]),
    ];
    for headers in &cases {
        assert_eq!(status(port, "GET", "/", headers).await, 403, "{headers:?}");
    }
    assert_eq!(
        status(port, "POST", "/", &without(valid(), "Origin")).await,
        403
    );
    assert_eq!(api.hits(), 0);
}

#[tokio::test]
async fn permits_top_level_navigation_without_origin_and_streams_before_completion() {
    let (release, released) = tokio::sync::oneshot::channel::<()>();
    let released = Arc::new(Mutex::new(Some(released)));
    let app = Router::new().fallback(move || {
        let released = released.lock().unwrap().take();
        async move {
            let stream =
                futures_util::stream::unfold((0, released), |(step, released)| async move {
                    match step {
                        0 => Some((Ok::<_, std::io::Error>("data: first\n\n"), (1, released))),
                        1 => {
                            let _ = released?.await;
                            Some((Ok("data: last\n\n"), (2, None)))
                        }
                        _ => None,
                    }
                });
            let mut response = Response::new(Body::from_stream(stream));
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/event-stream"),
            );
            response
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let port = gateway(api_port).await;
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream
        .write_all(&request_bytes("GET", "/", &without(valid(), "Origin"), ""))
        .await
        .unwrap();
    let mut received = Vec::new();
    let mut chunk = [0u8; 1024];
    tokio::time::timeout(Duration::from_secs(3), async {
        while !String::from_utf8_lossy(&received).contains("data: first") {
            let read = stream.read(&mut chunk).await.unwrap();
            assert!(read > 0, "stream ended before the first event");
            received.extend_from_slice(&chunk[..read]);
        }
    })
    .await
    .expect("first event was not streamed before the response finished");
    release.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut received))
        .await
        .unwrap()
        .unwrap();
    let text = String::from_utf8_lossy(&received);
    assert!(text.starts_with("HTTP/1.1 200"), "{text}");
    assert!(
        text.contains("text/event-stream") && text.contains("data: last"),
        "{text}"
    );
}

#[tokio::test]
async fn proxies_websocket_frames_including_the_initial_head_and_rejects_bad_upgrades() {
    let (api_port, heads, _) = websocket_upstream().await;
    let port = gateway(api_port).await;
    let payload = [0u8, 1, 128, 255];
    let (code, echoed) = websocket(port, "/socket?business=kept", &valid(), &payload, 0x82).await;
    assert_eq!(code, 101);
    assert_eq!(
        echoed,
        [&[0x82, payload.len() as u8][..], &payload].concat()
    );
    let head = heads.lock().unwrap()[0].to_ascii_lowercase();
    assert!(
        head.starts_with("get /socket?business=kept http/1.1"),
        "{head}"
    );
    assert!(
        head.contains(&format!("host: 127.0.0.1:{api_port}\r\n")),
        "{head}"
    );
    assert!(
        head.contains(&format!("origin: http://127.0.0.1:{api_port}\r\n")),
        "{head}"
    );
    assert!(!head.contains("tailscale-user-login"), "{head}");
    for headers in [
        without(valid(), "Origin"),
        with(valid(), "Origin", "https://attacker.test"),
        with(valid(), "Tailscale-User-Login", "other"),
    ] {
        assert_eq!(
            websocket(port, "/socket", &headers, &payload, 0x82).await.0,
            403
        );
    }
    let text = b"synthetic terminal text";
    let (code, echoed) = websocket(port, "/socket", &valid(), text, 0x81).await;
    assert_eq!(code, 101);
    assert_eq!(echoed, [&[0x81, text.len() as u8][..], text].concat());
    assert_eq!(heads.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn malformed_websocket_upgrades_are_refused_before_upstream_contact() {
    let (api_port, heads, _) = websocket_upstream().await;
    let port = gateway(api_port).await;
    let base = plus(
        valid(),
        &[("Connection", "Upgrade"), ("Upgrade", "websocket")],
    );
    for (version, key) in [
        ("12", "dGhlIHNhbXBsZSBub25jZQ=="),
        ("13", "c2hvcnQ="),
        ("13", "not base64!"),
    ] {
        let headers = plus(
            base.clone(),
            &[
                ("Sec-WebSocket-Version", version),
                ("Sec-WebSocket-Key", key),
            ],
        );
        let mut request = format!("GET /socket HTTP/1.1\r\n");
        for (name, value) in &headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        let (code, response) = exchange(port, request.as_bytes()).await;
        assert_eq!((code, body(&response)), (400, "Invalid upgrade\n"));
    }
    assert!(heads.lock().unwrap().is_empty());
}

#[tokio::test]
async fn upstream_failures_return_a_generic_error() {
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed.local_addr().unwrap().port();
    drop(closed);
    let port = gateway(closed_port).await;
    let (code, response) = send(port, "GET", "/", &valid()).await;
    assert_eq!((code, body(&response)), (502, "Upstream unavailable\n"));
    assert_eq!(
        websocket(port, "/socket", &valid(), b"x", 0x81).await.0,
        502
    );
}

#[test]
fn invalid_configuration_fails_closed() {
    let loopback: SocketAddr = "127.0.0.1:3040".parse().unwrap();
    let https = https();
    let cases: [(&str, &str, Option<&str>, Vec<&str>, SocketAddr); 12] = [
        ("", HOST, None, vec![], loopback),
        (" synthetic-owner", HOST, None, vec![], loopback),
        ("synthetic\nowner", HOST, None, vec![], loopback),
        (LOGIN, "attacker.test", None, vec![], loopback),
        (LOGIN, &https, None, vec![], loopback),
        (LOGIN, "bad..host.ts.net", None, vec![], loopback),
        (
            LOGIN,
            HOST,
            Some("https://synthetic-device.synthetic-tail.ts.net:8444"),
            vec![],
            loopback,
        ),
        (
            LOGIN,
            HOST,
            Some("http://synthetic-device.synthetic-tail.ts.net:8443"),
            vec![],
            loopback,
        ),
        (
            LOGIN,
            HOST,
            Some("https://synthetic-device.synthetic-tail.ts.net/"),
            vec![],
            loopback,
        ),
        (
            LOGIN,
            HOST,
            Some("https://synthetic-device.synthetic-tail.ts.net:443"),
            vec![],
            loopback,
        ),
        (
            LOGIN,
            HOST,
            None,
            vec!["https://other-device.synthetic-tail.ts.net:8443"],
            loopback,
        ),
        (LOGIN, HOST, None, vec![], "0.0.0.0:3040".parse().unwrap()),
    ];
    for (login, host, origin, others, bind) in cases {
        assert!(
            GatewayConfig::new(login, host, origin, &others, bind).is_err(),
            "{login:?} {host:?} {origin:?} {others:?} {bind}"
        );
    }
}

#[test]
fn environment_settings_turn_the_gateway_on_only_when_bound_and_valid() {
    let vars = |pairs: &'static [(&'static str, &'static str)]| {
        move |name: &str| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        }
    };
    const BASE: [(&str, &str); 3] = [
        ("TAILSCALE_ALLOWED_LOGIN", LOGIN),
        ("TAILSCALE_EXTERNAL_HOST", HOST),
        ("TAILSCALE_GATEWAY_BIND", "127.0.0.1:3040"),
    ];
    assert!(GatewayConfig::from_vars(vars(&BASE[..2])).is_none());
    let configured = GatewayConfig::from_vars(vars(&[
        ("TAILSCALE_ALLOWED_LOGIN", LOGIN),
        ("TAILSCALE_EXTERNAL_HOST", HOST),
        ("TAILSCALE_GATEWAY_BIND", "127.0.0.1:3040"),
        (
            "TAILSCALE_APP_ORIGIN",
            "https://synthetic-device.synthetic-tail.ts.net:8443",
        ),
        (
            "TAILSCALE_APP_ORIGINS",
            " http://synthetic-device.synthetic-tail.ts.net:8080 ,",
        ),
        ("TAILSCALE_UPSTREAM_PORT", "3030"),
    ]))
    .unwrap()
    .unwrap();
    let mut authorities: Vec<_> = configured.origins.keys().cloned().collect();
    authorities.sort();
    assert_eq!(
        (
            configured.bind_addr(),
            configured.upstream_port(),
            authorities
        ),
        (
            "127.0.0.1:3040".parse().unwrap(),
            Some(3030),
            vec![format!("{HOST}:8080"), format!("{HOST}:8443")]
        )
    );
    for broken in [
        &[
            ("TAILSCALE_ALLOWED_LOGIN", LOGIN),
            ("TAILSCALE_EXTERNAL_HOST", HOST),
            ("TAILSCALE_GATEWAY_BIND", "localhost:3040"),
        ][..],
        &[
            ("TAILSCALE_ALLOWED_LOGIN", LOGIN),
            ("TAILSCALE_EXTERNAL_HOST", HOST),
            ("TAILSCALE_GATEWAY_BIND", "127.0.0.1:3040"),
            ("TAILSCALE_UPSTREAM_PORT", "0"),
        ][..],
        &[
            ("TAILSCALE_ALLOWED_LOGIN", LOGIN),
            ("TAILSCALE_EXTERNAL_HOST", HOST),
            ("TAILSCALE_GATEWAY_BIND", "127.0.0.1:3040"),
            ("TAILSCALE_UPSTREAM_PORT", "65536"),
        ][..],
        &[
            ("TAILSCALE_EXTERNAL_HOST", HOST),
            ("TAILSCALE_GATEWAY_BIND", "127.0.0.1:3040"),
        ][..],
    ] {
        assert!(
            GatewayConfig::from_vars(vars(broken)).unwrap().is_err(),
            "{broken:?}"
        );
    }
}

#[test]
fn taking_the_settings_removes_the_gateway_only_variables() {
    for name in GATEWAY_ONLY_VARS {
        std::env::set_var(name, "synthetic");
    }
    assert!(GatewayConfig::take_from_env().unwrap().is_err());
    for name in GATEWAY_ONLY_VARS {
        assert_eq!(std::env::var_os(name), None, "{name}");
    }
}

#[tokio::test]
async fn private_http_serve_binds_the_exact_port_8080_authority_and_origin() {
    let origin = format!("http://{HOST}:8080");
    let api = upstream(ok).await;
    let port = gateway_with(api.port, config(Some(&origin), &[])).await;
    let headers = trusted(&format!("{HOST}:8080"), &origin);
    assert_eq!(status(port, "POST", "/", &headers).await, 200);
    let seen = api.last();
    let authority = format!("{HOST}:8080");
    assert_eq!(
        (
            seen.header("x-forwarded-host"),
            seen.header("x-forwarded-proto")
        ),
        (Some(authority.as_str()), Some("http"))
    );
    let hits = api.hits();
    for rejected in [
        valid(),
        with(headers.clone(), "Origin", &format!("http://{HOST}:8081")),
        with(headers.clone(), "Host", HOST),
        with(headers.clone(), "Origin", &https()),
    ] {
        assert_eq!(
            status(port, "GET", "/", &rejected).await,
            403,
            "{rejected:?}"
        );
    }
    assert_eq!(api.hits(), hits);
}

#[tokio::test]
async fn https_serve_on_8443_uses_its_exact_authority() {
    let origin = format!("https://{HOST}:8443");
    let api = upstream(ok).await;
    let port = gateway_with(api.port, config(Some(&origin), &[])).await;
    let headers = trusted(&format!("{HOST}:8443"), &origin);
    assert_eq!(status(port, "POST", "/", &headers).await, 200);
    let seen = api.last();
    let authority = format!("{HOST}:8443");
    assert_eq!(
        (
            seen.header("x-forwarded-host"),
            seen.header("x-forwarded-proto"),
            seen.header(CONTROLLER_ORIGIN)
        ),
        (
            Some(authority.as_str()),
            Some("https"),
            Some(origin.as_str())
        )
    );
    assert_eq!(
        status(port, "POST", "/", &with(headers, "Host", HOST)).await,
        403
    );
}

#[tokio::test]
async fn several_serve_origins_work_side_by_side_but_never_crossed() {
    let secure = format!("https://{HOST}:8443");
    let legacy = format!("http://{HOST}:8080");
    let api = upstream(ok).await;
    let port = gateway_with(api.port, config(Some(&secure), &[&legacy])).await;
    let mut forwarded = Vec::new();
    for (host, origin) in [
        (format!("{HOST}:8443"), &secure),
        (format!("{HOST}:8080"), &legacy),
    ] {
        assert_eq!(
            status(port, "POST", "/", &trusted(&host, origin)).await,
            200
        );
        let seen = api.last();
        forwarded.push(
            ["x-forwarded-host", "x-forwarded-proto", CONTROLLER_ORIGIN]
                .map(|name| seen.header(name).unwrap().to_owned()),
        );
    }
    assert_eq!(
        forwarded,
        [
            [format!("{HOST}:8443"), "https".into(), secure.clone()],
            [format!("{HOST}:8080"), "http".into(), legacy.clone()],
        ]
    );
    let hits = api.hits();
    assert_eq!(status(port, "GET", "/", &valid()).await, 403);
    for (host, origin) in [
        (format!("{HOST}:8443"), &legacy),
        (format!("{HOST}:8080"), &secure),
    ] {
        let crossed = trusted(&host, origin);
        assert_eq!(
            status(port, "POST", "/", &crossed).await,
            403,
            "{host} {origin}"
        );
        assert_eq!(
            websocket(port, "/socket", &crossed, b"x", 0x81).await.0,
            403
        );
    }
    assert_eq!(api.hits(), hits);
}

#[tokio::test]
async fn opaque_resource_reads_carry_only_the_scoped_ticket() {
    let ticket = resource_ticket("preview-resource");
    let account = resource_ticket("access");
    let environment = "00000000-0000-4000-8000-000000000123";
    let api = upstream(ok).await;
    let port = gateway(api.port).await;
    let opaque = plus(
        with(valid(), "Origin", "null"),
        &[
            ("Sec-Fetch-Site", "cross-site"),
            ("Authorization", &format!("Bearer {account}")),
            (
                "Cookie",
                &format!("terminal_preview_token={account}; other=private"),
            ),
        ],
    );
    let targets = [
        "/preview/4173/main.js".to_owned(),
        "/api/preview?path=%2Fsynthetic&file=main.js".into(),
        "/api/proxy-external?url=https%3A%2F%2Fsynthetic.invalid%2Fmain.js".into(),
        format!("/api/environments/{environment}/proxy/preview/4173/main.js"),
        format!("/api/environments/{environment}/proxy/api/preview?path=%2Fsynthetic&file=main.js"),
        format!(
            "/api/environments/{}/proxy/api/proxy-external?url=x",
            environment.to_uppercase()
        ),
    ];
    for target in &targets {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("previewToken", &ticket)
            .append_pair("token", &account)
            .append_pair("token", "tv4pair.synthetic-delegated")
            .append_pair("token", "opaque-business-value")
            .append_pair("business", "kept")
            .finish();
        let separator = if target.contains('?') { '&' } else { '?' };
        let full = format!("{target}{separator}{query}");
        assert_eq!(status(port, "GET", &full, &opaque).await, 200, "{target}");
        let seen = api.last();
        assert_eq!(
            (seen.header("authorization"), seen.header("cookie")),
            (None, None),
            "{target}"
        );
        let forwarded = url::Url::parse(&format!("http://synthetic.invalid{}", seen.url)).unwrap();
        let pairs: Vec<(String, String)> = forwarded.query_pairs().into_owned().collect();
        let named = |name: &str| -> Vec<&str> {
            pairs
                .iter()
                .filter(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
                .collect()
        };
        assert_eq!(
            (named("previewToken"), named("token"), named("business")),
            (
                vec![ticket.as_str()],
                vec!["opaque-business-value"],
                vec!["kept"]
            ),
            "{target}"
        );
    }
    let head_target = format!("/preview/4173/main.js?previewToken={ticket}");
    assert_eq!(status(port, "HEAD", &head_target, &opaque).await, 200);
    assert_eq!(api.last().method, "HEAD");
    let accepted = api.hits();
    let negatives = [
        "/api/state",
        "/api/settings",
        "/api/terminal",
        "/api/preview/resource-auth",
        "/api/preview/4173/storage",
        "/api/preview-extra",
        "/preview/0/main.js",
        "/preview/65536/main.js",
        "/preview/99999999999999999999999/main.js",
        "/preview/4173abc/main.js",
        "/preview/4173/../../api/state",
        &format!("/api/environments/{environment}/proxy/api/state"),
        "/api/environments/not-a-uuid/proxy/preview/4173/main.js",
    ];
    for target in negatives {
        let full = format!("{target}?previewToken={ticket}");
        assert_eq!(status(port, "GET", &full, &opaque).await, 403, "{target}");
    }
    for target in ["/\\%", "/\\["] {
        let full = format!("{target}?previewToken={ticket}");
        let code = status(port, "GET", &full, &opaque).await;
        assert!(code == 400 || code == 403, "{target}: {code}");
    }
    for target in [
        "/preview/4173/main.js".to_owned(),
        "/preview/4173/main.js?previewToken=".into(),
        "/preview/4173/main.js?previewToken=not-resource-jwt".into(),
        format!("/preview/4173/main.js?previewToken={account}"),
        format!("/preview/4173/main.js?previewToken={ticket}&previewToken={ticket}"),
    ] {
        assert_eq!(status(port, "GET", &target, &opaque).await, 403, "{target}");
    }
    for method in ["POST", "DELETE"] {
        assert_eq!(
            status(port, method, &head_target, &opaque).await,
            403,
            "{method}"
        );
    }
    assert_eq!(
        websocket(port, &head_target, &opaque, b"x", 0x81).await.0,
        403
    );
    let foreign = with(opaque.clone(), "Tailscale-User-Login", "Another-Owner");
    assert_eq!(status(port, "GET", &head_target, &foreign).await, 403);
    assert_eq!(api.hits(), accepted);
}

#[tokio::test]
async fn mixed_case_duplicate_trust_headers_fail_closed_for_http_and_websocket() {
    let api = upstream(ok).await;
    let port = gateway(api.port).await;
    let origin = https();
    for (name, value) in [
        ("hOsT", HOST),
        ("oRiGiN", origin.as_str()),
        ("tAiLsCaLe-UsEr-LoGiN", LOGIN),
    ] {
        let headers = plus(valid(), &[(name, value)]);
        assert_eq!(status(port, "GET", "/", &headers).await, 403, "{name}");
        assert_eq!(
            websocket(port, "/socket", &headers, b"x", 0x81).await.0,
            403,
            "{name}"
        );
    }
    assert_eq!(api.hits(), 0);
}

#[tokio::test]
async fn identity_and_authority_reject_prefixes_case_changes_lists_and_misleading_origins() {
    let api = upstream(ok).await;
    let port = gateway(api.port).await;
    let origin = https();
    let replacements = [
        ("Tailscale-User-Login", "SYNTHETIC-OWNER".to_owned()),
        ("Tailscale-User-Login", format!("{LOGIN},Other")),
        ("Tailscale-User-Login", format!("{LOGIN}.attacker")),
        ("Tailscale-User-Login", format!("Other{LOGIN}")),
        ("Host", format!("{HOST}.attacker.test")),
        ("Host", format!("{HOST}:444")),
        ("Host", HOST.to_uppercase()),
        ("Origin", format!("https://{HOST}@attacker.test")),
        ("Origin", format!("https://{HOST}/")),
        ("Origin", format!("{origin}, https://attacker.test")),
        ("Origin", format!("{origin}:444")),
        ("Origin", origin.to_uppercase()),
    ];
    for (name, value) in &replacements {
        let headers = with(valid(), name, value);
        assert_eq!(
            status(port, "GET", "/", &headers).await,
            403,
            "{name}={value}"
        );
        assert_eq!(
            websocket(port, "/socket", &headers, b"x", 0x81).await.0,
            403,
            "upgrade {name}={value}"
        );
    }
    assert_eq!(api.hits(), 0);
}

#[tokio::test]
async fn connection_nominations_cannot_remove_fixed_headers_or_leak_response_hops() {
    fn reply(_seen: &Seen) -> Response<Body> {
        let mut response = Response::new(Body::from("trusted"));
        let headers = response.headers_mut();
        headers.insert(
            header::CONNECTION,
            HeaderValue::from_static("x-private-hop, keep-alive"),
        );
        headers.insert("x-private-hop", HeaderValue::from_static("hidden"));
        headers.insert("keep-alive", HeaderValue::from_static("timeout=999"));
        headers.append(
            header::SET_COOKIE,
            HeaderValue::from_static("one=1; HttpOnly"),
        );
        headers.append(
            header::SET_COOKIE,
            HeaderValue::from_static("two=2; Secure"),
        );
        headers.insert("x-app-header", HeaderValue::from_static("preserved"));
        response
    }
    let api = upstream(reply).await;
    let port = gateway(api.port).await;
    let headers = plus(
        valid(),
        &[
            ("Connection", "host, origin, x-forwarded-host, x-forwarded-proto, x-forwarded-port, x-custom-hop, tailscale-user-login, forwarded"),
            ("X-Forwarded-Host", "attacker.test"),
            ("X-Forwarded-Proto", "http"),
            ("X-Forwarded-Port", "666"),
            ("X-Forwarded-Prefix", "/admin"),
            ("X-Custom-Hop", "hidden"),
            ("Forwarded", "host=attacker.test"),
            ("Tailscale-User-Profile-Pic", "https://private.invalid/profile"),
        ],
    );
    let (code, response) = send(port, "GET", "/", &headers).await;
    assert_eq!(code, 200);
    let seen = api.last();
    let upstream = format!("127.0.0.1:{}", api.port);
    let upstream_origin = format!("http://{upstream}");
    assert_eq!(
        (
            seen.header("host"),
            seen.header("origin"),
            seen.header("x-forwarded-host"),
            seen.header("x-forwarded-proto")
        ),
        (
            Some(upstream.as_str()),
            Some(upstream_origin.as_str()),
            Some(HOST),
            Some("https")
        )
    );
    for name in [
        "x-forwarded-port",
        "x-forwarded-prefix",
        "forwarded",
        "tailscale-user-login",
        "tailscale-user-profile-pic",
        "x-custom-hop",
    ] {
        assert_eq!(seen.header(name), None, "{name}");
    }
    let head = response
        .split("\r\n\r\n")
        .next()
        .unwrap()
        .to_ascii_lowercase();
    assert!(
        !head.contains("x-private-hop") && !head.contains("timeout=999"),
        "{head}"
    );
    assert!(head.contains("set-cookie: one=1; httponly\r\n"), "{head}");
    assert!(head.contains("set-cookie: two=2; secure\r\n"), "{head}");
    assert!(head.contains("x-app-header: preserved"), "{head}");
}

#[tokio::test]
async fn absolute_form_targets_cannot_redirect_to_another_loopback_service() {
    let tripwire = upstream(ok).await;
    let api = upstream(ok).await;
    let port = gateway(api.port).await;
    for target in [
        format!("http://127.0.0.1:{}/admin", tripwire.port),
        format!("//127.0.0.1:{}/admin", tripwire.port),
    ] {
        let (code, response) = send(port, "GET", &target, &valid()).await;
        assert!(code == 400 || code == 403, "{target}: {response}");
    }
    let (code, _) = send(
        port,
        "CONNECT",
        &format!("127.0.0.1:{}", tripwire.port),
        &valid(),
    )
    .await;
    assert!(code == 400 || code == 403, "CONNECT: {code}");
    assert_eq!(status(port, "TRACE", "/", &valid()).await, 403);
    assert_eq!((tripwire.hits(), api.hits()), (0, 0));
}

#[tokio::test]
async fn health_probe_from_the_mac_app_sees_a_closed_forbidden_response() {
    let api = upstream(ok).await;
    let port = gateway(api.port).await;
    let (code, response) = exchange(
        port,
        b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 403"), "{response}");
    assert_eq!((code, body(&response)), (403, "Forbidden\n"));
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream
        .write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .unwrap();
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut response))
        .await
        .expect("forbidden responses must close the connection")
        .unwrap();
    assert_eq!(api.hits(), 0);
}

#[test]
fn the_gateway_reaches_an_api_on_every_interface_through_loopback() {
    assert_eq!(
        [
            upstream_for("0.0.0.0:3030".parse().unwrap()),
            upstream_for("127.0.0.1:3030".parse().unwrap()),
            upstream_for("[::]:3030".parse().unwrap()),
        ],
        [
            "127.0.0.1:3030".parse().unwrap(),
            "127.0.0.1:3030".parse().unwrap(),
            "127.0.0.1:3030".parse().unwrap(),
        ]
    );
}

async fn eventually(check: impl Fn() -> bool, what: &str) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !check() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{what}"));
}

#[tokio::test]
async fn a_client_that_leaves_a_stream_closes_the_upstream_stream() {
    struct Dropped(Arc<AtomicUsize>);
    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
    let dropped = Arc::new(AtomicUsize::new(0));
    let observed = dropped.clone();
    let app = Router::new().fallback(move || {
        let guard = Dropped(observed.clone());
        async move {
            let ticks = futures_util::stream::unfold(guard, |guard| async move {
                tokio::time::sleep(Duration::from_millis(20)).await;
                Some((Ok::<_, std::io::Error>("data: tick\n\n"), guard))
            });
            Response::new(Body::from_stream(ticks))
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let port = gateway(api_port).await;
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream
        .write_all(&request_bytes("GET", "/events", &valid(), ""))
        .await
        .unwrap();
    let mut chunk = [0u8; 1024];
    let read = stream.read(&mut chunk).await.unwrap();
    assert!(String::from_utf8_lossy(&chunk[..read]).starts_with("HTTP/1.1 200"));
    assert_eq!(dropped.load(Ordering::SeqCst), 0);
    drop(stream);
    eventually(
        || dropped.load(Ordering::SeqCst) == 1,
        "upstream stream stayed open after the client left",
    )
    .await;
}

#[tokio::test]
async fn a_client_that_leaves_a_websocket_closes_the_upstream_tunnel() {
    let (api_port, _, closed) = websocket_upstream().await;
    let port = gateway(api_port).await;
    let (code, _) = websocket(port, "/socket", &valid(), b"x", 0x81).await;
    assert_eq!(code, 101);
    eventually(
        || closed.load(Ordering::SeqCst) == 1,
        "upstream tunnel stayed open after the client left",
    )
    .await;
}
