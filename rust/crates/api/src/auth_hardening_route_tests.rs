//! Sign-in throttling, download tickets and the `?token=` rule, exercised through the real router.

use super::*;
use axum::extract::ConnectInfo;
use axum::http::Request;
use http_body_util::BodyExt;
use std::net::SocketAddr;
use terminal_v4_core::AppConfig;

const SECRET: &str = "hardening-test-secret";

fn state() -> AppState {
    let data = tempfile::tempdir().unwrap();
    let config = AppConfig {
        data_dir: data.keep(),
        jwt_secret: SECRET.to_string(),
        ..AppConfig::default()
    };
    AppState::new_with_external_auth(config, None).expect("state should initialize")
}

fn peer(address: &str) -> ConnectInfo<SocketAddr> {
    ConnectInfo(format!("{address}:4000").parse().unwrap())
}

struct Reply {
    status: StatusCode,
    retry_after: Option<String>,
    body: String,
}

async fn send(router: &Router, request: Request<Body>) -> Reply {
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let retry_after = response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        retry_after,
        body: String::from_utf8_lossy(&bytes).to_string(),
    }
}

fn post_json(uri: &str, from: &str, body: Value) -> Request<Body> {
    let mut request = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    request.extensions_mut().insert(peer(from));
    request
}

fn login(from: &str, username: &str, password: &str) -> Request<Body> {
    post_json(
        "/api/auth/login",
        from,
        json!({ "username": username, "password": password }),
    )
}

fn get(uri: &str, bearer: Option<&str>) -> Request<Body> {
    let mut request = Request::builder().uri(uri);
    if let Some(token) = bearer {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    request.body(Body::empty()).unwrap()
}

#[tokio::test]
async fn five_wrong_passwords_lock_that_address_and_name_with_a_429_and_a_wait() {
    let state = state();
    state
        .create_local_user_for_test("conor", "correct horse battery")
        .unwrap();
    let router = app(state);

    let mut statuses = Vec::new();
    for _ in 0..5 {
        statuses.push(
            send(&router, login("203.0.113.5", "conor", "wrong"))
                .await
                .status,
        );
    }
    let locked = send(
        &router,
        login("203.0.113.5", "conor", "correct horse battery"),
    )
    .await;
    let elsewhere = send(
        &router,
        login("203.0.113.6", "conor", "correct horse battery"),
    )
    .await;

    // The 30 second wait counts down while the slow password checks run.
    let wait: u64 = locked
        .retry_after
        .as_deref()
        .and_then(|seconds| seconds.parse().ok())
        .unwrap_or(0);
    assert_eq!(
        (
            statuses,
            locked.status,
            (25..=30).contains(&wait),
            locked
                .body
                .contains(&format!("Try again in {wait} seconds")),
            elsewhere.status
        ),
        (
            vec![StatusCode::UNAUTHORIZED; 5],
            StatusCode::TOO_MANY_REQUESTS,
            true,
            true,
            StatusCode::OK
        )
    );
}

#[tokio::test]
async fn a_burst_of_simultaneous_wrong_passwords_gets_only_the_free_attempts() {
    let state = state();
    state
        .create_local_user_for_test("conor", "correct horse battery")
        .unwrap();
    let router = app(state);

    let replies = futures_util::future::join_all(
        (0..12).map(|_| send(&router, login("203.0.113.20", "conor", "wrong"))),
    )
    .await;
    let rejected = replies
        .iter()
        .filter(|reply| reply.status == StatusCode::UNAUTHORIZED)
        .count();
    let limited = replies
        .iter()
        .filter(|reply| reply.status == StatusCode::TOO_MANY_REQUESTS)
        .count();

    assert_eq!((rejected, limited), (5, 7));
}

#[tokio::test]
async fn unknown_names_are_throttled_the_same_way_and_look_like_wrong_passwords() {
    let router = app(state());

    let mut statuses = Vec::new();
    for _ in 0..5 {
        statuses.push(
            send(&router, login("203.0.113.7", "nobody", "whatever"))
                .await
                .status,
        );
    }
    let sixth = send(&router, login("203.0.113.7", "nobody", "whatever")).await;

    assert_eq!(
        (statuses, sixth.status),
        (
            vec![StatusCode::UNAUTHORIZED; 5],
            StatusCode::TOO_MANY_REQUESTS
        )
    );
}

#[tokio::test]
async fn a_correct_sign_in_clears_the_count_so_later_mistakes_start_over() {
    let state = state();
    state
        .create_local_user_for_test("conor", "correct horse battery")
        .unwrap();
    let router = app(state);
    let mut statuses = Vec::new();
    for _ in 0..4 {
        statuses.push(
            send(&router, login("203.0.113.8", "conor", "wrong"))
                .await
                .status,
        );
    }
    statuses.push(
        send(
            &router,
            login("203.0.113.8", "conor", "correct horse battery"),
        )
        .await
        .status,
    );
    for _ in 0..4 {
        statuses.push(
            send(&router, login("203.0.113.8", "conor", "wrong"))
                .await
                .status,
        );
    }

    assert_eq!(
        statuses,
        [
            vec![StatusCode::UNAUTHORIZED; 4],
            vec![StatusCode::OK],
            vec![StatusCode::UNAUTHORIZED; 4]
        ]
        .concat()
    );
}

#[tokio::test]
async fn bad_refresh_tokens_are_throttled_without_touching_sign_in() {
    let state = state();
    state
        .create_local_user_for_test("conor", "correct horse battery")
        .unwrap();
    let router = app(state);
    let mut statuses = Vec::new();
    for _ in 0..5 {
        statuses.push(
            send(
                &router,
                post_json(
                    "/api/auth/refresh",
                    "203.0.113.9",
                    json!({ "refreshToken": "not-a-token" }),
                ),
            )
            .await
            .status,
        );
    }
    let sixth = send(
        &router,
        post_json(
            "/api/auth/refresh",
            "203.0.113.9",
            json!({ "refreshToken": "not-a-token" }),
        ),
    )
    .await;
    let sign_in = send(
        &router,
        login("203.0.113.9", "conor", "correct horse battery"),
    )
    .await;

    assert_eq!(
        (
            statuses,
            sixth.status,
            sixth.retry_after.is_some(),
            sign_in.status
        ),
        (
            vec![StatusCode::UNAUTHORIZED; 5],
            StatusCode::TOO_MANY_REQUESTS,
            true,
            StatusCode::OK
        )
    );
}

#[tokio::test]
async fn passkey_sign_in_is_throttled_and_hides_whether_the_account_exists() {
    let state = state();
    state
        .create_local_user_for_test("conor", "correct horse battery")
        .unwrap();
    let router = app(state);
    let begin = |name: &str| {
        post_json(
            "/api/auth/passkey/authenticate/begin",
            "203.0.113.10",
            json!({ "username": name }),
        )
    };

    let unknown = send(&router, begin("nobody")).await;
    let known_without_passkeys = send(&router, begin("conor")).await;
    for _ in 0..4 {
        send(&router, begin("conor")).await;
    }
    let locked = send(&router, begin("conor")).await;

    assert_eq!(
        (
            unknown.status,
            known_without_passkeys.status,
            unknown.body == known_without_passkeys.body,
            locked.status,
            locked.retry_after.is_some()
        ),
        (
            StatusCode::BAD_REQUEST,
            StatusCode::BAD_REQUEST,
            true,
            StatusCode::TOO_MANY_REQUESTS,
            true
        )
    );
}

#[tokio::test]
async fn new_passwords_need_ten_characters_and_existing_accounts_still_sign_in() {
    let state = state();
    let user = state.create_local_user_for_test("conor", "short1").unwrap();
    let token = crate::auth::issue_access_token(SECRET, &user.id, "conor");
    let router = app(state);
    let change = |new_password: &str| {
        let mut request = post_json(
            "/api/auth/change-password",
            "127.0.0.1",
            json!({ "currentPassword": "short1", "newPassword": new_password }),
        );
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {token}").parse().unwrap());
        request
    };

    let too_short = send(&router, change("123456789")).await;
    let long_enough = send(&router, change("1234567890")).await;
    let signs_in_with_new = send(&router, login("127.0.0.1", "conor", "1234567890")).await;

    assert_eq!(
        (
            too_short.status,
            too_short.body.contains("at least 10 characters"),
            long_enough.status,
            signs_in_with_new.status
        ),
        (
            StatusCode::BAD_REQUEST,
            true,
            StatusCode::OK,
            StatusCode::OK
        )
    );
}

#[tokio::test]
async fn existing_short_passwords_still_work_for_sign_in() {
    let state = state();
    state.create_local_user_for_test("conor", "abc123").unwrap();
    let router = app(state);

    let reply = send(&router, login("127.0.0.1", "conor", "abc123")).await;

    assert_eq!(reply.status, StatusCode::OK);
}

fn file_in_workspace() -> (tempfile::TempDir, PathBuf, String) {
    let directory = tempfile::Builder::new()
        .prefix(".ticket-test-")
        .tempdir_in(std::env::current_dir().unwrap())
        .unwrap();
    let file = directory.path().join("note.txt");
    std::fs::write(&file, "ticket body").unwrap();
    let encoded: String =
        url::form_urlencoded::byte_serialize(file.to_str().unwrap().as_bytes()).collect();
    let target = format!("/api/files/download?path={encoded}");
    (directory, file, target)
}

async fn mint(router: &Router, token: &str, target: &str) -> Reply {
    let mut request = post_json(
        "/api/download-tickets",
        "127.0.0.1",
        json!({ "path": target }),
    );
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    send(router, request).await
}

fn ticket_of(reply: &Reply) -> String {
    serde_json::from_str::<Value>(&reply.body).unwrap()["ticket"]
        .as_str()
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn a_download_ticket_opens_exactly_one_download_once_without_any_token() {
    let state = state();
    let token = crate::auth::issue_access_token(SECRET, "ticket-owner", "conor");
    let router = app(state);
    let (_directory, file, target) = file_in_workspace();

    let minted = mint(&router, &token, &target).await;
    let ticket = ticket_of(&minted);
    let url = format!("{target}&ticket={ticket}");
    let first = send(&router, get(&url, None)).await;
    let replay = send(&router, get(&url, None)).await;
    let other = {
        let second = ticket_of(&mint(&router, &token, &target).await);
        let other_file = file.with_file_name("other.txt");
        std::fs::write(&other_file, "x").unwrap();
        let encoded: String =
            url::form_urlencoded::byte_serialize(other_file.to_str().unwrap().as_bytes()).collect();
        send(
            &router,
            get(
                &format!("/api/files/download?path={encoded}&ticket={second}"),
                None,
            ),
        )
        .await
    };

    assert_eq!(
        (
            minted.status,
            first.status,
            first.body,
            replay.status,
            other.status
        ),
        (
            StatusCode::OK,
            StatusCode::OK,
            "ticket body".to_string(),
            StatusCode::UNAUTHORIZED,
            StatusCode::UNAUTHORIZED
        )
    );
}

#[tokio::test]
async fn tickets_cannot_be_made_for_other_routes_or_without_signing_in() {
    let router = app(state());
    let token = crate::auth::issue_access_token(SECRET, "ticket-owner", "conor");

    let delete = mint(&router, &token, "/api/files/delete").await;
    let anonymous = send(
        &router,
        post_json(
            "/api/download-tickets",
            "127.0.0.1",
            json!({ "path": "/api/files/download?path=%2Ftmp" }),
        ),
    )
    .await;

    assert_eq!(
        (delete.status, anonymous.status),
        (StatusCode::BAD_REQUEST, StatusCode::UNAUTHORIZED)
    );
}

#[tokio::test]
async fn a_ticket_does_not_authorize_any_other_route() {
    let state = state();
    let token = crate::auth::issue_access_token(SECRET, "ticket-owner", "conor");
    let router = app(state);
    let (_directory, _file, target) = file_in_workspace();
    let ticket = ticket_of(&mint(&router, &token, &target).await);

    let reply = send(&router, get(&format!("/api/auth/me?ticket={ticket}"), None)).await;

    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
}

#[cfg(unix)]
#[tokio::test]
async fn a_paired_device_with_transfer_can_get_a_ticket_for_a_download() {
    let state = state();
    let (_, token) = crate::paired_environments::synthetic_input_grant(&state, "paired-owner");
    let router = app(state);
    let (_directory, _file, target) = file_in_workspace();

    let allowed = mint(&router, &token, &target).await;

    assert_eq!(allowed.status, StatusCode::OK);
}

#[cfg(unix)]
#[tokio::test]
async fn a_paired_device_cannot_get_a_ticket_for_another_environment_through_the_proxy() {
    let state = state();
    let (_, token) = crate::paired_environments::synthetic_input_grant(&state, "paired-owner");
    let router = app(state);

    let proxied = mint(
        &router,
        &token,
        "/api/environments/env-1/proxy/api/files/download?path=%2Ftmp",
    )
    .await;

    assert_eq!(proxied.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn the_access_token_in_a_url_is_refused_on_plain_routes_and_kept_for_streams() {
    let state = state();
    let token = crate::auth::issue_access_token(SECRET, "url-owner", "conor");
    let router = app(state);
    let (_directory, _file, target) = file_in_workspace();

    let plain = send(&router, get(&format!("/api/auth/me?token={token}"), None)).await;
    let download = send(&router, get(&format!("{target}&token={token}"), None)).await;
    let header = send(&router, get("/api/auth/me", Some(&token))).await;
    let stream = send(
        &router,
        get(&format!("/api/terminal/missing/stream?token={token}"), None),
    )
    .await;
    let mut upgrade = get(&format!("/api/files/list?token={token}"), None);
    upgrade
        .headers_mut()
        .insert("upgrade", "websocket".parse().unwrap());
    let upgraded = send(&router, upgrade).await;

    assert_eq!(
        (
            plain.status,
            download.status,
            header.status,
            stream.status != StatusCode::UNAUTHORIZED,
            upgraded.status != StatusCode::UNAUTHORIZED
        ),
        (
            StatusCode::UNAUTHORIZED,
            StatusCode::UNAUTHORIZED,
            StatusCode::OK,
            true,
            true
        )
    );
}

#[test]
fn only_sockets_event_streams_and_preview_frames_may_carry_the_token_in_the_url() {
    let plain = axum::http::HeaderMap::new();
    let mut socket = axum::http::HeaderMap::new();
    socket.insert("upgrade", "WebSocket".parse().unwrap());
    let allowed = |headers: &axum::http::HeaderMap, path: &str| {
        auth::query_access_token_allowed(headers, path)
    };

    assert_eq!(
        (
            [
                "/api/terminal/abc/stream",
                "/api/preview/4173/log-stream",
                "/api/preview",
                "/api/proxy-external"
            ]
            .map(|path| allowed(&plain, path)),
            [
                "/api/files/download",
                "/api/fs/download",
                "/api/auth/me",
                "/api/terminal/abc/history",
                "/api/preview/4173/storage"
            ]
            .map(|path| allowed(&plain, path)),
            allowed(&socket, "/api/structured/sessions/s/ws")
        ),
        ([true; 4], [false; 5], true)
    );
}
