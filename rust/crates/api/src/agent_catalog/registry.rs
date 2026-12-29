//! Per-user command-line agent registry: built-in CLIs plus user-defined ones, stored in
//! `user_cli_providers` and described to the frontend by `/api/agent/providers`.
use super::definitions;
use crate::{
    agent_runtime::{
        builtin_cli, custom_command, local_auth_status, native_command, native_launch_command,
        validate_command, BuiltinCli, BUILTIN_CLIS,
    },
    auth::AuthenticatedUser,
    state::AppState,
    structured::cli_providers,
    ApiError,
};
use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    Extension, Json,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

const MAX_CUSTOM_PROVIDERS: i64 = 20;
const MAX_LAUNCH_ARGUMENTS: usize = 32;
const MAX_LOGIN_TOKENS: usize = 16;

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Preference {
    pub enabled: Option<bool>,
    pub custom: bool,
    pub label: Option<String>,
    pub command: Option<String>,
    pub launch_args: Option<String>,
    pub login_command: Option<String>,
}

/// One CLI provider after merging its built-in defaults with the user's saved preference.
pub(super) struct Cli {
    pub id: String,
    pub label: String,
    pub command: String,
    pub launch_command: Option<String>,
    pub launch_args: Option<String>,
    pub login_command: Option<String>,
    pub installed: bool,
    pub enabled: bool,
    pub disabled_by_user: bool,
    pub authenticated: Option<bool>,
    pub custom: bool,
    pub help: Option<String>,
}

impl Cli {
    pub fn available(&self) -> bool {
        self.installed && self.enabled && self.launch_command.is_some()
    }
    pub fn status(&self) -> &'static str {
        status_for(self.disabled_by_user, self.installed, self.authenticated)
    }
    pub fn structured(&self) -> bool {
        !self.custom && cli_providers::is_structured_cli(&self.id)
    }
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "label": self.label,
            "kind": "cli",
            "command": self.command,
            "launchCommand": self.launch_command,
            "launchArgs": self.launch_args,
            "loginCommand": self.login_command,
            "installed": self.installed,
            "available": self.available(),
            "enabled": self.enabled,
            "authenticated": self.authenticated,
            "status": self.status(),
            "custom": self.custom,
            "structured": self.structured(),
            "help": self.help,
        })
    }
}

pub(super) fn status_for(
    disabled_by_user: bool,
    installed: bool,
    authenticated: Option<bool>,
) -> &'static str {
    if disabled_by_user {
        "disabled"
    } else if !installed {
        "not-installed"
    } else if authenticated == Some(false) {
        "auth-required"
    } else {
        "ready"
    }
}

/// Splits saved launch arguments into tokens, refusing anything a shell could reinterpret.
pub(super) fn parse_launch_args(text: &str) -> Result<Vec<String>, &'static str> {
    if text.chars().count() > 500 || text.chars().any(char::is_control) {
        return Err("Launch arguments must be at most 500 characters without control characters");
    }
    let tokens: Vec<String> = text.split_whitespace().map(str::to_owned).collect();
    if tokens.len() > MAX_LAUNCH_ARGUMENTS {
        return Err("Too many launch arguments");
    }
    if tokens.iter().any(|token| !safe_token(token)) {
        return Err("Launch arguments may only contain letters, digits and . _ - + / = : , @");
    }
    Ok(tokens)
}

fn safe_token(token: &str) -> bool {
    token.chars().count() <= 200
        && token.chars().all(|value| {
            value.is_alphanumeric()
                || matches!(value, '.' | '_' | '-' | '+' | '/' | '=' | ':' | ',' | '@')
        })
}

pub(super) fn validate_login_command(text: &str) -> Result<(), &'static str> {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    if text.chars().count() > 200
        || text.chars().any(char::is_control)
        || tokens.is_empty()
        || tokens.len() > MAX_LOGIN_TOKENS
        || tokens.iter().any(|token| !safe_token(token))
    {
        return Err("Login command must be a short command without shell characters");
    }
    Ok(())
}

pub(super) fn validate_label(label: &str) -> Result<(), &'static str> {
    if label.trim().is_empty() || label.chars().count() > 60 || label.chars().any(char::is_control)
    {
        return Err("Label must be 1-60 characters without control characters");
    }
    Ok(())
}

pub(super) fn validate_custom_id(id: &str) -> Result<(), String> {
    let mut characters = id.chars();
    let valid = (2..=40).contains(&id.len())
        && characters
            .next()
            .is_some_and(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
        && characters.all(|value| {
            value.is_ascii_lowercase() || value.is_ascii_digit() || matches!(value, '_' | '-')
        });
    if !valid {
        return Err("Provider id must match ^[a-z0-9][a-z0-9_-]{1,39}$".into());
    }
    if builtin_cli(id).is_some()
        || id == "node"
        || definitions()
            .iter()
            .any(|definition| definition["id"] == id)
    {
        return Err("Provider id is reserved".into());
    }
    Ok(())
}

pub(super) fn load_preferences(
    state: &AppState,
    user: &AuthenticatedUser,
) -> Result<HashMap<String, Preference>, ApiError> {
    let database = state.lock_db().map_err(ApiError::internal)?;
    let mut statement = database
        .prepare("SELECT provider_id, enabled, custom, label, command, launch_args, login_command FROM user_cli_providers WHERE user_id=?1")
        .map_err(|_| ApiError::internal("Could not read provider preferences"))?;
    let rows = statement
        .query_map(params![user.user_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                Preference {
                    enabled: row.get::<_, Option<i64>>(1)?.map(|value| value != 0),
                    custom: row.get::<_, i64>(2)? != 0,
                    label: row.get(3)?,
                    command: row.get(4)?,
                    launch_args: row.get(5)?,
                    login_command: row.get(6)?,
                },
            ))
        })
        .map_err(|_| ApiError::internal("Could not read provider preferences"))?;
    rows.collect::<Result<HashMap<_, _>, _>>()
        .map_err(|_| ApiError::internal("Could not read provider preferences"))
}

fn resolve(id: &str, builtin: Option<&BuiltinCli>, preference: Option<&Preference>) -> Cli {
    // A user may already have registered a custom command under a new preset's id.
    let builtin = builtin.filter(|_| !preference.is_some_and(|value| value.custom));
    let custom = builtin.is_none();
    let command_name = match (builtin, preference) {
        (Some(cli), _) => cli.command().to_owned(),
        (None, Some(preference)) => preference.command.clone().unwrap_or_default(),
        (None, None) => String::new(),
    };
    let command = if custom {
        custom_command(&command_name)
    } else {
        native_command(id)
    };
    let installed = command.is_some();
    let launch_args = preference
        .and_then(|preference| preference.launch_args.clone())
        .filter(|value| !value.trim().is_empty());
    let launch_command = command.as_ref().and_then(native_launch_command);
    let disabled_by_user = preference.is_some_and(|preference| preference.enabled == Some(false));
    let enabled = preference
        .and_then(|preference| preference.enabled)
        .unwrap_or(installed);
    let label = match (builtin, preference.and_then(|value| value.label.clone())) {
        (Some(builtin), _) => builtin.label.to_owned(),
        (None, Some(label)) => label,
        (None, None) => id.to_owned(),
    };
    let login_command = preference
        .and_then(|preference| preference.login_command.clone())
        .filter(|value| !value.trim().is_empty())
        .or_else(|| builtin.map(|builtin| builtin.login.to_owned()))
        .map(|login| {
            let name = std::path::Path::new(&command_name)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(&command_name);
            if let Some((resolved, suffix)) =
                launch_command.as_deref().zip(login.strip_prefix(name))
            {
                if suffix.is_empty() || suffix.starts_with(' ') {
                    return format!("{resolved}{suffix}");
                }
            }
            login
        });
    Cli {
        id: id.to_owned(),
        label,
        command: command_name,
        launch_command,
        launch_args,
        login_command,
        installed,
        enabled,
        disabled_by_user,
        authenticated: if custom { None } else { local_auth_status(id) },
        custom,
        help: Some(match builtin {
            Some(builtin) => builtin.help.to_owned(),
            None => "Custom command-line agent. It launches in a terminal; it has no structured chat adapter.".to_owned(),
        }),
    }
}

/// Built-in CLIs in a fixed order, then the user's custom CLIs by id.
pub(super) fn all_clis(preferences: &HashMap<String, Preference>) -> Vec<Cli> {
    let mut clis: Vec<Cli> = BUILTIN_CLIS
        .iter()
        .map(|builtin| resolve(builtin.id, Some(builtin), preferences.get(builtin.id)))
        .collect();
    let mut custom: Vec<(&String, &Preference)> = preferences
        .iter()
        .filter(|(id, preference)| preference.custom && builtin_cli(id).is_none())
        .collect();
    custom.sort_by(|left, right| left.0.cmp(right.0));
    clis.extend(
        custom
            .into_iter()
            .map(|(id, preference)| resolve(id, None, Some(preference))),
    );
    clis
}

pub(super) async fn list_providers(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Value>), ApiError> {
    let preferences = load_preferences(&state, &user)?;
    let providers: Vec<Value> = all_clis(&preferences).iter().map(Cli::to_json).collect();
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({ "providers": providers })),
    ))
}

#[derive(Deserialize)]
#[serde(untagged)]
enum LaunchArgsInput {
    Text(String),
    Tokens(Vec<String>),
}

#[cfg(test)]
impl From<&str> for LaunchArgsInput {
    fn from(value: &str) -> Self {
        Self::Text(value.to_owned())
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProviderInput {
    create_only: Option<bool>,
    enabled: Option<bool>,
    label: Option<String>,
    command: Option<String>,
    launch_args: Option<LaunchArgsInput>,
    login_command: Option<String>,
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError::bad_request(message)
}

/// Applies `input` to the saved preference; for built-in ids only enabled/launchArgs/loginCommand apply.
fn merge(
    builtin: bool,
    existing: Option<Preference>,
    input: &ProviderInput,
) -> Result<Preference, ApiError> {
    let creating = existing.is_none();
    let mut preference = existing.unwrap_or(Preference {
        custom: !builtin,
        ..Default::default()
    });
    if let Some(value) = &input.launch_args {
        let joined = match value {
            LaunchArgsInput::Text(text) => text.clone(),
            LaunchArgsInput::Tokens(tokens) => tokens.join(" "),
        };
        let value = joined.trim();
        if !value.is_empty() {
            parse_launch_args(value).map_err(bad)?;
        }
        preference.launch_args = (!value.is_empty()).then(|| value.to_owned());
    }
    if let Some(value) = &input.login_command {
        let value = value.trim();
        if !value.is_empty() {
            validate_login_command(value).map_err(bad)?;
        }
        preference.login_command = (!value.is_empty()).then(|| value.to_owned());
    }
    if let Some(enabled) = input.enabled {
        preference.enabled = Some(enabled);
    }
    if !preference.custom {
        return Ok(preference);
    }
    if let Some(label) = &input.label {
        let label = label.trim();
        validate_label(label).map_err(bad)?;
        preference.label = Some(label.to_owned());
    }
    if let Some(command) = &input.command {
        validate_command(command).map_err(bad)?;
        preference.command = Some(command.clone());
    }
    if creating {
        if preference.label.is_none() || preference.command.is_none() {
            return Err(bad("Custom providers require label and command"));
        }
        preference.enabled.get_or_insert(true);
    }
    Ok(preference)
}

pub(super) async fn put_provider(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Path(id): Path<String>,
    Json(input): Json<ProviderInput>,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Value>), ApiError> {
    let builtin = builtin_cli(&id);
    if builtin.is_none() {
        validate_custom_id(&id).map_err(bad)?;
    }
    let saved = {
        let mut database = state.lock_db().map_err(ApiError::internal)?;
        let transaction = database
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| ApiError::internal("Could not save provider"))?;
        let existing = transaction
            .query_row(
                "SELECT enabled, custom, label, command, launch_args, login_command FROM user_cli_providers WHERE user_id=?1 AND provider_id=?2",
                params![user.user_id, id],
                |row| {
                    Ok(Preference {
                        enabled: row.get::<_, Option<i64>>(0)?.map(|value| value != 0),
                        custom: row.get::<_, i64>(1)? != 0,
                        label: row.get(2)?,
                        command: row.get(3)?,
                        launch_args: row.get(4)?,
                        login_command: row.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(|_| ApiError::internal("Could not save provider"))?;
        if input.create_only == Some(true) && existing.as_ref().is_some_and(|row| row.custom) {
            return Err(ApiError {
                status: StatusCode::CONFLICT,
                message: "A custom provider with this ID already exists".into(),
            });
        }
        if builtin.is_none() && existing.is_none() {
            let count: i64 = transaction
                .query_row(
                    "SELECT COUNT(*) FROM user_cli_providers WHERE user_id=?1 AND custom=1",
                    params![user.user_id],
                    |row| row.get(0),
                )
                .map_err(|_| ApiError::internal("Could not save provider"))?;
            if count >= MAX_CUSTOM_PROVIDERS {
                return Err(bad("Too many custom providers"));
            }
        }
        let preference = merge(builtin.is_some(), existing, &input)?;
        transaction
            .execute(
                "INSERT INTO user_cli_providers (user_id, provider_id, enabled, custom, label, command, launch_args, login_command, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(user_id, provider_id) DO UPDATE SET enabled=excluded.enabled, label=excluded.label, command=excluded.command, launch_args=excluded.launch_args, login_command=excluded.login_command, updated_at=excluded.updated_at",
                params![
                    user.user_id,
                    id,
                    preference.enabled.map(i64::from),
                    i64::from(preference.custom),
                    preference.label,
                    preference.command,
                    preference.launch_args,
                    preference.login_command,
                    crate::iso_timestamp(),
                ],
            )
            .map_err(|_| ApiError::internal("Could not save provider"))?;
        transaction
            .commit()
            .map_err(|_| ApiError::internal("Could not save provider"))?;
        preference
    };
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({ "provider": resolve(&id, builtin, Some(&saved)).to_json() })),
    ))
}

pub(super) async fn delete_provider(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let builtin = builtin_cli(&id).is_some();
    if !builtin && validate_custom_id(&id).is_err() {
        return Err(bad("Only custom command-line providers can be removed"));
    }
    let removed = state
        .lock_db()
        .map_err(ApiError::internal)?
        .execute(
            "DELETE FROM user_cli_providers WHERE user_id=?1 AND provider_id=?2 AND custom=1",
            params![user.user_id, id],
        )
        .map_err(|_| ApiError::internal("Could not remove provider"))?;
    if removed == 0 {
        if builtin {
            return Err(bad("Only custom command-line providers can be removed"));
        }
        return Err(ApiError::not_found("Custom provider not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_prefers_disabled_then_not_installed_then_auth_required() {
        let cases = [
            (true, true, Some(true), "disabled"),
            (true, false, None, "disabled"),
            (false, false, Some(true), "not-installed"),
            (false, true, Some(false), "auth-required"),
            (false, true, None, "ready"),
            (false, true, Some(true), "ready"),
        ];
        for (disabled, installed, authenticated, expected) in cases {
            assert_eq!(status_for(disabled, installed, authenticated), expected);
        }
    }

    #[test]
    fn launch_arguments_split_on_whitespace_and_reject_shell_syntax() {
        assert_eq!(
            parse_launch_args("--model=gpt-5  --verbose ./notes.md").unwrap(),
            vec!["--model=gpt-5", "--verbose", "./notes.md"]
        );
        assert_eq!(parse_launch_args("   ").unwrap(), Vec::<String>::new());
        for hostile in [
            "--flag; rm -rf /",
            "a && b",
            "$(whoami)",
            "`id`",
            "'quoted'",
            "\"quoted\"",
            "a|b",
            "a>b",
            "bad\narg",
            "back\\slash",
        ] {
            assert!(
                parse_launch_args(hostile).is_err(),
                "{hostile:?} must be rejected"
            );
        }
        assert!(parse_launch_args(&"a ".repeat(40)).is_err());
        assert!(parse_launch_args(&"a".repeat(501)).is_err());
    }

    #[test]
    fn custom_ids_follow_the_pattern_and_avoid_reserved_names() {
        for valid in ["my-agent", "a1", "x_y-z", &"a".repeat(40)] {
            assert_eq!(validate_custom_id(valid), Ok(()), "{valid}");
        }
        for invalid in [
            "",
            "a",
            "-lead",
            "_lead",
            "Upper",
            "has space",
            "dot.id",
            "slash/id",
            &"a".repeat(41),
        ] {
            assert!(validate_custom_id(invalid).is_err(), "{invalid:?}");
        }
        for reserved in [
            "codex", "claude", "gemini", "agy", "opencode", "grok", "deepseek", "node",
        ] {
            assert_eq!(
                validate_custom_id(reserved),
                Err("Provider id is reserved".to_owned()),
                "{reserved}"
            );
        }
    }

    #[test]
    fn labels_and_login_commands_are_bounded_and_plain() {
        assert!(validate_label("My agent").is_ok());
        assert!(validate_label("  ").is_err());
        assert!(validate_label("bad\u{7}label").is_err());
        assert!(validate_label(&"x".repeat(61)).is_err());
        assert!(validate_login_command("opencode auth login").is_ok());
        for hostile in ["", "login; id", "a $(b)", "a\nb", &"x ".repeat(20)] {
            assert!(validate_login_command(hostile).is_err(), "{hostile:?}");
        }
    }

    #[test]
    fn merging_a_built_in_only_changes_enabled_and_overrides() {
        let input = ProviderInput {
            create_only: None,
            enabled: Some(false),
            label: Some("Ignored".into()),
            command: Some("ignored".into()),
            launch_args: Some("--flag".into()),
            login_command: Some("grok login --device-code".into()),
        };
        let saved = merge(true, None, &input).unwrap();
        assert_eq!(
            saved,
            Preference {
                enabled: Some(false),
                custom: false,
                label: None,
                command: None,
                launch_args: Some("--flag".into()),
                login_command: Some("grok login --device-code".into()),
            }
        );
        let cleared = merge(
            true,
            Some(saved),
            &ProviderInput {
                launch_args: Some("".into()),
                login_command: Some("".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            (cleared.enabled, cleared.launch_args, cleared.login_command),
            (Some(false), None, None)
        );
    }

    #[test]
    fn creating_a_custom_provider_requires_label_and_command_and_defaults_enabled() {
        let missing = ProviderInput {
            label: Some("Mine".into()),
            ..Default::default()
        };
        assert!(merge(false, None, &missing).is_err());
        let created = merge(
            false,
            None,
            &ProviderInput {
                label: Some(" Mine ".into()),
                command: Some("/usr/local/bin/mine".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            created,
            Preference {
                enabled: Some(true),
                custom: true,
                label: Some("Mine".into()),
                command: Some("/usr/local/bin/mine".into()),
                launch_args: None,
                login_command: None,
            }
        );
        let hostile = ProviderInput {
            label: Some("Mine".into()),
            command: Some("mine; rm -rf /".into()),
            ..Default::default()
        };
        assert!(merge(false, None, &hostile).is_err());
        let updated = merge(
            false,
            Some(created),
            &ProviderInput {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            (updated.enabled, updated.command.as_deref()),
            (Some(false), Some("/usr/local/bin/mine"))
        );
    }
}
