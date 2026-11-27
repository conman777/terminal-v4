//! What the server keeps on disk: a size report for the Settings page, and the retention rules
//! that keep it from growing without bound. Sizes are measured only when asked for (and cached
//! for a minute); cleanup runs once after startup and then every six hours, never in between.
use crate::{auth::AuthenticatedUser, state::AppState, ApiError};
use axum::{
    routing::{get, post},
    Extension, Json, Router,
};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant, SystemTime},
};

mod retention;
mod usage;

use retention::Removed;
pub(crate) use usage::tree_size;
use usage::Category;

const CACHE_FOR: Duration = Duration::from_secs(60);
const FIRST_CLEANUP_AFTER: Duration = Duration::from_secs(120);
const CLEANUP_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// Every folder the server writes to, resolved in one place.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Roots {
    pub data: PathBuf,
    pub screenshots: PathBuf,
    pub recordings: PathBuf,
}

impl Roots {
    pub(crate) fn resolve(data: &Path) -> Self {
        // Tests never look at, or clean, the real home folder.
        #[cfg(test)]
        return Self {
            data: data.to_path_buf(),
            screenshots: data.join("test-screenshots"),
            recordings: data.join("test-recordings"),
        };
        #[cfg(not(test))]
        Self {
            data: data.to_path_buf(),
            screenshots: crate::screenshots::screenshots_root(),
            recordings: crate::screenshots::recordings_root(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    pub total_bytes: u64,
    pub categories: Vec<Category>,
    /// Milliseconds since the epoch when the sizes were measured.
    pub measured_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Cleaned {
    pub id: &'static str,
    pub label: &'static str,
    pub files: u64,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CleanupReport {
    pub freed_bytes: u64,
    pub removed_files: u64,
    pub items: Vec<Cleaned>,
}

static CACHE: LazyLock<Mutex<HashMap<PathBuf, (Instant, Report)>>> =
    LazyLock::new(Default::default);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

fn measure(roots: &Roots) -> Report {
    let categories = usage::measure(roots);
    Report {
        total_bytes: categories.iter().map(|category| category.bytes).sum(),
        categories,
        measured_at: now_ms(),
    }
}

/// The size report, reusing one measured in the last minute.
pub(crate) fn report(roots: &Roots) -> Report {
    let mut cache = CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((taken, report)) = cache.get(&roots.data) {
        if taken.elapsed() < CACHE_FOR {
            return report.clone();
        }
    }
    let fresh = measure(roots);
    cache.insert(roots.data.clone(), (Instant::now(), fresh.clone()));
    fresh
}

fn forget_report(roots: &Roots) {
    CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&roots.data);
}

fn cleaned(id: &'static str, label: &'static str, removed: Removed) -> Cleaned {
    Cleaned {
        id,
        label,
        files: removed.files,
        bytes: removed.bytes,
    }
}

/// Applies every retention rule once.
pub(crate) async fn clean_up(roots: &Roots) -> CleanupReport {
    let mut items = Vec::new();

    let tasks_dir = roots.data.join("workspace-tasks");
    let before = tree_size(&tasks_dir).0;
    match crate::workspace_tasks::prune_finished_history(roots.data.clone()).await {
        Ok(removed) => items.push(cleaned(
            "tasks",
            "Old finished task runs",
            Removed {
                files: removed as u64,
                bytes: before.saturating_sub(tree_size(&tasks_dir).0),
            },
        )),
        Err(error) => tracing::warn!(error = %error.message, "Task history cleanup skipped"),
    }

    let (worktrees, worktree_bytes) = crate::orchestra::remove_merged_leftovers(&roots.data).await;
    items.push(cleaned(
        "worktrees",
        "Merged team worktrees left behind",
        Removed {
            files: worktrees,
            bytes: worktree_bytes,
        },
    ));

    let files = roots.clone();
    let file_rules = tokio::task::spawn_blocking(move || {
        let now = SystemTime::now();
        vec![
            cleaned(
                "screenshots",
                "Old screenshots",
                retention::prune_screenshots(&files.screenshots, now),
            ),
            cleaned(
                "recordings",
                "Old recordings",
                retention::prune_recordings(&files.recordings, now),
            ),
            cleaned(
                "ideas",
                "Unreadable Ideas files set aside",
                retention::prune_quarantined(&files.data, now),
            ),
            cleaned(
                "staged",
                "Half-written files from a crash",
                retention::prune_staged_files(&files.data, now),
            ),
            cleaned(
                "transfers",
                "Abandoned file transfers",
                retention::prune_abandoned_transfers(&files.data, now),
            ),
            cleaned(
                "turn-changes",
                "Changes of deleted conversations",
                retention::prune_orphaned_turn_changes(&files.data, now),
            ),
        ]
    })
    .await
    .unwrap_or_default();
    items.extend(file_rules);

    forget_report(roots);
    items.retain(|item| item.files > 0);
    CleanupReport {
        freed_bytes: items.iter().map(|item| item.bytes).sum(),
        removed_files: items.iter().map(|item| item.files).sum(),
        items,
    }
}

/// Leftover browser profiles go at once, before this process opens a browser session. The other
/// rules run two minutes after startup and then every six hours.
pub(crate) fn start(state: &AppState) {
    let roots = Roots::resolve(&state.config().data_dir);
    tokio::spawn(async move {
        let data = roots.data.clone();
        let leftovers = tokio::task::spawn_blocking(move || {
            retention::prune_leftover_browser_profiles(&data, SystemTime::now())
        })
        .await
        .unwrap_or_default();
        if leftovers.files > 0 {
            tracing::info!(
                files = leftovers.files,
                bytes = leftovers.bytes,
                "Removed browser profiles left by an earlier run"
            );
        }
        tokio::time::sleep(FIRST_CLEANUP_AFTER).await;
        loop {
            log(&clean_up(&roots).await);
            tokio::time::sleep(CLEANUP_EVERY).await;
        }
    });
}

fn log(report: &CleanupReport) {
    if report.removed_files > 0 {
        tracing::info!(
            files = report.removed_files,
            bytes = report.freed_bytes,
            "Removed old files under the retention rules"
        );
    }
}

async fn storage_route(
    axum::extract::State(state): axum::extract::State<AppState>,
    Extension(_user): Extension<AuthenticatedUser>,
) -> Result<Json<Report>, ApiError> {
    let roots = Roots::resolve(&state.config().data_dir);
    tokio::task::spawn_blocking(move || report(&roots))
        .await
        .map(Json)
        .map_err(|_| ApiError::internal("Storage sizes could not be measured"))
}

async fn cleanup_route(
    axum::extract::State(state): axum::extract::State<AppState>,
    Extension(_user): Extension<AuthenticatedUser>,
) -> Json<CleanupReport> {
    Json(clean_up(&Roots::resolve(&state.config().data_dir)).await)
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/system/storage", get(storage_route))
        .route("/api/system/storage/cleanup", post(cleanup_route))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn state_at(path: &Path) -> AppState {
        AppState::new(terminal_v4_core::AppConfig {
            data_dir: path.into(),
            ..Default::default()
        })
        .unwrap()
    }

    async fn call(
        state: &AppState,
        method: &str,
        path: &str,
        signed_in: bool,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        let mut request = Request::builder().method(method).uri(path);
        if signed_in {
            let token = crate::auth::issue_access_token(
                &state.config().jwt_secret,
                "storage-fixture",
                "synthetic",
            );
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let response = crate::app(state.clone())
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    fn category(report: &serde_json::Value, id: &str) -> serde_json::Value {
        report["categories"]
            .as_array()
            .unwrap()
            .iter()
            .find(|category| category["id"] == id)
            .unwrap()
            .clone()
    }

    fn stale_screenshot(data: &Path, bytes: usize) -> PathBuf {
        let folder = data.join("test-screenshots/owners/a");
        std::fs::create_dir_all(&folder).unwrap();
        for index in 0..retention::SCREENSHOTS_KEPT {
            std::fs::write(folder.join(format!("fresh-{index:02}.png")), [0u8]).unwrap();
        }
        let path = folder.join("old.png");
        std::fs::write(&path, vec![b'x'; bytes]).unwrap();
        std::fs::File::open(&path)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(90 * 24 * 60 * 60))
            .unwrap();
        path
    }

    #[tokio::test]
    async fn both_routes_need_a_signed_in_account() {
        let data = tempfile::tempdir().unwrap();
        let state = state_at(data.path());

        let statuses = [
            call(&state, "GET", "/api/system/storage", false).await.0,
            call(&state, "POST", "/api/system/storage/cleanup", false)
                .await
                .0,
        ];

        assert_eq!(statuses, [axum::http::StatusCode::UNAUTHORIZED; 2]);
    }

    #[tokio::test]
    async fn the_report_lists_every_category_with_its_size() {
        let data = tempfile::tempdir().unwrap();
        let state = state_at(data.path());
        std::fs::create_dir_all(data.path().join("workspace-tasks")).unwrap();
        std::fs::write(data.path().join("workspace-tasks/a.json"), [0u8; 321]).unwrap();
        stale_screenshot(data.path(), 1000);

        let (status, report) = call(&state, "GET", "/api/system/storage", true).await;

        assert_eq!(
            (
                status,
                category(&report, "tasks"),
                category(&report, "screenshots")["bytes"].clone(),
                report["categories"].as_array().unwrap().len(),
                report["measuredAt"].as_u64().unwrap() > 0,
            ),
            (
                axum::http::StatusCode::OK,
                serde_json::json!({"id":"tasks","label":"Tasks and schedules","bytes":321,"files":1,"cleanable":true}),
                serde_json::json!(1000 + retention::SCREENSHOTS_KEPT),
                usage::KIND_COUNT,
                true,
            )
        );
    }

    #[tokio::test]
    async fn sizes_are_cached_for_a_minute_and_a_cleanup_refreshes_them() {
        let data = tempfile::tempdir().unwrap();
        let state = state_at(data.path());
        let old = stale_screenshot(data.path(), 1000);
        let (_, first) = call(&state, "GET", "/api/system/storage", true).await;
        std::fs::write(
            data.path().join("test-screenshots/owners/a/new.png"),
            [0u8; 5],
        )
        .unwrap();

        let (_, cached) = call(&state, "GET", "/api/system/storage", true).await;
        let (status, cleanup) = call(&state, "POST", "/api/system/storage/cleanup", true).await;
        let (_, after) = call(&state, "GET", "/api/system/storage", true).await;

        assert_eq!(
            (
                cached == first,
                status,
                cleanup["freedBytes"].clone(),
                cleanup["items"][0]["id"].clone(),
                old.exists(),
                category(&after, "screenshots")["bytes"].clone(),
            ),
            (
                true,
                axum::http::StatusCode::OK,
                serde_json::json!(1000),
                serde_json::json!("screenshots"),
                false,
                serde_json::json!(5 + retention::SCREENSHOTS_KEPT),
            )
        );
    }
}
