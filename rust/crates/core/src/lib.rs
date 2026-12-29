use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::env;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;

pub const DEFAULT_JWT_SECRET: &str = "dev-jwt-secret-change-in-production";
pub const SANDBOX_MODES: [&str; 3] = ["off", "read-only", "workspace-write"];
const DEFAULT_APP_DATA_DIR_NAME: &str = "terminal-v4";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppConfig {
    pub host: IpAddr,
    pub port: u16,
    pub data_dir: PathBuf,
    pub jwt_secret: String,
    pub allowed_username: Option<String>,
    pub storage_database_url: Option<String>,
    pub local_testing_login: bool,
}

impl AppConfig {
    pub fn from_env() -> Self {
        let default = Self::default();
        let host = env::var("HOST")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(default.host);
        let port = env::var("PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(default.port);
        let data_dir = env::var("TERMINAL_DATA_DIR")
            .or_else(|_| env::var("DATA_DIR"))
            .map(PathBuf::from)
            .unwrap_or_else(|_| default.data_dir.clone());
        let jwt_secret = env::var("JWT_SECRET").unwrap_or_else(|_| default.jwt_secret.clone());
        let allowed_username = env::var("ALLOWED_USERNAME")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let storage_database_url = env::var("STORAGE_DATABASE_URL")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        Self {
            host,
            port,
            data_dir,
            jwt_secret,
            allowed_username,
            storage_database_url,
            local_testing_login: env::var("TERMINAL_V4_LOCAL_TESTING")
                .is_ok_and(|value| value == "1" || value.eq_ignore_ascii_case("true")),
        }
    }

    pub fn bind_addr(&self) -> SocketAddr {
        SocketAddr::from((self.host, self.port))
    }

    pub fn validate_runtime(&self) -> Result<(), String> {
        if self.jwt_secret.trim().is_empty() {
            return Err(
                "JWT_SECRET must not be empty or whitespace. Set it to a strong random value."
                    .into(),
            );
        }
        if self.local_testing_login
            && (!self.host.is_loopback() || self.storage_database_url.is_some())
        {
            return Err(
                "Username-only testing requires a loopback host and local account storage".into(),
            );
        }
        if self.jwt_secret.trim() == DEFAULT_JWT_SECRET {
            return Err(
                "Refusing to start with the published default JWT secret. Unset JWT_SECRET to use a generated key, or set it to a strong random value."
                    .to_string(),
            );
        }

        Ok(())
    }
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 3020,
            data_dir: default_data_dir(),
            jwt_secret: DEFAULT_JWT_SECRET.to_string(),
            allowed_username: None,
            storage_database_url: None,
            local_testing_login: false,
        }
    }
}

/// The user's home folder: `HOME`, then `USERPROFILE` on Windows. Empty values count as unset.
pub fn home_dir() -> Option<PathBuf> {
    home_dir_from(|key| env::var_os(key), cfg!(windows))
}

/// Resolves `path` like `std::fs::canonicalize`, but on Windows returns the
/// ordinary `C:\…` or `\\server\…` form instead of the `\\?\` verbatim form,
/// so the result matches paths the user typed and paths other tools report.
pub fn canonicalize_simplified(path: impl AsRef<std::path::Path>) -> std::io::Result<PathBuf> {
    let resolved = std::fs::canonicalize(path)?;
    if !cfg!(windows) {
        return Ok(resolved);
    }
    Ok(match resolved.to_str() {
        Some(text) => PathBuf::from(simplify_verbatim(text).as_ref()),
        None => resolved,
    })
}

/// Drops a Windows `\\?\` disk or `\\?\UNC\` prefix when the rest of the
/// path means the same thing without it. Anything else is returned unchanged.
fn simplify_verbatim(path: &str) -> std::borrow::Cow<'_, str> {
    use std::borrow::Cow;
    let (simplified, rest) = if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        (Cow::Owned(format!(r"\\{rest}")), rest)
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        let disk = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
        if !disk || bytes.get(2).is_some_and(|next| *next != b'\\') {
            return Cow::Borrowed(path);
        }
        (Cow::Borrowed(rest), rest)
    } else {
        return Cow::Borrowed(path);
    };
    if rest.split('\\').any(needs_verbatim) {
        Cow::Borrowed(path)
    } else {
        simplified
    }
}

fn needs_verbatim(component: &str) -> bool {
    const DEVICES: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];
    if component.ends_with('.') && component != "." && component != ".." || component.ends_with(' ')
    {
        return true;
    }
    let stem = component.split('.').next().unwrap_or(component);
    let numbered = |prefix: &str| {
        stem.len() == 4
            && stem[..3].eq_ignore_ascii_case(prefix)
            && matches!(stem.as_bytes()[3], b'1'..=b'9')
    };
    DEVICES.iter().any(|name| stem.eq_ignore_ascii_case(name)) || numbered("COM") || numbered("LPT")
}

fn home_dir_from(
    lookup: impl Fn(&str) -> Option<std::ffi::OsString>,
    windows: bool,
) -> Option<PathBuf> {
    let keys: &[&str] = if windows {
        &["HOME", "USERPROFILE"]
    } else {
        &["HOME"]
    };
    keys.iter()
        .filter_map(|key| lookup(key))
        .find(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn default_data_dir() -> PathBuf {
    platform_data_root()
        .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
        .join(DEFAULT_APP_DATA_DIR_NAME)
}

#[cfg(target_os = "windows")]
fn platform_data_root() -> Option<PathBuf> {
    env::var_os("LOCALAPPDATA")
        .or_else(|| env::var_os("APPDATA"))
        .map(PathBuf::from)
}

#[cfg(target_os = "macos")]
fn platform_data_root() -> Option<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .map(|path| path.join("Library").join("Application Support"))
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn platform_data_root() -> Option<PathBuf> {
    env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| {
        env::var_os("HOME")
            .map(PathBuf::from)
            .map(|path| path.join(".local").join("share"))
    })
}

/// The capability level of this server, which the frontend compares with the level it needs.
/// Bump it when the frontend starts depending on a new server capability.
pub const API_LEVEL: u32 = 4;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    #[serde(default)]
    pub mac_path_aliases: bool,
    pub status: String,
    pub api_level: u32,
    pub git_sha: String,
    pub built_at: String,
}

impl HealthResponse {
    pub fn ok(git_sha: &str, built_at: &str) -> Self {
        Self {
            mac_path_aliases: cfg!(target_os = "macos"),
            status: "ok".to_string(),
            api_level: API_LEVEL,
            git_sha: git_sha.to_string(),
            built_at: built_at.to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuthMeResponse {
    pub id: String,
    pub username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserPublic {
    pub id: String,
    pub username: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TokenPair {
    pub access_token: String,
    pub refresh_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuthResult {
    pub user: UserPublic,
    pub tokens: TokenPair,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SidebarProject {
    pub path: String,
    pub name: String,
}

pub const PROJECT_APPEARANCE_GLYPHS: [&str; 11] = [
    "terminal", "web", "game", "library", "generic", "cube", "puzzle", "brush", "camera", "bolt",
    "star",
];

/// A user's colour (`#rrggbb`) and icon choice for one project folder in the thread list.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectAppearance {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glyph: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UserSettings {
    pub groq_api_key: Option<String>,
    pub has_groq_api_key: bool,
    pub preview_url: Option<String>,
    pub terminal_font_size: Option<i64>,
    pub sidebar_collapsed: bool,
    pub terminal_webgl_enabled: Option<bool>,
    pub desktop_allow_terminal_input: Option<bool>,
    pub theme: String,
    pub tab_order: Option<Vec<String>>,
    pub sandbox_default_mode: String,
    pub recent_folders: Option<Vec<String>>,
    pub pinned_folders: Option<Vec<String>>,
    pub sidebar_projects: Option<Vec<SidebarProject>>,
    pub project_appearance: Option<BTreeMap<String, ProjectAppearance>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub id: String,
    pub name: String,
    pub command: String,
    pub category: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub title: String,
    pub content: String,
    pub category: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadGitStats {
    pub lines_added: i64,
    pub lines_removed: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMetadata {
    pub topic: Option<String>,
    pub topic_auto_generated: bool,
    pub pinned: bool,
    pub archived: bool,
    pub project_path: Option<String>,
    pub sandbox_mode: String,
    pub sandbox_workspace_root: Option<String>,
    pub git_stats: Option<ThreadGitStats>,
    pub last_activity_at: String,
    /// Conversation this terminal serves as a drawer for; companions are hidden from the thread list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub companion_of: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSandboxInfo {
    pub mode: String,
    pub workspace_root: Option<String>,
    pub runtime_id: Option<String>,
    pub runtime_kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionSummary {
    pub id: String,
    pub title: String,
    pub shell: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_path: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub last_activity_at: String,
    pub message_count: usize,
    pub is_active: bool,
    pub is_busy: bool,
    pub uses_tmux: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<TerminalSandboxInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread: Option<ThreadMetadata>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TerminalStreamEvent {
    #[serde(rename = "ptySize", skip_serializing_if = "Option::is_none")]
    pub pty_size: Option<[u16; 2]>,
    pub text: String,
    pub ts: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionSnapshot {
    pub id: String,
    pub title: String,
    pub shell: String,
    pub created_at: String,
    pub updated_at: String,
    pub history: Vec<TerminalStreamEvent>,
    pub uses_tmux: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_cols: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_rows: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<TerminalSandboxInfo>,
}

/// Immutable descriptor for bytes uploaded in one owned conversation scope.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageAttachment {
    pub attachment_id: String,
    pub artifact_id: String,
    pub mime_type: String,
    pub bytes: u64,
    pub name: String,
}

/// A folder outside a chat's project that one request would reach.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OutsideFolder {
    /// The folder as shown to the user, with `~` for the home folder.
    pub path: String,
    /// Whether the user may allow this whole folder for the chat (never `/` or the home folder).
    pub grantable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StructuredSessionEvent {
    SessionStarted {
        ts: i64,
        seq: i64,
        #[serde(rename = "sessionId")]
        session_id: String,
        provider: String,
    },
    SessionEnded {
        ts: i64,
        seq: i64,
        #[serde(rename = "sessionId")]
        session_id: String,
        reason: String,
    },
    MessageStarted {
        #[serde(default, rename = "messageId", skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(default, rename = "turnId", skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        ts: i64,
        seq: i64,
        role: String,
    },
    MessageDelta {
        #[serde(default, rename = "messageId", skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(default, rename = "turnId", skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        ts: i64,
        seq: i64,
        role: String,
        content: String,
    },
    MessageCompleted {
        #[serde(default, rename = "messageId", skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(default, rename = "turnId", skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        ts: i64,
        seq: i64,
        role: String,
        content: String,
    },
    ToolStarted {
        #[serde(default, rename = "turnId", skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        ts: i64,
        seq: i64,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[serde(rename = "toolInput")]
        tool_input: Value,
        #[serde(rename = "toolCallId", skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
    },
    ToolOutput {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stream: Option<String>,
        #[serde(default, rename = "turnId", skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        ts: i64,
        seq: i64,
        #[serde(rename = "toolName")]
        tool_name: String,
        output: String,
        #[serde(rename = "toolCallId", skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
    },
    ToolCompleted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<Value>,
        #[serde(default, rename = "turnId", skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        ts: i64,
        seq: i64,
        #[serde(rename = "toolName")]
        tool_name: String,
        result: String,
        #[serde(rename = "isError")]
        is_error: bool,
        #[serde(rename = "toolCallId", skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
    },
    ApprovalRequired {
        #[serde(default, rename = "expiresAt", skip_serializing_if = "Option::is_none")]
        expires_at: Option<i64>,
        #[serde(
            default,
            rename = "approvalId",
            skip_serializing_if = "Option::is_none"
        )]
        approval_id: Option<String>,
        #[serde(default, rename = "turnId", skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(
            default,
            rename = "toolCallId",
            skip_serializing_if = "Option::is_none"
        )]
        tool_call_id: Option<String>,
        ts: i64,
        seq: i64,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[serde(rename = "toolInput")]
        tool_input: Value,
        description: String,
        /// Set when the request reaches outside the chat's folders: the folder involved.
        #[serde(
            default,
            rename = "outsideFolder",
            skip_serializing_if = "Option::is_none"
        )]
        outside_folder: Option<OutsideFolder>,
    },
    UserMessageAccepted {
        ts: i64,
        seq: i64,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
        #[serde(rename = "messageId")]
        message_id: String,
        content: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ImageAttachment>,
    },
    TurnStarted {
        ts: i64,
        seq: i64,
        #[serde(rename = "turnId")]
        turn_id: String,
    },
    TurnCompleted {
        ts: i64,
        seq: i64,
        #[serde(rename = "turnId")]
        turn_id: String,
        status: String,
    },
    ApprovalDecisionReserved {
        ts: i64,
        seq: i64,
        #[serde(rename = "approvalId")]
        approval_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
        #[serde(rename = "reservationId")]
        reservation_id: String,
        #[serde(rename = "tokenHash")]
        token_hash: String,
    },
    ApprovalDecisionStarted {
        ts: i64,
        seq: i64,
        #[serde(rename = "approvalId")]
        approval_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
        approved: bool,
        #[serde(rename = "forSession")]
        for_session: bool,
    },
    ApprovalDecisionReviewed {
        ts: i64,
        seq: i64,
        #[serde(rename = "approvalId")]
        approval_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
    },
    ApprovalResolved {
        ts: i64,
        seq: i64,
        #[serde(rename = "approvalId")]
        approval_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
        approved: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    ContextUsage {
        ts: i64,
        seq: i64,
        #[serde(rename = "turnId")]
        turn_id: String,
        usage: Value,
    },
    Compaction {
        ts: i64,
        seq: i64,
        #[serde(rename = "turnId")]
        turn_id: String,
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        receipt: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    CommandAccepted {
        ts: i64,
        seq: i64,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
        command: String,
        input: Value,
    },
    InputRequired {
        ts: i64,
        seq: i64,
        prompt: String,
    },
    Status {
        ts: i64,
        seq: i64,
        status: String,
    },
    Error {
        ts: i64,
        seq: i64,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
    },
    RawProviderEvent {
        ts: i64,
        seq: i64,
        provider: String,
        data: Value,
    },
}

impl StructuredSessionEvent {
    pub fn with_sequence(mut self, sequence: i64) -> Self {
        match &mut self {
            Self::SessionStarted { seq, .. }
            | Self::SessionEnded { seq, .. }
            | Self::MessageStarted { seq, .. }
            | Self::MessageDelta { seq, .. }
            | Self::MessageCompleted { seq, .. }
            | Self::ToolStarted { seq, .. }
            | Self::ToolOutput { seq, .. }
            | Self::ToolCompleted { seq, .. }
            | Self::ApprovalRequired { seq, .. }
            | Self::UserMessageAccepted { seq, .. }
            | Self::TurnStarted { seq, .. }
            | Self::TurnCompleted { seq, .. }
            | Self::ApprovalDecisionReserved { seq, .. }
            | Self::ApprovalDecisionStarted { seq, .. }
            | Self::ApprovalDecisionReviewed { seq, .. }
            | Self::ApprovalResolved { seq, .. }
            | Self::ContextUsage { seq, .. }
            | Self::Compaction { seq, .. }
            | Self::CommandAccepted { seq, .. }
            | Self::InputRequired { seq, .. }
            | Self::Status { seq, .. }
            | Self::Error { seq, .. }
            | Self::RawProviderEvent { seq, .. } => *seq = sequence,
        }
        self
    }
    /// Return the sequence number common to every event variant.
    pub fn seq(&self) -> i64 {
        match self {
            Self::SessionStarted { seq, .. }
            | Self::SessionEnded { seq, .. }
            | Self::MessageStarted { seq, .. }
            | Self::MessageDelta { seq, .. }
            | Self::MessageCompleted { seq, .. }
            | Self::ToolStarted { seq, .. }
            | Self::ToolOutput { seq, .. }
            | Self::ToolCompleted { seq, .. }
            | Self::ApprovalRequired { seq, .. }
            | Self::CommandAccepted { seq, .. }
            | Self::InputRequired { seq, .. }
            | Self::Status { seq, .. }
            | Self::Error { seq, .. }
            | Self::RawProviderEvent { seq, .. }
            | Self::UserMessageAccepted { seq, .. }
            | Self::TurnStarted { seq, .. }
            | Self::TurnCompleted { seq, .. }
            | Self::ApprovalDecisionReserved { seq, .. }
            | Self::ApprovalDecisionStarted { seq, .. }
            | Self::ApprovalDecisionReviewed { seq, .. }
            | Self::ApprovalResolved { seq, .. }
            | Self::ContextUsage { seq, .. }
            | Self::Compaction { seq, .. } => *seq,
        }
    }
}

#[cfg(test)]
mod tests {

    mod simplify_verbatim {
        use super::super::simplify_verbatim;

        #[test]
        fn drops_the_verbatim_prefix_from_drive_and_unc_paths() {
            let cases = [
                r"\\?\C:\Users\me\project",
                r"\\?\d:\",
                r"\\?\UNC\server\share\project",
            ];
            assert_eq!(
                cases.map(simplify_verbatim),
                [r"C:\Users\me\project", r"d:\", r"\\server\share\project",]
            );
        }

        #[test]
        fn leaves_paths_without_a_verbatim_drive_or_unc_prefix_alone() {
            let cases = [
                r"C:\Users\me",
                "/home/me/project",
                r"\\server\share",
                r"\\?\Volume{1b3b1146-4076-11e1-84aa-806e6f6e6963}\data",
                r"\\.\pipe\name",
                "",
            ];
            assert_eq!(cases.map(simplify_verbatim), cases);
        }

        #[test]
        fn keeps_the_prefix_when_a_component_only_works_verbatim() {
            let cases = [
                r"\\?\C:\work\trailing.",
                r"\\?\C:\work\trailing \child",
                r"\\?\C:\work\CON",
                r"\\?\C:\work\nul.txt",
                r"\\?\C:\work\com1\child",
            ];
            assert_eq!(cases.map(simplify_verbatim), cases);
        }

        #[test]
        fn treats_reserved_looking_names_that_are_not_devices_as_ordinary() {
            assert_eq!(
                simplify_verbatim(r"\\?\C:\work\console\com10\lpt"),
                r"C:\work\console\com10\lpt"
            );
        }
    }

    mod home_dir {
        use super::super::home_dir_from;
        use std::ffi::OsString;
        use std::path::PathBuf;

        fn lookup<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
            move |key| {
                pairs
                    .iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, value)| OsString::from(value))
            }
        }

        #[test]
        fn prefers_home_over_userprofile_on_every_platform() {
            let env = [("HOME", "/home/me"), ("USERPROFILE", r"C:\Users\me")];
            assert_eq!(
                [
                    home_dir_from(lookup(&env), true),
                    home_dir_from(lookup(&env), false)
                ],
                [
                    Some(PathBuf::from("/home/me")),
                    Some(PathBuf::from("/home/me"))
                ]
            );
        }

        #[test]
        fn windows_falls_back_to_userprofile_but_unix_does_not() {
            let env = [("USERPROFILE", r"C:\Users\me")];
            assert_eq!(
                [
                    home_dir_from(lookup(&env), true),
                    home_dir_from(lookup(&env), false)
                ],
                [Some(PathBuf::from(r"C:\Users\me")), None]
            );
        }

        #[test]
        fn an_empty_home_counts_as_unset() {
            let env = [("HOME", ""), ("USERPROFILE", r"C:\Users\me")];
            assert_eq!(
                [
                    home_dir_from(lookup(&env), true),
                    home_dir_from(lookup(&env), false)
                ],
                [Some(PathBuf::from(r"C:\Users\me")), None]
            );
        }

        #[test]
        fn nothing_set_means_no_home() {
            assert_eq!(home_dir_from(lookup(&[]), true), None);
        }
    }
    use super::*;

    #[test]
    fn default_config_uses_loopback_host() {
        assert_eq!(AppConfig::default().host, IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    #[test]
    fn username_only_testing_is_local_only_and_opt_in() {
        assert!(!AppConfig::default().local_testing_login);
        let config = AppConfig {
            local_testing_login: true,
            jwt_secret: "custom-secret".into(),
            ..AppConfig::default()
        };
        assert!(config.validate_runtime().is_ok());
        assert!(AppConfig {
            host: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            jwt_secret: "custom-secret".into(),
            ..config.clone()
        }
        .validate_runtime()
        .is_err());
        assert!(AppConfig {
            storage_database_url: Some("postgres://fixture".into()),
            ..config
        }
        .validate_runtime()
        .is_err());
    }

    #[test]
    fn default_data_dir_uses_app_specific_directory_name() {
        assert!(AppConfig::default()
            .data_dir
            .ends_with(DEFAULT_APP_DATA_DIR_NAME));
    }

    #[test]
    fn validate_runtime_rejects_default_secret_for_non_loopback_hosts() {
        let config = AppConfig {
            host: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            ..AppConfig::default()
        };

        assert!(config.validate_runtime().is_err());
    }

    #[test]
    fn validate_runtime_rejects_the_public_default_secret_on_every_host() {
        for host in ["127.0.0.1", "::1", "0.0.0.0"] {
            for secret in [DEFAULT_JWT_SECRET, " dev-jwt-secret-change-in-production\n"] {
                let error = AppConfig {
                    host: host.parse().unwrap(),
                    jwt_secret: secret.into(),
                    ..AppConfig::default()
                }
                .validate_runtime()
                .expect_err("the published development key must never sign tokens");
                assert!(error.contains("default JWT secret"), "{error}");
            }
        }
    }

    #[test]
    fn validate_runtime_rejects_blank_secrets_on_every_host() {
        for host in ["127.0.0.1", "::1", "0.0.0.0", "::"] {
            for secret in ["", " ", "\t\n", "\u{2003}"] {
                let error = AppConfig {
                    host: host.parse().unwrap(),
                    jwt_secret: secret.into(),
                    ..AppConfig::default()
                }
                .validate_runtime()
                .expect_err("blank signing keys must fail startup");
                assert!(
                    error.contains("JWT_SECRET") && error.contains("empty"),
                    "{error}"
                );
            }
        }
    }

    #[test]
    fn validate_runtime_allows_custom_secret_for_non_loopback_hosts() {
        let config = AppConfig {
            host: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            jwt_secret: "custom-secret".to_string(),
            ..AppConfig::default()
        };

        assert!(config.validate_runtime().is_ok());
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StructuredSnooze {
    pub until_ms: i64,
    pub after_seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StructuredSettlement {
    pub after_seq: i64,
    pub queue_fingerprint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StructuredThreadMetadata {
    pub topic: Option<String>,
    pub topic_auto_generated: bool,
    pub pinned: bool,
    pub archived: bool,
    pub project_path: Option<String>,
    pub last_activity_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snooze: Option<StructuredSnooze>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settlement: Option<StructuredSettlement>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StructuredSessionSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    /// "supervised", "auto-edit" (the default when absent) or "full".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_mode: Option<String>,
    /// Folders outside the project the user allowed this chat to reach, passed as `--add-dir`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_folders: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub id: String,
    #[serde(default)]
    pub title: String,
    pub cwd: String,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<StructuredThreadMetadata>,
    pub events: Vec<StructuredSessionEvent>,
}
