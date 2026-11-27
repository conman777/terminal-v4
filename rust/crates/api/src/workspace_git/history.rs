//! Review sources beyond the working tree: everything not yet committed, one commit, and the
//! repository's default base branch, plus the recent commits a diff picker can choose from.
use super::{git_text, repository, resolve_ref, validate_ref, ApiError};
use serde_json::{json, Value};
use std::path::Path;

const COMMIT_LIST_LIMIT: usize = 100;

async fn empty_tree(repo: &Path) -> Result<String, ApiError> {
    git_text(repo, &["hash-object", "-t", "tree", "--stdin"], None).await
}

/// What uncommitted changes are compared against: HEAD, or nothing before the first commit.
pub(super) async fn uncommitted_base(repo: &Path) -> Result<String, ApiError> {
    match resolve_ref(repo, "HEAD").await {
        Ok(head) => Ok(head),
        Err(_) => empty_tree(repo).await,
    }
}

/// The first parent and the commit itself, so a commit's diff is what it introduced.
pub(super) async fn commit_range(repo: &Path, commit: &str) -> Result<(String, String), ApiError> {
    let commit = resolve_ref(repo, commit).await?;
    let parent = match resolve_ref(repo, &format!("{commit}^1")).await {
        Ok(parent) => parent,
        Err(_) => empty_tree(repo).await?,
    };
    Ok((parent, commit))
}

/// The branch pull requests usually target: origin's HEAD, else a conventional main branch.
pub(super) async fn default_base(repo: &Path) -> Option<String> {
    if let Ok(reference) = git_text(
        repo,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
        None,
    )
    .await
    {
        if validate_ref(&reference).is_ok() && resolve_ref(repo, &reference).await.is_ok() {
            return Some(reference);
        }
    }
    for candidate in ["origin/main", "origin/master", "main", "master"] {
        if resolve_ref(repo, candidate).await.is_ok() {
            return Some(candidate.to_string());
        }
    }
    None
}

pub(super) async fn recent_commits(path: &str, limit: usize) -> Result<Value, ApiError> {
    let repo = repository(path).await?;
    let branch = git_text(&repo, &["branch", "--show-current"], None).await?;
    let base = default_base(&repo).await;
    if resolve_ref(&repo, "HEAD").await.is_err() {
        return Ok(json!({"branch": branch, "defaultBase": base, "commits": []}));
    }
    let count = format!("-n{}", limit.clamp(1, COMMIT_LIST_LIMIT));
    let log = git_text(
        &repo,
        &[
            "log",
            &count,
            "--no-color",
            "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1e",
            "HEAD",
            "--",
        ],
        None,
    )
    .await?;
    let commits: Vec<Value> = log
        .split('\u{1e}')
        .filter_map(|entry| {
            let fields: Vec<&str> = entry.trim_matches(['\n', '\r']).split('\u{1f}').collect();
            (fields.len() == 5).then(|| {
                json!({"sha": fields[0], "shortSha": fields[1], "subject": fields[2],
                    "author": fields[3], "date": fields[4]})
            })
        })
        .collect();
    Ok(json!({"branch": branch, "defaultBase": base, "commits": commits}))
}

#[cfg(test)]
mod tests {
    use super::super::integration_tests::{git, repository as test_repository};
    use super::super::{review_diff, review_status};
    use super::*;

    fn paths(status: &Value) -> Vec<(String, String)> {
        status["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| {
                (
                    file["path"].as_str().unwrap().to_string(),
                    file["status"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    #[tokio::test]
    async fn uncommitted_review_combines_staged_unstaged_and_new_files_against_head() {
        let repo = test_repository();
        let path = repo.path().to_str().unwrap();
        std::fs::write(repo.path().join("note.txt"), "staged\n").unwrap();
        git(repo.path(), &["add", "note.txt"]);
        std::fs::write(repo.path().join("note.txt"), "final\n").unwrap();
        std::fs::write(repo.path().join("new.txt"), "fresh\n").unwrap();
        let status = review_status(path, "uncommitted", "HEAD").await.unwrap();
        let patch = review_diff(path, "uncommitted", "HEAD", "note.txt")
            .await
            .unwrap();
        let untracked = review_diff(path, "uncommitted", "HEAD", "new.txt")
            .await
            .unwrap();
        assert_eq!(
            (
                paths(&status),
                patch["patch"]
                    .as_str()
                    .unwrap()
                    .contains("-initial\n+final"),
                untracked["patch"].as_str().unwrap().contains("+fresh"),
            ),
            (
                vec![
                    ("new.txt".to_string(), "?".to_string()),
                    ("note.txt".to_string(), "M".to_string())
                ],
                true,
                true
            )
        );
    }

    #[tokio::test]
    async fn uncommitted_review_works_before_the_first_commit() {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-b", "main"]);
        std::fs::write(dir.path().join("first.txt"), "one\n").unwrap();
        git(dir.path(), &["add", "first.txt"]);
        let status = review_status(dir.path().to_str().unwrap(), "uncommitted", "HEAD")
            .await
            .unwrap();
        assert_eq!(
            paths(&status),
            vec![("first.txt".to_string(), "A".to_string())]
        );
    }

    #[tokio::test]
    async fn commit_review_shows_what_a_commit_introduced_including_the_root_commit() {
        let repo = test_repository();
        let path = repo.path().to_str().unwrap();
        std::fs::write(repo.path().join("note.txt"), "second\n").unwrap();
        std::fs::write(repo.path().join("added.txt"), "added\n").unwrap();
        git(repo.path(), &["add", "-A"]);
        git(repo.path(), &["commit", "-m", "second"]);
        let root = git(repo.path(), &["rev-parse", "HEAD~1"]);
        std::fs::write(repo.path().join("note.txt"), "uncommitted\n").unwrap();
        let head = review_status(path, "commit", "HEAD").await.unwrap();
        let first = review_status(path, "commit", &root).await.unwrap();
        let patch = review_diff(path, "commit", "HEAD", "note.txt")
            .await
            .unwrap();
        assert_eq!(
            (
                paths(&head),
                paths(&first),
                patch["patch"]
                    .as_str()
                    .unwrap()
                    .contains("-initial\n+second"),
                review_status(path, "commit", "--output=x").await.is_err(),
            ),
            (
                vec![
                    ("added.txt".to_string(), "A".to_string()),
                    ("note.txt".to_string(), "M".to_string())
                ],
                vec![("note.txt".to_string(), "A".to_string())],
                true,
                true
            )
        );
    }

    #[tokio::test]
    async fn recent_commits_list_newest_first_with_the_default_base() {
        let repo = test_repository();
        std::fs::write(repo.path().join("note.txt"), "second\n").unwrap();
        git(repo.path(), &["commit", "-am", "feat: second change"]);
        let listed = recent_commits(repo.path().to_str().unwrap(), 10)
            .await
            .unwrap();
        let subjects: Vec<&str> = listed["commits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|commit| commit["subject"].as_str().unwrap())
            .collect();
        assert_eq!(
            (
                subjects,
                listed["defaultBase"].as_str(),
                listed["branch"].as_str(),
                listed["commits"][0]["sha"].as_str().map(str::len),
            ),
            (
                vec!["feat: second change", "initial"],
                Some("main"),
                Some("main"),
                Some(40)
            )
        );
    }

    #[tokio::test]
    async fn default_base_prefers_the_remote_head() {
        let repo = test_repository();
        let remote = tempfile::tempdir().unwrap();
        git(remote.path(), &["init", "--bare", "-b", "trunk"]);
        git(
            repo.path(),
            &["remote", "add", "origin", remote.path().to_str().unwrap()],
        );
        git(repo.path(), &["push", "origin", "main:trunk"]);
        git(repo.path(), &["fetch", "origin"]);
        git(
            repo.path(),
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/trunk",
            ],
        );
        assert_eq!(
            default_base(repo.path()).await.as_deref(),
            Some("origin/trunk")
        );
    }

    #[tokio::test]
    async fn commit_routes_list_commits_and_review_one_by_its_sha() {
        use axum::{body::Body, http::Request};
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let data = tempfile::tempdir().unwrap();
        let repo = test_repository();
        super::super::permit_roots_for_test(&[repo.path()]);
        std::fs::write(repo.path().join("note.txt"), "second\n").unwrap();
        git(repo.path(), &["commit", "-am", "second"]);
        let config = terminal_v4_core::AppConfig {
            data_dir: data.path().to_path_buf(),
            jwt_secret: "history-secret".into(),
            ..Default::default()
        };
        let state = crate::state::AppState::new_with_external_auth(config, None).unwrap();
        let app = super::super::routes()
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::require_auth,
            ))
            .with_state(state);
        let token = crate::auth::issue_access_token("history-secret", "owner", "owner");
        let path: String =
            url::form_urlencoded::byte_serialize(repo.path().to_str().unwrap().as_bytes())
                .collect();
        let get = |uri: String| {
            let app = app.clone();
            let token = token.clone();
            async move {
                let response = app
                    .oneshot(
                        Request::builder()
                            .uri(uri)
                            .header("Authorization", format!("Bearer {token}"))
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                let status = response.status().as_u16();
                let body: Value = serde_json::from_slice(
                    &response.into_body().collect().await.unwrap().to_bytes(),
                )
                .unwrap();
                (status, body)
            }
        };
        let (listed_status, listed) =
            get(format!("/api/workspace/git/commits?path={path}&limit=1")).await;
        let sha = listed["commits"][0]["sha"].as_str().unwrap().to_string();
        let (_, status) = get(format!(
            "/api/workspace/git/status?path={path}&mode=commit&commit={sha}"
        ))
        .await;
        let (_, diff) = get(format!(
            "/api/workspace/git/diff?path={path}&mode=commit&commit={sha}&file=note.txt"
        ))
        .await;
        let (missing, _) = get(format!("/api/workspace/git/status?path={path}&mode=commit")).await;
        assert_eq!(
            (
                listed_status,
                listed["commits"].as_array().unwrap().len(),
                paths(&status),
                diff["patch"].as_str().unwrap().contains("+second"),
                missing,
            ),
            (
                200,
                1,
                vec![("note.txt".to_string(), "M".to_string())],
                true,
                400
            )
        );
    }
}
