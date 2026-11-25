use axum::http::{header, request::Parts, HeaderValue};
use tower_http::cors::{AllowHeaders, AllowMethods, AllowOrigin, CorsLayer};

/// The desktop webview's own origins, used if the app ever loads its bundled frontend.
const DESKTOP_WEBVIEW_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// Cross-origin reads are limited to the origin the browser addressed (same-origin), the
/// desktop webview and origins listed in `TERMINAL_V4_ALLOWED_ORIGINS` (comma-separated)
/// or `TAILSCALE_APP_ORIGIN`. A proxied preview host also accepts its sibling preview
/// hosts and the app origin, so a previewed app can call another previewed port.
pub(crate) fn layer() -> CorsLayer {
    let configured = configured_origins(
        std::env::var("TERMINAL_V4_ALLOWED_ORIGINS").ok().as_deref(),
        std::env::var("TAILSCALE_APP_ORIGIN").ok().as_deref(),
    );
    CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(
            move |origin: &HeaderValue, parts: &Parts| {
                let host = parts
                    .headers
                    .get(header::HOST)
                    .and_then(|value| value.to_str().ok());
                origin.to_str().is_ok_and(|origin| {
                    origin_allowed(origin, host, &configured)
                        || (crate::preview_subdomain_port(&parts.headers).is_some()
                            && crate::request_host(&parts.headers)
                                .is_some_and(|host| preview_sibling(origin, &host)))
                })
            },
        ))
        .allow_methods(AllowMethods::mirror_request())
        .allow_headers(AllowHeaders::mirror_request())
}

pub(crate) fn configured_origins(allowed: Option<&str>, tailscale: Option<&str>) -> Vec<String> {
    allowed
        .unwrap_or_default()
        .split(',')
        .chain(tailscale)
        .filter_map(normalized_origin)
        .collect()
}

pub(crate) fn origin_allowed(
    origin: &str,
    request_host: Option<&str>,
    configured: &[String],
) -> bool {
    let Some(origin) = normalized_origin(origin) else {
        return false;
    };
    DESKTOP_WEBVIEW_ORIGINS.contains(&origin.as_str())
        || configured.contains(&origin)
        || request_host.is_some_and(|host| same_authority(&origin, host))
}

fn normalized_origin(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() || value == "null" {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    let origin = url.origin();
    if !origin.is_tuple() {
        return (url.scheme() == "tauri" && url.host_str().is_some())
            .then(|| format!("tauri://{}", url.host_str().unwrap_or_default()));
    }
    Some(origin.ascii_serialization())
}

/// The origin is the app or another `preview-PORT.` host on the preview host's own base.
fn preview_sibling(origin: &str, preview_host: &str) -> bool {
    let Ok(origin) = url::Url::parse(origin) else {
        return false;
    };
    let Some(host) = origin.host_str() else {
        return false;
    };
    let authority = match origin.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    };
    crate::preview::strip_preview_subdomain(&authority)
        .eq_ignore_ascii_case(crate::preview::strip_preview_subdomain(preview_host.trim()))
}

fn same_authority(origin: &str, request_host: &str) -> bool {
    let Ok(origin) = url::Url::parse(origin) else {
        return false;
    };
    let Ok(target) = url::Url::parse(&format!("{}://{}", origin.scheme(), request_host.trim()))
    else {
        return false;
    };
    target.username().is_empty()
        && target.path() == "/"
        && origin.host_str().is_some()
        && origin.host_str() == target.host_str()
        && origin.port_or_known_default() == target.port_or_known_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    #[test]
    fn origins_are_limited_to_same_origin_desktop_and_configured_entries() {
        let configured = configured_origins(
            Some(" https://Phone.Example.com/ ,, http://10.0.0.5:5173,not a url"),
            Some("https://mac.tail.ts.net"),
        );
        assert_eq!(
            configured,
            [
                "https://phone.example.com",
                "http://10.0.0.5:5173",
                "https://mac.tail.ts.net"
            ]
        );
        let cases = [
            ("http://localhost:5173", Some("localhost:5173"), true),
            ("http://127.0.0.1:3030", Some("127.0.0.1:3030"), true),
            ("https://mac.tail.ts.net", Some("mac.tail.ts.net"), true),
            ("http://localhost:5173", Some("localhost:3030"), false),
            ("https://localhost", Some("localhost:3030"), false),
            ("https://evil.example", Some("127.0.0.1:3030"), false),
            (
                "https://evil.example",
                Some("evil.example@127.0.0.1"),
                false,
            ),
            (
                "http://preview-5173.10.0.0.5.nip.io:3030",
                Some("10.0.0.5.nip.io:3030"),
                false,
            ),
            ("null", Some("null"), false),
            ("tauri://localhost", None, true),
            ("http://tauri.localhost", None, true),
            ("https://phone.example.com", None, true),
            ("http://10.0.0.5:5173", Some("127.0.0.1:3030"), true),
            ("https://mac.tail.ts.net", None, true),
            ("http://phone.example.com", None, false),
        ];
        for (origin, host, expected) in cases {
            assert_eq!(
                origin_allowed(origin, host, &configured),
                expected,
                "{origin} for {host:?}"
            );
        }
    }

    #[tokio::test]
    async fn previewed_apps_may_call_sibling_preview_ports_but_the_api_may_not() {
        let directory = tempfile::tempdir().unwrap();
        let state = crate::state::AppState::new(terminal_v4_core::AppConfig {
            data_dir: directory.path().into(),
            ..Default::default()
        })
        .unwrap();
        let mut answers = Vec::new();
        for (host, origin) in [
            (
                "preview-3002.localhost:3030",
                "http://preview-5173.localhost:3030",
            ),
            ("preview-3002.localhost:3030", "http://localhost:3030"),
            ("preview-3002.localhost:3030", "https://evil.example"),
            (
                "preview-3002.localhost:3030",
                "http://preview-5173.other.example:3030",
            ),
            ("localhost:3030", "http://preview-5173.localhost:3030"),
        ] {
            let response = crate::app(state.clone())
                .oneshot(
                    Request::builder()
                        .method("OPTIONS")
                        .uri("/api/data")
                        .header(header::HOST, host)
                        .header(header::ORIGIN, origin)
                        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                        .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            answers.push(
                response
                    .headers()
                    .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            );
        }
        assert_eq!(answers, [true, true, false, false, false]);
    }

    #[tokio::test]
    async fn the_router_answers_preflight_only_for_allowed_origins() {
        let directory = tempfile::tempdir().unwrap();
        let state = crate::state::AppState::new(terminal_v4_core::AppConfig {
            data_dir: directory.path().into(),
            ..Default::default()
        })
        .unwrap();
        let mut allowed_origins = Vec::new();
        for origin in ["https://evil.example", "http://127.0.0.1:3030"] {
            let response = crate::app(state.clone())
                .oneshot(
                    Request::builder()
                        .method("OPTIONS")
                        .uri("/api/terminal")
                        .header(header::HOST, "127.0.0.1:3030")
                        .header(header::ORIGIN, origin)
                        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                        .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "authorization")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            allowed_origins.push(
                response
                    .headers()
                    .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                    .map(|value| value.to_str().unwrap().to_string()),
            );
        }
        assert_eq!(
            allowed_origins,
            [None, Some("http://127.0.0.1:3030".to_string())]
        );
    }
}
