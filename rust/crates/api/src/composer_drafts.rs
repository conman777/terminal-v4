//! Per-user, per-thread composer drafts, so an unsent message follows the user between devices.
//! Last writer wins; a write that names `expectedRevision` only succeeds against that revision.
//! Clearing keeps the record (and its revision) so "newer" comparisons stay monotonic.
use crate::{auth::AuthenticatedUser, state::AppState, ApiError};
use axum::{
    extract::{DefaultBodyLimit, Path as RoutePath, State},
    http::{header, StatusCode},
    response::IntoResponse,
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

const MAX_TEXT_BYTES: usize = 1_000_000;
const MAX_ATTACHMENTS: usize = 100;
const MAX_NAME: usize = 1024;
const MAX_PATH: usize = 4096;
const MAX_SESSION_ID: usize = 256;
const MAX_DRAFT_REVISION: usize = 128;
const MAX_DRAFTS_PER_OWNER: usize = 2000;
const MAX_BODY: usize = 3 * 1024 * 1024;
const DIRECTORY: &str = "composer-drafts";

static WRITE_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/structured/sessions/{id}/draft",
            axum::routing::get(read_draft).put(write_draft),
        )
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Attachment {
    name: String,
    path: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending {
    request_id: String,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    draft_revision: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stored {
    version: u8,
    owner: String,
    session_id: String,
    revision: u64,
    text: String,
    attachments: Vec<Attachment>,
    pending: Option<Pending>,
    updated_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Update {
    text: String,
    #[serde(default)]
    attachments: Vec<Attachment>,
    #[serde(default)]
    pending: Option<Pending>,
    #[serde(default)]
    expected_revision: Option<u64>,
}

enum Failure {
    Invalid(&'static str),
    Stale(Stored),
    Storage(&'static str),
}

fn hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn owner_directory(data: &Path, owner: &str) -> PathBuf {
    data.join(DIRECTORY).join(hash(owner))
}

fn file_path(data: &Path, owner: &str, session_id: &str) -> PathBuf {
    owner_directory(data, owner).join(format!("{}.json", hash(session_id)))
}

fn fresh(owner: &str, session_id: &str) -> Stored {
    Stored {
        version: 1,
        owner: owner.into(),
        session_id: session_id.into(),
        revision: 0,
        text: String::new(),
        attachments: Vec::new(),
        pending: None,
        updated_at: 0,
    }
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_SESSION_ID
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
}

fn load(data: &Path, owner: &str, session_id: &str) -> Result<Stored, Failure> {
    let path = file_path(data, owner, session_id);
    match std::fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(fresh(owner, session_id))
        }
        Err(_) => return Err(Failure::Storage("Draft storage is unavailable")),
        Ok(meta) if !meta.is_file() || meta.len() > (MAX_BODY as u64) * 2 => {
            return Err(Failure::Storage("Draft storage is unsafe"))
        }
        Ok(_) => {}
    }
    let bytes =
        std::fs::read(&path).map_err(|_| Failure::Storage("Draft storage is unavailable"))?;
    // Drafts are saved without a flush, so a power cut can leave a torn file;
    // the browser keeps its own copy, so start the draft afresh.
    let Ok(stored) = serde_json::from_slice::<Stored>(&bytes) else {
        return Ok(fresh(owner, session_id));
    };
    if stored.version != 1 || stored.owner != owner || stored.session_id != session_id {
        return Err(Failure::Storage("Draft storage owner mismatch"));
    }
    Ok(stored)
}

fn evict_oldest(directory: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    let mut files = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.path() != keep)
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| Some((entry.metadata().ok()?.modified().ok()?, entry.path())))
        .collect::<Vec<_>>();
    if files.len() < MAX_DRAFTS_PER_OWNER {
        return;
    }
    files.sort();
    for (_, path) in files.iter().take(files.len() + 1 - MAX_DRAFTS_PER_OWNER) {
        let _ = std::fs::remove_file(path);
    }
}

/// Typing saves the draft many times a minute and the rename keeps each file
/// whole, so only a draft that records a send in flight pays for a flush.
fn requires_fsync(stored: &Stored) -> bool {
    stored.pending.is_some()
}

fn save(data: &Path, stored: &Stored) -> Result<(), Failure> {
    let directory = owner_directory(data, &stored.owner);
    std::fs::create_dir_all(&directory)
        .map_err(|_| Failure::Storage("Cannot prepare draft storage"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ =
            std::fs::set_permissions(data.join(DIRECTORY), std::fs::Permissions::from_mode(0o700));
        let _ = std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700));
    }
    let target = file_path(data, &stored.owner, &stored.session_id);
    if !target.exists() {
        evict_oldest(&directory, &target);
    }
    let bytes = serde_json::to_vec(stored).map_err(|_| Failure::Storage("Cannot encode draft"))?;
    let mut temporary = tempfile::NamedTempFile::new_in(&directory)
        .map_err(|_| Failure::Storage("Cannot prepare draft"))?;
    temporary
        .write_all(&bytes)
        .and_then(|_| {
            if requires_fsync(stored) {
                temporary.as_file().sync_all()
            } else {
                Ok(())
            }
        })
        .map_err(|_| Failure::Storage("Cannot save draft"))?;
    temporary
        .persist(target)
        .map_err(|_| Failure::Storage("Cannot save draft"))?;
    Ok(())
}

fn valid_uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value)
        .is_ok_and(|parsed| parsed.hyphenated().to_string() == value.to_ascii_lowercase())
}

fn validate(update: &Update) -> Result<(), Failure> {
    if update.text.len() > MAX_TEXT_BYTES {
        return Err(Failure::Invalid("Draft text is too large"));
    }
    if update.attachments.len() > MAX_ATTACHMENTS {
        return Err(Failure::Invalid("Too many draft attachments"));
    }
    for attachment in &update.attachments {
        if attachment.path.is_empty()
            || attachment.path.len() > MAX_PATH
            || attachment.name.len() > MAX_NAME
            || attachment.path.chars().any(char::is_control)
            || attachment.name.chars().any(char::is_control)
        {
            return Err(Failure::Invalid("Invalid draft attachment"));
        }
    }
    if let Some(pending) = &update.pending {
        if !valid_uuid(&pending.request_id) {
            return Err(Failure::Invalid("Pending requestId must be a UUID"));
        }
        if pending.text.len() > MAX_TEXT_BYTES {
            return Err(Failure::Invalid("Pending text is too large"));
        }
        if pending
            .draft_revision
            .as_ref()
            .is_some_and(|value| value.is_empty() || value.len() > MAX_DRAFT_REVISION)
        {
            return Err(Failure::Invalid("Invalid pending draft revision"));
        }
    }
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

fn apply(data: &Path, owner: &str, session_id: &str, update: Update) -> Result<Stored, Failure> {
    if !valid_session_id(session_id) {
        return Err(Failure::Invalid("Invalid session id"));
    }
    validate(&update)?;
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut stored = load(data, owner, session_id)?;
    if update
        .expected_revision
        .is_some_and(|expected| expected != stored.revision)
    {
        return Err(Failure::Stale(stored));
    }
    stored.revision += 1;
    stored.text = update.text;
    stored.attachments = update.attachments;
    stored.pending = update.pending;
    stored.updated_at = now_ms();
    save(data, &stored)?;
    Ok(stored)
}

fn view(stored: &Stored) -> Value {
    json!({
        "sessionId": stored.session_id,
        "revision": stored.revision,
        "text": stored.text,
        "attachments": stored.attachments,
        "pending": stored.pending,
        "updatedAt": stored.updated_at,
    })
}

fn fail(failure: Failure) -> ApiError {
    match failure {
        Failure::Invalid(message) => ApiError::bad_request(message),
        Failure::Storage(message) => ApiError::internal(message),
        Failure::Stale(_) => ApiError {
            status: StatusCode::CONFLICT,
            message: "Draft changed on another device".into(),
        },
    }
}

async fn read_draft(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    RoutePath(id): RoutePath<String>,
) -> Result<axum::response::Response, ApiError> {
    if !valid_session_id(&id) {
        return Err(ApiError::bad_request("Invalid session id"));
    }
    let data = state.config().data_dir.clone();
    let stored = tokio::task::spawn_blocking(move || load(&data, &user.user_id, &id))
        .await
        .map_err(|_| ApiError::internal("Draft worker stopped"))?
        .map_err(fail)?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(view(&stored)),
    )
        .into_response())
}

async fn write_draft(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    RoutePath(id): RoutePath<String>,
    Json(update): Json<Update>,
) -> Result<axum::response::Response, ApiError> {
    let data = state.config().data_dir.clone();
    let result = tokio::task::spawn_blocking(move || apply(&data, &user.user_id, &id, update))
        .await
        .map_err(|_| ApiError::internal("Draft worker stopped"))?;
    match result {
        Ok(stored) => Ok((
            [(header::CACHE_CONTROL, "private, no-store")],
            Json(view(&stored)),
        )
            .into_response()),
        Err(Failure::Stale(current)) => Ok((
            StatusCode::CONFLICT,
            [(header::CACHE_CONTROL, "private, no-store")],
            Json(json!({"error": "Draft changed on another device", "current": view(&current)})),
        )
            .into_response()),
        Err(other) => Err(fail(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{issue_access_token, require_auth};
    use axum::{body::Body, http::Request, middleware};
    use terminal_v4_core::AppConfig;
    use tower::ServiceExt;

    #[test]
    fn only_a_draft_with_a_send_in_flight_is_flushed_to_disk() {
        let mut stored = fresh("owner", "session");
        let plain = requires_fsync(&stored);
        stored.pending = Some(Pending {
            request_id: "00000000-0000-4000-8000-000000000001".into(),
            text: "half typed".into(),
            draft_revision: None,
        });
        assert_eq!((plain, requires_fsync(&stored)), (false, true));
    }

    #[test]
    fn a_draft_torn_by_power_loss_reads_as_empty_and_can_be_saved_again() {
        let data = tempfile::tempdir().unwrap();
        let path = file_path(data.path(), "owner", "session");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"{\"version\":1,\"own").unwrap();

        let loaded = load(data.path(), "owner", "session").ok();
        let mut replacement = fresh("owner", "session");
        replacement.text = "typed again".into();
        let saved = save(data.path(), &replacement).is_ok();
        let reloaded = load(data.path(), "owner", "session").ok().map(|s| s.text);

        assert_eq!(
            (loaded.map(|s| s.revision), saved, reloaded),
            (Some(0), true, Some("typed again".to_string()))
        );
    }

    const SESSION: &str = "structured-1234";
    const REQUEST: &str = "6f1f3a8e-2c4b-4d6a-9e1f-0a1b2c3d4e5f";

    fn state() -> AppState {
        AppState::new(AppConfig {
            data_dir: tempfile::tempdir().unwrap().keep(),
            jwt_secret: "draft-test".into(),
            ..Default::default()
        })
        .unwrap()
    }
    fn router(state: AppState) -> Router {
        routes()
            .route_layer(middleware::from_fn_with_state(state.clone(), require_auth))
            .with_state(state)
    }
    fn request(method: &str, user: Option<&str>, session: &str, body: Value) -> Request<Body> {
        let mut builder = Request::builder()
            .method(method)
            .uri(format!("/api/structured/sessions/{session}/draft"))
            .header("content-type", "application/json");
        if let Some(user) = user {
            builder = builder.header(
                "authorization",
                format!("Bearer {}", issue_access_token("draft-test", user, user)),
            );
        }
        let body = if method == "GET" {
            Body::empty()
        } else {
            Body::from(body.to_string())
        };
        builder.body(body).unwrap()
    }
    async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 4 * MAX_BODY)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }
    fn without_time(mut value: Value) -> Value {
        value.as_object_mut().unwrap().remove("updatedAt");
        value
    }

    #[tokio::test]
    async fn requires_authentication() {
        let app = router(state());
        for method in ["GET", "PUT"] {
            let (status, _) =
                send(&app, request(method, None, SESSION, json!({"text": "x"}))).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
    }

    #[tokio::test]
    async fn an_unsaved_thread_reads_as_an_empty_draft_at_revision_zero() {
        let app = router(state());
        let (status, body) = send(&app, request("GET", Some("owner"), SESSION, Value::Null)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            json!({"sessionId": SESSION, "revision": 0, "text": "", "attachments": [], "pending": null, "updatedAt": 0})
        );
    }

    #[tokio::test]
    async fn a_saved_draft_with_attachments_and_pending_request_survives_a_new_router() {
        let state = state();
        let draft = json!({
            "text": "half typed",
            "attachments": [{"name": "a.png", "path": "/uploads/a.png"}],
            "pending": {"requestId": REQUEST, "text": "half typed", "draftRevision": "r1"},
        });
        let (status, saved) = send(
            &router(state.clone()),
            request("PUT", Some("owner"), SESSION, draft),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let expected = json!({
            "sessionId": SESSION, "revision": 1, "text": "half typed",
            "attachments": [{"name": "a.png", "path": "/uploads/a.png"}],
            "pending": {"requestId": REQUEST, "text": "half typed", "draftRevision": "r1"},
        });
        assert_eq!(without_time(saved), expected);
        let (_, reloaded) = send(
            &router(state),
            request("GET", Some("owner"), SESSION, Value::Null),
        )
        .await;
        assert_eq!(without_time(reloaded), expected);
    }

    #[tokio::test]
    async fn last_writer_wins_without_an_expected_revision() {
        let app = router(state());
        send(
            &app,
            request("PUT", Some("owner"), SESSION, json!({"text": "phone"})),
        )
        .await;
        let (status, body) = send(
            &app,
            request("PUT", Some("owner"), SESSION, json!({"text": "laptop"})),
        )
        .await;
        assert_eq!(
            (status, body["revision"].clone(), body["text"].clone()),
            (StatusCode::OK, json!(2), json!("laptop"))
        );
    }

    #[tokio::test]
    async fn a_conditional_write_against_an_old_revision_is_refused_with_the_current_draft() {
        let app = router(state());
        send(
            &app,
            request("PUT", Some("owner"), SESSION, json!({"text": "first"})),
        )
        .await;
        send(
            &app,
            request("PUT", Some("owner"), SESSION, json!({"text": "newer"})),
        )
        .await;
        let (status, body) = send(
            &app,
            request(
                "PUT",
                Some("owner"),
                SESSION,
                json!({"text": "", "expectedRevision": 1}),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(
            (
                body["current"]["revision"].clone(),
                body["current"]["text"].clone()
            ),
            (json!(2), json!("newer"))
        );
        let (_, current) = send(&app, request("GET", Some("owner"), SESSION, Value::Null)).await;
        assert_eq!(current["text"], json!("newer"));
    }

    #[tokio::test]
    async fn clearing_keeps_the_revision_increasing() {
        let app = router(state());
        send(
            &app,
            request("PUT", Some("owner"), SESSION, json!({"text": "sent soon"})),
        )
        .await;
        let (status, cleared) = send(
            &app,
            request(
                "PUT",
                Some("owner"),
                SESSION,
                json!({"text": "", "expectedRevision": 1}),
            ),
        )
        .await;
        assert_eq!(
            (status, cleared["revision"].clone(), cleared["text"].clone()),
            (StatusCode::OK, json!(2), json!(""))
        );
        let (_, next) = send(
            &app,
            request("PUT", Some("owner"), SESSION, json!({"text": "again"})),
        )
        .await;
        assert_eq!(next["revision"], json!(3));
    }

    #[tokio::test]
    async fn drafts_are_private_to_each_user() {
        let app = router(state());
        send(
            &app,
            request("PUT", Some("owner"), SESSION, json!({"text": "secret"})),
        )
        .await;
        let (_, other) = send(&app, request("GET", Some("other"), SESSION, Value::Null)).await;
        assert_eq!(
            (other["revision"].clone(), other["text"].clone()),
            (json!(0), json!(""))
        );
    }

    #[tokio::test]
    async fn a_draft_at_the_local_size_limit_is_accepted() {
        let app = router(state());
        let text = "x".repeat(MAX_TEXT_BYTES);
        let (status, body) = send(
            &app,
            request("PUT", Some("owner"), SESSION, json!({"text": text})),
        )
        .await;
        assert_eq!(
            (status, body["revision"].clone()),
            (StatusCode::OK, json!(1))
        );
    }

    #[tokio::test]
    async fn invalid_drafts_are_refused_and_change_nothing() {
        let app = router(state());
        let bodies = [
            json!({"text": "x".repeat(MAX_TEXT_BYTES + 1)}),
            json!({"text": "x", "pending": {"requestId": "not-a-uuid", "text": "x"}}),
            json!({"text": "x", "attachments": [{"name": "a", "path": ""}]}),
            json!({"text": "x", "unexpected": true}),
        ];
        for body in bodies {
            let (status, _) = send(&app, request("PUT", Some("owner"), SESSION, body)).await;
            assert!(
                status == StatusCode::BAD_REQUEST || status == StatusCode::UNPROCESSABLE_ENTITY,
                "{status}"
            );
        }
        let (status, _) = send(
            &app,
            request("PUT", Some("owner"), "bad%20id", json!({"text": "x"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (_, current) = send(&app, request("GET", Some("owner"), SESSION, Value::Null)).await;
        assert_eq!(current["revision"], json!(0));
    }
}
