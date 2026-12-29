//! Project map reads recorded plans only. The requested path is a filter, never a directory to scan.
use super::{
    reply, run, ApiError, AppState, AuthenticatedUser, Extension, MergeState, Query, Reply, Run,
    RunStatus, State, TaskState,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
pub(super) struct ProjectQuery {
    path: String,
}

fn summary(run: &Run) -> Value {
    let tasks = run
        .tasks
        .iter()
        .map(|task| {
            let state = match (task.state, task.merge) {
                (TaskState::Done, MergeState::NotMerged) => json!("notMerged"),
                (TaskState::Done, MergeState::Pending) if run.repository.is_some() => {
                    json!("merging")
                }
                _ => json!(task.state),
            };
            let previous_workers: Vec<_> = task
                .previous
                .iter()
                .map(|previous| &previous.worker_id)
                .collect();
            json!({
                "title": task.task.title, "state": state, "workerId": task.worker_id,
                "role": task.member.role, "model": task.member.model,
                "attempt": task.attempt, "previousWorkers": previous_workers
            })
        })
        .collect::<Vec<_>>();
    let title = run
        .request
        .trim()
        .lines()
        .next()
        .unwrap_or("Team plan")
        .chars()
        .take(120)
        .collect::<String>();
    json!({
        "id": run.id, "leadId": run.lead_id, "title": title, "updatedAt": run.updated_at,
        "status": run.status, "tasks": tasks
    })
}

pub(super) async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<ProjectQuery>,
) -> Result<Reply, ApiError> {
    if query.path.is_empty() || query.path.len() > 4096 || query.path.chars().any(char::is_control)
    {
        return Err(ApiError::bad_request("Invalid project folder"));
    }
    let data = state.config().data_dir.clone();
    let result = tokio::task::spawn_blocking(move || {
        let mut runs = run::load_owner(&data, &user.user_id);
        runs.retain(|run| run.lead_cwd == query.path);
        runs.sort_by_key(|run| {
            std::cmp::Reverse((run.status == RunStatus::Running, run.updated_at))
        });
        let plans = runs.iter().take(20).map(summary).collect::<Vec<_>>();
        json!({ "runs": plans, "total": runs.len() })
    })
    .await
    .map_err(|_| ApiError::internal("Could not load team plans"))?;
    Ok(reply(result))
}

#[cfg(test)]
mod tests {
    use super::super::{routes, run, Run};
    use crate::{
        auth::{issue_access_token, require_auth},
        state::AppState,
    };
    use axum::{
        body::Body,
        http::{Request, StatusCode},
        middleware,
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    #[tokio::test]
    async fn project_map_returns_only_compact_owned_plans_in_the_selected_folder() {
        let data = tempfile::tempdir().unwrap();
        let state = AppState::new(terminal_v4_core::AppConfig {
            data_dir: data.path().into(),
            jwt_secret: "map-test".into(),
            ..Default::default()
        })
        .unwrap();
        let router = routes()
            .route_layer(middleware::from_fn_with_state(state.clone(), require_auth))
            .with_state(state);
        for (id, owner, folder, updated) in [
            ("first", "owner", "/repo", 100),
            ("second", "owner", "/repo", 200),
            ("private", "another", "/repo", 300),
            ("nested", "owner", "/repo/nested", 400),
        ] {
            let mut plan: Run =
                serde_json::from_str(include_str!("fixtures/old_run.json")).unwrap();
            plan.id = id.into();
            plan.owner = owner.into();
            plan.lead_id = format!("ss-{id}");
            plan.lead_cwd = folder.into();
            plan.updated_at = updated;
            if id == "second" {
                plan.tasks[0].merge = super::super::MergeState::NotMerged;
            }
            run::save(data.path(), &plan).unwrap();
        }
        let get = |path: &str, signed: bool| {
            let mut request =
                Request::builder().uri(format!("/api/orchestra/project-map?path={path}"));
            if signed {
                request = request.header(
                    "authorization",
                    format!(
                        "Bearer {}",
                        issue_access_token("map-test", "owner", "owner")
                    ),
                );
            }
            router.clone().oneshot(request.body(Body::empty()).unwrap())
        };
        assert_eq!(
            get("/repo", false).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            get("", true).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        let response = get("%2Frepo", true).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        let bytes = axum::body::to_bytes(response.into_body(), 16384)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        let expected = |id: &str, updated: i64| {
            json!({
                "id": id, "leadId": format!("ss-{id}"), "title": "Add filters and editing",
                "status": "running", "updatedAt": updated,
                "tasks": [
                    {"title": "Add filters", "role":"builder", "model":"gpt-6-astra", "attempt":1, "previousWorkers":[], "state": if id == "second" { "notMerged" } else { "done" }, "workerId": "ss-w1"},
                    {"title": "Add editing", "role":"builder", "model":"sonnet", "attempt":1, "previousWorkers":[], "state": "working", "workerId": "ss-w2"},
                    {"title": "Check it all", "role":"builder", "model":"sonnet", "attempt":0, "previousWorkers":[], "state": "waiting", "workerId": null}
                ]
            })
        };
        assert_eq!(
            body,
            json!({"runs": [expected("second", 200), expected("first", 100)], "total": 2})
        );
    }
}
