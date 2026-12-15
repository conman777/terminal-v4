//! "Report a problem": short reports the account files while using V4, each with optional page
//! context and a screenshot. Stored per account in the data folder; nothing leaves the machine.
use crate::{auth::AuthenticatedUser, state::AppState, ApiError};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use axum_extra::extract::{multipart::Field, Multipart};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path as FsPath, PathBuf};
use uuid::Uuid;

const MAX_SCREENSHOT: usize = 6 * 1024 * 1024;
const MAX_NOTE: usize = 4_000;
const MAX_CONTEXT: usize = 64 * 1024;
const MAX_KEPT: usize = 200;

static FILES: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/problems", get(list).post(create))
        .route(
            "/api/problems/{id}",
            axum::routing::patch(update).delete(remove),
        )
        .route("/api/problems/{id}/screenshot", get(screenshot))
        .layer(DefaultBodyLimit::max(
            MAX_SCREENSHOT + MAX_CONTEXT + MAX_NOTE * 4 + 65_536,
        ))
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Open,
    Fixing,
    Dismissed,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Problem {
    id: String,
    created_at: String,
    note: String,
    status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
    context: Value,
    /// File name of the screenshot next to the record, e.g. `<id>.png`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    screenshot: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProblemUpdate {
    status: Option<Status>,
    thread_id: Option<String>,
}

fn lock() -> std::sync::MutexGuard<'static, ()> {
    FILES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn directory(state: &AppState, user: &AuthenticatedUser) -> Result<PathBuf, ApiError> {
    state
        .problems_dir(&user.user_id)
        .map_err(ApiError::internal)
}

fn parse_id(id: &str) -> Result<String, ApiError> {
    Uuid::parse_str(id)
        .map(|id| id.hyphenated().to_string())
        .map_err(|_| ApiError::not_found("Problem not found"))
}

fn image_kind(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("png", "image/png"))
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(("jpg", "image/jpeg"))
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(("webp", "image/webp"))
    } else {
        None
    }
}

fn write_atomic(path: &FsPath, bytes: &[u8]) -> Result<(), ApiError> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| ApiError::internal("Missing problems folder"))?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| ApiError::internal("Cannot save the problem"))?;
    temporary
        .write_all(bytes)
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|_| ApiError::internal("Cannot save the problem"))?;
    temporary
        .persist(path)
        .map_err(|_| ApiError::internal("Cannot save the problem"))?;
    Ok(())
}

fn save(dir: &FsPath, problem: &Problem) -> Result<(), ApiError> {
    let bytes = serde_json::to_vec_pretty(problem)
        .map_err(|_| ApiError::internal("Cannot save the problem"))?;
    write_atomic(&dir.join(format!("{}.json", problem.id)), &bytes)
}

fn load(dir: &FsPath, id: &str) -> Result<Problem, ApiError> {
    let bytes = std::fs::read(dir.join(format!("{id}.json")))
        .map_err(|_| ApiError::not_found("Problem not found"))?;
    serde_json::from_slice(&bytes).map_err(|_| ApiError::internal("Problem record is unreadable"))
}

/// Newest first. Unreadable records are skipped so one bad file cannot hide the rest.
fn load_all(dir: &FsPath) -> Result<Vec<Problem>, ApiError> {
    let entries = std::fs::read_dir(dir).map_err(|_| ApiError::internal("Cannot read problems"))?;
    let mut problems: Vec<Problem> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| std::fs::read(entry.path()).ok())
        .filter_map(|bytes| serde_json::from_slice(&bytes).ok())
        .collect();
    problems.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(problems)
}

fn delete_files(dir: &FsPath, problem: &Problem) {
    if let Some(name) = &problem.screenshot {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_file(dir.join(format!("{}.json", problem.id)));
}

fn view(dir: &FsPath, problem: &Problem) -> Value {
    let mut value = json!(problem);
    if let Some(name) = &problem.screenshot {
        value["screenshotPath"] = json!(dir.join(name));
    }
    value
}

async fn read_field(mut field: Field, limit: usize, what: &str) -> Result<Vec<u8>, ApiError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(|error| ApiError {
        status: error.status(),
        message: format!("Invalid {what}"),
    })? {
        if bytes.len() + chunk.len() > limit {
            return Err(ApiError::bad_request(format!("The {what} is too large")));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
) -> Result<Json<Value>, ApiError> {
    let dir = directory(&state, &user)?;
    let _files = lock();
    let problems: Vec<Value> = load_all(&dir)?
        .iter()
        .map(|problem| view(&dir, problem))
        .collect();
    Ok(Json(json!({
        "problems": problems,
        "sourceDir": source_dir(&state.config().data_dir),
    })))
}

/// The checkout V4 is served from, so "Fix with agent" can open a thread there.
fn source_dir(data_dir: &FsPath) -> Option<String> {
    let frontend = crate::resolve_frontend_dir(data_dir).canonicalize().ok()?;
    if !frontend.ends_with("frontend/dist") {
        return None;
    }
    let checkout = frontend.parent()?.parent()?;
    checkout
        .join(".git")
        .exists()
        .then(|| checkout.to_str().map(str::to_owned))
        .flatten()
}

async fn create(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut note = None;
    let mut context = None;
    let mut image = None;
    while let Some(field) = multipart.next_field().await.map_err(|error| ApiError {
        status: error.status(),
        message: "Invalid or oversized problem report".into(),
    })? {
        match field.name() {
            Some("note") if note.is_none() => {
                let bytes = read_field(field, MAX_NOTE * 4, "note").await?;
                let text = String::from_utf8(bytes)
                    .map_err(|_| ApiError::bad_request("The note must be text"))?;
                if text.chars().count() > MAX_NOTE {
                    return Err(ApiError::bad_request("The note is too large"));
                }
                note = Some(text.trim().to_owned());
            }
            Some("context") if context.is_none() => {
                let bytes = read_field(field, MAX_CONTEXT, "context").await?;
                let value: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| ApiError::bad_request("The context must be a JSON object"))?;
                if !value.is_object() {
                    return Err(ApiError::bad_request("The context must be a JSON object"));
                }
                context = Some(value);
            }
            Some("screenshot") if image.is_none() => {
                let bytes = read_field(field, MAX_SCREENSHOT, "screenshot").await?;
                let (extension, _) = image_kind(&bytes).ok_or_else(|| {
                    ApiError::bad_request("The screenshot must be PNG, JPEG or WebP")
                })?;
                image = Some((extension, bytes));
            }
            _ => return Err(ApiError::bad_request("Unexpected problem report field")),
        }
    }
    let note = note.unwrap_or_default();
    if note.is_empty() && image.is_none() {
        return Err(ApiError::bad_request("Add a note or a screenshot"));
    }
    let dir = directory(&state, &user)?;
    let _files = lock();
    let existing = load_all(&dir)?;
    if existing.len() >= MAX_KEPT {
        let mut dismissed: Vec<&Problem> = existing
            .iter()
            .filter(|problem| problem.status == Status::Dismissed)
            .collect();
        dismissed.reverse();
        let excess = existing.len() + 1 - MAX_KEPT;
        if dismissed.len() < excess {
            return Err(ApiError {
                status: StatusCode::CONFLICT,
                message: "Too many open problems; dismiss some first".into(),
            });
        }
        for problem in dismissed.into_iter().take(excess) {
            delete_files(&dir, problem);
        }
    }
    let id = Uuid::new_v4().hyphenated().to_string();
    let screenshot = match image {
        Some((extension, bytes)) => {
            let name = format!("{id}.{extension}");
            write_atomic(&dir.join(&name), &bytes)?;
            Some(name)
        }
        None => None,
    };
    let problem = Problem {
        id,
        created_at: time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .map_err(|_| ApiError::internal("Cannot read the clock"))?,
        note,
        status: Status::Open,
        thread_id: None,
        context: context.unwrap_or_else(|| json!({})),
        screenshot,
    };
    save(&dir, &problem)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "problem": view(&dir, &problem) })),
    ))
}

async fn update(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Path(id): Path<String>,
    Json(input): Json<ProblemUpdate>,
) -> Result<Json<Value>, ApiError> {
    let id = parse_id(&id)?;
    if let Some(thread) = &input.thread_id {
        if thread.is_empty()
            || thread.len() > 100
            || !thread
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(ApiError::bad_request("Invalid thread ID"));
        }
    }
    let dir = directory(&state, &user)?;
    let _files = lock();
    let mut problem = load(&dir, &id)?;
    if let Some(status) = input.status {
        problem.status = status;
    }
    if input.thread_id.is_some() {
        problem.thread_id = input.thread_id;
    }
    save(&dir, &problem)?;
    Ok(Json(json!({ "problem": view(&dir, &problem) })))
}

async fn remove(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let id = parse_id(&id)?;
    let dir = directory(&state, &user)?;
    let _files = lock();
    let problem = load(&dir, &id)?;
    delete_files(&dir, &problem);
    Ok(StatusCode::NO_CONTENT)
}

async fn screenshot(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = parse_id(&id)?;
    let dir = directory(&state, &user)?;
    let bytes = {
        let _files = lock();
        let problem = load(&dir, &id)?;
        let name = problem
            .screenshot
            .ok_or_else(|| ApiError::not_found("This problem has no screenshot"))?;
        std::fs::read(dir.join(name)).map_err(|_| ApiError::not_found("Screenshot not found"))?
    };
    let (_, mime) =
        image_kind(&bytes).ok_or_else(|| ApiError::internal("Screenshot is unreadable"))?;
    let mut response = Body::from(bytes).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, mime.parse().unwrap());
    headers.insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nsynthetic";
    const BOUNDARY: &str = "problem-fixture-boundary";

    fn state_at(path: &FsPath) -> AppState {
        AppState::new(terminal_v4_core::AppConfig {
            data_dir: path.into(),
            ..Default::default()
        })
        .unwrap()
    }

    fn multipart(parts: &[(&str, &[u8])]) -> Vec<u8> {
        let mut body = Vec::new();
        for (name, value) in parts {
            body.extend_from_slice(format!("--{BOUNDARY}\r\n").as_bytes());
            if *name == "screenshot" {
                body.extend_from_slice(
                    b"Content-Disposition: form-data; name=\"screenshot\"; filename=\"s.png\"\r\nContent-Type: image/png\r\n\r\n",
                );
            } else {
                body.extend_from_slice(
                    format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
                );
            }
            body.extend_from_slice(value);
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(format!("--{BOUNDARY}--\r\n").as_bytes());
        body
    }

    async fn send(
        state: &AppState,
        user: &str,
        method: &str,
        path: &str,
        body: Body,
        content_type: &str,
    ) -> (StatusCode, Vec<u8>) {
        let token = crate::auth::issue_access_token(&state.config().jwt_secret, user, "synthetic");
        let response = crate::app(state.clone())
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", content_type)
                    .body(body)
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, bytes.to_vec())
    }

    async fn report(state: &AppState, user: &str, parts: &[(&str, &[u8])]) -> (StatusCode, Value) {
        let (status, bytes) = send(
            state,
            user,
            "POST",
            "/api/problems",
            Body::from(multipart(parts)),
            &format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .await;
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn json_request(
        state: &AppState,
        user: &str,
        method: &str,
        path: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let (status, bytes) = send(
            state,
            user,
            method,
            path,
            Body::from(body.to_string()),
            "application/json",
        )
        .await;
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    #[tokio::test]
    async fn a_report_is_saved_listed_updated_and_deleted_with_its_screenshot() {
        let data = tempfile::tempdir().unwrap();
        let state = state_at(data.path());
        let (status, created) = report(
            &state,
            "owner",
            &[
                ("note", b"Send button stays grey".as_slice()),
                ("context", br#"{"route":"/thread/1"}"#.as_slice()),
                ("screenshot", PNG),
            ],
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let id = created["problem"]["id"].as_str().unwrap().to_owned();
        let path = created["problem"]["screenshotPath"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(std::fs::read(&path).unwrap(), PNG);

        let (status, listed) =
            json_request(&state, "owner", "GET", "/api/problems", Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            listed["problems"],
            json!([{
                "id": id,
                "createdAt": created["problem"]["createdAt"],
                "note": "Send button stays grey",
                "status": "open",
                "context": {"route": "/thread/1"},
                "screenshot": format!("{id}.png"),
                "screenshotPath": path,
            }])
        );

        let (status, image) = send(
            &state,
            "owner",
            "GET",
            &format!("/api/problems/{id}/screenshot"),
            Body::empty(),
            "application/json",
        )
        .await;
        assert_eq!((status, image.as_slice()), (StatusCode::OK, PNG));

        let (status, updated) = json_request(
            &state,
            "owner",
            "PATCH",
            &format!("/api/problems/{id}"),
            json!({"status": "fixing", "threadId": "ss-0123abcd"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            (
                &updated["problem"]["status"],
                &updated["problem"]["threadId"]
            ),
            (&json!("fixing"), &json!("ss-0123abcd"))
        );

        let (status, _) = json_request(
            &state,
            "owner",
            "DELETE",
            &format!("/api/problems/{id}"),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert!(!FsPath::new(&path).exists());
        let (_, listed) = json_request(&state, "owner", "GET", "/api/problems", Value::Null).await;
        assert_eq!(listed["problems"], json!([]));
    }

    #[tokio::test]
    async fn reports_are_private_to_each_account() {
        let data = tempfile::tempdir().unwrap();
        let state = state_at(data.path());
        let (_, created) = report(&state, "owner", &[("note", b"mine".as_slice())]).await;
        let id = created["problem"]["id"].as_str().unwrap();
        let (_, listed) = json_request(&state, "other", "GET", "/api/problems", Value::Null).await;
        assert_eq!(listed["problems"], json!([]));
        let (status, _) = json_request(
            &state,
            "other",
            "PATCH",
            &format!("/api/problems/{id}"),
            json!({"status": "dismissed"}),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn invalid_reports_are_refused() {
        let data = tempfile::tempdir().unwrap();
        let state = state_at(data.path());
        let long_note = "x".repeat(MAX_NOTE + 1);
        for (parts, expected) in [
            (vec![("note", b"".as_slice())], StatusCode::BAD_REQUEST),
            (
                vec![("screenshot", b"GIF89a-not-allowed".as_slice())],
                StatusCode::BAD_REQUEST,
            ),
            (
                vec![("note", b"x".as_slice()), ("context", b"[1]".as_slice())],
                StatusCode::BAD_REQUEST,
            ),
            (
                vec![("note", long_note.as_bytes())],
                StatusCode::BAD_REQUEST,
            ),
            (
                vec![("unexpected", b"x".as_slice())],
                StatusCode::BAD_REQUEST,
            ),
        ] {
            assert_eq!(report(&state, "owner", &parts).await.0, expected);
        }
        for path in ["/api/problems/../../etc", "/api/problems/not-a-uuid"] {
            let (status, _) = json_request(
                &state,
                "owner",
                "PATCH",
                path,
                json!({"status": "dismissed"}),
            )
            .await;
            assert_ne!(status, StatusCode::OK, "{path}");
        }
        let (_, listed) = json_request(&state, "owner", "GET", "/api/problems", Value::Null).await;
        assert_eq!(listed["problems"], json!([]));
    }
}
