//! Commits only the files the user picked, leaving every other change (staged or not) in place.
use super::{current_branch, git_user, repository, validate_file, ApiError, MUTATIONS};

pub(super) const SELECTED_FILE_LIMIT: usize = 2000;

pub(super) fn validate_selection(files: &[String]) -> Result<(), ApiError> {
    if files.is_empty() {
        return Err(ApiError::bad_request("Choose at least one file to commit"));
    }
    if files.len() > SELECTED_FILE_LIMIT {
        return Err(ApiError::bad_request(format!(
            "Choose at most {SELECTED_FILE_LIMIT} files"
        )));
    }
    files.iter().try_for_each(|file| validate_file(file))
}

/// Git arguments that treat every selected name as a literal path, never as pathspec magic.
fn with_paths<'a>(command: &[&'a str], files: &'a [String]) -> Vec<&'a str> {
    let mut args = vec!["--literal-pathspecs"];
    args.extend_from_slice(command);
    args.push("--");
    args.extend(files.iter().map(String::as_str));
    args
}

pub(super) async fn commit_selected(
    path: &str,
    message: &str,
    files: &[String],
) -> Result<(String, String), ApiError> {
    if message.trim().is_empty() || message.len() > 2000 || message.contains('\0') {
        return Err(ApiError::bad_request(
            "A commit message of up to 2000 characters is required",
        ));
    }
    validate_selection(files)?;
    let _guard = MUTATIONS.lock().await;
    let repo = repository(path).await?;
    let branch = current_branch(&repo).await?;
    git_user(&repo, &with_paths(&["add", "-A"], files)).await?;
    if git_user(&repo, &with_paths(&["diff", "--cached", "--quiet"], files))
        .await
        .is_ok()
    {
        return Err(ApiError::bad_request("Nothing to commit"));
    }
    git_user(
        &repo,
        &with_paths(&["commit", "-m", message.trim(), "--only"], files),
    )
    .await?;
    Ok((git_user(&repo, &["rev-parse", "HEAD"]).await?, branch))
}

#[cfg(test)]
mod tests {
    use super::super::integration_tests::{git, repository as test_repository};
    use super::*;

    fn owned(files: &[&str]) -> Vec<String> {
        files.iter().map(|file| file.to_string()).collect()
    }

    #[tokio::test]
    async fn commits_only_selected_files_including_new_and_deleted_ones() {
        let repo = test_repository();
        let dir = repo.path();
        std::fs::write(dir.join("keep.txt"), "keep\n").unwrap();
        std::fs::write(dir.join("staged.txt"), "staged\n").unwrap();
        git(dir, &["add", "keep.txt", "staged.txt"]);
        git(dir, &["commit", "-m", "more files"]);
        std::fs::write(dir.join("note.txt"), "picked\n").unwrap();
        std::fs::write(dir.join("new file.txt"), "new\n").unwrap();
        std::fs::remove_file(dir.join("keep.txt")).unwrap();
        std::fs::write(dir.join("staged.txt"), "left staged\n").unwrap();
        git(dir, &["add", "staged.txt"]);
        std::fs::write(dir.join("untouched.txt"), "not picked\n").unwrap();
        let path = dir.to_str().unwrap();
        let (sha, branch) = commit_selected(
            path,
            "feat: pick files",
            &owned(&["note.txt", "new file.txt", "keep.txt"]),
        )
        .await
        .unwrap();
        let committed = git(dir, &["show", "--name-status", "--format=%s", &sha]);
        assert_eq!(
            (
                committed.lines().collect::<Vec<_>>(),
                branch,
                git(dir, &["status", "--porcelain"]),
            ),
            (
                vec![
                    "feat: pick files",
                    "",
                    "D\tkeep.txt",
                    "A\tnew file.txt",
                    "M\tnote.txt"
                ],
                "main".to_string(),
                "M  staged.txt\n?? untouched.txt".to_string(),
            )
        );
    }

    #[tokio::test]
    async fn rejects_empty_unsafe_and_unchanged_selections() {
        let repo = test_repository();
        let path = repo.path().to_str().unwrap();
        let messages = [
            commit_selected(path, "msg", &[]).await,
            commit_selected(path, "msg", &owned(&["../outside.txt"])).await,
            commit_selected(path, "msg", &owned(&["note.txt"])).await,
        ]
        .map(|result| result.unwrap_err().message);
        assert_eq!(
            messages,
            [
                "Choose at least one file to commit".to_string(),
                "A relative changed-file path is required".to_string(),
                "Nothing to commit".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn pathspec_magic_in_a_selected_name_is_taken_literally() {
        let repo = test_repository();
        let dir = repo.path();
        std::fs::write(dir.join("note.txt"), "changed\n").unwrap();
        std::fs::write(dir.join("other.txt"), "other\n").unwrap();
        let result = commit_selected(dir.to_str().unwrap(), "msg", &owned(&[":(glob)*.txt"])).await;
        assert_eq!(
            (result.is_err(), git(dir, &["log", "-1", "--format=%s"])),
            (true, "initial".to_string())
        );
    }

    #[tokio::test]
    async fn surfaces_git_refusing_a_partial_commit_during_a_merge() {
        let repo = test_repository();
        let dir = repo.path();
        git(dir, &["checkout", "-b", "side"]);
        std::fs::write(dir.join("note.txt"), "side\n").unwrap();
        git(dir, &["commit", "-am", "side"]);
        git(dir, &["checkout", "main"]);
        std::fs::write(dir.join("note.txt"), "main\n").unwrap();
        git(dir, &["commit", "-am", "main"]);
        let _ = std::process::Command::new("git")
            .current_dir(dir)
            .args(["merge", "side"])
            .output()
            .unwrap();
        std::fs::write(dir.join("note.txt"), "resolved\n").unwrap();
        let error = commit_selected(dir.to_str().unwrap(), "merge", &owned(&["note.txt"]))
            .await
            .unwrap_err();
        assert!(
            error.message.starts_with("Git operation failed:") && error.message.contains("merge"),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn commit_route_commits_only_the_files_it_is_given() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let data = tempfile::tempdir().unwrap();
        let repo = test_repository();
        super::super::permit_roots_for_test(&[repo.path()]);
        std::fs::write(repo.path().join("note.txt"), "picked\n").unwrap();
        std::fs::write(repo.path().join("other.txt"), "left\n").unwrap();
        let config = terminal_v4_core::AppConfig {
            data_dir: data.path().to_path_buf(),
            jwt_secret: "commit-secret".into(),
            ..Default::default()
        };
        let state = crate::state::AppState::new_with_external_auth(config, None).unwrap();
        let app = super::super::routes()
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::require_auth,
            ))
            .with_state(state);
        let token = crate::auth::issue_access_token("commit-secret", "owner", "owner");
        let body = serde_json::json!({"path": repo.path(), "message": "fix: one file", "files": ["note.txt"]});
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/workspace/git/commit")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            (
                response.status().as_u16(),
                git(repo.path(), &["status", "--porcelain"]),
            ),
            (200, "?? other.txt".to_string())
        );
    }
}
