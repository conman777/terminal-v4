//! Structured chat adapters for the Antigravity (`agy`), Gemini, OpenCode and Grok command-line
//! agents. Each turn runs the CLI headlessly once (one process per turn, like Claude print mode),
//! reads its JSON event stream and maps it to structured session events. Arguments are always
//! passed as argv entries, never through a shell.
use super::*;
use serde_json::json;

const TURN_OUTPUT_LIMIT: usize = 4 * 1024 * 1024;
const OUTPUT_DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);
const RESULT_LIMIT: usize = 200_000;
const DIAGNOSTIC_LIMIT: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    Agy,
    Gemini,
    OpenCode,
    Grok,
}

impl Kind {
    const ALL: [Kind; 4] = [Kind::Agy, Kind::Gemini, Kind::OpenCode, Kind::Grok];

    fn id(self) -> &'static str {
        match self {
            Kind::Agy => "agy",
            Kind::Gemini => "gemini",
            Kind::OpenCode => "opencode",
            Kind::Grok => "grok",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Kind::Agy => "Antigravity",
            Kind::Gemini => "Gemini CLI",
            Kind::OpenCode => "OpenCode",
            Kind::Grok => "Grok CLI",
        }
    }
}

/// Providers with a structured chat adapter (Claude and Codex have their own modules).
pub(crate) fn is_structured_cli(id: &str) -> bool {
    matches!(
        id,
        "codex" | "claude" | "gemini" | "agy" | "opencode" | "grok"
    )
}

/// Reasoning levels the CLI accepts as a flag; empty when it has no such flag.
pub(crate) fn reasoning_levels(id: &str) -> &'static [&'static str] {
    match id {
        "agy" => &["low", "medium", "high", "xhigh", "max"],
        "grok" => &["low", "medium", "high"],
        _ => &[],
    }
}

pub(crate) fn accepts_reasoning(provider: &str, level: &str) -> bool {
    reasoning_levels(provider).contains(&level)
}

pub(super) fn providers() -> Vec<Arc<dyn StructuredProvider>> {
    Kind::ALL
        .into_iter()
        .map(|kind| Arc::new(CliStructuredProvider(kind)) as Arc<dyn StructuredProvider>)
        .collect()
}

struct CliStructuredProvider(Kind);

impl StructuredProvider for CliStructuredProvider {
    fn provider_id(&self) -> &'static str {
        self.0.id()
    }

    fn spawn(&self, options: StructuredSpawnOptions) -> Result<SpawnedStructuredProcess, String> {
        let command = crate::agent_runtime::native_command(self.0.id()).ok_or_else(|| {
            format!(
                "{} is not installed on this computer. Install it, sign in from a terminal, then try again.",
                self.0.label()
            )
        })?;
        spawn_command(command, self.0, options)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Access {
    Plan,
    Supervised,
    AutoEdit,
    Full,
}

/// Headless runs cannot ask anyone, so the access mode decides every permission up front.
fn access(options: &StructuredSpawnOptions) -> Access {
    if options.plan {
        return Access::Plan;
    }
    match options.access_mode.as_deref() {
        Some("full") => Access::Full,
        Some("supervised") => Access::Supervised,
        _ => Access::AutoEdit,
    }
}

fn flag_value<'a>(value: Option<&'a str>, field: &str) -> Result<Option<&'a str>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.starts_with('-') || value.chars().count() > 200 || value.chars().any(char::is_control)
    {
        return Err(format!("Invalid {field}"));
    }
    Ok(Some(value))
}

fn session_value(options: &StructuredSpawnOptions) -> Result<Option<&str>, String> {
    let Some(id) = flag_value(options.session_id.as_deref(), "session")? else {
        return Ok(None);
    };
    if id == "unknown"
        || !id
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || matches!(value, '-' | '_' | '.'))
    {
        return Err("Invalid session".into());
    }
    Ok(Some(id))
}

pub(super) fn validate_model(model: &str) -> Result<(), String> {
    let trimmed = model.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.len() > 200
        || model.chars().any(char::is_control)
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err("Invalid model".into());
    }
    Ok(())
}

/// `auto`/`default` mean "let the CLI choose", so no model flag is sent.
fn model_value(options: &StructuredSpawnOptions) -> Result<Option<&str>, String> {
    let Some(model) = options
        .model
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    else {
        return Ok(None);
    };
    validate_model(model)?;
    let model = model.trim();
    Ok(
        (!model.eq_ignore_ascii_case("auto") && !model.eq_ignore_ascii_case("default"))
            .then_some(model),
    )
}

fn reasoning_value(kind: Kind, options: &StructuredSpawnOptions) -> Result<Option<&str>, String> {
    match flag_value(options.reasoning.as_deref(), "reasoning level")? {
        Some(level) if accepts_reasoning(kind.id(), level) => Ok(Some(level)),
        Some(_) => Err("Unsupported reasoning level".into()),
        None => Ok(None),
    }
}

fn pair(args: &mut Vec<String>, flag: &str, value: Option<&str>) {
    if let Some(value) = value {
        args.push(flag.to_owned());
        args.push(value.to_owned());
    }
}

/// Command-line arguments for one headless turn. `fresh_session` is the id minted for a new Grok
/// conversation so it can be resumed by the next turn.
pub(super) fn args(
    kind: Kind,
    options: &StructuredSpawnOptions,
    fresh_session: Option<&str>,
) -> Result<Vec<String>, String> {
    let model = model_value(options)?;
    let session = session_value(options)?;
    let reasoning = reasoning_value(kind, options)?;
    let access = access(options);
    let mut args: Vec<String> = Vec::new();
    match kind {
        Kind::Agy => {
            args.extend(
                ["--output-format", "stream-json", "--disable-slash-commands"].map(String::from),
            );
            pair(&mut args, "--model", model);
            pair(&mut args, "--effort", reasoning);
            pair(&mut args, "--conversation", session);
            match access {
                Access::Plan => args.extend(["--mode", "plan"].map(String::from)),
                Access::AutoEdit => args.extend(["--mode", "accept-edits"].map(String::from)),
                Access::Full => args.push("--dangerously-skip-permissions".into()),
                Access::Supervised => {}
            }
            // `-p` takes the next argument as its value, so the prompt is attached to it.
            args.push(format!("-p={}", options.prompt));
        }
        Kind::Gemini => {
            args.extend(["--output-format", "stream-json", "--skip-trust"].map(String::from));
            pair(&mut args, "--model", model);
            pair(&mut args, "--resume", session);
            let mode = match access {
                Access::Plan => "plan",
                Access::Supervised => "default",
                Access::AutoEdit => "auto_edit",
                Access::Full => "yolo",
            };
            pair(&mut args, "--approval-mode", Some(mode));
            args.push(format!("--prompt={}", options.prompt));
        }
        Kind::OpenCode => {
            args.extend(["run", "--format", "json"].map(String::from));
            pair(&mut args, "--model", model);
            pair(&mut args, "--session", session);
            match access {
                Access::Plan => args.extend(["--agent", "plan"].map(String::from)),
                Access::Full => args.push("--auto".into()),
                Access::Supervised | Access::AutoEdit => {}
            }
            args.push("--".into());
            args.push(options.prompt.clone());
        }
        Kind::Grok => {
            args.extend(["--output-format", "streaming-json"].map(String::from));
            pair(&mut args, "--model", model);
            pair(&mut args, "--reasoning-effort", reasoning);
            match session {
                Some(id) => pair(&mut args, "--resume", Some(id)),
                None => pair(&mut args, "--session-id", fresh_session),
            }
            match access {
                Access::Plan => args.extend(["--permission-mode", "plan"].map(String::from)),
                Access::AutoEdit => {
                    args.extend(["--permission-mode", "acceptEdits"].map(String::from))
                }
                Access::Full => args.push("--always-approve".into()),
                Access::Supervised => {}
            }
            args.push(format!("--single={}", options.prompt));
        }
    }
    Ok(args)
}

fn text_of(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn bounded(mut text: String) -> String {
    if text.chars().count() > RESULT_LIMIT {
        text = text.chars().take(RESULT_LIMIT).collect();
        text.push_str("\n[output truncated]");
    }
    text
}

fn count(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn first_text<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| {
        value
            .get(*key)
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty())
    })
}

/// Turns one CLI's JSON event stream into structured session events, one line at a time.
pub(super) struct Mapper {
    kind: Kind,
    turn_id: Uuid,
    output_remaining: usize,
    seq: AtomicUsize,
    text: String,
    thought: String,
    thinking_blocks: usize,
    session_id: Option<String>,
    pending_session: Option<String>,
    tools: HashMap<String, String>,
    streamed: bool,
    had_error: bool,
}

impl Mapper {
    pub(super) fn new(kind: Kind) -> Self {
        Self {
            kind,
            turn_id: Uuid::new_v4(),
            output_remaining: TURN_OUTPUT_LIMIT,
            seq: AtomicUsize::new(0),
            text: String::new(),
            thought: String::new(),
            thinking_blocks: 0,
            session_id: None,
            pending_session: None,
            tools: HashMap::new(),
            streamed: false,
            had_error: false,
        }
    }

    fn next(&self) -> i64 {
        next_seq(&self.seq)
    }

    /// A session id this process was told to use. It is only announced once the CLI proves it
    /// got that far, so a run that fails at sign-in never stores an id the CLI did not create.
    pub(super) fn expect_session(&mut self, id: &str) {
        self.pending_session = Some(id.to_owned());
    }

    fn announce_expected_session(&mut self, out: &mut Vec<StructuredSessionEvent>) {
        if let Some(id) = self.pending_session.take() {
            self.start_session(out, &id);
        }
    }

    pub(super) fn start_session(&mut self, out: &mut Vec<StructuredSessionEvent>, id: &str) {
        if id.is_empty() || id == "unknown" || self.session_id.as_deref() == Some(id) {
            return;
        }
        self.session_id = Some(id.to_owned());
        out.push(StructuredSessionEvent::SessionStarted {
            ts: now_ts(),
            seq: self.next(),
            session_id: id.to_owned(),
            provider: self.kind.id().to_owned(),
        });
    }

    fn take_output<'a>(&mut self, text: &'a str) -> &'a str {
        let mut end = text.len().min(self.output_remaining);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        self.output_remaining -= end;
        &text[..end]
    }

    fn delta(&mut self, out: &mut Vec<StructuredSessionEvent>, text: &str) {
        let text = self.take_output(text);
        if text.is_empty() {
            return;
        }
        self.flush_thought(out);
        self.text.push_str(text);
        self.streamed = true;
        out.push(StructuredSessionEvent::MessageDelta {
            message_id: None,
            turn_id: None,
            ts: now_ts(),
            seq: self.next(),
            role: "assistant".into(),
            content: text.to_owned(),
        });
    }

    fn thought(&mut self, out: &mut Vec<StructuredSessionEvent>, text: &str) {
        let text = self.take_output(text);
        if text.is_empty() {
            return;
        }
        self.flush_text(out);
        self.thought.push_str(text);
    }

    fn flush_text(&mut self, out: &mut Vec<StructuredSessionEvent>) {
        if self.text.is_empty() {
            return;
        }
        out.push(StructuredSessionEvent::MessageCompleted {
            message_id: None,
            turn_id: None,
            ts: now_ts(),
            seq: self.next(),
            role: "assistant".into(),
            content: std::mem::take(&mut self.text),
        });
    }

    fn flush_thought(&mut self, out: &mut Vec<StructuredSessionEvent>) {
        let thought = std::mem::take(&mut self.thought);
        if thought.trim().is_empty() {
            return;
        }
        self.thinking_blocks += 1;
        out.push(StructuredSessionEvent::MessageCompleted {
            message_id: Some(format!(
                "{}-thinking-{}-{}",
                self.kind.id(),
                self.turn_id,
                self.thinking_blocks
            )),
            turn_id: None,
            ts: now_ts(),
            seq: self.next(),
            role: "reasoning".into(),
            content: thought,
        });
    }

    fn flush(&mut self, out: &mut Vec<StructuredSessionEvent>) {
        self.flush_thought(out);
        self.flush_text(out);
    }

    fn tool_started(
        &mut self,
        out: &mut Vec<StructuredSessionEvent>,
        call_id: &str,
        name: &str,
        input: Value,
    ) {
        if self.tools.contains_key(call_id) {
            return;
        }
        self.flush(out);
        self.tools.insert(call_id.to_owned(), name.to_owned());
        out.push(StructuredSessionEvent::ToolStarted {
            turn_id: None,
            ts: now_ts(),
            seq: self.next(),
            tool_name: name.to_owned(),
            tool_input: input,
            tool_call_id: Some(call_id.to_owned()),
        });
    }

    fn tool_completed(
        &mut self,
        out: &mut Vec<StructuredSessionEvent>,
        call_id: &str,
        fallback_name: &str,
        result: String,
        is_error: bool,
    ) {
        let name = self
            .tools
            .remove(call_id)
            .unwrap_or_else(|| fallback_name.to_owned());
        out.push(StructuredSessionEvent::ToolCompleted {
            content: None,
            turn_id: None,
            ts: now_ts(),
            seq: self.next(),
            tool_name: name,
            result: bounded(result),
            is_error,
            tool_call_id: Some(call_id.to_owned()),
        });
    }

    fn error(&mut self, out: &mut Vec<StructuredSessionEvent>, message: String) {
        self.had_error = true;
        out.push(StructuredSessionEvent::Error {
            ts: now_ts(),
            seq: self.next(),
            message,
            code: None,
        });
    }

    fn usage(
        &mut self,
        out: &mut Vec<StructuredSessionEvent>,
        input: u64,
        output: u64,
        cache_read: u64,
        cost: Option<f64>,
    ) {
        if input == 0 && output == 0 {
            return;
        }
        out.push(StructuredSessionEvent::ContextUsage {
            ts: now_ts(),
            seq: self.next(),
            turn_id: self.kind.id().to_owned(),
            usage: json!({
                "inputTokens": input,
                "outputTokens": output,
                "cacheReadTokens": cache_read,
                "contextTokens": input + output,
                "contextWindow": Value::Null,
                "costUsd": cost,
            }),
        });
    }

    /// Events for one line of CLI output.
    pub(super) fn map_line(&mut self, message: &Value) -> Vec<StructuredSessionEvent> {
        let mut out = Vec::new();
        match self.kind {
            Kind::Agy => self.agy(message, &mut out),
            Kind::Gemini => self.gemini(message, &mut out),
            Kind::OpenCode => self.opencode(message, &mut out),
            Kind::Grok => self.grok(message, &mut out),
        }
        out
    }

    /// Anything still buffered when the process ends.
    pub(super) fn finish(&mut self) -> Vec<StructuredSessionEvent> {
        let mut out = Vec::new();
        self.flush(&mut out);
        out
    }

    fn agy(&mut self, message: &Value, out: &mut Vec<StructuredSessionEvent>) {
        match message.get("event").and_then(Value::as_str) {
            Some("init") => {
                if let Some(id) = message.get("conversation_id").and_then(Value::as_str) {
                    self.start_session(out, id);
                }
            }
            Some("step_update") => {
                let step = &message["step_update"];
                match step.get("step_type").and_then(Value::as_str) {
                    Some("agent_response") => {
                        if let Some(text) = step.get("text_delta").and_then(Value::as_str) {
                            self.delta(out, text);
                        }
                    }
                    Some("tool") => self.agy_tool(step, out),
                    _ => {}
                }
            }
            Some("result") => {
                let result = &message["result"];
                if !self.streamed {
                    if let Some(response) = result.get("response").and_then(Value::as_str) {
                        self.delta(out, response);
                    }
                }
                self.flush(out);
                let usage = &result["usage"];
                self.usage(
                    out,
                    count(usage, "input_tokens") + count(usage, "cache_read_tokens"),
                    count(usage, "output_tokens"),
                    count(usage, "cache_read_tokens"),
                    None,
                );
                let status = result
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("SUCCESS");
                if !status.eq_ignore_ascii_case("success") {
                    let detail =
                        first_text(result, &["error", "message", "response"]).unwrap_or("");
                    self.error(
                        out,
                        format!("Antigravity finished with status {status}: {detail}")
                            .trim_end_matches(": ")
                            .to_owned(),
                    );
                }
            }
            Some("error") => {
                let detail = first_text(message, &["message", "error", "text"])
                    .unwrap_or("Antigravity reported an error");
                self.error(out, detail.to_owned());
            }
            _ => {}
        }
    }

    fn agy_tool(&mut self, step: &Value, out: &mut Vec<StructuredSessionEvent>) {
        let info = &step["tool_info"];
        let name = first_text(step, &["tool_name"])
            .or_else(|| first_text(info, &["name"]))
            .unwrap_or("tool")
            .to_owned();
        let conversation = step
            .get("conversation_id")
            .and_then(Value::as_str)
            .or(self.session_id.as_deref())
            .unwrap_or("agy")
            .to_owned();
        let call_id = format!(
            "{conversation}:{}",
            step.get("step_index").and_then(Value::as_u64).unwrap_or(0)
        );
        let state = step
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("ACTIVE")
            .to_ascii_uppercase();
        self.tool_started(
            out,
            &call_id,
            &name,
            info.get("parameters").cloned().unwrap_or(Value::Null),
        );
        let failed = ["ERR", "FAIL", "CANCEL", "REJECT", "DENIED"]
            .iter()
            .any(|marker| state.contains(marker));
        if failed
            || ["DONE", "COMPLETE", "SUCCESS"]
                .iter()
                .any(|marker| state.contains(marker))
        {
            self.tool_completed(out, &call_id, &name, text_of(&info["output"]), failed);
        }
    }

    fn gemini(&mut self, message: &Value, out: &mut Vec<StructuredSessionEvent>) {
        match message.get("type").and_then(Value::as_str) {
            Some("init") => {
                if let Some(id) = message.get("session_id").and_then(Value::as_str) {
                    self.start_session(out, id);
                }
            }
            Some("message") => {
                if message.get("role").and_then(Value::as_str) == Some("assistant") {
                    if let Some(text) = message.get("content").and_then(Value::as_str) {
                        self.delta(out, text);
                    }
                }
            }
            Some("tool_use") => {
                let id = first_text(message, &["tool_id"]).unwrap_or("tool");
                let name = first_text(message, &["tool_name"]).unwrap_or("tool");
                self.tool_started(
                    out,
                    id,
                    name,
                    message.get("parameters").cloned().unwrap_or(Value::Null),
                );
            }
            Some("tool_result") => {
                let id = first_text(message, &["tool_id"]).unwrap_or("tool");
                let failed = message.get("status").and_then(Value::as_str) == Some("error");
                let result = if failed {
                    first_text(&message["error"], &["message"])
                        .map(str::to_owned)
                        .unwrap_or_else(|| text_of(&message["output"]))
                } else {
                    text_of(&message["output"])
                };
                self.tool_completed(out, id, "tool", result, failed);
            }
            Some("error") => {
                // Gemini reports recoverable problems as warnings on the same event type.
                if message.get("severity").and_then(Value::as_str) != Some("warning") {
                    let detail =
                        first_text(message, &["message"]).unwrap_or("Gemini reported an error");
                    self.error(out, detail.to_owned());
                }
            }
            Some("result") => {
                self.flush(out);
                let stats = &message["stats"];
                self.usage(
                    out,
                    count(stats, "input_tokens"),
                    count(stats, "output_tokens"),
                    count(stats, "cached"),
                    None,
                );
                if message
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|status| status != "success")
                {
                    let detail = first_text(&message["error"], &["message"])
                        .unwrap_or("Gemini did not finish the request");
                    self.error(out, detail.to_owned());
                }
            }
            _ => {}
        }
    }

    fn opencode(&mut self, message: &Value, out: &mut Vec<StructuredSessionEvent>) {
        if let Some(id) = message.get("sessionID").and_then(Value::as_str) {
            self.start_session(out, id);
        }
        let part = &message["part"];
        match message.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    self.delta(out, text);
                    self.flush_text(out);
                }
            }
            Some("reasoning") => {
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    self.thought(out, text);
                    self.flush_thought(out);
                }
            }
            Some("tool_use") => {
                let state = &part["state"];
                let id = first_text(part, &["callID", "id"]).unwrap_or("tool");
                let name = first_text(part, &["tool"]).unwrap_or("tool");
                self.tool_started(
                    out,
                    id,
                    name,
                    state.get("input").cloned().unwrap_or(Value::Null),
                );
                match state.get("status").and_then(Value::as_str) {
                    Some("completed") => {
                        self.tool_completed(out, id, name, text_of(&state["output"]), false)
                    }
                    Some("error") => {
                        let detail = first_text(state, &["error"])
                            .map(str::to_owned)
                            .unwrap_or_else(|| text_of(&state["output"]));
                        self.tool_completed(out, id, name, detail, true);
                    }
                    _ => {}
                }
            }
            Some("step_finish") => {
                self.flush(out);
                let tokens = &part["tokens"];
                let cache = &tokens["cache"];
                let read = count(cache, "read");
                self.usage(
                    out,
                    count(tokens, "input") + read + count(cache, "write"),
                    count(tokens, "output"),
                    read,
                    part.get("cost").and_then(Value::as_f64),
                );
            }
            Some("error") => {
                let error = &message["error"];
                let detail = first_text(&error["data"], &["message"])
                    .or_else(|| first_text(error, &["message", "name"]))
                    .unwrap_or("OpenCode reported an error");
                self.error(out, detail.to_owned());
            }
            _ => {}
        }
    }

    /// Grok streams either ACP session updates or `{"type":"text","data":…}` lines.
    fn grok(&mut self, message: &Value, out: &mut Vec<StructuredSessionEvent>) {
        let update = if message.get("method").and_then(Value::as_str) == Some("session/update") {
            Some(&message["params"]["update"])
        } else if message.get("sessionUpdate").is_some() {
            Some(message)
        } else {
            message
                .get("update")
                .filter(|update| update.get("sessionUpdate").is_some())
        };
        if message.get("type").and_then(Value::as_str) != Some("error") {
            self.announce_expected_session(out);
        }
        if let Some(update) = update {
            self.grok_update(update, out);
            return;
        }
        match message.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = message.get("data").and_then(Value::as_str) {
                    self.delta(out, text);
                }
            }
            Some("thought") => {
                if let Some(text) = message.get("data").and_then(Value::as_str) {
                    self.thought(out, text);
                }
            }
            Some("end") => {
                self.flush(out);
                if let Some(id) = message.get("sessionId").and_then(Value::as_str) {
                    self.start_session(out, id);
                }
            }
            Some("error") => {
                let detail =
                    first_text(message, &["message", "error"]).unwrap_or("Grok reported an error");
                self.error(out, detail.to_owned());
            }
            _ => {}
        }
    }

    fn grok_update(&mut self, update: &Value, out: &mut Vec<StructuredSessionEvent>) {
        let chunk = || {
            update["content"]
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned()
        };
        match update.get("sessionUpdate").and_then(Value::as_str) {
            Some("agent_message_chunk") => self.delta(out, &chunk()),
            Some("agent_thought_chunk") => self.thought(out, &chunk()),
            Some("tool_call") => {
                let id = first_text(update, &["toolCallId"]).unwrap_or("tool");
                let name = first_text(update, &["title", "kind", "tool"]).unwrap_or("tool");
                let input = update.get("rawInput").cloned().unwrap_or(Value::Null);
                self.tool_started(out, id, name, input);
                self.grok_tool_status(update, id, name, out);
            }
            Some("tool_call_update") => {
                let id = first_text(update, &["toolCallId"]).unwrap_or("tool");
                let name = first_text(update, &["title", "kind", "tool"]).unwrap_or("tool");
                self.grok_tool_status(update, id, name, out);
            }
            _ => {}
        }
    }

    fn grok_tool_status(
        &mut self,
        update: &Value,
        id: &str,
        name: &str,
        out: &mut Vec<StructuredSessionEvent>,
    ) {
        let status = update.get("status").and_then(Value::as_str).unwrap_or("");
        let failed = matches!(status, "failed" | "error");
        if !failed && status != "completed" {
            return;
        }
        let result = update
            .get("rawOutput")
            .map(text_of)
            .filter(|text| !text.is_empty())
            .or_else(|| {
                update["content"].as_array().map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            item["content"]["text"]
                                .as_str()
                                .or_else(|| item["text"].as_str())
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                })
            })
            .unwrap_or_default();
        self.tool_completed(out, id, name, result, failed);
    }
}

struct Controller {
    label: &'static str,
    child: Arc<Mutex<Child>>,
    interrupted: Arc<AtomicBool>,
    tree: crate::process_tree::ProcessTree,
    blocked: AtomicBool,
}

impl Controller {
    async fn stop(&self) -> Result<(), String> {
        self.interrupted.store(true, Ordering::SeqCst);
        if let Err(error) = self.tree.stop(std::time::Duration::from_millis(500)).await {
            self.blocked.store(true, Ordering::SeqCst);
            return Err(format!(
                "{} process cleanup could not be confirmed: {error}",
                self.label
            ));
        }
        let reaped = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let mut child = self.child.lock().await;
            self.tree.wait(&mut child).await
        })
        .await;
        let failed = !matches!(reaped, Ok(Ok(_)));
        self.blocked.store(failed, Ordering::SeqCst);
        if failed {
            Err(format!(
                "{} exit could not be confirmed; retry Stop",
                self.label
            ))
        } else {
            Ok(())
        }
    }
}

#[async_trait]
impl StructuredProcessController for Controller {
    #[cfg(unix)]
    fn process_group(&self) -> Option<u32> {
        self.tree.owned_group_id()
    }
    fn is_blocked(&self) -> bool {
        self.blocked.load(Ordering::SeqCst)
    }

    async fn send_input(&self, _text: &str) -> Result<(), String> {
        Err(format!(
            "{} runs one turn at a time and cannot take input mid-turn",
            self.label
        ))
    }

    async fn send_approval(&self, _approved: bool) -> Result<(), String> {
        Err(format!(
            "{} approves actions up front from the chat's access mode; it cannot answer approvals mid-turn",
            self.label
        ))
    }

    async fn interrupt(&self) -> Result<(), String> {
        self.stop().await
    }

    async fn kill(&self) -> Result<(), String> {
        self.stop().await
    }
}

pub(super) fn spawn_command(
    mut command: Command,
    kind: Kind,
    options: StructuredSpawnOptions,
) -> Result<SpawnedStructuredProcess, String> {
    let resumed = session_value(&options)?.map(str::to_owned);
    let fresh = (kind == Kind::Grok && resumed.is_none()).then(|| Uuid::new_v4().to_string());
    let arguments = args(kind, &options, fresh.as_deref())?;
    // Headless Gemini appends stdin to the prompt, so no CLI gets a stdin at all.
    command
        .args(&arguments)
        .current_dir(&options.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    #[cfg(unix)]
    let tree = crate::process_tree::ProcessTree::attach_new_process_group(&child)
        .map_err(|error| format!("Could not contain {} process: {error}", kind.label()))?;
    #[cfg(not(unix))]
    let tree = crate::process_tree::ProcessTree::attach(&child)
        .map_err(|error| format!("Could not contain {} process: {error}", kind.label()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture structured provider stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture structured provider stderr".to_string())?;
    let (tx, rx) = mpsc::channel(16);
    let controller = Arc::new(Controller {
        label: kind.label(),
        child: Arc::new(Mutex::new(child)),
        interrupted: Arc::new(AtomicBool::new(false)),
        tree,
        blocked: AtomicBool::new(false),
    });
    let mut mapper = Mapper::new(kind);
    if let Some(id) = resumed.as_deref().or(fresh.as_deref()) {
        mapper.expect_session(id);
    }
    tokio::spawn(read_events(stdout, stderr, tx, controller.clone(), mapper));
    Ok(SpawnedStructuredProcess {
        controller,
        events: StructuredProcessEvents::Bounded(rx),
    })
}

async fn read_events(
    stdout: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    mut stderr: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    tx: mpsc::Sender<StructuredSessionEvent>,
    controller: Arc<Controller>,
    mapper: Mapper,
) {
    let captured_stderr = Arc::new(Mutex::new(Vec::new()));
    let captured = captured_stderr.clone();
    let mut stderr_reader = tokio::spawn(async move {
        let mut chunk = [0u8; 4096];
        while let Ok(count) = stderr.read(&mut chunk).await {
            if count == 0 {
                break;
            }
            let mut captured = captured.lock().await;
            let remaining = 4096usize.saturating_sub(captured.len());
            captured.extend_from_slice(&chunk[..count.min(remaining)]);
        }
    });
    let output_tx = tx.clone();
    let (drain_tx, mut drain_rx) = tokio::sync::oneshot::channel();
    let read_output = async move {
        let mut mapper = mapper;
        let mut reader = BufReader::new(stdout);
        let mut draining = false;
        loop {
            let read_line = read_bounded_line(&mut reader, CLAUDE_EVENT_LINE_LIMIT);
            tokio::pin!(read_line);
            // Bound waits on inherited pipes after cleanup, without timing out the event consumer.
            let line = if draining {
                tokio::time::timeout(OUTPUT_DRAIN_TIMEOUT, read_line).await?
            } else {
                tokio::select! {
                    result = &mut read_line => result,
                    _ = &mut drain_rx => {
                        draining = true;
                        tokio::time::timeout(OUTPUT_DRAIN_TIMEOUT, read_line).await?
                    }
                }
            };
            let line = match line {
                Ok(BoundedLine::Line(bytes)) => String::from_utf8_lossy(&bytes).into_owned(),
                Ok(BoundedLine::TooLong) => {
                    tracing::warn!(
                        "A CLI emitted an event larger than the supported size; it was skipped"
                    );
                    continue;
                }
                Ok(BoundedLine::Eof) | Err(_) => break,
            };
            let trimmed = line.trim();
            let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) else {
                continue;
            };
            if end <= start {
                continue;
            }
            let Ok(message) = serde_json::from_str::<Value>(&trimmed[start..=end]) else {
                continue;
            };
            for event in mapper.map_line(&message) {
                if output_tx.send(event).await.is_err() {
                    return Ok(None);
                }
            }
        }
        Ok::<_, tokio::time::error::Elapsed>(Some(mapper))
    };
    tokio::pin!(read_output);
    let wait_for_exit = async {
        loop {
            let status = {
                let mut child = controller.child.lock().await;
                controller.tree.try_wait(&mut child)
            };
            match status {
                Ok(Some(status)) => break Some(status),
                Err(_) => break None,
                Ok(None) => tokio::time::sleep(std::time::Duration::from_millis(20)).await,
            }
        }
    };
    tokio::pin!(wait_for_exit);
    let wait_for_process = async {
        tokio::select! {
            status = &mut wait_for_exit => (status, None),
            output = &mut read_output => (wait_for_exit.await, Some(output)),
        }
    };
    let (status, finished_output) = tokio::select! {
        result = wait_for_process => result,
        _ = tx.closed() => {
            let _ = controller.stop().await;
            stderr_reader.abort();
            return;
        }
    };
    // Keep reading while descendants stop: their cleanup output may exceed pipe capacity.
    let (cleanup, drained) = tokio::join!(
        async {
            let cleanup = controller
                .tree
                .stop(std::time::Duration::from_millis(500))
                .await;
            let _ = drain_tx.send(());
            cleanup
        },
        async {
            match finished_output {
                Some(output) => output,
                None => read_output.await,
            }
        }
    );
    let label = controller.label;
    let cleanup_error = cleanup
        .err()
        .map(|error| format!("{label} process cleanup could not be confirmed: {error}; retry Stop"))
        .or_else(|| {
            drained.as_ref().err().map(|_| {
                format!(
                    "{label} output is still draining; cleanup could not be confirmed; retry Stop"
                )
            })
        });
    controller
        .blocked
        .store(cleanup_error.is_some(), Ordering::SeqCst);
    let seq_source = AtomicUsize::new(1_000_000);
    if let Some(message) = cleanup_error {
        stderr_reader.abort();
        let _ = tx
            .send(StructuredSessionEvent::Error {
                ts: now_ts(),
                seq: next_seq(&seq_source),
                message,
                code: None,
            })
            .await;
        return;
    }
    let Some(mut mapper) = drained.ok().flatten() else {
        stderr_reader.abort();
        return;
    };
    for event in mapper.finish() {
        if tx.send(event).await.is_err() {
            stderr_reader.abort();
            return;
        }
    }
    // Descendants can retain stderr after the direct child exits.
    if tokio::time::timeout(std::time::Duration::from_millis(250), &mut stderr_reader)
        .await
        .is_err()
    {
        stderr_reader.abort();
    }
    let reason = if controller.interrupted.load(Ordering::SeqCst) {
        "interrupted"
    } else if status.as_ref().is_some_and(|status| status.success()) {
        "completed"
    } else {
        "error"
    };
    if reason == "error" && !mapper.had_error {
        let captured = captured_stderr.lock().await;
        let diagnostic =
            crate::session_search::safe_history_text(&String::from_utf8_lossy(&captured));
        let diagnostic: String = diagnostic.trim().chars().take(DIAGNOSTIC_LIMIT).collect();
        let message = if diagnostic.is_empty() {
            format!("{label} process exited unsuccessfully")
        } else {
            format!("{label} process exited unsuccessfully: {diagnostic}")
        };
        let mut events = Vec::new();
        mapper.error(&mut events, message);
        for event in events {
            let _ = tx.send(event).await;
        }
    }
    let session_id = mapper
        .session_id
        .clone()
        .unwrap_or_else(|| "unknown".to_owned());
    let _ = tx
        .send(StructuredSessionEvent::SessionEnded {
            ts: now_ts(),
            seq: mapper.next(),
            session_id,
            reason: reason.to_owned(),
        })
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(prompt: &str) -> StructuredSpawnOptions {
        StructuredSpawnOptions {
            extra_folders: Vec::new(),
            prompt: prompt.into(),
            cwd: ".".into(),
            session_id: None,
            model: None,
            reasoning: None,
            service_tier: None,
            access_mode: None,
            plan: false,
            turn_id: None,
            browser: None,
        }
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    /// Compact, timestamp-free description of each event so whole sequences compare in one assertion.
    fn shape(events: &[StructuredSessionEvent]) -> Vec<String> {
        events
            .iter()
            .map(|event| match event {
                StructuredSessionEvent::SessionStarted {
                    session_id,
                    provider,
                    ..
                } => {
                    format!("started:{provider}:{session_id}")
                }
                StructuredSessionEvent::SessionEnded {
                    session_id, reason, ..
                } => {
                    format!("ended:{session_id}:{reason}")
                }
                StructuredSessionEvent::MessageDelta { role, content, .. } => {
                    format!("delta:{role}:{content}")
                }
                StructuredSessionEvent::MessageCompleted { role, content, .. } => {
                    format!("completed:{role}:{content}")
                }
                StructuredSessionEvent::ToolStarted {
                    tool_name,
                    tool_input,
                    tool_call_id,
                    ..
                } => {
                    format!(
                        "tool-start:{tool_name}:{}:{tool_input}",
                        tool_call_id.clone().unwrap_or_default()
                    )
                }
                StructuredSessionEvent::ToolCompleted {
                    tool_name,
                    result,
                    is_error,
                    tool_call_id,
                    ..
                } => {
                    format!(
                        "tool-done:{tool_name}:{}:{is_error}:{result}",
                        tool_call_id.clone().unwrap_or_default()
                    )
                }
                StructuredSessionEvent::ContextUsage { usage, .. } => format!("usage:{usage}"),
                StructuredSessionEvent::Error { message, .. } => format!("error:{message}"),
                other => format!("other:{other:?}"),
            })
            .collect()
    }

    fn map_all(kind: Kind, lines: &[&str]) -> Vec<String> {
        let mut mapper = Mapper::new(kind);
        let mut events = Vec::new();
        for line in lines {
            events.extend(mapper.map_line(&serde_json::from_str(line).unwrap()));
        }
        events.extend(mapper.finish());
        shape(&events)
    }

    const AGY_INIT: &str = r#"{"event":"init","conversation_id":"79d5db28","init":{"cwd":"/tmp","tools":["run_command"],"permission_mode":"request-review"}}"#;
    const AGY_USER: &str = r#"{"event":"step_update","step_update":{"conversation_id":"79d5db28","step_index":0,"state":"DONE","step_type":"user_input"}}"#;
    const AGY_TEXT: &str = r#"{"event":"step_update","step_update":{"conversation_id":"79d5db28","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"pong\n","duration_seconds":2.85,"usage":{"input_tokens":10186,"output_tokens":25,"thinking_tokens":20,"cache_read_tokens":0,"total_tokens":10211}}}"#;
    const AGY_RESULT: &str = r#"{"event":"result","result":{"conversation_id":"79d5db28","status":"SUCCESS","response":"pong\n","duration_seconds":2.87,"num_turns":1,"usage":{"input_tokens":10186,"output_tokens":25,"thinking_tokens":20,"cache_read_tokens":0,"total_tokens":10211}}}"#;

    #[test]
    fn agy_arguments_attach_the_prompt_to_p_and_follow_the_access_mode() {
        let mut turn = options("-dash first");
        turn.model = Some("gemini-4-neon-high".into());
        turn.reasoning = Some("high".into());
        turn.session_id = Some("79d5db28-088a".into());
        turn.access_mode = Some("full".into());
        assert_eq!(
            args(Kind::Agy, &turn, None).unwrap(),
            strings(&[
                "--output-format",
                "stream-json",
                "--disable-slash-commands",
                "--model",
                "gemini-4-neon-high",
                "--effort",
                "high",
                "--conversation",
                "79d5db28-088a",
                "--dangerously-skip-permissions",
                "-p=-dash first",
            ])
        );
        let modes = [
            (Some("supervised"), false, vec![]),
            (Some("auto-edit"), false, vec!["--mode", "accept-edits"]),
            (None, false, vec!["--mode", "accept-edits"]),
            (Some("full"), true, vec!["--mode", "plan"]),
        ];
        for (mode, plan, expected) in modes {
            let mut turn = options("hi");
            turn.access_mode = mode.map(str::to_owned);
            turn.plan = plan;
            let mut want = strings(&["--output-format", "stream-json", "--disable-slash-commands"]);
            want.extend(strings(&expected));
            want.push("-p=hi".into());
            assert_eq!(
                args(Kind::Agy, &turn, None).unwrap(),
                want,
                "{mode:?} plan={plan}"
            );
        }
    }

    #[test]
    fn gemini_arguments_trust_the_workspace_and_map_access_to_approval_modes() {
        let mut turn = options("--not-a-flag");
        turn.model = Some("gemini-2.5-pro".into());
        turn.session_id = Some("sess_1".into());
        turn.access_mode = Some("full".into());
        assert_eq!(
            args(Kind::Gemini, &turn, None).unwrap(),
            strings(&[
                "--output-format",
                "stream-json",
                "--skip-trust",
                "--model",
                "gemini-2.5-pro",
                "--resume",
                "sess_1",
                "--approval-mode",
                "yolo",
                "--prompt=--not-a-flag",
            ])
        );
        for (mode, plan, approval) in [
            (Some("supervised"), false, "default"),
            (None, false, "auto_edit"),
            (Some("full"), true, "plan"),
        ] {
            let mut turn = options("hi");
            turn.access_mode = mode.map(str::to_owned);
            turn.plan = plan;
            assert_eq!(
                args(Kind::Gemini, &turn, None).unwrap(),
                strings(&[
                    "--output-format",
                    "stream-json",
                    "--skip-trust",
                    "--approval-mode",
                    approval,
                    "--prompt=hi"
                ])
            );
        }
    }

    #[test]
    fn opencode_arguments_end_option_parsing_before_the_prompt() {
        let mut turn = options("-pong; $(id)");
        turn.model = Some("anthropic/claude-sonnet".into());
        turn.session_id = Some("ses_dfd6905d1ffeV6Dx6Ho0kTVrmu".into());
        turn.access_mode = Some("full".into());
        assert_eq!(
            args(Kind::OpenCode, &turn, None).unwrap(),
            strings(&[
                "run",
                "--format",
                "json",
                "--model",
                "anthropic/claude-sonnet",
                "--session",
                "ses_dfd6905d1ffeV6Dx6Ho0kTVrmu",
                "--auto",
                "--",
                "-pong; $(id)",
            ])
        );
        let mut plan = options("look");
        plan.plan = true;
        assert_eq!(
            args(Kind::OpenCode, &plan, None).unwrap(),
            strings(&["run", "--format", "json", "--agent", "plan", "--", "look"])
        );
    }

    #[test]
    fn grok_arguments_mint_a_session_then_resume_it() {
        let fresh = "11111111-2222-4333-8444-555555555555";
        let mut turn = options("--x");
        turn.reasoning = Some("low".into());
        assert_eq!(
            args(Kind::Grok, &turn, Some(fresh)).unwrap(),
            strings(&[
                "--output-format",
                "streaming-json",
                "--reasoning-effort",
                "low",
                "--session-id",
                fresh,
                "--permission-mode",
                "acceptEdits",
                "--single=--x",
            ])
        );
        turn.session_id = Some(fresh.into());
        turn.access_mode = Some("full".into());
        assert_eq!(
            args(Kind::Grok, &turn, None).unwrap(),
            strings(&[
                "--output-format",
                "streaming-json",
                "--reasoning-effort",
                "low",
                "--resume",
                fresh,
                "--always-approve",
                "--single=--x",
            ])
        );
    }

    #[test]
    fn reasoning_message_ids_are_unique_across_turns() {
        for (kind, message) in [
            (Kind::Grok, json!({"type":"thought","data":"thinking"})),
            (
                Kind::OpenCode,
                json!({"type":"reasoning","part":{"text":"thinking"}}),
            ),
        ] {
            let reasoning_id = || {
                let mut mapper = Mapper::new(kind);
                let mut events = mapper.map_line(&message);
                events.extend(mapper.finish());
                match events.as_slice() {
                    [StructuredSessionEvent::MessageCompleted {
                        message_id: Some(id),
                        role,
                        content,
                        ..
                    }] if role == "reasoning" && content == "thinking" => id.clone(),
                    _ => panic!("Expected one reasoning message with an ID"),
                }
            };
            assert_ne!(reasoning_id(), reasoning_id());
        }
    }

    #[test]
    fn turn_output_budget_is_shared_across_flushed_blocks_and_preserves_utf8() {
        let mut mapper = Mapper::new(Kind::Grok);
        let mut events = Vec::new();
        mapper.thought(&mut events, &"a".repeat(4 * 1024 * 1024 - 3));
        mapper.delta(&mut events, "éé");
        mapper.thought(&mut events, "💭");
        mapper.delta(&mut events, "xy");
        events.extend(mapper.finish());
        let messages: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                StructuredSessionEvent::MessageCompleted { role, content, .. } => {
                    Some((role.as_str(), content.len(), content.chars().last()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            messages,
            [
                ("reasoning", 4 * 1024 * 1024 - 3, Some('a')),
                ("assistant", "éx".len(), Some('x')),
            ]
        );
    }

    #[test]
    fn auto_and_default_models_send_no_model_flag_and_bad_values_are_refused() {
        for model in ["auto", "AUTO", "default", "", "  "] {
            let mut turn = options("hi");
            turn.model = Some(model.into());
            assert!(
                !args(Kind::OpenCode, &turn, None)
                    .unwrap()
                    .contains(&"--model".to_string()),
                "{model:?}"
            );
        }
        for (field, value) in [
            ("model", "--evil"),
            ("model", "a\nb"),
            ("session", "-x"),
            ("session", "a b"),
            ("session", "unknown"),
        ] {
            let mut turn = options("hi");
            if field == "model" {
                turn.model = Some(value.into());
            } else {
                turn.session_id = Some(value.into());
            }
            assert!(args(Kind::Agy, &turn, None).is_err(), "{field}={value:?}");
        }
        let mut turn = options("hi");
        turn.reasoning = Some("extreme".into());
        assert!(args(Kind::Agy, &turn, None).is_err());
        turn.reasoning = Some("high".into());
        assert!(args(Kind::Gemini, &turn, None).is_err());
        assert!(args(Kind::OpenCode, &turn, None).is_err());
    }

    #[test]
    fn reasoning_levels_and_structured_support_match_the_adapters() {
        assert_eq!(
            (
                reasoning_levels("agy"),
                reasoning_levels("grok"),
                reasoning_levels("gemini"),
                reasoning_levels("opencode")
            ),
            (
                &["low", "medium", "high", "xhigh", "max"][..],
                &["low", "medium", "high"][..],
                &[][..],
                &[][..],
            )
        );
        assert_eq!(
            ["codex", "claude", "gemini", "agy", "opencode", "grok", "custom"]
                .map(is_structured_cli),
            [true, true, true, true, true, true, false]
        );
        assert_eq!(
            providers()
                .iter()
                .map(|provider| provider.provider_id())
                .collect::<Vec<_>>(),
            vec!["agy", "gemini", "opencode", "grok"]
        );
    }

    #[test]
    fn agy_stream_maps_session_text_and_usage_without_duplicating_the_final_response() {
        assert_eq!(
            map_all(Kind::Agy, &[AGY_INIT, AGY_USER, AGY_TEXT, AGY_RESULT]),
            vec![
                "started:agy:79d5db28".to_string(),
                "delta:assistant:pong\n".into(),
                "completed:assistant:pong\n".into(),
                r#"usage:{"cacheReadTokens":0,"contextTokens":10211,"contextWindow":null,"costUsd":null,"inputTokens":10186,"outputTokens":25}"#.into(),
            ]
        );
    }

    #[test]
    fn agy_tool_steps_start_and_complete_with_step_index_ids() {
        let active = r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"cat hello.txt"}}}}"#;
        let done = r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","duration_seconds":0.05,"tool_info":{"name":"run_command","parameters":{"CommandLine":"cat hello.txt"},"output":"hi\r\n"}}}"#;
        let failed = r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":3,"state":"ERROR","step_type":"tool","tool_name":"view_file","tool_info":{"name":"view_file","parameters":{},"output":"no such file"}}}"#;
        let reply = r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":4,"state":"DONE","step_type":"agent_response","text_delta":"hi\n"}}"#;
        assert_eq!(
            map_all(Kind::Agy, &[AGY_INIT, active, done, failed, reply]),
            vec![
                "started:agy:79d5db28".to_string(),
                r#"tool-start:run_command:c1:2:{"CommandLine":"cat hello.txt"}"#.into(),
                "tool-done:run_command:c1:2:false:hi\r\n".into(),
                "tool-start:view_file:c1:3:{}".into(),
                "tool-done:view_file:c1:3:true:no such file".into(),
                "delta:assistant:hi\n".into(),
                "completed:assistant:hi\n".into(),
            ]
        );
    }

    #[test]
    fn agy_uses_the_result_response_only_when_nothing_streamed_and_reports_failures() {
        let result = r#"{"event":"result","result":{"status":"SUCCESS","response":"only here"}}"#;
        assert_eq!(
            map_all(Kind::Agy, &[result]),
            vec![
                "delta:assistant:only here".to_string(),
                "completed:assistant:only here".into()
            ]
        );
        let failed = r#"{"event":"result","result":{"status":"ERROR","error":"quota exceeded"}}"#;
        assert_eq!(
            map_all(Kind::Agy, &[failed]),
            vec!["error:Antigravity finished with status ERROR: quota exceeded".to_string()]
        );
    }

    #[test]
    fn opencode_stream_maps_text_tools_usage_and_the_session_from_real_output() {
        let lines = [
            r#"{"type":"step_start","timestamp":1,"sessionID":"ses_dfd67a95","part":{"id":"prt_1","type":"step-start"}}"#,
            r#"{"type":"text","timestamp":2,"sessionID":"ses_dfd67a95","part":{"id":"prt_2","type":"text","text":"Running it now.","time":{"start":1,"end":2}}}"#,
            r#"{"type":"tool_use","timestamp":3,"sessionID":"ses_dfd67a95","part":{"type":"tool","tool":"bash","callID":"call_01","state":{"status":"completed","input":{"command":"cat hello.txt"},"output":"hi\n","metadata":{"exit":0},"title":"cat hello.txt"},"id":"prt_3"}}"#,
            r#"{"type":"step_finish","timestamp":4,"sessionID":"ses_dfd67a95","part":{"reason":"tool-calls","type":"step-finish","tokens":{"total":11301,"input":11162,"output":73,"reasoning":66,"cache":{"write":0,"read":0}},"cost":0.047428}}"#,
            r#"{"type":"text","timestamp":5,"sessionID":"ses_dfd67a95","part":{"id":"prt_4","type":"text","text":"hi"}}"#,
            r#"{"type":"step_finish","timestamp":6,"sessionID":"ses_dfd67a95","part":{"reason":"stop","type":"step-finish","tokens":{"total":11589,"input":198,"output":30,"reasoning":237,"cache":{"write":0,"read":11124}},"cost":0.0083568}}"#,
        ];
        assert_eq!(
            map_all(Kind::OpenCode, &lines),
            vec![
                "started:opencode:ses_dfd67a95".to_string(),
                "delta:assistant:Running it now.".into(),
                "completed:assistant:Running it now.".into(),
                r#"tool-start:bash:call_01:{"command":"cat hello.txt"}"#.into(),
                "tool-done:bash:call_01:false:hi\n".into(),
                r#"usage:{"cacheReadTokens":0,"contextTokens":11235,"contextWindow":null,"costUsd":0.047428,"inputTokens":11162,"outputTokens":73}"#.into(),
                "delta:assistant:hi".into(),
                "completed:assistant:hi".into(),
                r#"usage:{"cacheReadTokens":11124,"contextTokens":11352,"contextWindow":null,"costUsd":0.0083568,"inputTokens":11322,"outputTokens":30}"#.into(),
            ]
        );
    }

    #[test]
    fn opencode_errors_and_failed_tools_are_reported() {
        let error = r#"{"type":"error","timestamp":1,"sessionID":"ses_x","error":{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details.","ref":"err_fac9f5c6"}}}"#;
        let tool = r#"{"type":"tool_use","sessionID":"ses_x","part":{"tool":"read","callID":"c9","state":{"status":"error","input":{"filePath":"/nope"},"error":"File not found"}}}"#;
        assert_eq!(
            map_all(Kind::OpenCode, &[error, tool]),
            vec![
                "started:opencode:ses_x".to_string(),
                "error:Unexpected server error. Check server logs for details.".into(),
                r#"tool-start:read:c9:{"filePath":"/nope"}"#.into(),
                "tool-done:read:c9:true:File not found".into(),
            ]
        );
    }

    #[test]
    fn gemini_stream_maps_messages_tools_warnings_and_results() {
        let lines = [
            r#"{"type":"init","timestamp":"t","session_id":"gem-1","model":"gemini-2.5-pro"}"#,
            r#"{"type":"message","timestamp":"t","role":"user","content":"hi"}"#,
            r#"{"type":"message","timestamp":"t","role":"assistant","content":"Hel","delta":true}"#,
            r#"{"type":"message","timestamp":"t","role":"assistant","content":"lo","delta":true}"#,
            r#"{"type":"tool_use","timestamp":"t","tool_name":"read_file","tool_id":"read_1","parameters":{"path":"a.txt"}}"#,
            r#"{"type":"tool_result","timestamp":"t","tool_id":"read_1","status":"success","output":"contents"}"#,
            r#"{"type":"tool_use","timestamp":"t","tool_name":"shell","tool_id":"sh_1","parameters":{"command":"false"}}"#,
            r#"{"type":"tool_result","timestamp":"t","tool_id":"sh_1","status":"error","error":{"type":"x","message":"exit 1"}}"#,
            r#"{"type":"error","timestamp":"t","severity":"warning","message":"retrying"}"#,
            r#"{"type":"result","timestamp":"t","status":"success","stats":{"total_tokens":30,"input_tokens":20,"output_tokens":10,"cached":4}}"#,
        ];
        assert_eq!(
            map_all(Kind::Gemini, &lines),
            vec![
                "started:gemini:gem-1".to_string(),
                "delta:assistant:Hel".into(),
                "delta:assistant:lo".into(),
                "completed:assistant:Hello".into(),
                r#"tool-start:read_file:read_1:{"path":"a.txt"}"#.into(),
                "tool-done:read_file:read_1:false:contents".into(),
                r#"tool-start:shell:sh_1:{"command":"false"}"#.into(),
                "tool-done:shell:sh_1:true:exit 1".into(),
                r#"usage:{"cacheReadTokens":4,"contextTokens":30,"contextWindow":null,"costUsd":null,"inputTokens":20,"outputTokens":10}"#.into(),
            ]
        );
        let failed = r#"{"type":"result","status":"error","error":{"type":"x","message":"model overloaded"}}"#;
        assert_eq!(
            map_all(Kind::Gemini, &[failed]),
            vec!["error:model overloaded".to_string()]
        );
    }

    #[test]
    fn grok_not_signed_in_output_becomes_an_error_event() {
        let line = r#"{"type":"error","message":"Not signed in. To authenticate without a browser, run:\n  grok login --device-code"}"#;
        assert_eq!(
            map_all(Kind::Grok, &[line]),
            vec!["error:Not signed in. To authenticate without a browser, run:\n  grok login --device-code".to_string()]
        );
    }

    #[test]
    fn grok_expected_session_is_announced_by_the_first_non_error_event_only() {
        let mut mapper = Mapper::new(Kind::Grok);
        mapper.expect_session("minted-1");
        let error = mapper.map_line(&json!({"type":"error","message":"Not signed in"}));
        assert_eq!(shape(&error), vec!["error:Not signed in".to_string()]);
        let text = mapper.map_line(&json!({"type":"text","data":"hi"}));
        assert_eq!(
            shape(&text),
            vec![
                "started:grok:minted-1".to_string(),
                "delta:assistant:hi".into()
            ]
        );
        let later = mapper.map_line(&json!({"type":"text","data":"!"}));
        assert_eq!(shape(&later), vec!["delta:assistant:!".to_string()]);
    }

    #[test]
    fn grok_documented_text_stream_maps_thoughts_text_and_the_end_session() {
        let lines = [
            r#"{"type":"thought","data":"Analyzing "}"#,
            r#"{"type":"thought","data":"the tree"}"#,
            r#"{"type":"text","data":"Here's"}"#,
            r#"{"type":"text","data":" a summary"}"#,
            r#"{"type":"end","stopReason":"EndTurn","sessionId":"abc123","requestId":"xyz789"}"#,
        ];
        assert_eq!(
            map_all(Kind::Grok, &lines),
            vec![
                "completed:reasoning:Analyzing the tree".to_string(),
                "delta:assistant:Here's".into(),
                "delta:assistant: a summary".into(),
                "completed:assistant:Here's a summary".into(),
                "started:grok:abc123".into(),
            ]
        );
    }

    #[test]
    fn grok_acp_updates_map_messages_and_tool_calls_bare_or_wrapped() {
        let lines = [
            r#"{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Checking"}}"#,
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"t1","title":"Run ls","kind":"execute","rawInput":{"command":"ls"},"status":"pending"}}}"#,
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"in_progress"}}}"#,
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"a.txt"}}]}}}"#,
            r#"{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done"}}"#,
        ];
        assert_eq!(
            map_all(Kind::Grok, &lines),
            vec![
                "delta:assistant:Checking".to_string(),
                "completed:assistant:Checking".into(),
                r#"tool-start:Run ls:t1:{"command":"ls"}"#.into(),
                "tool-done:Run ls:t1:false:a.txt".into(),
                "delta:assistant:Done".into(),
                "completed:assistant:Done".into(),
            ]
        );
    }

    #[test]
    fn oversized_results_are_truncated_and_unknown_events_are_ignored() {
        let long = "x".repeat(RESULT_LIMIT + 50);
        let events = map_all(
            Kind::Gemini,
            &[
                r#"{"type":"future_event","payload":1}"#,
                &format!(
                    r#"{{"type":"tool_result","tool_id":"t","status":"success","output":"{long}"}}"#
                ),
            ],
        );
        assert_eq!(events.len(), 1);
        assert!(events[0].ends_with("[output truncated]"));
        assert_eq!(
            events[0].chars().count(),
            "tool-done:tool:t:false:".len() + RESULT_LIMIT + "\n[output truncated]".len()
        );
    }

    #[cfg(unix)]
    mod process {
        use super::*;

        async fn run(
            kind: Kind,
            script: &str,
            turn: StructuredSpawnOptions,
        ) -> (Vec<StructuredSessionEvent>, std::path::PathBuf) {
            let directory = tempfile::tempdir().unwrap().keep();
            let path = directory.join("fake-cli.sh");
            std::fs::write(&path, script).unwrap();
            let mut command = Command::new("/bin/sh");
            command.arg(&path).arg(directory.join("argv.txt"));
            let mut turn = turn;
            turn.cwd = directory.to_string_lossy().into_owned();
            let mut spawned = spawn_command(command, kind, turn).unwrap();
            let mut events = Vec::new();
            let finished = tokio::time::timeout(std::time::Duration::from_secs(20), async {
                while let Some(event) = spawned.events.recv().await {
                    let ended = matches!(event, StructuredSessionEvent::SessionEnded { .. });
                    events.push(event);
                    if ended {
                        break;
                    }
                }
            })
            .await;
            assert!(finished.is_ok(), "process did not finish: {events:?}");
            (events, directory.join("argv.txt"))
        }

        #[tokio::test]
        async fn agy_process_streams_events_with_safe_arguments_and_no_stdin() {
            let script = format!(
                "printf '%s\\n' \"$@\" > \"$1\"\n[ -t 0 ] && echo tty >> \"$1\"\ncat <<'EOF'\n{AGY_INIT}\n{AGY_TEXT}\n{AGY_RESULT}\nEOF\n"
            );
            let mut turn = options("-p evil; $(id)");
            turn.access_mode = Some("full".into());
            let (events, argv) = run(Kind::Agy, &script, turn).await;
            let argv = std::fs::read_to_string(argv).unwrap();
            assert!(argv.contains("-p=-p evil; $(id)\n"), "{argv}");
            assert!(argv.contains("--dangerously-skip-permissions\n"), "{argv}");
            assert_eq!(
                shape(&events)
                    .into_iter()
                    .filter(|line| !line.starts_with("usage:"))
                    .collect::<Vec<_>>(),
                vec![
                    "started:agy:79d5db28".to_string(),
                    "delta:assistant:pong\n".into(),
                    "completed:assistant:pong\n".into(),
                    "ended:79d5db28:completed".into(),
                ]
            );
        }

        #[tokio::test]
        async fn grok_process_announces_its_minted_session_with_its_first_output() {
            let script = "printf '%s\\n' \"$@\" > \"$1\"\nprintf '%s\\n' '{\"type\":\"text\",\"data\":\"ok\"}'\n";
            let (events, argv) = run(Kind::Grok, script, options("hello")).await;
            let argv = std::fs::read_to_string(argv).unwrap();
            let minted = argv
                .lines()
                .skip_while(|line| *line != "--session-id")
                .nth(1)
                .expect("a minted session id is passed")
                .to_owned();
            assert!(Uuid::parse_str(&minted).is_ok(), "{minted}");
            assert_eq!(
                shape(&events),
                vec![
                    format!("started:grok:{minted}"),
                    "delta:assistant:ok".to_string(),
                    "completed:assistant:ok".into(),
                    format!("ended:{minted}:completed"),
                ]
            );
        }

        #[tokio::test]
        async fn grok_failing_before_any_output_never_announces_the_minted_session() {
            let script = "printf '%s\\n' \"$@\" > \"$1\"\nprintf '%s\\n' '{\"type\":\"error\",\"message\":\"Not signed in\"}'\nexit 1\n";
            let (events, argv) = run(Kind::Grok, script, options("hello")).await;
            assert!(std::fs::read_to_string(argv)
                .unwrap()
                .contains("--session-id"));
            assert_eq!(
                shape(&events),
                vec![
                    "error:Not signed in".to_string(),
                    "ended:unknown:error".into()
                ]
            );
        }

        #[tokio::test]
        async fn a_failing_cli_reports_its_stderr_and_ends_with_an_error_reason() {
            let script = "echo 'Not signed in' >&2\nexit 3\n";
            let (events, _) = run(Kind::OpenCode, script, options("hi")).await;
            assert_eq!(
                shape(&events),
                vec![
                    "error:OpenCode process exited unsuccessfully: Not signed in".to_string(),
                    "ended:unknown:error".into(),
                ]
            );
        }

        #[tokio::test]
        async fn a_cli_that_reported_its_own_error_is_not_given_a_second_one() {
            let script = "echo '{\"type\":\"error\",\"sessionID\":\"ses_1\",\"error\":{\"name\":\"X\",\"data\":{\"message\":\"boom\"}}}'\nexit 1\n";
            let (events, _) = run(Kind::OpenCode, script, options("hi")).await;
            assert_eq!(
                shape(&events),
                vec![
                    "started:opencode:ses_1".to_string(),
                    "error:boom".into(),
                    "ended:ses_1:error".into(),
                ]
            );
        }

        #[tokio::test]
        async fn slow_event_consumer_does_not_cause_a_post_exit_drain_failure() {
            let mut command = Command::new("/bin/sh");
            command.args([
                "-c",
                r#"i=0; while [ "$i" -lt 40 ]; do echo '{"type":"text","part":{"text":"ok"}}'; i=$((i+1)); done"#,
            ]);
            let mut spawned = spawn_command(command, Kind::OpenCode, options("hello")).unwrap();
            tokio::time::sleep(OUTPUT_DRAIN_TIMEOUT + std::time::Duration::from_millis(250)).await;
            let events = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                let mut events = Vec::new();
                while let Some(event) = spawned.events.recv().await {
                    events.push(event);
                }
                events
            })
            .await
            .unwrap();
            let mut expected = ["delta:assistant:ok", "completed:assistant:ok"].repeat(40);
            expected.push("ended:unknown:completed");
            assert_eq!(shape(&events), expected);
        }

        #[tokio::test]
        async fn interrupting_stops_a_running_cli_and_rejects_mid_turn_input() {
            let directory = tempfile::tempdir().unwrap();
            let mut command = Command::new("/bin/sh");
            command.arg("-c").arg("sleep 30");
            let mut turn = options("hi");
            turn.cwd = directory.path().to_string_lossy().into_owned();
            let mut spawned = spawn_command(command, Kind::Gemini, turn).unwrap();
            assert!(spawned.controller.send_input("more").await.is_err());
            assert!(spawned.controller.send_approval(true).await.is_err());
            spawned.controller.interrupt().await.unwrap();
            let mut last = None;
            let drained = tokio::time::timeout(std::time::Duration::from_secs(20), async {
                while let Some(event) = spawned.events.recv().await {
                    last = Some(event);
                }
            })
            .await;
            assert!(drained.is_ok());
            assert_eq!(
                shape(&[last.unwrap()]),
                vec!["ended:unknown:interrupted".to_string()]
            );
        }
    }
}
