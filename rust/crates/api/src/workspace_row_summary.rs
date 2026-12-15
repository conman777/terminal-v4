//! Compact Git facts for sidebar thread rows: uncommitted line counts and the branch's pull
//! request. The sidebar polls this for every listed workspace, so Git runs without optional
//! locks and GitHub is only asked in the background, with results (failures included) cached.
//! Each row also carries its branch, so the route resolves every folder once.
use crate::workspace_git;
use crate::workspace_pull_request::{status_with, PullRequestCache};
use futures_util::{stream, StreamExt};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

const PULL_REQUEST_FRESH: Duration = Duration::from_secs(120);
const NO_PULL_REQUEST_FRESH: Duration = Duration::from_secs(300);
const PULL_REQUEST_RETRY: Duration = Duration::from_secs(600);
const DIFF_CACHE_TTL: Duration = Duration::from_secs(2);
const PATH_TIMEOUT: Duration = Duration::from_secs(4);
const PATH_CONCURRENCY: usize = 8;
const GH_CONCURRENCY: usize = 2;
const CACHE_LIMIT: usize = 256;

struct Entry {
    at: Instant,
    ttl: Duration,
    value: Value,
}

struct DiffEntry {
    at: Instant,
    head: workspace_git::FileStamp,
    index: Option<workspace_git::FileStamp>,
    value: Value,
}

pub(crate) struct RowCache {
    entries: Mutex<HashMap<String, Entry>>,
    diffs: Mutex<HashMap<PathBuf, DiffEntry>>,
    in_flight: Mutex<HashSet<String>>,
    permits: Semaphore,
}

impl RowCache {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            entries: Mutex::new(HashMap::new()),
            diffs: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashSet::new()),
            permits: Semaphore::new(GH_CONCURRENCY),
        })
    }

    /// The cached pull request for `key` (null until known); starts one background refresh when stale.
    fn pull_request(self: &Arc<Self>, program: &str, path: &str, key: String) -> Value {
        let (value, stale) = match self.entries.lock().unwrap().get(&key) {
            Some(entry) => (entry.value.clone(), entry.at.elapsed() >= entry.ttl),
            None => (Value::Null, true),
        };
        if stale && self.in_flight.lock().unwrap().insert(key.clone()) {
            let cache = Arc::clone(self);
            let (program, path) = (program.to_owned(), path.to_owned());
            tokio::spawn(async move {
                let _permit = cache.permits.acquire().await;
                let (value, ttl) =
                    match status_with(&program, &path, &PullRequestCache::new()).await {
                        Ok(status) if status["availability"] == "ok" => (
                            compact_pull_request(&status["pullRequest"]),
                            PULL_REQUEST_FRESH,
                        ),
                        Ok(status) if status["availability"] == "none" => {
                            (Value::Null, NO_PULL_REQUEST_FRESH)
                        }
                        _ => (Value::Null, PULL_REQUEST_RETRY),
                    };
                cache.store(key.clone(), value, ttl);
                cache.in_flight.lock().unwrap().remove(&key);
            });
        }
        value
    }

    fn store(&self, key: String, value: Value, ttl: Duration) {
        let mut entries = self.entries.lock().unwrap();
        if entries.len() >= CACHE_LIMIT {
            entries.retain(|_, entry| entry.at.elapsed() < entry.ttl);
        }
        if entries.len() >= CACHE_LIMIT {
            entries.clear();
        }
        entries.insert(
            key,
            Entry {
                at: Instant::now(),
                ttl,
                value,
            },
        );
    }

    fn clear(&self) {
        self.entries.lock().unwrap().clear();
        self.diffs.lock().unwrap().clear();
    }

    fn clear_diffs(&self) {
        self.diffs.lock().unwrap().clear();
    }

    fn cached_diff(
        &self,
        repo: &Path,
        head: &workspace_git::FileStamp,
        index: &Option<workspace_git::FileStamp>,
    ) -> Option<Value> {
        let entries = self.diffs.lock().ok()?;
        let entry = entries.get(repo)?;
        if entry.at.elapsed() < DIFF_CACHE_TTL && &entry.head == head && &entry.index == index {
            Some(entry.value.clone())
        } else {
            None
        }
    }

    fn store_diff(
        &self,
        repo: PathBuf,
        head: workspace_git::FileStamp,
        index: Option<workspace_git::FileStamp>,
        value: Value,
    ) {
        if let Ok(mut entries) = self.diffs.lock() {
            if entries.len() >= CACHE_LIMIT {
                entries.retain(|_, entry| entry.at.elapsed() < DIFF_CACHE_TTL);
            }
            if entries.len() >= CACHE_LIMIT {
                entries.clear();
            }
            entries.insert(
                repo,
                DiffEntry {
                    at: Instant::now(),
                    head,
                    index,
                    value,
                },
            );
        }
    }
}

fn shared_cache() -> &'static Arc<RowCache> {
    static CACHE: OnceLock<Arc<RowCache>> = OnceLock::new();
    CACHE.get_or_init(RowCache::new)
}

/// Forget cached pull requests, e.g. after one is created or merged from Terminal v4.
pub(crate) fn invalidate() {
    shared_cache().clear();
}

/// Forget cached short-lived diff counts after a git mutation.
pub(crate) fn invalidate_diff_cache() {
    shared_cache().clear_diffs();
}

fn compact_pull_request(summary: &Value) -> Value {
    if !summary.is_object() {
        return Value::Null;
    }
    json!({
        "number": summary["number"], "url": summary["url"], "title": summary["title"],
        "state": summary["state"], "isDraft": summary["isDraft"], "checks": summary["checks"],
    })
}

/// Parses `git diff --shortstat`; null when nothing changed.
pub(crate) fn parse_shortstat(text: &str) -> Value {
    let mut counts = (0u64, 0u64, 0u64);
    for part in text.split(',') {
        let mut words = part.split_whitespace();
        let (Some(number), Some(unit)) = (words.next(), words.next()) else {
            continue;
        };
        let Ok(number) = number.parse::<u64>() else {
            continue;
        };
        if unit.starts_with("file") {
            counts.0 = number;
        } else if unit.starts_with("insertion") {
            counts.1 = number;
        } else if unit.starts_with("deletion") {
            counts.2 = number;
        }
    }
    if counts.0 == 0 {
        return Value::Null;
    }
    json!({ "files": counts.0, "added": counts.1, "removed": counts.2 })
}

async fn diff_counts(repo: &Path, cache: &Arc<RowCache>) -> Value {
    let stamp = if workspace_git::is_git_request_scoped() {
        workspace_git::repo_head_and_index_stamp(repo)
    } else {
        None
    };
    if let Some((ref head, ref index)) = stamp {
        if let Some(cached) = cache.cached_diff(repo, head, index) {
            return cached;
        }
    }
    let args = [
        "--no-optional-locks",
        "diff",
        "HEAD",
        "--shortstat",
        "--no-ext-diff",
        "--no-textconv",
    ];
    let value = match workspace_git::git_text(repo, &args, None).await {
        Ok(text) => parse_shortstat(&text),
        Err(_) => Value::Null,
    };
    if let Some((head, index)) = stamp {
        cache.store_diff(repo.to_path_buf(), head, index, value.clone());
    }
    value
}

async fn path_details_for_repo(
    program: &str,
    path: &str,
    repo: &Path,
    cache: &Arc<RowCache>,
) -> Value {
    let (branch, diff) = tokio::join!(
        async {
            workspace_git::current_branch_cached(repo)
                .await
                .ok()
                .filter(|branch| !branch.is_empty())
        },
        diff_counts(repo, cache),
    );
    let pull_request = branch.as_ref().map_or(Value::Null, |branch| {
        cache.pull_request(program, path, format!("{}\0{branch}", repo.display()))
    });
    json!({ "branch": branch, "diff": diff, "pullRequest": pull_request })
}

async fn path_details(program: &str, path: &str, cache: &Arc<RowCache>) -> Value {
    let lookup = async {
        let repo = workspace_git::repository(path).await.ok()?;
        Some(path_details_for_repo(program, path, &repo, cache).await)
    };
    tokio::time::timeout(PATH_TIMEOUT, lookup)
        .await
        .ok()
        .flatten()
        .unwrap_or(Value::Null)
}

pub(crate) async fn row_details_resolved(
    entries: &[(String, Option<PathBuf>)],
) -> Map<String, Value> {
    let cache = shared_cache();
    stream::iter(entries.to_vec())
        .map(|(path, repo)| {
            let cache = Arc::clone(cache);
            async move {
                let details = match repo {
                    Some(repo) => tokio::time::timeout(
                        PATH_TIMEOUT,
                        path_details_for_repo("gh", &path, &repo, &cache),
                    )
                    .await
                    .unwrap_or(Value::Null),
                    None => Value::Null,
                };
                (path, details)
            }
        })
        .buffer_unordered(PATH_CONCURRENCY)
        .collect()
        .await
}

pub(crate) async fn row_details_with(
    program: &str,
    paths: &[String],
    cache: &Arc<RowCache>,
) -> Map<String, Value> {
    // Owned values keep the futures free of borrows, which axum's Send check requires.
    stream::iter(paths.to_vec())
        .map(|path| {
            let (program, cache) = (program.to_owned(), Arc::clone(cache));
            async move {
                let details = path_details(&program, &path, &cache).await;
                (path, details)
            }
        })
        .buffer_unordered(PATH_CONCURRENCY)
        .collect()
        .await
}

#[allow(dead_code)]
pub(crate) async fn row_details(paths: &[String]) -> Map<String, Value> {
    row_details_with("gh", paths, shared_cache()).await
}

// These tests run fake `gh` scripts, which need unix file modes.
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command, Stdio};

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    fn repo(commit: bool) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-b", "feature"]);
        git(dir.path(), &["config", "user.name", "t"]);
        git(dir.path(), &["config", "user.email", "t@example.test"]);
        if commit {
            std::fs::write(dir.path().join("a.txt"), "one\ntwo\nthree\n").unwrap();
            git(dir.path(), &["add", "a.txt"]);
            git(dir.path(), &["commit", "-m", "init"]);
        }
        dir
    }

    fn fake_gh(view: &str, exit: i32) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("view.json"), view).unwrap();
        let script = format!(
            "#!/bin/sh\necho \"$@\" >> \"{d}/calls.log\"\nif [ {exit} -ne 0 ]; then echo 'HTTP 401: bad credentials' >&2; exit {exit}; fi\ncat \"{d}/view.json\"\n",
            d = dir.path().display()
        );
        let program = dir.path().join("gh");
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        dir
    }

    fn calls(gh: &tempfile::TempDir) -> usize {
        std::fs::read_to_string(gh.path().join("calls.log"))
            .unwrap_or_default()
            .lines()
            .count()
    }

    async fn settle(cache: &Arc<RowCache>) {
        for _ in 0..200 {
            if cache.in_flight.lock().unwrap().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("background pull request refresh did not finish");
    }

    const OPEN: &str = r#"{"number":7,"url":"https://github.com/acme/app/pull/7","title":"Fix","state":"OPEN","isDraft":true,"headRefOid":"1111111111111111111111111111111111111111","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","reviewDecision":"","statusCheckRollup":[{"conclusion":"SUCCESS"},{"conclusion":"FAILURE"}]}"#;

    #[test]
    fn shortstat_parses_every_shape_git_prints() {
        assert_eq!(
            [
                parse_shortstat(" 3 files changed, 10 insertions(+), 2 deletions(-)"),
                parse_shortstat(" 1 file changed, 1 insertion(+)"),
                parse_shortstat(" 1 file changed, 4 deletions(-)"),
                parse_shortstat(""),
            ],
            [
                json!({"files":3,"added":10,"removed":2}),
                json!({"files":1,"added":1,"removed":0}),
                json!({"files":1,"added":0,"removed":4}),
                Value::Null,
            ]
        );
    }

    #[tokio::test]
    async fn rows_report_uncommitted_counts_and_skip_unborn_and_missing_repositories() {
        let changed = repo(true);
        std::fs::write(changed.path().join("a.txt"), "one\n2\nthree\nfour\n").unwrap();
        let clean = repo(true);
        let unborn = repo(false);
        let missing = changed.path().join("does-not-exist");
        let gh = fake_gh("", 1);
        let program = gh.path().join("gh").display().to_string();
        let paths: Vec<String> = [changed.path(), clean.path(), unborn.path(), &missing]
            .iter()
            .map(|path| path.display().to_string())
            .collect();
        let details = row_details_with(&program, &paths, &RowCache::new()).await;
        assert_eq!(
            paths
                .iter()
                .map(|path| details[path]["diff"].clone())
                .collect::<Vec<_>>(),
            vec![
                json!({"files":1,"added":2,"removed":1}),
                Value::Null,
                Value::Null,
                Value::Null,
            ]
        );
        assert!(!changed.path().join(".git/index.lock").exists());
    }

    #[tokio::test]
    async fn pull_requests_load_in_the_background_and_are_then_served_from_cache() {
        let repository = repo(true);
        let gh = fake_gh(OPEN, 0);
        let program = gh.path().join("gh").display().to_string();
        let paths = vec![repository.path().display().to_string()];
        let cache = RowCache::new();
        let first = row_details_with(&program, &paths, &cache).await;
        settle(&cache).await;
        let second = row_details_with(&program, &paths, &cache).await;
        let third = row_details_with(&program, &paths, &cache).await;
        settle(&cache).await;
        assert_eq!(
            (
                first[&paths[0]]["pullRequest"].clone(),
                second[&paths[0]]["pullRequest"].clone(),
                third[&paths[0]]["pullRequest"].clone(),
                calls(&gh),
            ),
            (
                Value::Null,
                json!({"number":7,"url":"https://github.com/acme/app/pull/7","title":"Fix","state":"OPEN","isDraft":true,"checks":{"passed":1,"failed":1,"pending":0}}),
                json!({"number":7,"url":"https://github.com/acme/app/pull/7","title":"Fix","state":"OPEN","isDraft":true,"checks":{"passed":1,"failed":1,"pending":0}}),
                1,
            )
        );
    }

    #[tokio::test]
    async fn failing_or_missing_gh_is_cached_and_not_retried_on_every_poll() {
        let repository = repo(true);
        let gh = fake_gh("", 1);
        let failing = gh.path().join("gh").display().to_string();
        let paths = vec![repository.path().display().to_string()];
        let cache = RowCache::new();
        for _ in 0..3 {
            row_details_with(&failing, &paths, &cache).await;
            settle(&cache).await;
        }
        let missing_cache = RowCache::new();
        for _ in 0..2 {
            row_details_with("gh-not-installed-for-test", &paths, &missing_cache).await;
            settle(&missing_cache).await;
        }
        assert_eq!(
            (
                calls(&gh),
                missing_cache.entries.lock().unwrap().len(),
                row_details_with(&failing, &paths, &cache).await[&paths[0]]["pullRequest"].clone(),
            ),
            (1, 1, Value::Null)
        );
    }

    #[tokio::test]
    async fn detached_heads_never_ask_github() {
        let repository = repo(true);
        git(repository.path(), &["checkout", "--detach"]);
        let gh = fake_gh(OPEN, 0);
        let program = gh.path().join("gh").display().to_string();
        let cache = RowCache::new();
        row_details_with(&program, &[repository.path().display().to_string()], &cache).await;
        settle(&cache).await;
        assert_eq!(calls(&gh), 0);
    }
}
