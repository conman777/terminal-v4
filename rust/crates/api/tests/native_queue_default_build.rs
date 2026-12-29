#![cfg(unix)]
//! Built without `cfg(test)`, so this exercises the queue dispatch path a production
//! default build uses: a follow-up queued during a Claude turn is sent by the server
//! when the turn ends, with no browser involved.

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{os::unix::fs::PermissionsExt, path::Path, time::Duration};
use terminal_v4_api::{app, ApiState};
use terminal_v4_core::AppConfig;
use tower::ServiceExt;

fn fake_claude(dir: &Path) -> std::path::PathBuf {
    let script = dir.join("claude");
    let log = dir.join("prompts.log");
    let release = dir.join("release");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
[ "$1" = "--help" ] && exit 0
for last; do :; done
printf '%s\n' "$last" >> '{log}'
case "$last" in
  *first*) while [ ! -f '{release}' ]; do sleep 0.05; done ;;
esac
printf '%s\n' '{{"type":"system","subtype":"init","session_id":"fake-claude-session"}}'
printf '%s\n' '{{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"fake-claude-session"}}'
exit 0
"#,
            log = log.display(),
            release = release.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    script
}

async fn call(router: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn authed(method: &str, uri: &str, token: &str, body: Option<Value>) -> Request<Body> {
    let builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("host", "127.0.0.1:3020")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json");
    builder
        .body(body.map_or_else(Body::empty, |value| Body::from(value.to_string())))
        .unwrap()
}

async fn eventually<F: Fn() -> bool>(what: &str, check: F) {
    for _ in 0..300 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn sign_in(router: &Router, port: u16) -> String {
    let login = Request::builder()
        .method("POST")
        .uri("/api/auth/local-testing")
        .header("host", "127.0.0.1:3020")
        .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
            [127, 0, 0, 1],
            port,
        ))))
        .header("content-type", "application/json")
        .body(Body::from(json!({"username": "queue-fixture"}).to_string()))
        .unwrap();
    let (status, login) = call(router, login).await;
    assert_eq!(status, StatusCode::OK, "{login}");
    login["tokens"]["accessToken"].as_str().unwrap().to_owned()
}

async fn mutate(router: &Router, base: &str, token: &str, operation: Value) {
    let (status, queue) = call(router, authed("GET", &format!("{base}/queue"), token, None)).await;
    assert_eq!(status, StatusCode::OK, "{queue}");
    let body = json!({
        "operationId": uuid::Uuid::new_v4().to_string(),
        "expectedQueueRevision": queue["revision"],
        "operation": operation,
    });
    let (status, receipt) = call(
        router,
        authed("POST", &format!("{base}/queue"), token, Some(body)),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{receipt}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_followup_queued_and_edited_from_two_devices_is_sent_by_the_server_when_the_turn_ends() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("data");
    let workspace = root.path().join("workspace");
    let bin = root.path().join("bin");
    for dir in [&data, &workspace, &bin] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let script = fake_claude(&bin);
    // Only test in this binary, so the process-wide variable cannot race another test.
    std::env::set_var("CLAUDE_BIN", &script);
    std::env::remove_var("TERMINAL_V4_NATIVE_QUEUE");
    std::env::remove_var("TERMINAL_V4_NATIVE_CLAUDE_QUEUE");

    let state = ApiState::new_runtime(AppConfig {
        data_dir: data.clone(),
        jwt_secret: "isolated-native-queue-secret".into(),
        local_testing_login: true,
        ..Default::default()
    })
    .unwrap();
    let router = app(state.clone());
    let token = sign_in(&router, 52001).await;
    // A second sign-in of the same user stands in for another device.
    let other_device = sign_in(&router, 52002).await;

    let (status, created) = call(
        &router,
        authed(
            "POST",
            "/api/structured/sessions",
            &token,
            Some(json!({"cwd": workspace.to_str().unwrap(), "provider": "claude"})),
        ),
    )
    .await;
    assert!(status.is_success(), "{status} {created}");
    let id = created["id"]
        .as_str()
        .or_else(|| created["session"]["id"].as_str())
        .unwrap()
        .to_owned();
    let base = format!("/api/structured/sessions/{id}");

    let first = json!({"text": "first turn\n", "fallbackToMessage": true, "requestId": uuid::Uuid::new_v4().to_string()});
    let (status, sent) = call(
        &router,
        authed("POST", &format!("{base}/input"), &token, Some(first)),
    )
    .await;
    assert!(status.is_success(), "{status} {sent}");
    let log = bin.join("prompts.log");
    eventually("the first Claude turn to start", || {
        std::fs::read_to_string(&log).is_ok_and(|text| text.contains("first turn"))
    })
    .await;

    let item_id = uuid::Uuid::new_v4().to_string();
    let dropped_id = uuid::Uuid::new_v4().to_string();
    mutate(&router, &base, &token, json!({"kind": "enqueue", "itemId": item_id, "text": "second turn (draft)", "runWhenIdle": true})).await;
    mutate(
        &router,
        &base,
        &token,
        json!({"kind": "enqueue", "itemId": dropped_id, "text": "never sent", "runWhenIdle": true}),
    )
    .await;
    let (status, seen) = call(
        &router,
        authed("GET", &format!("{base}/queue"), &other_device, None),
    )
    .await;
    assert_eq!(
        (status, seen["order"].clone()),
        (StatusCode::OK, json!([item_id, dropped_id]))
    );
    let revision = |id: &str| {
        seen["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["itemId"] == id)
            .unwrap()["revision"]
            .clone()
    };
    mutate(&router, &base, &other_device, json!({"kind": "edit", "itemId": item_id, "expectedItemRevision": revision(&item_id), "text": "second turn"})).await;
    mutate(&router, &base, &other_device, json!({"kind": "remove", "itemId": dropped_id, "expectedItemRevision": revision(&dropped_id)})).await;

    // Edited items carry the editor's authority; this one is dispatched as a plain owner send.
    let plain_id = uuid::Uuid::new_v4().to_string();
    mutate(
        &router,
        &base,
        &token,
        json!({"kind": "enqueue", "itemId": plain_id, "text": "third turn", "runWhenIdle": true}),
    )
    .await;
    std::fs::write(bin.join("release"), b"go").unwrap();
    eventually("the queued follow-up to start a second turn", || {
        std::fs::read_to_string(&log).is_ok_and(|text| text.contains("second turn"))
    })
    .await;

    let mut accepted = Value::Null;
    for _ in 0..200 {
        let (_, snapshot) = call(
            &router,
            authed("GET", &format!("{base}/queue"), &token, None),
        )
        .await;
        if snapshot["items"].as_array().is_some_and(|items| {
            items
                .iter()
                .any(|item| item["itemId"] == plain_id.as_str() && item["state"] == "accepted")
        }) {
            accepted = snapshot;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(accepted["order"], json!([]), "{accepted}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let prompts = std::fs::read_to_string(&log).unwrap();
    assert_eq!(
        prompts.lines().collect::<Vec<_>>(),
        vec!["first turn", "second turn", "third turn"]
    );
    terminal_v4_api::shutdown_services(&state).await;
}
