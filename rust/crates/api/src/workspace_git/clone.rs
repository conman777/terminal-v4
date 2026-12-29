use super::*;
use crate::file_access::{FileAccess, FileDenyRules};
use crate::process_tree::ProcessTree;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloneInput {
    path: String,
    repository: String,
}

fn repository_name(repository: &str) -> Option<&str> {
    let (owner, name) = repository.split_once('/')?;
    let valid = !owner.is_empty()
        && owner.len() <= 39
        && !owner.starts_with('-')
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !name.is_empty()
        && name.len() <= 100
        && !name.starts_with(['.', '-'])
        && !name.ends_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    valid.then_some(name)
}

pub(super) async fn route(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<CloneInput>,
) -> Result<Json<Value>, ApiError> {
    let name = repository_name(&input.repository)
        .ok_or_else(|| ApiError::bad_request("Expected a public GitHub owner/repository"))?;
    if input.path.len() > 4096 || !Path::new(&input.path).is_absolute() {
        return Err(ApiError::bad_request(
            "Choose an absolute destination folder",
        ));
    }
    let parent = std::fs::canonicalize(&input.path).map_err(|_| forbidden_workspace())?;
    let scope = workspace_scope(&state.config().data_dir, &user.user_id)?;
    let destination = parent.join(name);
    let rules = FileDenyRules::current();
    for path in [&parent, &destination] {
        if !scope.permits(path) || rules.denies(path, FileAccess::Write) {
            return Err(forbidden_workspace());
        }
    }

    let _activity = crate::workspace_activity::enter(&parent).map_err(ApiError::bad_request)?;
    // Reserve a new directory atomically. Never reuse an existing folder, even if empty.
    std::fs::create_dir(&destination).map_err(|error| match error.kind() {
        std::io::ErrorKind::AlreadyExists => ApiError {
            status: axum::http::StatusCode::CONFLICT,
            message: "A folder with that name already exists. Choose another parent folder.".into(),
        },
        _ => ApiError::bad_request("Cannot create a folder here"),
    })?;
    run_clone(clone_command(&destination, &input.repository)).await?;
    Ok(Json(
        json!({ "path": crate::normalize_filesystem_path(&destination) }),
    ))
}

fn clone_command(destination: &Path, repository: &str) -> tokio::process::Command {
    let mut command = git_command(destination);
    // Ignore host URL rewrites, credential helpers and templates. Do not follow a redirect to another host.
    command
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_ALLOW_PROTOCOL", "https")
        .env_remove("GIT_ASKPASS")
        .env_remove("SSH_ASKPASS")
        .env_remove("GIT_TEMPLATE_DIR")
        .args([
            "-c",
            "http.followRedirects=false",
            "-c",
            "credential.helper=",
            "clone",
            "--template=",
            "--quiet",
            "--",
        ])
        .arg(format!("https://github.com/{repository}.git"))
        .arg(".")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    command.process_group(0);
    command
}

async fn run_clone(mut command: tokio::process::Command) -> Result<(), ApiError> {
    let mut child = command
        .spawn()
        .map_err(|_| ApiError::internal("Cannot start Git on this host"))?;
    #[cfg(unix)]
    let tree = ProcessTree::attach_new_process_group(&child);
    #[cfg(not(unix))]
    let tree = ProcessTree::attach(&child);
    let tree = tree.map_err(|_| ApiError::internal("Cannot supervise Git"))?;
    let result = tokio::time::timeout(Duration::from_secs(120), tree.wait(&mut child)).await;
    match result {
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(_) => Err(ApiError::bad_request(
            "Clone failed. Check public GitHub access and inspect the new folder before retrying.",
        )),
        Err(_) => {
            let _ = tree.stop(Duration::from_secs(1)).await;
            Err(ApiError::bad_request(
                "Clone timed out. Inspect the new folder before retrying.",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accept_public_github_identifiers() {
        assert_eq!(repository_name("Acme-1/dot.shop"), Some("dot.shop"));
        for input in [
            "../name",
            "org/..",
            "org/a/b",
            "org/a?b",
            "org/a\\b",
            "org/-a",
            "org/.git",
            "org/name.",
            "org/a:ads",
            "org/repo\n",
        ] {
            assert_eq!(repository_name(input), None, "{input}");
        }
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;

    #[tokio::test]
    async fn clones_public_repository_using_an_offline_git_fixture() {
        let source = super::super::integration_tests::repository();
        let destination = tempfile::tempdir().unwrap();
        let mut command = clone_command(destination.path(), "example/fixture");
        let source_url = url::Url::from_file_path(source.path()).unwrap();
        command
            .env("GIT_ALLOW_PROTOCOL", "file")
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", format!("url.{source_url}.insteadOf"))
            .env(
                "GIT_CONFIG_VALUE_0",
                "https://github.com/example/fixture.git",
            );
        run_clone(command).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(destination.path().join("note.txt")).unwrap(),
            "initial\n"
        );
    }
}
