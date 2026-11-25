//! Per-project Orchestra ideas pad: rough thoughts and AI-generated potential tasks,
//! persisted per authenticated owner and canonical project directory so desktop and phone stay in sync.
use crate::{auth::AuthenticatedUser, state::AppState, ApiError};
use axum::{
    extract::{Query, State},
    http::header,
    routing::get,
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MAX_THOUGHTS: usize = 200;
const MAX_TASKS: usize = 100;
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
        return Err(ApiError::bad_request(
            "Up to 200 thoughts are supported per project",
        ));
    }
    if ideas.tasks.len() > MAX_TASKS {
        return Err(ApiError::bad_request(
            "Up to 100 potential tasks are supported per project",
        ));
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

async fn load(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<PathQuery>,
) -> Result<
    (
        [(header::HeaderName, &'static str); 1],
        Json<WorkspaceIdeas>,
    ),
    ApiError,
> {
    let path = ideas_path(&state, &user.user_id, &query.path)?;
    let ideas = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(ideas)))
}

async fn save(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<PathQuery>,
    Json(ideas): Json<WorkspaceIdeas>,
) -> Result<
    (
        [(header::HeaderName, &'static str); 1],
        Json<WorkspaceIdeas>,
    ),
    ApiError,
> {
    validate(&ideas)?;
    let path = ideas_path(&state, &user.user_id, &query.path)?;
    let parent = path
        .parent()
        .ok_or_else(|| ApiError::internal("Invalid ideas path"))?;
    std::fs::create_dir_all(parent).map_err(|_| ApiError::internal("Unable to save ideas"))?;
    let file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| ApiError::internal("Unable to save ideas"))?;
    serde_json::to_writer(file.as_file(), &ideas)
        .map_err(|_| ApiError::internal("Unable to save ideas"))?;
    file.persist(&path)
        .map_err(|_| ApiError::internal("Unable to save ideas"))?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(ideas)))
}

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/workspace/ideas", get(load).put(save))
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
        let user = |id: &str| {
            Extension(AuthenticatedUser {
                user_id: id.into(),
                username: id.into(),
            })
        };

        let saved = WorkspaceIdeas {
            thoughts: vec![sample_thought("t1", "Raise code block contrast")],
            tasks: vec![sample_task("k1", "Raise code block contrast in dark mode")],
        };

        let (_, Json(written)) = save(
            State(state.clone()),
            user("owner"),
            Query(PathQuery { path: path.clone() }),
            Json(saved.clone()),
        )
        .await
        .unwrap();
        let (_, Json(mine)) = load(
            State(state.clone()),
            user("owner"),
            Query(PathQuery { path: path.clone() }),
        )
        .await
        .unwrap();
        let (_, Json(theirs)) = load(State(state), user("other"), Query(PathQuery { path }))
            .await
            .unwrap();

        assert_eq!(written, saved);
        assert_eq!(mine, saved);
        assert_eq!(theirs, WorkspaceIdeas::default());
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
    }
}
