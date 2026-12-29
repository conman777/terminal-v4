mod registry;

use crate::{
    agent_runtime::native_launch_command, auth::AuthenticatedUser, state::AppState, vault, ApiError,
};
use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    Extension, Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::OnceLock,
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, process::Command, sync::Mutex};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/agent/catalog", axum::routing::get(catalog))
        .route("/api/agent/auth", axum::routing::get(authentication))
        .route(
            "/api/agent/auth/{provider}/api-key",
            axum::routing::put(save_key).delete(delete_key),
        )
        .route(
            "/api/agent/providers",
            axum::routing::get(registry::list_providers),
        )
        .route(
            "/api/agent/providers/{id}",
            axum::routing::put(registry::put_provider).delete(registry::delete_provider),
        )
}
fn definitions() -> Vec<Value> {
    serde_json::from_str(include_str!("agent_provider_definitions.json"))
        .expect("checked static provider metadata")
}
fn accepts_key(provider: &str) -> bool {
    definitions().iter().any(|entry| {
        entry["id"] == provider
            && entry["auth"] != "virtual"
            && (entry["auth"] == "api-key"
                || entry["authMethods"]
                    .as_array()
                    .is_some_and(|methods| methods.contains(&json!("api-key"))))
    })
}
fn provider_name(provider: &str) -> String {
    format!("terminal-v4:provider:{provider}")
}
fn credential_database_error(error: rusqlite::Error, fallback: &str) -> ApiError {
    #[cfg(unix)]
    {
        crate::vault_admission::api_database_error(error, fallback)
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        ApiError::internal(fallback)
    }
}
fn credentials(
    state: &AppState,
    user: &AuthenticatedUser,
) -> Result<HashMap<String, String>, ApiError> {
    let cipher = vault::VaultCipher::load(&state.config().data_dir).map_err(ApiError::internal)?;
    Ok(state
        .list_vault_keys(user)
        .map_err(ApiError::internal)?
        .into_iter()
        .filter_map(|entry| {
            entry
                .key_name
                .strip_prefix("terminal-v4:provider:")
                .and_then(|id| {
                    cipher
                        .decrypt(&entry.key_value)
                        .ok()
                        .map(|secret| (id.to_owned(), secret))
                })
        })
        .collect())
}
fn mask(secret: &str) -> String {
    let suffix: String = secret
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("****{suffix}")
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApiKeyInput {
    api_key: String,
}
async fn save_key(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Path(provider): Path<String>,
    Json(input): Json<ApiKeyInput>,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Value>), ApiError> {
    if !accepts_key(&provider) {
        return Err(ApiError {
            status: StatusCode::NOT_FOUND,
            message: "Provider does not accept API keys".into(),
        });
    }
    let secret = input.api_key.trim();
    if !(8..=10000).contains(&secret.chars().count()) || secret.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "API key must be 8-10000 characters without control characters",
        ));
    }
    #[cfg(unix)]
    let _lease = crate::vault_admission::exclusive(&state.config().data_dir, &user.user_id)
        .map_err(crate::vault_admission::api_error)?;
    let encrypted = vault::VaultCipher::load(&state.config().data_dir)
        .and_then(|cipher| cipher.encrypt(secret))
        .map_err(|_| ApiError::internal("Could not encrypt credential"))?;
    let name = provider_name(&provider);
    let mut database = state.lock_db().map_err(ApiError::internal)?;
    let transaction = database
        .transaction()
        .map_err(|error| credential_database_error(error, "Could not save credential"))?;
    transaction
        .execute(
            "DELETE FROM api_key_vault WHERE user_id=?1 AND key_name=?2",
            rusqlite::params![user.user_id, name],
        )
        .map_err(|error| credential_database_error(error, "Could not save credential"))?;
    transaction.execute("INSERT INTO api_key_vault (id,user_id,key_name,key_value,created_at) VALUES (?1,?2,?3,?4,?5)",rusqlite::params![uuid::Uuid::new_v4().to_string(),user.user_id,name,encrypted,crate::iso_timestamp()]).map_err(|error| credential_database_error(error, "Could not save credential"))?;
    transaction
        .commit()
        .map_err(|error| credential_database_error(error, "Could not save credential"))?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({"provider":provider,"configured":true,"masked":mask(secret)})),
    ))
}
async fn delete_key(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Path(provider): Path<String>,
) -> Result<StatusCode, ApiError> {
    if !accepts_key(&provider) {
        return Err(ApiError {
            status: StatusCode::NOT_FOUND,
            message: "Provider does not accept API keys".into(),
        });
    }
    #[cfg(unix)]
    let _lease = crate::vault_admission::exclusive(&state.config().data_dir, &user.user_id)
        .map_err(crate::vault_admission::api_error)?;
    state
        .lock_db()
        .map_err(ApiError::internal)?
        .execute(
            "DELETE FROM api_key_vault WHERE user_id=?1 AND key_name=?2",
            rusqlite::params![user.user_id, provider_name(&provider)],
        )
        .map_err(|error| credential_database_error(error, "Could not remove credential"))?;
    Ok(StatusCode::NO_CONTENT)
}
fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}
fn read_bounded(path: PathBuf, limit: u64) -> Option<String> {
    if std::fs::metadata(&path).ok()?.len() > limit {
        return None;
    }
    std::fs::read_to_string(path).ok()
}
const CLI_MODELS_CACHE_TTL: Duration = Duration::from_secs(300);
const CLI_MODELS_FAILURE_TTL: Duration = Duration::from_secs(30);
const CLI_MODELS_TIMEOUT: Duration = Duration::from_secs(2);

const CLI_MODELS_STDOUT_LIMIT: u64 = 256 * 1024;

#[derive(Default)]
struct CliModelDiscovery {
    last_probe: Option<Instant>,
    cached: Option<(Instant, Vec<Value>)>,
}

impl CliModelDiscovery {
    async fn discover(
        state: &Mutex<Self>,
        provider: &str,
        refresh: bool,
        make_command: impl FnOnce() -> Option<Command>,
    ) -> Vec<Value> {
        let requested_at = Instant::now();
        let mut state = state.lock().await;
        if let Some((fetched_at, cached)) = &state.cached {
            if (!refresh && fetched_at.elapsed() < CLI_MODELS_CACHE_TTL)
                || *fetched_at > requested_at
            {
                return cached.clone();
            }
        }
        // A recent or concurrent failed probe also satisfies non-refresh requests for a short cooldown.
        if state.last_probe.is_some_and(|finished| {
            finished > requested_at || (!refresh && finished.elapsed() < CLI_MODELS_FAILURE_TTL)
        }) {
            return Vec::new();
        }
        let models = match make_command() {
            Some(command) => probe_cli_models(provider, command).await,
            None => Vec::new(),
        };
        let finished = Instant::now();
        state.last_probe = Some(finished);
        if !models.is_empty() {
            state.cached = Some((finished, models.clone()));
        }
        models
    }
}

fn parse_cli_model_lines(provider: &str, stdout: &str) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut results = Vec::new();
    for raw in stdout.lines() {
        let line = raw.trim();
        if line.is_empty()
            || line.starts_with("Fetching")
            || line.starts_with("Error:")
            || line.starts_with("You are not")
            || line.starts_with("Available")
            || line.starts_with("Default model:")
        {
            continue;
        }
        let (candidate, is_default) = if let Some(rest) = line.strip_prefix("* ") {
            (rest.trim(), true)
        } else if let Some(rest) = line.strip_prefix("- ") {
            (rest.trim(), false)
        } else {
            (line, false)
        };
        let id = candidate
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim_end_matches(',');
        if id.is_empty()
            || id.len() > 200
            || !id.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.' | ':' | '~')
            })
            || (provider == "opencode" && !id.contains('/'))
            || !seen.insert(id.to_owned())
        {
            continue;
        }
        let mut entry = json!({"id": id, "label": id});
        if is_default {
            entry["default"] = json!(true);
        }
        results.push(entry);
        if results.len() >= 100 {
            break;
        }
    }
    results
}

async fn discover_cli_models(provider: &str, refresh: bool) -> Vec<Value> {
    static PROBES: OnceLock<HashMap<&'static str, Mutex<CliModelDiscovery>>> = OnceLock::new();
    let probes = PROBES.get_or_init(|| {
        ["opencode", "grok", "agy"]
            .into_iter()
            .map(|id| (id, Mutex::default()))
            .collect()
    });
    let Some(state) = probes.get(provider) else {
        return Vec::new();
    };
    CliModelDiscovery::discover(state, provider, refresh, || {
        crate::agent_runtime::native_command(provider)
    })
    .await
}

async fn probe_cli_models(provider: &str, mut command: Command) -> Vec<Value> {
    command
        .arg("models")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);

    let probe = async {
        let mut child = command.spawn().ok()?;
        let mut stdout = Vec::new();
        child
            .stdout
            .take()?
            .take(CLI_MODELS_STDOUT_LIMIT)
            .read_to_end(&mut stdout)
            .await
            .ok()?;
        let status = child.wait().await.ok()?;
        (status.success() && (stdout.len() as u64) < CLI_MODELS_STDOUT_LIMIT).then_some(stdout)
    };
    match tokio::time::timeout(CLI_MODELS_TIMEOUT, probe).await {
        Ok(Some(stdout)) => parse_cli_model_lines(provider, &String::from_utf8_lossy(&stdout)),
        _ => Vec::new(),
    }
}

fn merge_models(mut base: Vec<Value>, extra: Vec<Value>) -> Value {
    let mut seen: std::collections::HashSet<String> = base
        .iter()
        .filter_map(|item| item["id"].as_str().map(str::to_owned))
        .collect();
    for item in extra {
        if let Some(id) = item["id"].as_str() {
            if seen.insert(id.to_owned()) {
                base.push(item);
            }
        }
    }
    Value::Array(base)
}

fn static_models(provider: &str) -> Vec<Value> {
    if provider == "codex" {
        if let Some(codex_home) = std::env::var_os("CODEX_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| home().map(|home| home.join(".codex")))
        {
            if let Some(cache) = read_bounded(codex_home.join("models_cache.json"), 2_000_000)
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            {
                if let Some(models) = cache["models"].as_array() {
                    let selected =
                        read_bounded(codex_home.join("config.toml"), 100_000).and_then(|config| {
                            config.lines().find_map(|line| {
                                line.trim()
                                    .strip_prefix("model =")
                                    .map(|value| value.trim().trim_matches(['\"', '\'']).to_owned())
                            })
                        });
                    let visible:Vec<_>=models.iter().filter(|model|model["visibility"]!="hide").filter_map(|model|model["slug"].as_str().filter(|slug|slug.len()<=200).map(|slug|{
                        let mut entry = json!({"id":slug,"label":model["display_name"].as_str().unwrap_or(slug),"default":selected.as_deref()==Some(slug)});
                        if let Some(levels) = model["supported_reasoning_levels"].as_array() {
                            entry["reasoningLevels"] = json!(levels.iter().filter_map(|level| level["effort"].as_str()).filter(|level| matches!(*level, "low" | "medium" | "high" | "xhigh" | "max" | "ultra")).collect::<Vec<_>>());
                        }
                        if let Some(default) = model["default_reasoning_level"].as_str() { entry["defaultReasoning"] = json!(default); }
                        entry
                    })).take(100).collect();
                    if !visible.is_empty() {
                        return visible;
                    }
                }
            }
        }
        return Vec::new();
    }
    if provider == "claude" {
        return vec![
            json!({"id":"sonnet","label":"Sonnet (default)","default":true}),
            json!({"id":"claude-sonnet-5-5","label":"Claude Sonnet 5.5"}),
            json!({"id":"claude-sonnet-5","label":"Claude Sonnet 5"}),
            json!({"id":"claude-sonnet-4-6","label":"Claude Sonnet 4.6"}),
            json!({"id":"opus","label":"Opus"}),
            json!({"id":"claude-opus-4-6","label":"Claude Opus 4.6"}),
            json!({"id":"haiku","label":"Haiku"}),
        ];
    }
    if provider == "gemini" {
        return vec![
            json!({"id":"auto","label":"Auto","default":true}),
            json!({"id":"gemini-2.5-pro","label":"Gemini 2.5 Pro"}),
            json!({"id":"gemini-2.5-flash","label":"Gemini 2.5 Flash"}),
            json!({"id":"gemini-3-pro-preview","label":"Gemini 3 Pro Preview"}),
        ];
    }
    if provider == "agy" {
        return vec![
            json!({"id":"auto","label":"Auto","default":true}),
            json!({"id":"gemini-4-neon","label":"Gemini 4 Neon"}),
            json!({"id":"gemini-4-carbon","label":"Gemini 4 Carbon"}),
            json!({"id":"gemini-4-argon","label":"Gemini 4 Argon"}),
            json!({"id":"gemini-4-hydrogen","label":"Gemini 4 Hydrogen"}),
            json!({"id":"gemini-pro-orchestrator-neon","label":"Orchestrator (Neon)"}),
            json!({"id":"gemini-pro-orchestrator","label":"Orchestrator (Carbon)"}),
            json!({"id":"gemini-pro-orchestrator-argon","label":"Orchestrator (Argon)"}),
            json!({"id":"gemini-3.8-flash","label":"Gemini 3.8 Flash"}),
            json!({"id":"claude-sonnet-5-5","label":"Claude Sonnet 5.5"}),
            json!({"id":"claude-sonnet-5","label":"Claude Sonnet 5"}),
            json!({"id":"claude-opus-4-6","label":"Claude Opus 4.6"}),
        ];
    }
    if provider == "grok" {
        return vec![
            json!({"id":"auto","label":"Auto","default":true}),
            json!({"id":"grok-4.6","label":"Grok 4.6"}),
            json!({"id":"grok-4.5","label":"Grok 4.5"}),
        ];
    }
    if provider == "opencode" {
        return vec![json!({"id":"auto","label":"Auto","default":true})];
    }
    Vec::new()
}

async fn cli_entry(cli: &registry::Cli, refresh: bool) -> Value {
    let provider = cli.id.as_str();
    let structured = cli.structured();
    let reasoning: Vec<&str> = if ["codex", "claude"].contains(&provider) {
        vec!["low", "medium", "high", "xhigh", "max"]
    } else {
        crate::structured::cli_providers::reasoning_levels(provider).to_vec()
    };
    let model_list = if cli.custom {
        json!([])
    } else {
        let base = static_models(provider);
        let discovered = if cli.installed {
            discover_cli_models(provider, refresh).await
        } else {
            Vec::new()
        };
        merge_models(base, discovered)
    };
    json!({"id":provider,"label":cli.label,"kind":"cli","command":cli.command,"launchCommand":cli.launch_command,"launchArgs":cli.launch_args,"loginCommand":cli.login_command,"custom":cli.custom,"enabled":cli.enabled,"installed":cli.installed,"hostShell":if cfg!(windows){"cmd"}else{"posix"},"available":cli.available(),"authenticated":cli.authenticated,"status":cli.status(),"models":model_list,"reasoningLevels":reasoning,"runtime":if provider=="codex"{Some("codex")}else{None},"help":cli.help,"capabilities":{"tools":true,"nativeRuntime":!cli.custom,"structured":structured,"durableTasks":(["codex","claude"].contains(&provider)),"learning":false,"authenticationStatus":"unknown"}})
}
fn with_provider_kind(mut entry: Value, kind: &str) -> Value {
    entry["kind"] = json!(kind);
    entry["enabled"] = json!(true);
    entry["installed"] = json!(true);
    entry["loginCommand"] = Value::Null;
    entry["launchArgs"] = Value::Null;
    entry["custom"] = json!(false);
    entry
}
#[derive(Deserialize, Default)]
struct CatalogQuery {
    refresh: Option<bool>,
}

async fn catalog(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Query(query): Query<CatalogQuery>,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Value>), ApiError> {
    let refresh = query.refresh.unwrap_or(false);
    let credentials = credentials(&state, &user)?;
    let preferences = registry::load_preferences(&state, &user)?;
    let clis = registry::all_clis(&preferences);
    let mut agents =
        futures_util::future::join_all(clis.iter().map(|cli| cli_entry(cli, refresh))).await;
    for definition in definitions() {
        let id = definition["id"].as_str().unwrap_or_default();
        let configured = credentials.contains_key(id);
        let compatible = crate::v4_agent::supports(id);
        // Providers without a V4 adapter can never start here, so they are not offered at all.
        if !compatible {
            continue;
        }
        let runtime_available = compatible;
        let launch = std::env::current_exe().ok().and_then(|executable| {
            let mut command = tokio::process::Command::new(executable);
            command.args([
                "agent",
                "--owner-hex",
                &hex::encode(user.user_id.as_bytes()),
            ]);
            native_launch_command(&command)
        });
        let available = runtime_available && configured && launch.is_some();
        agents.push(with_provider_kind(json!({"id":id,"label":definition["label"],"command":"terminal-v4-api","launchCommand":if compatible{launch}else{None},"hostShell":if cfg!(windows){"cmd"}else{"posix"},"runtime":if compatible{"v4"}else{"unavailable"},"available":available,"runtimeAvailable":runtime_available,"authenticated":null,"configured":configured,"status":if !compatible{"unsupported"}else if !runtime_available{"not-installed"}else if !configured{"not-configured"}else{"ready"},"models":crate::v4_agent::catalog_models(id),"reasoningLevels":crate::v4_agent::reasoning_levels(id),"capabilities":{"tools":compatible,"nativeRuntime":compatible,"structured":compatible,"durableTasks":crate::v4_agent::supports_tasks(id),"learning":compatible,"authenticationStatus":"unknown"},"help":if compatible{"Runs in V4’s own tool runtime using this account’s encrypted API key. Workspace files are available; each shell command requires approval."}else{"This provider needs an adapter or additional account configuration; it cannot launch from this host yet."}}), "api"));
    }
    #[cfg(unix)]
    {
        use crate::v4_agent::profile::Binding;
        use terminal_v4_provider_connections::Transport;
        let profiles = state
            .provider_connections()
            .public_profiles_with_published_inventory(&user)
            .await
            .map_err(|_| ApiError::internal("Saved provider connections are unavailable"))?;
        for profile in profiles["profiles"]
            .as_array()
            .ok_or_else(|| ApiError::internal("Saved provider metadata is unavailable"))?
        {
            let profile_id = profile["profileId"]
                .as_str()
                .ok_or_else(|| ApiError::internal("Saved connection ID is unavailable"))?;
            let revision = profile["revision"]
                .as_str()
                .ok_or_else(|| ApiError::internal("Saved connection revision is unavailable"))?;
            let transport = match profile["transport"].as_str() {
                Some("openai-chat") => Transport::OpenAiChat,
                Some("openai-responses") => Transport::OpenAiResponses,
                _ => {
                    return Err(ApiError::internal(
                        "Saved connection protocol is unavailable",
                    ))
                }
            };
            let id = Binding::provider_id(profile_id, revision, transport);
            if Binding::parse(&id).is_none() {
                return Err(ApiError::internal("Saved connection identity is invalid"));
            }
            let ready = profile["activation"] == "ready"
                && matches!(
                    profile["credentialState"].as_str(),
                    Some("configured" | "not-required")
                );
            let name = match (profile["provider"].as_str(), profile["mode"].as_str()) {
                (Some("lmstudio"), _) => "LM Studio local",
                (Some("actual"), Some("relay")) => "Actual relay",
                _ => "Actual local",
            };
            let inventory = &profile["modelInventory"];
            let models = inventory["models"]
                .as_array()
                .map(|models| {
                    models
                        .iter()
                        .map(|model| {
                            json!({"id":model["id"],"label":model["label"],"imageInput":false,
                    "reasoningLevels":[],"discoveryMetadata":model})
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            agents.push(with_provider_kind(json!({"id":id,"label":format!("{name} · {}",&profile_id[profile_id.len().saturating_sub(8)..]),"runtime":"v4","available":ready,"runtimeAvailable":true,"configured":ready,"status":if ready{"ready"}else{"cleanup-pending"},"launchCommand":null,"models":models,"modelInventory":inventory,"reasoningLevels":[],"connectionProfile":{"profileId":profile_id,"revision":revision,"transport":profile["transport"]},"capabilities":{"tools":true,"nativeRuntime":true,"structured":true,"durableTasks":false,"cli":false,"imageInput":false,"learning":true},"help":"Choose a model supported by this saved connection. Runs in a V4 conversation."}), "connection"));
        }
    }
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({"defaultAgent":"codex","agents":agents})),
    ))
}
async fn authentication(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Value>), ApiError> {
    let credentials = credentials(&state, &user)?;
    let preferences = registry::load_preferences(&state, &user)?;
    let mut providers: Vec<Value> = registry::all_clis(&preferences)
        .iter()
        .filter(|cli| !cli.custom)
        .map(|cli| {
            let help = match cli.id.as_str() {
                "codex" => Some("Sign in using the native Codex CLI.".to_owned()),
                "claude" => Some("Sign in using the native Claude CLI.".to_owned()),
                "gemini" => None,
                _ => cli.help.clone(),
            };
            json!({"id":cli.id,"label":cli.label,"methods":["oauth"],"command":cli.login_command,"help":help,"configured":null,"authenticated":cli.authenticated})
        })
        .collect();
    for definition in definitions() {
        let id = definition["id"].as_str().unwrap_or_default();
        let credential = credentials.get(id);
        let methods = definition
            .get("authMethods")
            .cloned()
            .unwrap_or_else(|| json!([definition["auth"]]));
        providers.push(json!({"id":id,"label":definition["label"],"methods":methods,"command":definition.get("oauthCommand").or_else(||definition.get("command")),"help":definition.get("oauthHelp").or_else(||definition.get("commandHelp")),"status":if credential.is_some(){"ready"}else{"not-configured"},"configured":credential.is_some(),"masked":credential.map(|secret|mask(secret)),"models":definition["models"].as_array().map(Vec::len).unwrap_or(0)}));
    }
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({"providers":providers})),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{issue_access_token, require_auth, AuthenticatedUser};
    use axum::{
        body::Body,
        http::{Request, StatusCode},
        middleware,
    };
    use terminal_v4_core::AppConfig;
    use tower::ServiceExt;

    fn state() -> AppState {
        AppState::new(AppConfig {
            data_dir: tempfile::tempdir().unwrap().keep(),
            jwt_secret: "catalog-test".into(),
            ..Default::default()
        })
        .unwrap()
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn provider_key_save_and_delete_report_busy_during_owner_image_request() {
        let state = state();
        let app = router(state.clone());
        let lease = crate::vault_admission::shared(&state.config().data_dir, "owner").unwrap();
        for (method, body) in [
            ("PUT", r#"{"apiKey":"synthetic-credential"}"#),
            ("DELETE", ""),
        ] {
            let response = app
                .clone()
                .oneshot(request(
                    method,
                    "/api/agent/auth/openai-api/api-key",
                    Some("owner"),
                    body,
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CONFLICT);
            assert_eq!(json(response).await["error"], crate::vault_admission::BUSY);
        }
        drop(lease);
        let response = app
            .oneshot(request(
                "PUT",
                "/api/agent/auth/openai-api/api-key",
                Some("owner"),
                r#"{"apiKey":"synthetic-credential"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn saved_profile_catalog_is_owner_scoped_revision_bound_and_structured_only() {
        use crate::v4_agent::profile::Binding;
        use terminal_v4_provider_connections::Transport;
        let state = state();
        let user = AuthenticatedUser {
            user_id: "owner".into(),
            username: "owner".into(),
        };
        let profile = "10000000-0000-4000-8000-000000000001";
        let connection_routes = crate::provider_connections::routes()
            .route_layer(middleware::from_fn_with_state(state.clone(), require_auth))
            .with_state(state.clone());
        let body = serde_json::json!({"operationId":"60000000-0000-4000-8000-000000000001","expectedRevision":null,"provider":"lmstudio","mode":"local","baseUrl":"http://127.0.0.1:9/v1","auth":{"type":"bearer","credentialAction":"replace","secret":"synthetic-catalog-profile-secret"}});
        let saved = connection_routes
            .oneshot(request(
                "PUT",
                &format!("/api/agent/connections/{profile}"),
                Some(&user.user_id),
                &body.to_string(),
            ))
            .await
            .unwrap();
        assert_eq!(saved.status(), StatusCode::OK);
        let saved = json(saved).await;
        let id = Binding::provider_id(
            profile,
            saved["savedRevision"].as_str().unwrap(),
            Transport::OpenAiChat,
        );
        let owner = json(
            router(state.clone())
                .oneshot(request("GET", "/api/agent/catalog", Some("owner"), ""))
                .await
                .unwrap(),
        )
        .await;
        let other = json(
            router(state.clone())
                .oneshot(request("GET", "/api/agent/catalog", Some("other"), ""))
                .await
                .unwrap(),
        )
        .await;
        let agent = owner["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent["id"] == id)
            .expect("saved profile missing from model catalog");
        assert_eq!(agent["runtime"], "v4");
        assert_eq!(agent["available"], true);
        assert_eq!(agent["capabilities"]["structured"], true);
        assert_eq!(agent["capabilities"]["durableTasks"], false);
        assert_eq!(agent["launchCommand"], Value::Null);
        assert_eq!(agent["models"], serde_json::json!([]));
        assert_eq!(agent["reasoningLevels"], serde_json::json!([]));
        assert!(!other["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|agent| agent["id"] == id));
        assert!(!owner
            .to_string()
            .contains("synthetic-catalog-profile-secret"));
        assert!(state.provider_connections().shutdown().await);
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn saved_profile_catalog_projects_published_inventory_without_discovery_dispatch() {
        use crate::v4_agent::profile::Binding;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use terminal_v4_provider_connections::Transport;
        let count = Arc::new(AtomicUsize::new(0));
        let observed = count.clone();
        let fixture = Router::new().route(
            "/v1/models",
            axum::routing::get(move || {
                observed.fetch_add(1, Ordering::SeqCst);
                async { Json(serde_json::json!({"data":[{"id":"own-discovered-selection"}]})) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let fixture = tokio::spawn(async move {
            axum::serve(listener, fixture)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await
                .unwrap();
        });
        let state = state();
        let connections = crate::provider_connections::routes()
            .route_layer(middleware::from_fn_with_state(state.clone(), require_auth))
            .with_state(state.clone());
        let profile = "10000000-0000-4000-8000-000000000001";
        let discovery = "50000000-0000-4000-8000-000000000001";
        let input = serde_json::json!({"operationId":"60000000-0000-4000-8000-000000000001","expectedRevision":null,"provider":"actual","mode":"local","baseUrl":base,"auth":{"type":"none"}});
        let saved = connections
            .clone()
            .oneshot(request(
                "PUT",
                &format!("/api/agent/connections/{profile}"),
                Some("owner"),
                &input.to_string(),
            ))
            .await
            .unwrap();
        assert_eq!(saved.status(), StatusCode::OK);
        let saved = json(saved).await;
        let id = Binding::provider_id(
            profile,
            saved["savedRevision"].as_str().unwrap(),
            Transport::OpenAiResponses,
        );
        for route in ["/api/agent/catalog", "/api/agent/catalog?refresh=true"] {
            let response = router(state.clone())
                .oneshot(request("GET", route, Some("owner"), ""))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body = json(response).await;
            let agent = body["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["id"] == id)
                .unwrap();
            assert_eq!(agent["models"], serde_json::json!([]));
            assert_eq!(agent["modelInventory"], Value::Null);
        }
        assert_eq!(count.load(Ordering::SeqCst), 0);
        let response = connections
            .clone()
            .oneshot(request(
                "POST",
                &format!("/api/agent/connections/{profile}/discoveries"),
                Some("owner"),
                &serde_json::json!({"requestId":discovery}).to_string(),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
        loop {
            let response = connections
                .clone()
                .oneshot(request(
                    "GET",
                    &format!("/api/agent/connection-discoveries/{discovery}"),
                    Some("owner"),
                    "",
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let job = json(response).await;
            if job["status"] == "succeeded" && job["cleanupPending"] == false {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "discovery did not settle: {job}"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let response = router(state.clone())
            .oneshot(request(
                "GET",
                "/api/agent/catalog?refresh=true",
                Some("owner"),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = json(response).await;
        let agent = body["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["id"] == id)
            .unwrap();
        assert_eq!(agent["models"][0]["id"], "own-discovered-selection");
        assert_eq!(agent["models"][0]["imageInput"], false);
        assert_eq!(
            agent["models"][0]["discoveryMetadata"]["imageInput"],
            Value::Null
        );
        assert_eq!(agent["modelInventory"]["source"], "published-discovery");
        assert_eq!(
            agent["modelInventory"]["receipt"]["inferenceVerified"],
            false
        );
        assert_eq!(agent["capabilities"]["imageInput"], false);
        assert_eq!(agent["capabilities"]["cli"], false);
        assert_eq!(agent["capabilities"]["durableTasks"], false);
        assert_eq!(agent["reasoningLevels"], serde_json::json!([]));
        assert_eq!(count.load(Ordering::SeqCst), 1);
        let other = json(
            router(state.clone())
                .oneshot(request(
                    "GET",
                    "/api/agent/catalog?refresh=true",
                    Some("other"),
                    "",
                ))
                .await
                .unwrap(),
        )
        .await;
        assert!(!other["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|agent| agent["id"] == id));
        let profiles = json(
            connections
                .clone()
                .oneshot(request("GET", "/api/agent/connections", Some("owner"), ""))
                .await
                .unwrap(),
        )
        .await;
        assert!(profiles["profiles"][0].get("modelInventory").is_none());
        let mut changed = input;
        changed["operationId"] = serde_json::json!("60000000-0000-4000-8000-000000000002");
        changed["expectedRevision"] = saved["savedRevision"].clone();
        let response = connections
            .clone()
            .oneshot(request(
                "PUT",
                &format!("/api/agent/connections/{profile}"),
                Some("owner"),
                &changed.to_string(),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let changed = json(response).await;
        let next_id = Binding::provider_id(
            profile,
            changed["savedRevision"].as_str().unwrap(),
            Transport::OpenAiResponses,
        );
        assert_ne!(next_id, id);
        let current = json(
            router(state.clone())
                .oneshot(request(
                    "GET",
                    "/api/agent/catalog?refresh=true",
                    Some("owner"),
                    "",
                ))
                .await
                .unwrap(),
        )
        .await;
        assert!(!current["agents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|agent| agent["id"] == id));
        let next = current["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent["id"] == next_id)
            .unwrap();
        assert_eq!(next["models"], serde_json::json!([]));
        assert_eq!(next["modelInventory"], Value::Null);
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert!(state.provider_connections().shutdown().await);
        stop.send(()).unwrap();
        fixture.await.unwrap();
    }

    fn router(state: AppState) -> Router {
        routes()
            .route_layer(middleware::from_fn_with_state(state.clone(), require_auth))
            .with_state(state)
    }
    fn request(method: &str, path: &str, user: Option<&str>, body: &str) -> Request<Body> {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json");
        if let Some(user) = user {
            builder = builder.header(
                "authorization",
                format!("Bearer {}", issue_access_token("catalog-test", user, user)),
            );
        }
        builder.body(Body::from(body.to_string())).unwrap()
    }
    async fn json(response: axum::response::Response) -> serde_json::Value {
        serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 1_000_000)
                .await
                .unwrap(),
        )
        .unwrap()
    }
    #[tokio::test]
    async fn catalog_and_auth_require_authentication() {
        let app = router(state());
        for path in [
            "/api/agent/catalog",
            "/api/agent/auth",
            "/api/agent/auth/deepseek/api-key",
        ] {
            let method = if path.ends_with("api-key") {
                "PUT"
            } else {
                "GET"
            };
            assert_eq!(
                app.clone()
                    .oneshot(request(method, path, None, "{}"))
                    .await
                    .unwrap()
                    .status(),
                StatusCode::UNAUTHORIZED
            );
        }
    }
    #[tokio::test]
    async fn utility_provider_key_save_survives_restart_with_private_install_key() {
        let data = tempfile::tempdir().unwrap();
        let config = terminal_v4_core::AppConfig {
            data_dir: data.path().into(),
            jwt_secret: "catalog-test".into(),
            ..Default::default()
        };
        let state = AppState::new(config.clone()).unwrap();
        let response = router(state.clone())
            .oneshot(request(
                "PUT",
                "/api/agent/auth/deepseek/api-key",
                Some("owner"),
                r#"{"apiKey":"synthetic-provider-secret"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let user = AuthenticatedUser {
            user_id: "owner".into(),
            username: "owner".into(),
        };
        let ciphertext = state.list_vault_keys(&user).unwrap().remove(0).key_value;
        assert!(vault::decrypt_secret(&ciphertext, "dev-vault-key-change-in-production").is_err());
        drop(state);
        let restarted = AppState::new(config).unwrap();
        assert_eq!(
            credentials(&restarted, &user)
                .unwrap()
                .get("deepseek")
                .map(String::as_str),
            Some("synthetic-provider-secret")
        );
        let response = router(restarted)
            .oneshot(request("GET", "/api/agent/auth", Some("owner"), ""))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let payload = json(response).await;
        assert!(!payload.to_string().contains("synthetic-provider-secret"));
        let provider = payload["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|provider| provider["id"] == "deepseek")
            .unwrap();
        assert_eq!(provider["configured"], true);
    }

    #[tokio::test]
    async fn api_keys_are_encrypted_owner_scoped_and_masked() {
        let state = state();
        let app = router(state.clone());
        let secret = "provider-secret-value";
        let response = app
            .clone()
            .oneshot(request(
                "PUT",
                "/api/agent/auth/deepseek/api-key",
                Some("owner"),
                &format!(r#"{{"apiKey":"{secret}"}}"#),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            json(response).await,
            serde_json::json!({"provider":"deepseek","configured":true,"masked":"****alue"})
        );
        let user = AuthenticatedUser {
            user_id: "owner".into(),
            username: "owner".into(),
        };
        let owner_response = app
            .clone()
            .oneshot(request("GET", "/api/agent/auth", Some("owner"), ""))
            .await
            .unwrap();
        let owner_json = json(owner_response).await;
        assert!(!owner_json.to_string().contains(secret));
        let provider = owner_json["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == "deepseek")
            .unwrap();
        assert_eq!(
            (provider["configured"].clone(), provider["masked"].clone()),
            (serde_json::json!(true), serde_json::json!("****alue"))
        );
        let other_response = app
            .clone()
            .oneshot(request("GET", "/api/agent/auth", Some("other"), ""))
            .await
            .unwrap();
        let other_json = json(other_response).await;
        let provider = other_json["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == "deepseek")
            .unwrap();
        assert_eq!(
            (provider["configured"].clone(), provider["masked"].clone()),
            (serde_json::json!(false), serde_json::Value::Null)
        );
        let stored = state.list_vault_keys(&user).unwrap();
        assert_ne!(stored[0].key_value, secret);
        assert_eq!(
            crate::vault::VaultCipher::load(&state.config().data_dir)
                .unwrap()
                .decrypt(&stored[0].key_value)
                .unwrap(),
            secret
        );
        app.clone()
            .oneshot(request(
                "DELETE",
                "/api/agent/auth/deepseek/api-key",
                Some("other"),
                "",
            ))
            .await
            .unwrap();
        assert_eq!(state.list_vault_keys(&user).unwrap().len(), 1);
        app.clone()
            .oneshot(request(
                "DELETE",
                "/api/agent/auth/deepseek/api-key",
                Some("owner"),
                "",
            ))
            .await
            .unwrap();
        assert!(state.list_vault_keys(&user).unwrap().is_empty());
    }
    #[tokio::test]
    async fn rejects_unknown_providers_short_keys_and_oauth_only_keys() {
        let app = router(state());
        for (provider, key, status) in [
            ("unknown", "valid-secret", StatusCode::NOT_FOUND),
            ("copilot", "valid-secret", StatusCode::NOT_FOUND),
            ("deepseek", "short", StatusCode::BAD_REQUEST),
        ] {
            assert_eq!(
                app.clone()
                    .oneshot(request(
                        "PUT",
                        &format!("/api/agent/auth/{provider}/api-key"),
                        Some("owner"),
                        &format!(r#"{{"apiKey":"{key}"}}"#)
                    ))
                    .await
                    .unwrap()
                    .status(),
                status
            );
        }
    }
    #[tokio::test]
    async fn catalog_uses_v4_runtime_without_a_hermes_installation() {
        let response = router(state())
            .oneshot(request("GET", "/api/agent/catalog", Some("owner"), ""))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let catalog = json(response).await;
        let agents = catalog["agents"].as_array().unwrap();
        assert!(!agents.iter().any(|entry| entry["id"] == "hermes"));
        let api = agents
            .iter()
            .find(|entry| entry["id"] == "deepseek")
            .unwrap();
        assert_eq!(api["capabilities"]["tools"], true);
        assert_eq!(api["runtime"], "v4");
        assert_eq!(api["runtimeAvailable"], true);
        assert_eq!(api["configured"], false);
        assert_eq!(api["available"], false);
    }
    #[tokio::test]
    async fn catalog_leaves_out_providers_this_host_cannot_launch() {
        let catalog = json(
            router(state())
                .oneshot(request("GET", "/api/agent/catalog", Some("owner"), ""))
                .await
                .unwrap(),
        )
        .await;
        let agents = catalog["agents"].as_array().unwrap();
        assert!(!agents.iter().any(|agent| agent["status"] == "unsupported"
            || [
                "bedrock",
                "vertex",
                "azure-foundry",
                "copilot",
                "copilot-acp",
                "moa"
            ]
            .contains(&agent["id"].as_str().unwrap_or_default())));
    }
    const BUILTIN_IDS: [&str; 9] = [
        "codex",
        "claude",
        "gemini",
        "agy",
        "opencode",
        "grok",
        "copilot-cli",
        "kiro-cli",
        "pi-cli",
    ];
    const PROVIDER_FIELDS: [&str; 15] = [
        "authenticated",
        "available",
        "command",
        "custom",
        "enabled",
        "help",
        "id",
        "installed",
        "kind",
        "label",
        "launchArgs",
        "launchCommand",
        "loginCommand",
        "status",
        "structured",
    ];

    async fn providers(app: &Router, user: &str) -> Vec<Value> {
        let response = app
            .clone()
            .oneshot(request("GET", "/api/agent/providers", Some(user), ""))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        json(response).await["providers"]
            .as_array()
            .unwrap()
            .clone()
    }
    async fn put_provider(app: &Router, user: &str, id: &str, body: &str) -> (StatusCode, Value) {
        let response = app
            .clone()
            .oneshot(request(
                "PUT",
                &format!("/api/agent/providers/{id}"),
                Some(user),
                body,
            ))
            .await
            .unwrap();
        let status = response.status();
        (status, json(response).await)
    }
    async fn delete_provider(app: &Router, user: &str, id: &str) -> StatusCode {
        app.clone()
            .oneshot(request(
                "DELETE",
                &format!("/api/agent/providers/{id}"),
                Some(user),
                "",
            ))
            .await
            .unwrap()
            .status()
    }
    async fn catalog_entry(app: &Router, user: &str, id: &str) -> Option<Value> {
        let catalog = json(
            app.clone()
                .oneshot(request("GET", "/api/agent/catalog", Some(user), ""))
                .await
                .unwrap(),
        )
        .await;
        catalog["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent["id"] == id)
            .cloned()
    }
    fn fake_executable() -> (tempfile::TempDir, String) {
        let directory = tempfile::Builder::new()
            .prefix("agent binaries ")
            .tempdir()
            .unwrap();
        let path = directory.path().join("agent-binary");
        std::fs::write(&path, "#!/bin/sh\n").unwrap();
        let path = path.to_string_lossy().into_owned();
        (directory, path)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cli_model_probes_accept_only_successful_bounded_stdout() {
        for (script, expected) in [
            (
                "printf '%s\n' vendor/model",
                vec![json!({"id":"vendor/model","label":"vendor/model"})],
            ),
            ("printf '%s\n' vendor/model; exit 1", vec![]),
            (
                "printf '%s\n' vendor/model; exec head -c 300000 /dev/zero",
                vec![],
            ),
        ] {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]);
            assert_eq!(probe_cli_models("opencode", command).await, expected);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cli_model_discovery_coalesces_overlapping_cold_and_refresh_probes() {
        for (refresh, success) in [(false, true), (true, true), (true, false)] {
            let state = Mutex::new(CliModelDiscovery::default());
            let probes = std::sync::atomic::AtomicUsize::new(0);
            let discover = || {
                CliModelDiscovery::discover(&state, "opencode", refresh, || {
                    probes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let mut command = Command::new("/bin/sh");
                    command.args([
                        "-c",
                        if success {
                            "printf '%s\n' vendor/model"
                        } else {
                            "exit 1"
                        },
                    ]);
                    Some(command)
                })
            };

            let (first, second) = tokio::join!(discover(), discover());
            assert_eq!(
                (
                    first == second,
                    first.is_empty(),
                    probes.load(std::sync::atomic::Ordering::Relaxed)
                ),
                (true, !success, 1)
            );
            let _ = discover().await;
            assert_eq!(
                probes.load(std::sync::atomic::Ordering::Relaxed),
                if refresh { 2 } else { 1 }
            );
        }
    }

    #[tokio::test]
    async fn provider_routes_require_authentication() {
        let app = router(state());
        for (method, path) in [
            ("GET", "/api/agent/providers"),
            ("PUT", "/api/agent/providers/grok"),
            ("DELETE", "/api/agent/providers/my-agent"),
        ] {
            assert_eq!(
                app.clone()
                    .oneshot(request(method, path, None, "{}"))
                    .await
                    .unwrap()
                    .status(),
                StatusCode::UNAUTHORIZED,
                "{method} {path}"
            );
        }
    }

    #[tokio::test]
    async fn providers_list_every_built_in_cli_with_the_documented_fields() {
        let listed = providers(&router(state()), "owner").await;
        assert_eq!(
            listed
                .iter()
                .map(|provider| provider["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            BUILTIN_IDS
        );
        for provider in &listed {
            let mut fields: Vec<&str> = provider
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            fields.sort_unstable();
            assert_eq!(fields, PROVIDER_FIELDS, "{}", provider["id"]);
            assert_eq!(provider["kind"], "cli");
            assert_eq!(provider["custom"], false);
            assert_eq!(
                provider["structured"],
                !provider["id"].as_str().unwrap().ends_with("-cli")
            );
            assert_eq!(
                provider["enabled"], provider["installed"],
                "default follows install state"
            );
            let command = match provider["id"].as_str().unwrap() {
                "copilot-cli" => "copilot",
                "pi-cli" => "pi",
                id => id,
            };
            assert_eq!(provider["command"], command);
            let status = provider["status"].as_str().unwrap();
            assert!(["ready", "not-installed"].contains(&status), "{status}");
            assert_eq!(provider["available"], status == "ready");
        }
        for (provider, suffix) in listed.iter().zip([
            " login",
            " auth login",
            "",
            "",
            " auth login",
            " login",
            " login",
            " login",
            "",
        ]) {
            let command = provider["command"].as_str().unwrap();
            let executable = provider["launchCommand"].as_str().unwrap_or(command);
            assert_eq!(provider["loginCommand"], format!("{executable}{suffix}"));
        }
        let labels: Vec<_> = listed
            .iter()
            .map(|provider| provider["label"].as_str().unwrap())
            .collect();
        assert_eq!(
            labels,
            [
                "Codex",
                "Claude Code",
                "Gemini CLI",
                "Antigravity",
                "OpenCode",
                "Grok CLI",
                "GitHub Copilot CLI",
                "Kiro CLI",
                "Pi"
            ]
        );
    }

    #[tokio::test]
    async fn an_existing_custom_cli_shadows_a_new_preset_until_the_owner_removes_it() {
        let state = state();
        state.lock_db().unwrap().execute(
            "INSERT INTO user_cli_providers(user_id, provider_id, enabled, custom, label, command, updated_at) VALUES ('owner','pi-cli',1,1,'Custom Pi','custom-pi','now')",
            [],
        ).unwrap();
        let app = router(state);
        let before = providers(&app, "owner").await;
        let same_id = before
            .iter()
            .filter(|p| p["id"] == "pi-cli")
            .collect::<Vec<_>>();
        assert_eq!(same_id.len(), 1);
        assert_eq!(same_id[0]["command"], "custom-pi");
        let (_, saved) = put_provider(&app, "owner", "pi-cli", r#"{"command":"another-pi"}"#).await;
        assert_eq!(saved["provider"]["command"], "another-pi");
        assert_eq!(
            delete_provider(&app, "owner", "pi-cli").await,
            StatusCode::NO_CONTENT
        );
        let restored = catalog_entry(&app, "owner", "pi-cli").await.unwrap();
        assert_eq!(restored["command"], "pi");
        assert_eq!(restored["capabilities"]["structured"], false);
        assert_eq!(
            delete_provider(&app, "owner", "pi-cli").await,
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn disabling_a_built_in_cli_is_per_user_and_shows_in_the_catalog() {
        let app = router(state());
        let (status, body) = put_provider(&app, "owner", "grok", r#"{"enabled":false}"#).await;
        assert_eq!(status, StatusCode::OK);
        let provider = &body["provider"];
        assert_eq!(
            (
                provider["id"].clone(),
                provider["enabled"].clone(),
                provider["available"].clone(),
                provider["status"].clone()
            ),
            (json!("grok"), json!(false), json!(false), json!("disabled"))
        );
        let entry = catalog_entry(&app, "owner", "grok").await.unwrap();
        assert_eq!(
            (
                entry["kind"].clone(),
                entry["enabled"].clone(),
                entry["available"].clone(),
                entry["status"].clone()
            ),
            (json!("cli"), json!(false), json!(false), json!("disabled"))
        );
        let other = catalog_entry(&app, "other", "grok").await.unwrap();
        assert_ne!(other["status"], "disabled");
        assert_eq!(other["enabled"], other["installed"]);
        let (_, enabled) = put_provider(&app, "owner", "grok", r#"{"enabled":true}"#).await;
        assert_eq!(enabled["provider"]["enabled"], true);
        assert_ne!(enabled["provider"]["status"], "disabled");
        let reloaded = providers(&app, "owner").await;
        assert_eq!(
            reloaded.iter().find(|p| p["id"] == "grok").unwrap()["enabled"],
            true
        );
    }

    #[tokio::test]
    async fn built_in_launch_arguments_and_login_command_can_be_overridden_and_cleared() {
        let app = router(state());
        let (status, body) = put_provider(
            &app,
            "owner",
            "codex",
            r#"{"launchArgs":"--model=gpt-5 --search","loginCommand":"codex login --device-auth","label":"Ignored","command":"ignored"}"#,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let provider = &body["provider"];
        assert_eq!(provider["launchArgs"], "--model=gpt-5 --search");
        let expected_launch = crate::agent_runtime::native_command("codex")
            .as_ref()
            .and_then(native_launch_command);
        let executable = expected_launch.as_deref().unwrap_or("codex");
        assert_eq!(
            provider["loginCommand"],
            format!("{executable} login --device-auth")
        );
        assert_eq!(
            (provider["label"].clone(), provider["command"].clone()),
            (json!("Codex"), json!("codex"))
        );
        assert_eq!(provider["launchCommand"], json!(expected_launch));
        let (_, cleared) = put_provider(
            &app,
            "owner",
            "codex",
            r#"{"launchArgs":"","loginCommand":""}"#,
        )
        .await;
        assert_eq!(cleared["provider"]["launchArgs"], Value::Null);
        assert_eq!(
            cleared["provider"]["loginCommand"],
            format!("{executable} login")
        );
        for hostile in [
            r#"{"launchArgs":"--x; rm -rf /"}"#,
            r#"{"launchArgs":"$(id)"}"#,
            r#"{"loginCommand":"codex login && id"}"#,
        ] {
            assert_eq!(
                put_provider(&app, "owner", "codex", hostile).await.0,
                StatusCode::BAD_REQUEST,
                "{hostile}"
            );
        }
    }

    #[tokio::test]
    async fn create_only_rejects_a_duplicate_custom_provider_without_overwriting_it() {
        let app = router(state());
        let create = r#"{"createOnly":true,"label":"Original","command":"my-agent"}"#;
        let duplicate = r#"{"createOnly":true,"label":"Duplicate","command":"different-agent"}"#;
        let (first, second) = tokio::join!(
            put_provider(&app, "owner", "my-agent", create),
            put_provider(&app, "owner", "my-agent", duplicate),
        );
        let saved = match (first, second) {
            ((StatusCode::OK, result), (StatusCode::CONFLICT, _))
            | ((StatusCode::CONFLICT, _), (StatusCode::OK, result)) => result["provider"].clone(),
            ((a, _), (b, _)) => panic!("Expected a creation and a conflict, got {a} and {b}"),
        };
        let listed = providers(&app, "owner").await;
        assert_eq!(listed[BUILTIN_IDS.len()], saved);
        assert_eq!(
            put_provider(&app, "other", "my-agent", create).await.0,
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn custom_cli_providers_can_be_created_updated_listed_and_removed() {
        let app = router(state());
        let (_directory, binary) = fake_executable();
        let (status, created) = put_provider(
            &app,
            "owner",
            "my-agent",
            &json!({"label":"My Agent","command":binary,"launchArgs":"--fast","loginCommand":"agent-binary login"}).to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let provider = &created["provider"];
        let expected_launch = native_launch_command(&Command::new(&binary)).unwrap();
        assert_eq!(
            (
                provider["id"].clone(),
                provider["label"].clone(),
                provider["kind"].clone(),
                provider["custom"].clone(),
                provider["installed"].clone(),
                provider["enabled"].clone(),
                provider["available"].clone(),
                provider["status"].clone(),
                provider["structured"].clone(),
                provider["authenticated"].clone(),
                provider["loginCommand"].clone(),
            ),
            (
                json!("my-agent"),
                json!("My Agent"),
                json!("cli"),
                json!(true),
                json!(true),
                json!(true),
                json!(true),
                json!("ready"),
                json!(false),
                Value::Null,
                json!(format!("{expected_launch} login")),
            )
        );
        assert_eq!(provider["launchCommand"], expected_launch);
        assert_eq!(provider["launchArgs"], "--fast");

        let listed = providers(&app, "owner").await;
        assert_eq!(listed.len(), BUILTIN_IDS.len() + 1);
        assert_eq!(listed[BUILTIN_IDS.len()]["id"], "my-agent");
        assert!(providers(&app, "other")
            .await
            .iter()
            .all(|p| p["id"] != "my-agent"));

        let entry = catalog_entry(&app, "owner", "my-agent").await.unwrap();
        assert_eq!(
            (
                entry["kind"].clone(),
                entry["custom"].clone(),
                entry["available"].clone(),
                entry["capabilities"]["structured"].clone(),
                entry["capabilities"]["durableTasks"].clone()
            ),
            (
                json!("cli"),
                json!(true),
                json!(true),
                json!(false),
                json!(false)
            )
        );
        assert!(catalog_entry(&app, "other", "my-agent").await.is_none());

        let (_, disabled) = put_provider(&app, "owner", "my-agent", r#"{"enabled":false}"#).await;
        assert_eq!(
            (
                disabled["provider"]["status"].clone(),
                disabled["provider"]["label"].clone()
            ),
            (json!("disabled"), json!("My Agent"))
        );
        let (_, renamed) = put_provider(
            &app,
            "owner",
            "my-agent",
            r#"{"label":"Renamed","enabled":true}"#,
        )
        .await;
        assert_eq!(
            (
                renamed["provider"]["label"].clone(),
                renamed["provider"]["status"].clone(),
                renamed["provider"]["launchArgs"].clone()
            ),
            (json!("Renamed"), json!("ready"), json!("--fast"))
        );

        assert_eq!(
            delete_provider(&app, "other", "my-agent").await,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            delete_provider(&app, "owner", "my-agent").await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            delete_provider(&app, "owner", "my-agent").await,
            StatusCode::NOT_FOUND
        );
        assert_eq!(providers(&app, "owner").await.len(), BUILTIN_IDS.len());
    }

    #[tokio::test]
    async fn a_custom_cli_whose_command_is_missing_is_not_installed() {
        let app = router(state());
        let directory = tempfile::tempdir().unwrap();
        let missing = directory
            .path()
            .join("nothing-here")
            .to_string_lossy()
            .into_owned();
        let (status, body) = put_provider(
            &app,
            "owner",
            "ghost",
            &json!({"label":"Ghost","command":missing}).to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let provider = &body["provider"];
        assert_eq!(
            (
                provider["installed"].clone(),
                provider["available"].clone(),
                provider["status"].clone(),
                provider["launchCommand"].clone()
            ),
            (
                json!(false),
                json!(false),
                json!("not-installed"),
                Value::Null
            )
        );
    }

    #[tokio::test]
    async fn invalid_provider_changes_are_rejected_without_saving() {
        let app = router(state());
        let (_directory, binary) = fake_executable();
        let valid = |extra: Value| {
            let mut body = json!({"label":"Tool","command":binary});
            body.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            body.to_string()
        };
        let cases: Vec<(&str, String)> = vec![
            ("UPPER", valid(json!({}))),
            ("a", valid(json!({}))),
            ("-lead", valid(json!({}))),
            ("deepseek", valid(json!({}))),
            ("no-label", json!({"command":binary}).to_string()),
            ("no-command", json!({"label":"Tool"}).to_string()),
            ("semi", valid(json!({"command":"tool; rm -rf /"}))),
            ("pipe", valid(json!({"command":"a|b"}))),
            ("dollar", valid(json!({"command":"$HOME/bin/tool"}))),
            ("relative", valid(json!({"command":"bin/tool"}))),
            ("traversal", valid(json!({"command":"/usr/../bin/tool"}))),
            ("newline", valid(json!({"command":"tool\nother"}))),
            ("dash", valid(json!({"command":"-rf"}))),
            ("long", valid(json!({"command":"x".repeat(301)}))),
            ("ctrl-label", valid(json!({"label":"bad\u{7}label"}))),
            ("long-label", valid(json!({"label":"x".repeat(61)}))),
            ("bad-args", valid(json!({"launchArgs":"--a && --b"}))),
            ("bad-login", valid(json!({"loginCommand":"tool `id`"}))),
        ];
        for (id, body) in cases {
            let (status, _) = put_provider(&app, "owner", id, &body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{id}");
        }
        assert_eq!(providers(&app, "owner").await.len(), BUILTIN_IDS.len());
        assert_eq!(
            delete_provider(&app, "owner", "grok").await,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            delete_provider(&app, "owner", "deepseek").await,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            delete_provider(&app, "owner", "UPPER").await,
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn each_user_may_keep_at_most_twenty_custom_providers() {
        let app = router(state());
        let (_directory, binary) = fake_executable();
        let body = json!({"label":"Tool","command":binary}).to_string();
        for index in 0..20 {
            assert_eq!(
                put_provider(&app, "owner", &format!("tool-{index}"), &body)
                    .await
                    .0,
                StatusCode::OK
            );
        }
        assert_eq!(
            put_provider(&app, "owner", "tool-20", &body).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            put_provider(&app, "owner", "tool-0", r#"{"label":"Still editable"}"#)
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            put_provider(&app, "other", "tool-20", &body).await.0,
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn catalog_lists_every_built_in_cli_first_and_tags_other_entries_by_kind() {
        let app = router(state());
        let catalog = json(
            app.clone()
                .oneshot(request("GET", "/api/agent/catalog", Some("owner"), ""))
                .await
                .unwrap(),
        )
        .await;
        let agents = catalog["agents"].as_array().unwrap();
        assert_eq!(
            agents
                .iter()
                .take(BUILTIN_IDS.len())
                .map(|agent| agent["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            BUILTIN_IDS
        );
        for agent in agents.iter().take(BUILTIN_IDS.len()) {
            assert_eq!(agent["kind"], "cli", "{}", agent["id"]);
            assert_eq!(agent["custom"], false);
            for field in [
                "enabled",
                "installed",
                "loginCommand",
                "launchArgs",
                "launchCommand",
                "available",
                "status",
                "models",
                "reasoningLevels",
                "capabilities",
                "command",
                "hostShell",
                "help",
                "authenticated",
            ] {
                assert!(agent.get(field).is_some(), "{} lacks {field}", agent["id"]);
            }
        }
        let capabilities: Vec<_> = agents
            .iter()
            .take(BUILTIN_IDS.len())
            .map(|agent| {
                (
                    agent["capabilities"]["structured"].clone(),
                    agent["capabilities"]["durableTasks"].clone(),
                )
            })
            .collect();
        assert_eq!(
            capabilities,
            vec![
                (json!(true), json!(true)),
                (json!(true), json!(true)),
                (json!(true), json!(false)),
                (json!(true), json!(false)),
                (json!(true), json!(false)),
                (json!(true), json!(false)),
                (json!(false), json!(false)),
                (json!(false), json!(false)),
                (json!(false), json!(false)),
            ]
        );
        let reasoning: Vec<_> = agents
            .iter()
            .take(BUILTIN_IDS.len())
            .map(|agent| agent["reasoningLevels"].clone())
            .collect();
        assert_eq!(
            reasoning,
            vec![
                json!(["low", "medium", "high", "xhigh", "max"]),
                json!(["low", "medium", "high", "xhigh", "max"]),
                json!([]),
                json!(["low", "medium", "high", "xhigh", "max"]),
                json!([]),
                json!(["low", "medium", "high"]),
                json!([]),
                json!([]),
                json!([]),
            ]
        );
        let models: Vec<_> = agents
            .iter()
            .skip(2)
            .take(4)
            .map(|agent| agent["models"][0]["id"].clone())
            .collect();
        assert_eq!(models, vec![json!("auto"); 4]);
        let deepseek = agents
            .iter()
            .find(|agent| agent["id"] == "deepseek")
            .unwrap();
        assert_eq!(
            (
                deepseek["kind"].clone(),
                deepseek["enabled"].clone(),
                deepseek["installed"].clone(),
                deepseek["custom"].clone(),
                deepseek["loginCommand"].clone()
            ),
            (
                json!("api"),
                json!(true),
                json!(true),
                json!(false),
                Value::Null
            )
        );
    }

    #[tokio::test]
    async fn auth_lists_every_built_in_cli_login_command_and_honours_overrides() {
        let app = router(state());
        let fetch = |user: &'static str| {
            let app = app.clone();
            async move {
                json(
                    app.oneshot(request("GET", "/api/agent/auth", Some(user), ""))
                        .await
                        .unwrap(),
                )
                .await
            }
        };
        let auth = fetch("owner").await;
        let providers = auth["providers"].as_array().unwrap();
        let listed = self::providers(&app, "owner").await;
        for (auth, registry) in providers.iter().zip(&listed) {
            assert_eq!(
                (&auth["id"], &auth["command"]),
                (&registry["id"], &registry["loginCommand"]),
            );
        }
        let grok = listed[5]["launchCommand"].as_str().unwrap_or("grok");
        assert_eq!(providers[0]["help"], "Sign in using the native Codex CLI.");
        assert_eq!(providers[0]["configured"], Value::Null);
        put_provider(
            &app,
            "owner",
            "grok",
            r#"{"loginCommand":"grok login --device-code"}"#,
        )
        .await;
        let changed = fetch("owner").await;
        assert_eq!(
            changed["providers"][5]["command"],
            format!("{grok} login --device-code")
        );
        assert_eq!(
            fetch("other").await["providers"][5]["command"],
            format!("{grok} login")
        );
    }
}
