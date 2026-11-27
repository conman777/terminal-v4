//! Drafts commit messages and pull request text with a one-shot agent CLI run.
//!
//! The agent gets the change summary, a size-capped diff and the thread's latest request on
//! stdin, runs with no tools from an empty folder, and answers with a title and body. Nothing here
//! stages or changes the repository.
use super::{
    authorize_workspace_path, changed_files, file_patch, git_text, history, repository,
    resolve_ref, selective_commit, ApiError, AppState, AuthenticatedUser,
};
use axum::{extract::State, Extension, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

const PATCH_BUDGET: usize = 30_000;
const FILE_PATCH_BUDGET: usize = 8_000;
const SUMMARY_FILE_LIMIT: usize = 200;
const LOG_BUDGET: usize = 8_000;
const REQUEST_LIMIT: usize = 2_000;
const GENERATION_TIMEOUT: Duration = Duration::from_secs(120);
const OUTPUT_LIMIT: usize = 200_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Kind {
    Commit,
    PullRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GenerateInput {
    path: String,
    kind: Kind,
    files: Option<Vec<String>>,
    request: Option<String>,
    provider: Option<String>,
    model: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Generated {
    pub title: String,
    pub body: String,
}

/// Files whose contents never go to the model: generated lockfiles (noise) and likely secrets.
pub(super) fn summary_only(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    const LOCKFILES: [&str; 8] = [
        "package-lock.json",
        "npm-shrinkwrap.json",
        "yarn.lock",
        "pnpm-lock.yaml",
        "bun.lockb",
        "cargo.lock",
        "poetry.lock",
        "gemfile.lock",
    ];
    LOCKFILES.contains(&name.as_str())
        || name == ".env"
        || name.starts_with(".env.")
        || name.ends_with(".pem")
        || name.ends_with(".key")
        || name.ends_with(".p12")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.contains("credentials")
        || name.contains("secret")
}

fn clip(text: &str, limit: usize) -> (&str, bool) {
    if text.len() <= limit {
        return (text, false);
    }
    let mut end = limit;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (&text[..end], true)
}

/// One section of changes: a line per file, then as many patches as the shared budget allows.
pub(super) struct ChangeSection {
    pub heading: &'static str,
    pub files: Vec<Value>,
    pub patches: Vec<(String, String)>,
}

pub(super) fn render_changes(sections: &[ChangeSection]) -> String {
    let mut out = String::new();
    let mut budget = PATCH_BUDGET;
    for section in sections {
        if section.files.is_empty() {
            continue;
        }
        out.push_str(&format!("## {}\n", section.heading));
        for file in section.files.iter().take(SUMMARY_FILE_LIMIT) {
            let path = file["path"].as_str().unwrap_or("");
            let status = match file["status"].as_str().unwrap_or("M") {
                "?" => "A",
                other => other,
            };
            let delta = if file["binary"] == true {
                " (binary)".to_string()
            } else {
                format!(
                    " (+{} -{})",
                    file["added"].as_u64().unwrap_or(0),
                    file["removed"].as_u64().unwrap_or(0)
                )
            };
            out.push_str(&format!("{status} {path}{delta}\n"));
        }
        if section.files.len() > SUMMARY_FILE_LIMIT {
            out.push_str(&format!(
                "…and {} more files\n",
                section.files.len() - SUMMARY_FILE_LIMIT
            ));
        }
        out.push('\n');
        for (path, patch) in &section.patches {
            if budget < 200 {
                out.push_str("[remaining diffs omitted for length]\n\n");
                break;
            }
            let (text, clipped) = clip(patch, FILE_PATCH_BUDGET.min(budget));
            budget -= text.len();
            out.push_str(&format!("### {path}\n```diff\n{text}"));
            if !text.ends_with('\n') {
                out.push('\n');
            }
            if clipped {
                out.push_str("[diff truncated]\n");
            }
            out.push_str("```\n\n");
        }
    }
    out
}

pub(super) fn build_prompt(kind: Kind, request: Option<&str>, log: &str, changes: &str) -> String {
    let task = match kind {
        Kind::Commit => {
            "Write a git commit message for the staged changes below.\n\
            Use Conventional Commits: `type(scope): description`, choosing the narrowest accurate \
            type (feat, fix, refactor, docs, test, chore, perf, style, build, ci) and a scope only \
            when it is obvious. Start the description with a lowercase word and keep the subject \
            under 72 characters with no trailing period. The body briefly explains what changed \
            and why in plain sentences or short bullet points, wrapped at 72 characters; leave it \
            empty for trivial changes. Do not mention AI tools.\n\
            Reply with JSON only: {\"title\": \"<subject line>\", \"body\": \"<body>\"}."
        }
        Kind::PullRequest => {
            "Write a pull request title and description for the branch below.\n\
            Keep the title concise (under 72 characters). When the commits use Conventional \
            Commits, write the title as a Conventional Commit subject too. The description is \
            Markdown: a short summary paragraph, then a `## Changes` bullet list, then \
            `## Testing` if the changes mention tests. Do not invent results. Do not mention AI \
            tools.\n\
            Reply with JSON only: {\"title\": \"<title>\", \"body\": \"<markdown description>\"}."
        }
    };
    let mut prompt = format!("{task}\n\n");
    if let Some(request) = request.map(str::trim).filter(|value| !value.is_empty()) {
        let (request, clipped) = clip(request, REQUEST_LIMIT);
        prompt.push_str("# What the user asked the coding agent for (context only)\n");
        prompt.push_str(request);
        if clipped {
            prompt.push('…');
        }
        prompt.push_str("\n\n");
    }
    if !log.trim().is_empty() {
        prompt.push_str("# Commits on the branch\n");
        prompt.push_str(log.trim());
        prompt.push_str("\n\n");
    }
    prompt.push_str("# Changes\n");
    if changes.trim().is_empty() {
        prompt.push_str("(no file changes)\n");
    } else {
        prompt.push_str(changes);
    }
    prompt
}

fn strip_fences(text: &str) -> &str {
    let text = text.trim();
    let Some(rest) = text.strip_prefix("```") else {
        return text;
    };
    let rest = rest.split_once('\n').map_or("", |(_, body)| body);
    rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
}

fn object_text(value: &Value) -> Option<(String, String)> {
    let title = value
        .get("title")
        .or_else(|| value.get("subject"))?
        .as_str()?;
    let body = value.get("body").and_then(Value::as_str).unwrap_or("");
    Some((title.to_string(), body.to_string()))
}

fn clean_title(title: &str, limit: usize) -> String {
    let line = title
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("");
    let line = line
        .trim()
        .trim_matches(|c| c == '`' || c == '"' || c == '\'')
        .trim();
    let line = line.strip_prefix("Subject:").unwrap_or(line).trim();
    line.chars().take(limit).collect()
}

/// Reads whatever the CLI printed: a structured answer, JSON inside a result string, or plain text
/// whose first line is the title.
pub(super) fn parse_generated(kind: Kind, output: &str) -> Result<Generated, ApiError> {
    let mut text = output.trim().to_string();
    if let Ok(envelope) = serde_json::from_str::<Value>(&text) {
        if envelope.get("is_error") == Some(&Value::Bool(true)) {
            return Err(ApiError::bad_request(format!(
                "The agent could not write the text: {}",
                clip(envelope["result"].as_str().unwrap_or("unknown error"), 300).0
            )));
        }
        if let Some(found) = envelope.get("structured_output").and_then(object_text) {
            return finish(kind, found);
        }
        if let Some(found) = object_text(&envelope) {
            return finish(kind, found);
        }
        if let Some(result) = envelope.get("result").and_then(Value::as_str) {
            text = result.trim().to_string();
        }
    }
    let unfenced = strip_fences(&text);
    let candidate = match (unfenced.find('{'), unfenced.rfind('}')) {
        (Some(start), Some(end)) if start < end => &unfenced[start..=end],
        _ => "",
    };
    if let Some(found) = serde_json::from_str::<Value>(candidate)
        .ok()
        .as_ref()
        .and_then(object_text)
    {
        return finish(kind, found);
    }
    let (title, body) = unfenced.split_once('\n').unwrap_or((unfenced, ""));
    finish(kind, (title.to_string(), body.to_string()))
}

fn finish(kind: Kind, (title, body): (String, String)) -> Result<Generated, ApiError> {
    let (title_limit, total_limit): (usize, usize) = match kind {
        Kind::Commit => (100, 2000),
        Kind::PullRequest => (256, 20_000),
    };
    let title = clean_title(&title, title_limit);
    if title.is_empty() {
        return Err(ApiError::bad_request("The agent returned no text"));
    }
    let room = total_limit.saturating_sub(title.len() + 2);
    let body = clip(body.trim(), room).0.trim_end().to_string();
    Ok(Generated { title, body })
}

#[cfg_attr(test, allow(dead_code))]
fn json_schema() -> Value {
    json!({"type":"object","properties":{"title":{"type":"string"},"body":{"type":"string"}},
        "required":["title","body"],"additionalProperties":false})
}

pub(super) struct Invocation {
    pub command: tokio::process::Command,
    pub last_message: Option<PathBuf>,
    pub _workdir: tempfile::TempDir,
}

#[cfg(test)]
thread_local! {
    static TEST_GENERATOR: std::cell::RefCell<Option<(String, Vec<String>)>> =
        const { std::cell::RefCell::new(None) };
}

/// Tests run on a current-thread runtime, so a thread-local fake keeps them from racing; with no
/// fake set, generation fails rather than starting a real agent CLI.
#[cfg(test)]
pub(super) fn set_test_generator(command: Option<(String, Vec<String>)>) {
    TEST_GENERATOR.with(|slot| *slot.borrow_mut() = command);
}

fn installed(provider: &str) -> bool {
    #[cfg(test)]
    {
        let _ = provider;
        TEST_GENERATOR.with(|slot| slot.borrow().is_some())
    }
    #[cfg(not(test))]
    {
        crate::agent_runtime::native_command(provider).is_some()
    }
}

pub(super) fn choose_provider(requested: Option<&str>) -> Result<&'static str, ApiError> {
    let requested = match requested {
        Some("claude") => Some("claude"),
        Some("codex") => Some("codex"),
        _ => None,
    };
    requested
        .into_iter()
        .chain(["claude", "codex"])
        .find(|provider| installed(provider))
        .ok_or_else(|| {
            ApiError::bad_request("Install Claude Code or Codex on this host to generate text")
        })
}

fn validate_model(model: Option<&str>) -> Result<Option<&str>, ApiError> {
    match model.map(str::trim).filter(|value| !value.is_empty()) {
        Some(model)
            if model.len() > 200
                || model.starts_with('-')
                || model.chars().any(|c| c.is_control() || c.is_whitespace()) =>
        {
            Err(ApiError::bad_request("Invalid model"))
        }
        other => Ok(other),
    }
}

/// Builds the CLI run. Claude answers on stdout with a JSON envelope; Codex writes its last
/// message to a file.
pub(super) fn invocation(provider: &str, model: Option<&str>) -> Result<Invocation, ApiError> {
    let workdir =
        tempfile::tempdir().map_err(|_| ApiError::internal("Unable to prepare text generation"))?;
    #[cfg(test)]
    {
        let _ = model;
        let (program, args) = TEST_GENERATOR
            .with(|slot| slot.borrow().clone())
            .ok_or_else(|| ApiError::internal("No test text generator is configured"))?;
        let mut command = tokio::process::Command::new(program);
        command.args(args).arg(provider);
        command.current_dir(workdir.path());
        Ok(Invocation {
            command,
            last_message: None,
            _workdir: workdir,
        })
    }
    #[cfg(not(test))]
    {
        let mut command = crate::agent_runtime::native_command(provider).ok_or_else(|| {
            ApiError::bad_request(format!("{provider} is not installed on this host"))
        })?;
        command.current_dir(workdir.path());
        let mut last_message = None;
        if provider == "claude" {
            command.args([
                "-p",
                "--output-format",
                "json",
                "--model",
                model.unwrap_or("haiku"),
                "--tools",
                "",
                "--no-session-persistence",
                "--disable-slash-commands",
                "--strict-mcp-config",
                "--permission-mode",
                "dontAsk",
                "--json-schema",
                &json_schema().to_string(),
            ]);
        } else {
            let schema = workdir.path().join("schema.json");
            let answer = workdir.path().join("answer.txt");
            std::fs::write(&schema, json_schema().to_string())
                .map_err(|_| ApiError::internal("Unable to prepare text generation"))?;
            command.args([
                "exec",
                "--ephemeral",
                "--sandbox",
                "read-only",
                "--skip-git-repo-check",
                "--color",
                "never",
                "-c",
                "model_reasoning_effort=\"low\"",
            ]);
            if let Some(model) = model {
                command.args(["--model", model]);
            }
            command
                .arg("--output-schema")
                .arg(&schema)
                .arg("--output-last-message")
                .arg(&answer)
                .arg("-");
            last_message = Some(answer);
        }
        Ok(Invocation {
            command,
            last_message,
            _workdir: workdir,
        })
    }
}

pub(super) async fn run_invocation(
    mut invocation: Invocation,
    prompt: &str,
) -> Result<String, ApiError> {
    let mut child = invocation
        .command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| ApiError::bad_request("The agent CLI could not be started"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| ApiError::internal("Agent input unavailable"))?;
    let prompt = prompt.to_string();
    let writer = tokio::spawn(async move {
        let _ = stdin.write_all(prompt.as_bytes()).await;
        let _ = stdin.shutdown().await;
    });
    let output = tokio::time::timeout(GENERATION_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| ApiError::bad_request("Generating the text timed out"))?
        .map_err(|_| ApiError::internal("Unable to read the agent's answer"))?;
    let _ = writer.await;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if detail.trim().is_empty() {
            stdout
        } else {
            detail
        };
        return Err(ApiError::bad_request(format!(
            "The agent could not write the text: {}",
            clip(detail.trim(), 400).0
        )));
    }
    if let Some(answer) = &invocation.last_message {
        if let Ok(text) = std::fs::read_to_string(answer) {
            if !text.trim().is_empty() {
                return Ok(clip(&text, OUTPUT_LIMIT).0.to_string());
            }
        }
    }
    Ok(clip(&String::from_utf8_lossy(&output.stdout), OUTPUT_LIMIT)
        .0
        .to_string())
}

fn diff_args(from: &str, to: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        from,
    ]
    .map(String::from)
    .to_vec();
    args.extend(to.map(String::from));
    args
}

async fn section(
    repo: &Path,
    heading: &'static str,
    args: &[String],
    untracked: bool,
    only: Option<&[String]>,
) -> Result<ChangeSection, ApiError> {
    let (mut files, _) = changed_files(repo, args, untracked).await?;
    if let Some(only) = only {
        files.retain(|file| {
            file["path"]
                .as_str()
                .is_some_and(|path| only.iter().any(|chosen| chosen == path))
        });
    }
    let mut patches = Vec::new();
    let mut gathered = 0;
    for file in &files {
        let path = file["path"].as_str().unwrap_or_default();
        if gathered >= PATCH_BUDGET || file["binary"] == true || summary_only(path) {
            continue;
        }
        let patch = file_patch(repo, args, path, file["status"] == "?").await?;
        if let Some(text) = patch["patch"].as_str().filter(|text| !text.is_empty()) {
            gathered += text.len().min(FILE_PATCH_BUDGET);
            patches.push((path.to_string(), text.to_string()));
        }
    }
    Ok(ChangeSection {
        heading,
        files,
        patches,
    })
}

async fn branch_log(repo: &Path, range: &str) -> Result<String, ApiError> {
    let log = git_text(
        repo,
        &[
            "log",
            "-n50",
            "--no-color",
            "--format=- %s%n%b",
            range,
            "--",
        ],
        None,
    )
    .await?;
    let compact: Vec<&str> = log.lines().filter(|line| !line.trim().is_empty()).collect();
    Ok(clip(&compact.join("\n"), LOG_BUDGET).0.to_string())
}

/// The prompt for a request: pending changes for a commit; the branch's commits and diff against
/// its base, plus any pending selection, for a pull request.
pub(super) async fn prompt_for(
    path: &str,
    kind: Kind,
    files: Option<&[String]>,
    request: Option<&str>,
) -> Result<String, ApiError> {
    if let Some(files) = files {
        selective_commit::validate_selection(files)?;
    }
    let repo = repository(path).await?;
    let pending_base = history::uncommitted_base(&repo).await?;
    let pending_args = diff_args(&pending_base, None);
    let mut log = String::new();
    let mut sections = Vec::new();
    if kind == Kind::PullRequest {
        let head = resolve_ref(&repo, "HEAD").await.ok();
        let base = history::default_base(&repo).await;
        let fork = match (&head, &base) {
            (Some(head), Some(base)) => git_text(&repo, &["merge-base", base, head], None)
                .await
                .ok(),
            _ => None,
        };
        if let (Some(head), Some(fork)) = (&head, &fork) {
            log = branch_log(&repo, &format!("{fork}..{head}")).await?;
            sections.push(
                section(
                    &repo,
                    "Committed on this branch",
                    &diff_args(fork, Some(head)),
                    false,
                    None,
                )
                .await?,
            );
        }
        if files.is_some() {
            sections
                .push(section(&repo, "About to be committed", &pending_args, true, files).await?);
        }
    } else {
        sections.push(section(&repo, "Changes to commit", &pending_args, true, files).await?);
    }
    if sections.iter().all(|section| section.files.is_empty()) {
        return Err(ApiError::bad_request(match kind {
            Kind::Commit => "There are no changes to describe",
            Kind::PullRequest => "This branch has no changes to describe",
        }));
    }
    Ok(build_prompt(
        kind,
        request,
        &log,
        &render_changes(&sections),
    ))
}

pub(super) async fn generate_route(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<GenerateInput>,
) -> Result<Json<Value>, ApiError> {
    authorize_workspace_path(&state, &user, &input.path).await?;
    let model = validate_model(input.model.as_deref())?;
    let provider = choose_provider(input.provider.as_deref())?;
    let request = input
        .request
        .as_deref()
        .map(|text| clip(text, REQUEST_LIMIT).0);
    let prompt = prompt_for(&input.path, input.kind, input.files.as_deref(), request).await?;
    let output = run_invocation(invocation(provider, model)?, &prompt).await?;
    let generated = parse_generated(input.kind, &output)?;
    Ok(Json(
        json!({"title": generated.title, "body": generated.body, "provider": provider}),
    ))
}

#[cfg(test)]
mod tests {
    use super::super::integration_tests::{git, repository as test_repository};
    use super::*;

    fn generated(title: &str, body: &str) -> Generated {
        Generated {
            title: title.into(),
            body: body.into(),
        }
    }

    #[test]
    fn parses_structured_output_json_in_a_result_and_plain_text() {
        let cases = [
            (
                r#"{"type":"result","result":"","structured_output":{"title":"feat: add pane","body":"Body"}}"#,
                generated("feat: add pane", "Body"),
            ),
            (
                "{\"type\":\"result\",\"result\":\"```json\\n{\\\"title\\\": \\\"fix: x\\\", \\\"body\\\": \\\"\\\"}\\n```\"}",
                generated("fix: x", ""),
            ),
            (
                "Sure! {\"subject\": \"docs: explain\", \"body\": \"Why\"}",
                generated("docs: explain", "Why"),
            ),
            (
                "\"chore: tidy\"\n\nMoved files around.",
                generated("chore: tidy", "Moved files around."),
            ),
        ];
        for (output, expected) in cases {
            assert_eq!(
                parse_generated(Kind::Commit, output).unwrap(),
                expected,
                "{output}"
            );
        }
    }

    #[test]
    fn rejects_cli_errors_and_empty_answers_and_caps_lengths() {
        let error = parse_generated(
            Kind::Commit,
            r#"{"type":"result","is_error":true,"result":"Not logged in"}"#,
        )
        .unwrap_err();
        let empty = parse_generated(Kind::Commit, "   ").unwrap_err();
        let long = parse_generated(
            Kind::Commit,
            &json!({"title": "t".repeat(300), "body": "b".repeat(5000)}).to_string(),
        )
        .unwrap();
        assert_eq!(
            (
                error.message,
                empty.message,
                long.title.len(),
                long.title.len() + 2 + long.body.len()
            ),
            (
                "The agent could not write the text: Not logged in".to_string(),
                "The agent returned no text".to_string(),
                100,
                2000
            )
        );
    }

    #[test]
    fn keeps_lockfiles_and_secrets_out_of_the_prompt_and_caps_the_diff() {
        let files = vec![
            json!({"path":"src/app.js","status":"M","added":2,"removed":1,"binary":false}),
            json!({"path":"package-lock.json","status":"M","added":900,"removed":3,"binary":false}),
            json!({"path":"config/.env.local","status":"?","added":null,"removed":0,"binary":false}),
        ];
        let rendered = render_changes(&[ChangeSection {
            heading: "Changes to commit",
            files,
            patches: vec![(
                "src/app.js".into(),
                format!("@@ -1 +1 @@\n{}", "+x\n".repeat(5000)),
            )],
        }]);
        assert_eq!(
            (
                rendered.starts_with(
                    "## Changes to commit\nM src/app.js (+2 -1)\nM package-lock.json (+900 -3)\nA config/.env.local (+0 -0)\n"
                ),
                rendered.contains("[diff truncated]"),
                rendered.len() < FILE_PATCH_BUDGET + 400,
                ["package-lock.json", "config/.env.local", "pnpm-lock.yaml", "id_rsa", "src/app.js"]
                    .map(summary_only),
            ),
            (true, true, true, [true, true, true, true, false])
        );
    }

    #[test]
    fn prompt_asks_for_conventional_commits_and_includes_the_request() {
        let prompt = build_prompt(
            Kind::Commit,
            Some(&"Add a diff pane. ".repeat(400)),
            "",
            "## Changes to commit\nM a.js (+1 -0)\n",
        );
        assert_eq!(
            (
                prompt.contains("Conventional Commits"),
                prompt.contains(
                    "# What the user asked the coding agent for (context only)\nAdd a diff pane."
                ),
                prompt.contains("…\n\n# Changes\n## Changes to commit\nM a.js (+1 -0)"),
                prompt.contains("# Commits on the branch"),
            ),
            (true, true, true, false)
        );
    }

    #[test]
    fn provider_choice_fails_closed_without_a_test_generator() {
        set_test_generator(None);
        assert_eq!(
            choose_provider(Some("claude")).unwrap_err().message,
            "Install Claude Code or Codex on this host to generate text"
        );
        assert!(invocation("claude", None).is_err());
        set_test_generator(Some(("/bin/sh".into(), vec!["-c".into(), "true".into()])));
        assert_eq!(
            [
                choose_provider(Some("codex")),
                choose_provider(Some("gemini"))
            ]
            .map(Result::unwrap),
            ["codex", "claude"]
        );
        set_test_generator(None);
    }

    #[tokio::test]
    async fn pull_request_prompt_covers_branch_commits_and_the_pending_selection() {
        let repo = test_repository();
        let dir = repo.path();
        git(dir, &["checkout", "-b", "feature"]);
        std::fs::write(dir.join("feature.txt"), "feature\n").unwrap();
        git(dir, &["add", "feature.txt"]);
        git(dir, &["commit", "-m", "feat: add feature file"]);
        std::fs::write(dir.join("pending.txt"), "pending\n").unwrap();
        std::fs::write(dir.join("skipped.txt"), "skipped\n").unwrap();
        let prompt = prompt_for(
            dir.to_str().unwrap(),
            Kind::PullRequest,
            Some(&["pending.txt".to_string()]),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            (
                prompt.contains("# Commits on the branch\n- feat: add feature file"),
                prompt.contains("## Committed on this branch\nA feature.txt (+1 -0)"),
                prompt.contains("## About to be committed\nA pending.txt"),
                prompt.contains("+pending"),
                prompt.contains("skipped.txt"),
                git(dir, &["status", "--porcelain"]),
            ),
            (
                true,
                true,
                true,
                true,
                false,
                "?? pending.txt\n?? skipped.txt".to_string()
            )
        );
    }

    #[tokio::test]
    async fn generate_route_feeds_the_selected_diff_and_request_to_the_agent() {
        use axum::{body::Body, http::Request};
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let data = tempfile::tempdir().unwrap();
        let repo = test_repository();
        super::super::permit_roots_for_test(&[repo.path()]);
        std::fs::write(repo.path().join("note.txt"), "changed line\n").unwrap();
        std::fs::write(repo.path().join("other.txt"), "not chosen\n").unwrap();
        let captured = data.path().join("prompt.txt");
        let answer = r#"{"type":"result","result":"","structured_output":{"title":"fix(note): update the note","body":"Explains the change."}}"#;
        set_test_generator(Some((
            "/bin/sh".into(),
            vec![
                "-c".into(),
                "cat > \"$1\"; printf '%s' \"$2\"; printf '%s' \"$3\" > \"$1.provider\"".into(),
                "fake".into(),
                captured.to_str().unwrap().into(),
                answer.into(),
            ],
        )));
        let config = terminal_v4_core::AppConfig {
            data_dir: data.path().to_path_buf(),
            jwt_secret: "generate-secret".into(),
            ..Default::default()
        };
        let state = crate::state::AppState::new_with_external_auth(config, None).unwrap();
        let app = super::super::routes()
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::require_auth,
            ))
            .with_state(state);
        let token = crate::auth::issue_access_token("generate-secret", "owner", "owner");
        let body = json!({"path": repo.path(), "kind": "commit", "files": ["note.txt"],
            "request": "Please update the note", "provider": "codex"});
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/workspace/git/generate")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        set_test_generator(None);
        let status = response.status().as_u16();
        let value: Value =
            serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let prompt = std::fs::read_to_string(&captured).unwrap();
        assert_eq!(
            (
                status,
                value,
                prompt.contains("Please update the note"),
                prompt.contains("+changed line"),
                prompt.contains("other.txt"),
                std::fs::read_to_string(captured.with_extension("txt.provider")).unwrap(),
                git(repo.path(), &["status", "--porcelain"]),
            ),
            (
                200,
                json!({"title":"fix(note): update the note","body":"Explains the change.","provider":"codex"}),
                true,
                true,
                false,
                "codex".to_string(),
                "M note.txt\n?? other.txt".to_string()
            )
        );
    }
}
