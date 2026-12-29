use crate::{auth::AuthenticatedUser, state::AppState, workspace_git, ApiError};
use axum::{extract::State, Extension, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::io::AsyncReadExt;

const CACHE_TTL: Duration = Duration::from_secs(15);
const CACHE_LIMIT: usize = 64;
const VIEW_FIELDS: &str =
    "number,url,title,state,isDraft,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup";

pub(crate) struct PullRequestCache {
    entries: Mutex<HashMap<String, (Instant, Value)>>,
}

impl PullRequestCache {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }
    fn get(&self, key: &str) -> Option<Value> {
        let entries = self.entries.lock().unwrap();
        entries
            .get(key)
            .filter(|(at, _)| at.elapsed() < CACHE_TTL)
            .map(|(_, value)| value.clone())
    }
    fn put(&self, key: String, value: Value) {
        let mut entries = self.entries.lock().unwrap();
        if entries.len() >= CACHE_LIMIT {
            entries.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
        }
        if entries.len() >= CACHE_LIMIT {
            entries.clear();
        }
        entries.insert(key, (Instant::now(), value));
    }
    pub(crate) fn clear(&self) {
        self.entries.lock().unwrap().clear();
    }
}

fn shared_cache() -> &'static PullRequestCache {
    static CACHE: OnceLock<PullRequestCache> = OnceLock::new();
    CACHE.get_or_init(PullRequestCache::new)
}

pub(crate) fn invalidate_cache() {
    shared_cache().clear();
    crate::workspace_row_summary::invalidate();
}

fn github_repo(view: &Value) -> Option<&str> {
    let slug = view["url"]
        .as_str()?
        .strip_prefix("https://github.com/")?
        .strip_suffix(&format!("/pull/{}", view["number"].as_u64()?))?;
    let (owner, repo) = slug.split_once('/')?;
    [owner, repo]
        .iter()
        .all(|part| {
            !matches!(*part, "" | "." | "..")
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        })
        .then_some(slug)
}

fn workflow_run_id<'a>(slug: &str, check: &'a Value) -> Option<&'a str> {
    let path = check["detailsUrl"]
        .as_str()?
        .strip_prefix(&format!("https://github.com/{slug}/actions/runs/"))?;
    let id = path.split('/').next()?;
    (id.parse::<u64>().ok()? > 0 && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

pub(crate) fn summarize_pull_request(view: &Value) -> Value {
    let mut runs: Vec<Value> = Vec::new();
    let slug = github_repo(view);
    let mut passed = 0;
    let mut failed = 0;
    let mut pending = 0;
    for check in view["statusCheckRollup"].as_array().into_iter().flatten() {
        let outcome = check["conclusion"]
            .as_str()
            .filter(|value| !value.is_empty())
            .or_else(|| check["state"].as_str())
            .unwrap_or("")
            .to_ascii_uppercase();
        match outcome.as_str() {
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => passed += 1,
            "FAILURE" | "ERROR" | "CANCELLED" | "TIMED_OUT" | "ACTION_REQUIRED"
            | "STARTUP_FAILURE" => {
                failed += 1;
                if outcome != "FAILURE" {
                    continue;
                }
                if let Some(id) = slug.and_then(|slug| workflow_run_id(slug, check)) {
                    if !runs.iter().any(|run| run["id"] == id) {
                        let name = check["workflowName"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .unwrap_or("GitHub Actions");
                        runs.push(json!({"id":id, "name":name}));
                    }
                }
            }
            _ => pending += 1,
        }
    }
    let mergeable = view["mergeable"].as_str().unwrap_or("UNKNOWN");
    let mut result = json!({
        "number": view["number"], "url": view["url"], "title": view["title"], "state": view["state"],
        "headSha": view["headRefOid"],
        "isDraft": view["isDraft"].as_bool().unwrap_or(false),
        "mergeable": mergeable,
        "mergeStateStatus": view["mergeStateStatus"].as_str().unwrap_or("UNKNOWN"),
        "review": view["reviewDecision"].as_str().filter(|value| !value.is_empty()),
        "checks": { "passed": passed, "failed": failed, "pending": pending },
    });
    if !runs.is_empty() {
        result["failedRuns"] = Value::Array(runs);
    }
    result
}

enum ViewOutcome {
    Found(Value),
    NoPullRequest,
    Unavailable,
    Failed(String),
}

fn unavailable() -> Value {
    json!({ "pullRequest": null, "availability": "gh_unavailable", "reason": "Install the GitHub CLI (gh) and sign in to see pull request status" })
}

#[derive(Clone, Copy)]
pub(crate) struct GithubCli<'a> {
    program: &'a str,
    profile: Option<&'a Path>,
}

pub(crate) fn profiles(
    user: &AuthenticatedUser,
) -> std::collections::BTreeMap<String, std::path::PathBuf> {
    type Profiles = std::collections::BTreeMap<String, std::path::PathBuf>;
    let mut accounts = std::env::var("TERMINAL_GITHUB_ACCOUNTS")
        .ok()
        .and_then(|raw| serde_json::from_str::<HashMap<String, Profiles>>(&raw).ok())
        .and_then(|mut users| users.remove(&user.user_id))
        .unwrap_or_default();
    accounts.retain(|name, path| {
        !name.is_empty()
            && name.len() <= 64
            && path.is_absolute()
            && path.join("hosts.yml").is_file()
    });
    accounts
}

impl<'a> GithubCli<'a> {
    #[cfg(test)]
    pub(crate) fn test_program(program: &'a str) -> Self {
        Self {
            program,
            profile: None,
        }
    }

    pub(crate) fn selected(
        accounts: &'a std::collections::BTreeMap<String, std::path::PathBuf>,
        name: Option<&str>,
    ) -> Result<Self, ApiError> {
        let profile = name
            .map(|name| {
                accounts.get(name).map(|p| p.as_path()).ok_or_else(|| {
                    ApiError::bad_request("GitHub profile unavailable. Choose another account.")
                })
            })
            .transpose()?;
        Ok(Self {
            program: "gh",
            profile,
        })
    }

    pub(crate) fn command(self) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(self.program);
        if let Some(profile) = self.profile {
            cmd.env("GH_CONFIG_DIR", profile);
            for key in [
                "GH_TOKEN",
                "GITHUB_TOKEN",
                "GH_ENTERPRISE_TOKEN",
                "GITHUB_ENTERPRISE_TOKEN",
            ] {
                cmd.env_remove(key);
            }
        }
        cmd
    }
}

async fn fetch_view(program: GithubCli<'_>, repo: &Path, branch: &str) -> ViewOutcome {
    let run = tokio::time::timeout(
        Duration::from_secs(20),
        program
            .command()
            .current_dir(repo)
            .args(["pr", "view", branch, "--json", VIEW_FIELDS])
            .env("GH_PROMPT_DISABLED", "1")
            .stdin(Stdio::null())
            .output(),
    )
    .await;
    let Ok(run) = run else {
        return ViewOutcome::Failed("GitHub CLI timed out".into());
    };
    let Ok(output) = run else {
        return ViewOutcome::Unavailable;
    };
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        if detail
            .to_ascii_lowercase()
            .contains("no pull requests found")
        {
            return ViewOutcome::NoPullRequest;
        }
        return ViewOutcome::Failed(detail.trim().chars().take(400).collect());
    }
    match serde_json::from_slice::<Value>(&output.stdout) {
        Ok(view) => ViewOutcome::Found(view),
        Err(_) => ViewOutcome::Failed("GitHub CLI returned unexpected output".into()),
    }
}

pub(crate) async fn status_with(
    program: &str,
    path: &str,
    cache: &PullRequestCache,
) -> Result<Value, ApiError> {
    status_for(
        GithubCli {
            program,
            profile: None,
        },
        path,
        cache,
    )
    .await
}

async fn status_for(
    program: GithubCli<'_>,
    path: &str,
    cache: &PullRequestCache,
) -> Result<Value, ApiError> {
    let repo = workspace_git::repository(path).await?;
    let branch = workspace_git::current_branch(&repo).await?;
    let key = format!("{}\0{}\0{:?}", repo.display(), branch, program.profile);
    if let Some(cached) = cache.get(&key) {
        return Ok(cached);
    }
    let value = match fetch_view(program, &repo, &branch).await {
        ViewOutcome::Found(view) => {
            json!({ "pullRequest": summarize_pull_request(&view), "availability": "ok", "repository": repo.display().to_string() })
        }
        ViewOutcome::NoPullRequest => {
            json!({ "pullRequest": null, "availability": "none", "reason": "No pull request for this branch yet" })
        }
        ViewOutcome::Unavailable => return Ok(unavailable()),
        ViewOutcome::Failed(reason) => {
            return Ok(
                json!({ "pullRequest": null, "availability": "error", "reason": format!("Pull request status could not be checked: {reason}") }),
            );
        }
    };
    cache.put(key, value.clone());
    Ok(value)
}

pub(crate) async fn status(
    path: &str,
    user: &AuthenticatedUser,
    account: Option<&str>,
) -> Result<Value, ApiError> {
    let accounts = profiles(user);
    let mut result = match GithubCli::selected(&accounts, account) {
        Ok(program) => status_for(program, path, shared_cache()).await?,
        Err(err) => json!({"availability":"error", "reason": err.message}),
    };
    result["githubAccounts"] = json!(accounts.keys().collect::<Vec<_>>());
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ActionInput {
    path: String,
    action: String,
    number: u64,
    repository: String,
    head_sha: String,
    url: String,
    #[serde(default)]
    method: Option<String>,
    run_id: Option<String>,
    github_account: Option<String>,
    confirm: String,
}

pub(crate) fn expected_confirmation(
    action: &str,
    number: u64,
    method: Option<&str>,
    head_sha: &str,
) -> Result<String, ApiError> {
    if head_sha.len() < 7 || !head_sha.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ApiError::bad_request(
            "The reviewed pull request head commit is required",
        ));
    }
    match (action, method) {
        ("ready", None) => Ok(format!("ready #{number} @ {head_sha}")),
        ("merge", Some(method @ ("merge" | "squash" | "rebase"))) => {
            Ok(format!("merge #{number} ({method}) @ {head_sha}"))
        }
        ("merge", _) => Err(ApiError::bad_request(
            "Choose merge, squash or rebase to merge",
        )),
        ("ready", Some(_)) => Err(ApiError::bad_request("Marking ready takes no merge method")),
        _ => Err(ApiError::bad_request("Unsupported pull request action")),
    }
}

async fn run_ci_command(
    program: GithubCli<'_>,
    repo: &Path,
    args: &[&str],
) -> Result<String, ApiError> {
    const LIMIT: usize = 128 * 1024;
    let output = tokio::time::timeout(Duration::from_secs(45), async {
        let mut child = program
            .command()
            .kill_on_drop(true)
            .current_dir(repo)
            .args(args)
            .env("GH_PROMPT_DISABLED", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut stdout = child.stdout.take().expect("piped stdout");
        let mut data = Vec::new();
        let mut buf = [0; 8192];
        loop {
            let n = stdout.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            data.extend_from_slice(&buf[..n]);
            if data.len() > LIMIT * 2 {
                data.drain(..data.len() - LIMIT - 1);
            }
        }
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, data))
    })
    .await
    .map_err(|_| ApiError::bad_request("GitHub Actions timed out. Check GitHub before retrying."))?
    .map_err(|_| ApiError::bad_request("Cannot run the GitHub CLI"))?;
    if !output.0.success() {
        return Err(ApiError::bad_request(
            "GitHub Actions request failed. Check run status and account permissions.",
        ));
    }
    let bytes = output.1;
    let start = bytes.len().saturating_sub(LIMIT);
    let text = String::from_utf8_lossy(&bytes[start..]);
    Ok(if start > 0 {
        format!("Showing the last 128 KiB of output.\n{text}")
    } else {
        text.into_owned()
    })
}

async fn failed_workflow(
    program: GithubCli<'_>,
    repo: &Path,
    view: &Value,
    input: &ActionInput,
    id: &str,
    cache: &PullRequestCache,
) -> Result<Value, ApiError> {
    let slug = github_repo(view)
        .ok_or_else(|| ApiError::bad_request("GitHub.com pull request required"))?;
    if !summarize_pull_request(view)["failedRuns"]
        .as_array()
        .is_some_and(|runs| runs.iter().any(|run| run["id"] == id))
    {
        return Err(ApiError::bad_request(
            "This run no longer appears among the failed checks",
        ));
    }
    let target = format!("github.com/{slug}");
    let metadata = run_ci_command(
        program,
        repo,
        &[
            "run",
            "view",
            id,
            "--json",
            "headSha,status,conclusion",
            "--repo",
            &target,
        ],
    )
    .await?;
    let run: Value = serde_json::from_str(&metadata)
        .map_err(|_| ApiError::bad_request("Invalid workflow status"))?;
    if run["headSha"] != input.head_sha
        || run["status"] != "completed"
        || run["conclusion"] != "failure"
    {
        return Err(ApiError::bad_request(
            "Only completed failed runs for the reviewed commit are supported",
        ));
    }
    if input.action == "logs" {
        let log = run_ci_command(
            program,
            repo,
            &["run", "view", id, "--log-failed", "--repo", &target],
        )
        .await?;
        return Ok(json!({"runId": id, "log": log}));
    }
    let result = run_ci_command(
        program,
        repo,
        &["run", "rerun", id, "--failed", "--repo", &target],
    )
    .await;
    cache.clear();
    result?;
    Ok(json!({"done":true, "action":"rerun", "number":input.number, "runId":id}))
}

#[cfg(test)]
async fn act_with(
    program: &str,
    input: &ActionInput,
    cache: &PullRequestCache,
) -> Result<Value, ApiError> {
    act_for(
        GithubCli {
            program,
            profile: None,
        },
        input,
        cache,
    )
    .await
}

async fn act_for(
    program: GithubCli<'_>,
    input: &ActionInput,
    cache: &PullRequestCache,
) -> Result<Value, ApiError> {
    let expected = match (&*input.action, input.run_id.as_deref(), &input.method) {
        ("logs", Some(_), None) => String::new(),
        ("rerun", Some(id), None) => format!("rerun {id} #{} @ {}", input.number, input.head_sha),
        (_, Some(_), _) => return Err(ApiError::bad_request("Unexpected workflow run")),
        _ => expected_confirmation(
            &input.action,
            input.number,
            input.method.as_deref(),
            &input.head_sha,
        )?,
    };
    if input.confirm != expected {
        return Err(ApiError::bad_request(
            "The confirmation does not match this action",
        ));
    }
    let repo = workspace_git::repository(&input.path).await?;
    if input.repository != repo.display().to_string() {
        return Err(ApiError::bad_request(
            "This pull request was reviewed in a different repository. Refresh and try again",
        ));
    }
    let branch = workspace_git::current_branch(&repo).await?;
    let view = match fetch_view(program, &repo, &branch).await {
        ViewOutcome::Found(view) => view,
        ViewOutcome::NoPullRequest => {
            return Err(ApiError::bad_request("This branch has no pull request"))
        }
        ViewOutcome::Unavailable => {
            return Err(ApiError::bad_request(
                "Install the GitHub CLI (gh) and sign in to change pull requests",
            ))
        }
        ViewOutcome::Failed(reason) => {
            return Err(ApiError::bad_request(format!(
                "Pull request status could not be checked: {reason}"
            )))
        }
    };
    if view["number"].as_u64() != Some(input.number) || view["state"].as_str() != Some("OPEN") {
        return Err(ApiError::bad_request(
            "The pull request for this branch changed. Refresh and try again",
        ));
    }
    if view["headRefOid"].as_str() != Some(input.head_sha.as_str()) {
        return Err(ApiError::bad_request(
            "The pull request head changed since you reviewed it. Refresh and try again",
        ));
    }
    if view["url"].as_str() != Some(input.url.as_str()) {
        return Err(ApiError::bad_request(
            "This pull request belongs to a different repository. Refresh and try again",
        ));
    }
    if let Some(id) = input.run_id.as_deref() {
        return failed_workflow(program, &repo, &view, input, id, cache).await;
    }
    let draft = view["isDraft"].as_bool().unwrap_or(false);
    match input.action.as_str() {
        "ready" if !draft => return Err(ApiError::bad_request("This pull request is not a draft")),
        "merge" if draft => {
            return Err(ApiError::bad_request("Mark the draft ready before merging"))
        }
        "merge" if view["mergeable"].as_str() == Some("CONFLICTING") => {
            return Err(ApiError::bad_request(
                "This pull request has merge conflicts",
            ))
        }
        _ => {}
    }
    let number = input.number.to_string();
    let mut args: Vec<&str> = vec!["pr", &input.action, &number];
    if let Some(method) = input.method.as_deref() {
        args.push(match method {
            "squash" => "--squash",
            "rebase" => "--rebase",
            _ => "--merge",
        });
        args.extend(["--match-head-commit", &input.head_sha]);
    }
    let run = tokio::time::timeout(
        Duration::from_secs(60),
        program
            .command()
            .current_dir(&repo)
            .args(&args)
            .env("GH_PROMPT_DISABLED", "1")
            .stdin(Stdio::null())
            .output(),
    )
    .await;
    cache.clear();
    let Ok(run) = run else {
        return Err(ApiError::bad_request(
            "GitHub did not answer in time. The action may or may not have completed: refresh the pull request before retrying",
        ));
    };
    let output = run.map_err(|_| {
        ApiError::bad_request("Install the GitHub CLI (gh) and sign in to change pull requests")
    })?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(ApiError::bad_request(format!(
            "GitHub CLI could not {} the pull request: {}",
            input.action,
            detail.trim().chars().take(400).collect::<String>()
        )));
    }
    Ok(json!({ "done": true, "action": input.action, "number": input.number }))
}

async fn action_route(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<ActionInput>,
) -> Result<Json<Value>, ApiError> {
    workspace_git::authorize_workspace_path(&state, &user, &input.path).await?;
    let accounts = profiles(&user);
    let program = GithubCli::selected(&accounts, input.github_account.as_deref())?;
    let result = act_for(program, &input, shared_cache()).await?;
    crate::workspace_row_summary::invalidate();
    Ok(Json(result))
}

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/workspace/git/pull-request/action",
        axum::routing::post(action_route),
    )
}

// These tests run fake `gh` scripts, which need unix file modes.
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for args in [
            vec!["init", "-b", "feature"],
            vec!["config", "user.name", "t"],
            vec!["config", "user.email", "t@example.test"],
            vec!["commit", "--allow-empty", "-m", "init"],
        ] {
            let status = std::process::Command::new("git")
                .current_dir(dir.path())
                .args(args)
                .stdout(Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
        }
        dir
    }

    fn fake_gh(view: &str, view_exit: i32, view_stderr: &str, act_exit: i32) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("view.json"), view).unwrap();
        std::fs::write(dir.path().join("view.err"), view_stderr).unwrap();
        let script = format!(
            "#!/bin/sh\necho \"$@\" >> \"{d}/calls.log\"\nif [ \"$1\" = run ] && [ \"$2\" = view ]; then if [ \"$4\" = --json ]; then cat \"{d}/metadata.json\"; fi; exit 0; fi\nif [ \"$2\" = view ]; then\n  if [ {view_exit} -ne 0 ]; then cat \"{d}/view.err\" >&2; exit {view_exit}; fi\n  cat \"{d}/view.json\"; exit 0\nfi\nif [ {act_exit} -ne 0 ]; then echo 'boom: not allowed' >&2; exit {act_exit}; fi\nexit 0\n",
            d = dir.path().display()
        );
        let program = dir.path().join("gh");
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        dir
    }

    fn calls(gh: &tempfile::TempDir) -> Vec<String> {
        std::fs::read_to_string(gh.path().join("calls.log"))
            .unwrap_or_default()
            .lines()
            .map(String::from)
            .collect()
    }

    fn program(gh: &tempfile::TempDir) -> String {
        gh.path().join("gh").display().to_string()
    }

    const SHA: &str = "1111111111111111111111111111111111111111";
    const OPEN: &str = r#"{"number":7,"url":"https://github.com/acme/app/pull/7","title":"Fix","state":"OPEN","isDraft":false,"headRefOid":"1111111111111111111111111111111111111111","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","reviewDecision":"APPROVED","statusCheckRollup":[{"conclusion":"SUCCESS"}]}"#;

    #[test]
    fn named_profile_uses_a_child_only_config_and_forbids_unlisted_names() {
        let profiles = std::collections::BTreeMap::from([(
            "work".to_string(),
            std::path::PathBuf::from("/profiles/work"),
        )]);
        assert!(GithubCli::selected(&profiles, Some("other")).is_err());
        let cmd = GithubCli::selected(&profiles, Some("work"))
            .unwrap()
            .command();
        let vars = cmd.as_std().get_envs().collect::<HashMap<_, _>>();
        assert_eq!(
            vars.get(std::ffi::OsStr::new("GH_CONFIG_DIR")),
            Some(&Some(std::ffi::OsStr::new("/profiles/work")))
        );
        assert_eq!(vars.get(std::ffi::OsStr::new("GH_TOKEN")), Some(&None));
    }

    #[test]
    fn summary_counts_checks_and_carries_draft_and_conflict_state() {
        let view = json!({"number": 7, "url": "u", "title": "Fix", "state": "OPEN", "isDraft": true, "mergeable": "CONFLICTING", "mergeStateStatus": "DIRTY", "reviewDecision": "APPROVED",
            "headRefOid": "abc1234", "statusCheckRollup": [{"conclusion": "SUCCESS"}, {"conclusion": "FAILURE"}, {"conclusion": "", "state": "PENDING"}, {"state": "SUCCESS"}]});
        assert_eq!(
            summarize_pull_request(&view),
            json!({"number": 7, "url": "u", "title": "Fix", "state": "OPEN", "headSha": "abc1234", "isDraft": true, "mergeable": "CONFLICTING", "mergeStateStatus": "DIRTY", "review": "APPROVED",
                "checks": {"passed": 2, "failed": 1, "pending": 1}})
        );
    }

    #[test]
    fn confirmation_names_the_exact_action_and_reviewed_head() {
        assert_eq!(
            [
                expected_confirmation("ready", 7, None, SHA).unwrap(),
                expected_confirmation("merge", 7, Some("squash"), SHA).unwrap(),
            ],
            [
                format!("ready #7 @ {SHA}"),
                format!("merge #7 (squash) @ {SHA}")
            ]
        );
        assert_eq!(
            [
                expected_confirmation("merge", 7, None, SHA).is_err(),
                expected_confirmation("merge", 7, Some("force"), SHA).is_err(),
                expected_confirmation("close", 7, None, SHA).is_err(),
                expected_confirmation("ready", 7, Some("squash"), SHA).is_err(),
                expected_confirmation("ready", 7, None, "").is_err(),
                expected_confirmation("ready", 7, None, "not-a-sha").is_err(),
            ],
            [true; 6]
        );
    }

    #[tokio::test]
    async fn status_is_cached_so_gh_is_asked_once_within_the_window() {
        let repo = repo();
        let gh = fake_gh(OPEN, 0, "", 0);
        let cache = PullRequestCache::new();
        let path = repo.path().to_str().unwrap();
        let first = status_with(&program(&gh), path, &cache).await.unwrap();
        let second = status_with(&program(&gh), path, &cache).await.unwrap();
        assert_eq!(
            (
                first == second,
                first["availability"].clone(),
                calls(&gh).len()
            ),
            (true, json!("ok"), 1)
        );
    }

    #[tokio::test]
    async fn status_distinguishes_no_pull_request_from_a_failing_gh_and_does_not_cache_failures() {
        let repo = repo();
        let path = repo.path().to_str().unwrap();
        let none = fake_gh("", 1, "no pull requests found for branch \"feature\"", 0);
        let broken = fake_gh("", 1, "HTTP 401: Bad credentials", 0);
        let cache = PullRequestCache::new();
        let none_status = status_with(&program(&none), path, &cache).await.unwrap();
        let cache = PullRequestCache::new();
        let first = status_with(&program(&broken), path, &cache).await.unwrap();
        status_with(&program(&broken), path, &cache).await.unwrap();
        let missing = status_with("gh-not-installed-for-test", path, &cache)
            .await
            .unwrap();
        assert_eq!(
            (
                none_status["availability"].clone(),
                first["availability"].clone(),
                first["reason"]
                    .as_str()
                    .unwrap()
                    .contains("Bad credentials"),
                calls(&broken).len(),
                missing["availability"].clone(),
            ),
            (
                json!("none"),
                json!("error"),
                true,
                2,
                json!("gh_unavailable")
            )
        );
    }

    fn input(path: &str, action: &str, method: Option<&str>, confirm: &str) -> ActionInput {
        ActionInput {
            path: path.into(),
            repository: std::fs::canonicalize(path).unwrap().display().to_string(),
            head_sha: SHA.into(),
            url: "https://github.com/acme/app/pull/7".into(),
            action: action.into(),
            number: 7,
            method: method.map(String::from),
            run_id: None,
            github_account: None,
            confirm: confirm.into(),
        }
    }

    #[tokio::test]
    async fn failed_runs_require_current_repo_and_confirmation_and_fresh_failure() {
        let repo = repo();
        let mut view: Value = serde_json::from_str(OPEN).unwrap();
        view["statusCheckRollup"] = json!([
            {"workflowName":"Build","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/app/actions/runs/123/job/5"},
            {"conclusion":"FAILURE","detailsUrl":"https://github.com/acme/other/actions/runs/999/job/5"},
            {"conclusion":"SUCCESS","detailsUrl":"https://github.com/acme/app/actions/runs/456/job/9"}
        ]);
        assert_eq!(
            summarize_pull_request(&view)["failedRuns"],
            json!([{"name":"Build","id":"123"}])
        );
        let gh = fake_gh(&view.to_string(), 0, "", 0);
        let cache = PullRequestCache::new();
        std::fs::write(
            gh.path().join("metadata.json"),
            json!({"headSha": SHA,"status":"completed","conclusion":"failure"}).to_string(),
        )
        .unwrap();
        let mut action = input(repo.path().to_str().unwrap(), "rerun", None, "wrong");
        action.run_id = Some("123".into());
        assert!(act_with(&program(&gh), &action, &cache).await.is_err());
        assert!(calls(&gh).is_empty());
        action.confirm = format!("rerun 123 #7 @ {SHA}");
        assert_eq!(
            act_with(&program(&gh), &action, &cache).await.unwrap()["runId"],
            "123"
        );
        assert_eq!(
            calls(&gh).last().unwrap(),
            "run rerun 123 --failed --repo github.com/acme/app"
        );
        action.action = "logs".into();
        action.confirm.clear();
        assert_eq!(
            act_with(&program(&gh), &action, &cache).await.unwrap()["log"],
            ""
        );
        assert_eq!(
            calls(&gh).last().unwrap(),
            "run view 123 --log-failed --repo github.com/acme/app"
        );
        std::fs::write(
            gh.path().join("metadata.json"),
            json!({"headSha":"another-commit","status":"completed","conclusion":"failure"})
                .to_string(),
        )
        .unwrap();
        assert!(act_with(&program(&gh), &action, &cache).await.is_err());
        assert!(calls(&gh)
            .last()
            .unwrap()
            .starts_with("run view 123 --json"));
        std::fs::write(gh.path().join("view.json"), OPEN).unwrap();
        assert!(act_with(&program(&gh), &action, &cache).await.is_err());
        assert!(calls(&gh).last().unwrap().starts_with("pr view"));
    }

    #[tokio::test]
    async fn merge_requires_the_exact_confirmation_before_gh_runs_anything() {
        let repo = repo();
        let gh = fake_gh(OPEN, 0, "", 0);
        let cache = PullRequestCache::new();
        let wrong = act_with(
            &program(&gh),
            &input(
                repo.path().to_str().unwrap(),
                "merge",
                Some("squash"),
                &format!("merge #7 (squash) @ {}", "2".repeat(40)),
            ),
            &cache,
        )
        .await;
        assert_eq!(
            (wrong.unwrap_err().message, calls(&gh).len()),
            ("The confirmation does not match this action".to_string(), 0)
        );
    }

    #[tokio::test]
    async fn merge_runs_the_chosen_method_once_and_clears_the_cache() {
        let repo = repo();
        let gh = fake_gh(OPEN, 0, "", 0);
        let cache = PullRequestCache::new();
        let path = repo.path().to_str().unwrap();
        status_with(&program(&gh), path, &cache).await.unwrap();
        let done = act_with(
            &program(&gh),
            &input(
                path,
                "merge",
                Some("squash"),
                &format!("merge #7 (squash) @ {SHA}"),
            ),
            &cache,
        )
        .await
        .unwrap();
        assert_eq!(
            (done["done"].clone(), calls(&gh), cache.get(&format!("{}\0feature", std::fs::canonicalize(path).unwrap().display()))),
            (
                json!(true),
                vec![
                    "pr view feature --json number,url,title,state,isDraft,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup".to_string(),
                    "pr view feature --json number,url,title,state,isDraft,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup".to_string(),
                    format!("pr merge 7 --squash --match-head-commit {SHA}"),
                ],
                None
            )
        );
    }

    #[tokio::test]
    async fn actions_refuse_conflicts_drafts_stale_numbers_and_surface_gh_failures() {
        let repo = repo();
        let path = repo.path().to_str().unwrap();
        let cache = PullRequestCache::new();
        let conflict = fake_gh(&OPEN.replace("MERGEABLE", "CONFLICTING"), 0, "", 0);
        let draft = fake_gh(
            &OPEN.replace("\"isDraft\":false", "\"isDraft\":true"),
            0,
            "",
            0,
        );
        let failing = fake_gh(OPEN, 0, "", 1);
        let merge = |gh: &tempfile::TempDir| {
            let program = program(gh);
            let cache = &cache;
            async move {
                act_with(
                    &program,
                    &input(
                        path,
                        "merge",
                        Some("merge"),
                        &format!("merge #7 (merge) @ {SHA}"),
                    ),
                    cache,
                )
                .await
            }
        };
        let ready_not_draft = act_with(
            &program(&failing),
            &input(path, "ready", None, &format!("ready #7 @ {SHA}")),
            &cache,
        )
        .await;
        let mut stale = input(
            path,
            "merge",
            Some("merge"),
            &format!("merge #8 (merge) @ {SHA}"),
        );
        stale.number = 8;
        let stale = act_with(&program(&failing), &stale, &cache).await;
        assert_eq!(
            [
                merge(&conflict).await.unwrap_err().message,
                merge(&draft).await.unwrap_err().message,
                ready_not_draft.unwrap_err().message,
                stale.unwrap_err().message,
                merge(&failing).await.unwrap_err().message,
            ],
            [
                "This pull request has merge conflicts".to_string(),
                "Mark the draft ready before merging".to_string(),
                "This pull request is not a draft".to_string(),
                "The pull request for this branch changed. Refresh and try again".to_string(),
                "GitHub CLI could not merge the pull request: boom: not allowed".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn marking_a_draft_ready_runs_gh_pr_ready() {
        let repo = repo();
        let draft = fake_gh(
            &OPEN.replace("\"isDraft\":false", "\"isDraft\":true"),
            0,
            "",
            0,
        );
        let cache = PullRequestCache::new();
        act_with(
            &program(&draft),
            &input(
                repo.path().to_str().unwrap(),
                "ready",
                None,
                &format!("ready #7 @ {SHA}"),
            ),
            &cache,
        )
        .await
        .unwrap();
        assert_eq!(
            calls(&draft).last().cloned(),
            Some("pr ready 7".to_string())
        );
    }

    #[tokio::test]
    async fn actions_reject_a_changed_head_and_run_nothing() {
        let repo = repo();
        let path = repo.path().to_str().unwrap();
        let moved = fake_gh(&OPEN.replace(SHA, &"2".repeat(40)), 0, "", 0);
        let result = act_with(
            &program(&moved),
            &input(
                path,
                "merge",
                Some("squash"),
                &format!("merge #7 (squash) @ {SHA}"),
            ),
            &PullRequestCache::new(),
        )
        .await;
        assert_eq!(
            (
                result.unwrap_err().message,
                calls(&moved)
                    .iter()
                    .any(|call| call.starts_with("pr merge")),
            ),
            (
                "The pull request head changed since you reviewed it. Refresh and try again"
                    .to_string(),
                false
            )
        );
    }

    #[tokio::test]
    async fn the_same_pull_request_number_in_another_repository_is_not_acted_on() {
        let reviewed = repo();
        let other = repo();
        let gh = fake_gh(OPEN, 0, "", 0);
        let mut from_other_checkout = input(
            other.path().to_str().unwrap(),
            "merge",
            Some("squash"),
            &format!("merge #7 (squash) @ {SHA}"),
        );
        from_other_checkout.repository = std::fs::canonicalize(reviewed.path())
            .unwrap()
            .display()
            .to_string();
        let wrong_checkout = act_with(
            &program(&gh),
            &from_other_checkout,
            &PullRequestCache::new(),
        )
        .await;
        let foreign_remote = fake_gh(&OPEN.replace("acme/app", "mallory/app"), 0, "", 0);
        let wrong_remote = act_with(
            &program(&foreign_remote),
            &input(
                reviewed.path().to_str().unwrap(),
                "merge",
                Some("squash"),
                &format!("merge #7 (squash) @ {SHA}"),
            ),
            &PullRequestCache::new(),
        )
        .await;
        assert_eq!(
            (
                wrong_checkout.unwrap_err().message,
                wrong_remote.unwrap_err().message,
                calls(&gh).len()
                    + calls(&foreign_remote)
                        .iter()
                        .filter(|call| call.starts_with("pr merge"))
                        .count(),
            ),
            (
                "This pull request was reviewed in a different repository. Refresh and try again"
                    .to_string(),
                "This pull request belongs to a different repository. Refresh and try again"
                    .to_string(),
                0
            )
        );
    }

    #[tokio::test]
    async fn status_reports_the_canonical_repository_and_head_for_the_confirmation() {
        let repo = repo();
        let gh = fake_gh(OPEN, 0, "", 0);
        let path = repo.path().to_str().unwrap();
        let value = status_with(&program(&gh), path, &PullRequestCache::new())
            .await
            .unwrap();
        assert_eq!(
            (
                value["repository"].clone(),
                value["pullRequest"]["headSha"].clone()
            ),
            (
                json!(std::fs::canonicalize(path).unwrap().display().to_string()),
                json!(SHA)
            )
        );
    }
}
