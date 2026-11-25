//! Per-project Orchestra ideas pad: rough thoughts and AI-generated potential tasks,
//! persisted per authenticated owner and canonical project directory so desktop and phone stay in sync.
use crate::{auth::AuthenticatedUser, state::AppState, ApiError};
use axum::{
    extract::{DefaultBodyLimit, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Write as _;
use std::path::Path;

pub(crate) const MAX_THOUGHTS: usize = 500;
pub(crate) const MAX_TASKS: usize = 300;
/// Worst case for the caps above with multibyte text; the default JSON limit is 2 MiB.
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Revision reported when no file exists yet (or it was moved aside as unreadable).
pub(crate) const MISSING_REVISION: &str = "none";
/// Serialises read-compare-write so two saves cannot both pass the revision check.
static WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
const MAX_ID_CHARS: usize = 64;
const MAX_TIME_CHARS: usize = 64;
const MAX_THOUGHT_CHARS: usize = 4000;
const MAX_TITLE_CHARS: usize = 200;
const MAX_BRIEF_CHARS: usize = 2000;
const MAX_QUESTION_CHARS: usize = 300;
const MAX_OPTION_CHARS: usize = 120;
const MAX_ASK_OPTIONS: usize = 6;
const MAX_FROM_LINKS: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IdeaThought {
    pub id: String,
    pub text: String,
    pub created_at: String,
    #[serde(default)]
    pub used: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IdeaAsk {
    pub question: String,
    pub options: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IdeaTask {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub brief: String,
    pub size: String,
    #[serde(default)]
    pub from: Vec<String>,
    #[serde(default)]
    pub selected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<IdeaAsk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkspaceIdeas {
    pub thoughts: Vec<IdeaThought>,
    pub tasks: Vec<IdeaTask>,
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

fn ideas_path(state: &AppState, user_id: &str, path: &str) -> Result<std::path::PathBuf, ApiError> {
    let profile = crate::workspace::profile_path(&state.config().data_dir, user_id, path)?;
    let file = profile
        .file_name()
        .ok_or_else(|| ApiError::internal("Invalid project key"))?
        .to_owned();
    Ok(state
        .config()
        .data_dir
        .join("workspace-ideas")
        .join(
            profile
                .parent()
                .and_then(|owner| owner.file_name())
                .ok_or_else(|| ApiError::internal("Invalid project owner"))?,
        )
        .join(file))
}

fn valid_short_text(value: &str, max_chars: usize) -> bool {
    !value.trim().is_empty()
        && value.chars().count() <= max_chars
        && !value.chars().any(char::is_control)
}

fn valid_multiline_text(value: &str, max_chars: usize, required: bool) -> bool {
    (!required || !value.trim().is_empty())
        && value.chars().count() <= max_chars
        && !value.contains('\0')
}

pub(crate) fn validate(ideas: &WorkspaceIdeas) -> Result<(), ApiError> {
    if ideas.thoughts.len() > MAX_THOUGHTS {
        return Err(ApiError::bad_request(format!(
            "Up to {MAX_THOUGHTS} thoughts are supported per project"
        )));
    }
    if ideas.tasks.len() > MAX_TASKS {
        return Err(ApiError::bad_request(format!(
            "Up to {MAX_TASKS} potential tasks are supported per project"
        )));
    }

    let mut thought_ids = HashSet::with_capacity(ideas.thoughts.len());
    for thought in &ideas.thoughts {
        if !valid_short_text(&thought.id, MAX_ID_CHARS)
            || !thought_ids.insert(thought.id.as_str())
            || !valid_multiline_text(&thought.text, MAX_THOUGHT_CHARS, true)
            || !valid_short_text(&thought.created_at, MAX_TIME_CHARS)
        {
            return Err(ApiError::bad_request(
                "Each thought needs a unique id, timestamp, and non-empty text (up to 4000 characters)",
            ));
        }
    }

    let mut task_ids = HashSet::with_capacity(ideas.tasks.len());
    for task in &ideas.tasks {
        let valid_size = matches!(task.size.as_str(), "s" | "m" | "l");
        let valid_from = task.from.len() <= MAX_FROM_LINKS
            && task
                .from
                .iter()
                .all(|id| valid_short_text(id, MAX_ID_CHARS));
        let valid_ask = match &task.ask {
            None => true,
            Some(ask) => {
                valid_short_text(&ask.question, MAX_QUESTION_CHARS)
                    && !ask.options.is_empty()
                    && ask.options.len() <= MAX_ASK_OPTIONS
                    && ask
                        .options
                        .iter()
                        .all(|option| valid_short_text(option, MAX_OPTION_CHARS))
            }
        };
        let valid_answer = match &task.answer {
            None => true,
            Some(answer) => valid_short_text(answer, MAX_TITLE_CHARS),
        };
        if !valid_short_text(&task.id, MAX_ID_CHARS)
            || !task_ids.insert(task.id.as_str())
            || !valid_short_text(&task.title, MAX_TITLE_CHARS)
            || !valid_multiline_text(&task.brief, MAX_BRIEF_CHARS, false)
            || !valid_size
            || !valid_from
            || !valid_ask
            || !valid_answer
        {
            return Err(ApiError::bad_request(
                "Each task needs a unique id, title, size (s, m, or l), and valid optional question",
            ));
        }
    }

    Ok(())
}

/// Content hash of the stored bytes, so the file keeps its existing shape and older
/// builds can still read it.
fn revision_of(bytes: &[u8]) -> String {
    hex::encode(&Sha256::digest(bytes)[..16])
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IdeasDocument {
    pub revision: String,
    #[serde(flatten)]
    pub ideas: WorkspaceIdeas,
}

impl IdeasDocument {
    fn missing() -> Self {
        Self {
            revision: MISSING_REVISION.into(),
            ideas: WorkspaceIdeas::default(),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ReadOutcome {
    Document(IdeasDocument),
    /// The file could not be parsed and was renamed to this file name.
    Quarantined(String),
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SaveOutcome {
    Saved(IdeasDocument),
    Conflict {
        current: IdeasDocument,
        notice: Option<String>,
    },
}

fn quarantine(path: &Path) -> Result<String, ApiError> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| ApiError::internal("Invalid ideas path"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default();
    for attempt in 0..100u32 {
        let kept = if attempt == 0 {
            format!("{name}.corrupt-{stamp}")
        } else {
            format!("{name}.corrupt-{stamp}-{attempt}")
        };
        let target = path.with_file_name(&kept);
        if target.exists() {
            continue;
        }
        std::fs::rename(path, &target).map_err(|_| {
            ApiError::internal("Saved ideas are unreadable and could not be moved aside")
        })?;
        return Ok(kept);
    }
    Err(ApiError::internal(
        "Saved ideas are unreadable and could not be moved aside",
    ))
}

fn unreadable_notice(kept: &str) -> String {
    format!(
        "Saved ideas for this project could not be read. The file was kept as {kept} in the workspace-ideas data folder and the pad started fresh."
    )
}

/// Reads the stored document. An unparseable file is moved aside, never overwritten.
pub(crate) fn read_document(path: &Path) -> Result<ReadOutcome, ApiError> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ReadOutcome::Document(IdeasDocument::missing()))
        }
        Err(_) => return Err(ApiError::internal("Could not read saved ideas")),
    };
    match serde_json::from_slice::<WorkspaceIdeas>(&bytes) {
        Ok(ideas) => Ok(ReadOutcome::Document(IdeasDocument {
            revision: revision_of(&bytes),
            ideas,
        })),
        Err(_) => quarantine(path).map(ReadOutcome::Quarantined),
    }
}

fn write_atomically(path: &Path, bytes: &[u8]) -> Result<(), ApiError> {
    let failed = |_| ApiError::internal("Unable to save ideas");
    let parent = path
        .parent()
        .ok_or_else(|| ApiError::internal("Invalid ideas path"))?;
    std::fs::create_dir_all(parent).map_err(failed)?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(failed)?;
    file.write_all(bytes).map_err(failed)?;
    file.as_file().sync_all().map_err(failed)?;
    file.persist(path)
        .map_err(|_| ApiError::internal("Unable to save ideas"))?;
    std::fs::File::open(parent)
        .and_then(|dir| dir.sync_all())
        .map_err(failed)?;
    Ok(())
}

/// Compare-and-swap save: writes only when `base_revision` matches what is stored.
pub(crate) fn save_document(
    path: &Path,
    base_revision: &str,
    ideas: WorkspaceIdeas,
) -> Result<SaveOutcome, ApiError> {
    let _guard = WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let current = match read_document(path)? {
        ReadOutcome::Document(current) => current,
        ReadOutcome::Quarantined(kept) => {
            return Ok(SaveOutcome::Conflict {
                current: IdeasDocument::missing(),
                notice: Some(unreadable_notice(&kept)),
            })
        }
    };
    if current.revision != base_revision {
        return Ok(SaveOutcome::Conflict {
            current,
            notice: None,
        });
    }
    let bytes =
        serde_json::to_vec(&ideas).map_err(|_| ApiError::internal("Unable to save ideas"))?;
    write_atomically(path, &bytes)?;
    Ok(SaveOutcome::Saved(IdeasDocument {
        revision: revision_of(&bytes),
        ideas,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveInput {
    base_revision: String,
    #[serde(default)]
    thoughts: Vec<IdeaThought>,
    #[serde(default)]
    tasks: Vec<IdeaTask>,
}

const NO_STORE: [(header::HeaderName, &str); 1] = [(header::CACHE_CONTROL, "private, no-store")];

async fn load(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<PathQuery>,
) -> Result<Response, ApiError> {
    let path = ideas_path(&state, &user.user_id, &query.path)?;
    let outcome = {
        let _guard = WRITE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        read_document(&path)?
    };
    Ok(match outcome {
        ReadOutcome::Document(document) => (NO_STORE, Json(document)).into_response(),
        ReadOutcome::Quarantined(kept) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            NO_STORE,
            Json(json!({
                "error": unreadable_notice(&kept),
                "code": "ideas_unreadable",
                "keptAs": kept,
            })),
        )
            .into_response(),
    })
}

async fn save(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<PathQuery>,
    Json(input): Json<SaveInput>,
) -> Result<Response, ApiError> {
    let ideas = WorkspaceIdeas {
        thoughts: input.thoughts,
        tasks: input.tasks,
    };
    validate(&ideas)?;
    let path = ideas_path(&state, &user.user_id, &query.path)?;
    Ok(match save_document(&path, &input.base_revision, ideas)? {
        SaveOutcome::Saved(document) => (NO_STORE, Json(document)).into_response(),
        SaveOutcome::Conflict { current, notice } => (
            StatusCode::CONFLICT,
            NO_STORE,
            Json(json!({
                "error": "Ideas changed on another device",
                "code": "ideas_conflict",
                "current": current,
                "notice": notice,
            })),
        )
            .into_response(),
    })
}

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/workspace/ideas",
        get(load)
            .put(save)
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt as _;

    fn sample_thought(id: &str, text: &str) -> IdeaThought {
        IdeaThought {
            id: id.into(),
            text: text.into(),
            created_at: "2026-11-23T12:00:00Z".into(),
            used: false,
        }
    }

    fn sample_task(id: &str, title: &str) -> IdeaTask {
        IdeaTask {
            id: id.into(),
            title: title.into(),
            brief: "Keep the send button visible above the phone keyboard.".into(),
            size: "s".into(),
            from: vec!["t1".into()],
            selected: true,
            ask: None,
            answer: None,
        }
    }

    #[test]
    fn validates_thoughts_and_tasks_strictly() {
        let valid = WorkspaceIdeas {
            thoughts: vec![sample_thought("t1", "Keep composer above phone keyboard")],
            tasks: vec![IdeaTask {
                ask: Some(IdeaAsk {
                    question: "Where should the summary go?".into(),
                    options: vec!["Morning message".into(), "Skip it".into()],
                }),
                ..sample_task("k1", "Pin mobile composer")
            }],
        };
        let empty_thought = WorkspaceIdeas {
            thoughts: vec![sample_thought("t1", "   ")],
            tasks: vec![],
        };
        let duplicate_thought = WorkspaceIdeas {
            thoughts: vec![sample_thought("t1", "one"), sample_thought("t1", "two")],
            tasks: vec![],
        };
        let bad_size = WorkspaceIdeas {
            thoughts: vec![],
            tasks: vec![IdeaTask {
                size: "xl".into(),
                ..sample_task("k1", "Bad size")
            }],
        };
        let empty_ask_options = WorkspaceIdeas {
            thoughts: vec![],
            tasks: vec![IdeaTask {
                ask: Some(IdeaAsk {
                    question: "Pick one?".into(),
                    options: vec![],
                }),
                ..sample_task("k1", "Missing options")
            }],
        };

        assert_eq!(
            [
                validate(&valid).is_ok(),
                validate(&empty_thought).is_ok(),
                validate(&duplicate_thought).is_ok(),
                validate(&bad_size).is_ok(),
                validate(&empty_ask_options).is_ok(),
            ],
            [true, false, false, false, false]
        );
    }

    fn ideas(thoughts: Vec<IdeaThought>, tasks: Vec<IdeaTask>) -> WorkspaceIdeas {
        WorkspaceIdeas { thoughts, tasks }
    }

    fn saved(outcome: SaveOutcome) -> IdeasDocument {
        match outcome {
            SaveOutcome::Saved(document) => document,
            other => panic!("expected a saved document, got {other:?}"),
        }
    }

    fn corrupt_copies(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut found: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".corrupt-"))
            .map(|entry| {
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    std::fs::read(entry.path()).unwrap(),
                )
            })
            .collect();
        found.sort();
        found
    }

    #[test]
    fn limits_allow_the_raised_caps_and_reject_one_more() {
        let thoughts = |count: usize| {
            (0..count)
                .map(|index| sample_thought(&format!("t{index}"), "idea"))
                .collect::<Vec<_>>()
        };
        let tasks = |count: usize| {
            (0..count)
                .map(|index| sample_task(&format!("k{index}"), "task"))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            [
                validate(&ideas(thoughts(MAX_THOUGHTS), tasks(MAX_TASKS))).is_ok(),
                validate(&ideas(thoughts(MAX_THOUGHTS + 1), vec![])).is_ok(),
                validate(&ideas(vec![], tasks(MAX_TASKS + 1))).is_ok(),
            ],
            [true, false, false]
        );
    }

    #[test]
    fn saves_only_when_the_base_revision_matches() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("project.json");
        let desktop = ideas(vec![sample_thought("t1", "From desktop")], vec![]);
        let phone = ideas(vec![sample_thought("t2", "From phone")], vec![]);

        let missing = read_document(&path).unwrap();
        let first = saved(save_document(&path, MISSING_REVISION, desktop.clone()).unwrap());
        let stale = save_document(&path, MISSING_REVISION, phone.clone()).unwrap();
        let second = saved(save_document(&path, &first.revision, phone.clone()).unwrap());

        assert_eq!(missing, ReadOutcome::Document(IdeasDocument::missing()));
        assert_eq!(first.ideas, desktop);
        assert_eq!(
            stale,
            SaveOutcome::Conflict {
                current: first.clone(),
                notice: None
            }
        );
        assert_ne!(second.revision, first.revision);
        assert_eq!(read_document(&path).unwrap(), ReadOutcome::Document(second));
    }

    #[test]
    fn unreadable_file_is_moved_aside_on_load_and_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("project.json");
        std::fs::write(&path, b"{not json").unwrap();

        let outcome = read_document(&path).unwrap();
        let kept = corrupt_copies(dir.path());

        let ReadOutcome::Quarantined(name) = outcome else {
            panic!("expected the unreadable file to be quarantined, got {outcome:?}");
        };
        assert_eq!(kept, vec![(name.clone(), b"{not json".to_vec())]);
        assert!(name.starts_with("project.json.corrupt-"));
        assert!(!path.exists());
        assert_eq!(
            read_document(&path).unwrap(),
            ReadOutcome::Document(IdeasDocument::missing())
        );
    }

    #[test]
    fn unreadable_file_found_while_saving_is_kept_and_reported_as_a_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("project.json");
        std::fs::write(&path, b"garbage").unwrap();

        let outcome = save_document(
            &path,
            "some-earlier-revision",
            ideas(vec![sample_thought("t1", "Keep me")], vec![]),
        )
        .unwrap();
        let kept = corrupt_copies(dir.path());

        let SaveOutcome::Conflict { current, notice } = outcome else {
            panic!("expected a conflict, got {outcome:?}");
        };
        assert_eq!(current, IdeasDocument::missing());
        assert!(notice.unwrap().contains(&kept[0].0));
        assert_eq!(
            kept.iter()
                .map(|(_, bytes)| bytes.clone())
                .collect::<Vec<_>>(),
            vec![b"garbage".to_vec()]
        );
        assert!(!path.exists());
    }

    #[test]
    fn unreadable_io_errors_do_not_quarantine() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("project.json");
        std::fs::create_dir(&path).unwrap();

        assert!(read_document(&path).is_err());
        assert!(path.is_dir());
        assert_eq!(corrupt_copies(dir.path()), vec![]);
    }

    #[tokio::test]
    async fn ideas_are_saved_per_project_and_owner() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let state = AppState::new(terminal_v4_core::AppConfig {
            data_dir: data.path().into(),
            ..Default::default()
        })
        .unwrap();
        let path = project.path().to_str().unwrap().to_owned();
        let owner = ideas_path(&state, "owner", &path).unwrap();
        let other = ideas_path(&state, "other", &path).unwrap();
        let mine = ideas(
            vec![sample_thought("t1", "Raise code block contrast")],
            vec![sample_task("k1", "Raise code block contrast in dark mode")],
        );

        let written = saved(save_document(&owner, MISSING_REVISION, mine.clone()).unwrap());

        assert_ne!(owner, other);
        assert_eq!(written.ideas, mine);
        assert_eq!(
            read_document(&owner).unwrap(),
            ReadOutcome::Document(written)
        );
        assert_eq!(
            read_document(&other).unwrap(),
            ReadOutcome::Document(IdeasDocument::missing())
        );
    }

    #[tokio::test]
    async fn ideas_route_requires_authentication_and_sets_no_store_header() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let state = AppState::new(terminal_v4_core::AppConfig {
            data_dir: data.path().into(),
            ..Default::default()
        })
        .unwrap();
        let router = app(state.clone());
        let encoded_path = project.path().to_str().unwrap().replace(' ', "%20");

        let unauth = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/workspace/ideas?path={encoded_path}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let token = crate::auth::issue_access_token(&state.config().jwt_secret, "user-1", "alice");
        let authed = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/workspace/ideas?path={encoded_path}"))
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(authed.status(), StatusCode::OK);
        assert_eq!(
            authed
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("private, no-store")
        );
        let body = axum::body::to_bytes(authed.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            json!({ "revision": MISSING_REVISION, "thoughts": [], "tasks": [] })
        );

        let put = |body: serde_json::Value| {
            Request::builder()
                .method("PUT")
                .uri(format!("/api/workspace/ideas?path={encoded_path}"))
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        let thought = json!({ "id": "t1", "text": "Hi", "createdAt": "2026-11-23T12:00:00Z" });
        let without_base = router
            .clone()
            .oneshot(put(json!({ "thoughts": [thought], "tasks": [] })))
            .await
            .unwrap();
        let first = router
            .clone()
            .oneshot(put(
                json!({ "baseRevision": MISSING_REVISION, "thoughts": [thought], "tasks": [] }),
            ))
            .await
            .unwrap();
        let first_status = first.status();
        let first_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(first.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        let stale = router
            .oneshot(put(
                json!({ "baseRevision": MISSING_REVISION, "thoughts": [], "tasks": [] }),
            ))
            .await
            .unwrap();
        let stale_status = stale.status();
        let stale_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(stale.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();

        assert!(without_base.status().is_client_error());
        assert_eq!(first_status, StatusCode::OK);
        assert_eq!(stale_status, StatusCode::CONFLICT);
        assert_eq!(
            stale_body,
            json!({
                "error": "Ideas changed on another device",
                "code": "ideas_conflict",
                "current": first_body,
                "notice": null,
            })
        );
    }
}
