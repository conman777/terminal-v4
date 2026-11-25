use rand::RngCore;
use std::collections::HashMap;
use std::env::VarError;
use std::ffi::OsString;
use std::io::Write;
use std::path::Path;
use std::sync::OnceLock;

pub(crate) const JWT_SECRET_FILE_NAME: &str = "jwt-secret.key";

/// Server-only secrets. Terminals, tmux, agents and their tools never inherit these.
pub const SERVER_SECRET_ENV_VARS: [&str; 7] = [
    "JWT_SECRET",
    "JWT_SECRET_FILE",
    "VAULT_ENCRYPTION_KEY",
    "STORAGE_DATABASE_URL",
    "TERMINAL_V4_RELAY_KEY",
    "TERMINAL_V4_RELAY_SERVER_KEY",
    "GROQ_API_KEY",
];

static WITHHELD: OnceLock<HashMap<&'static str, OsString>> = OnceLock::new();

/// Moves the server secrets out of this process's environment, so no child process can
/// inherit them; the server keeps reading them through [`var`]. Call before starting threads.
pub fn withhold_from_children() {
    let values = SERVER_SECRET_ENV_VARS
        .iter()
        .filter_map(|name| std::env::var_os(name).map(|value| (*name, value)))
        .collect();
    if WITHHELD.set(values).is_ok() {
        for name in SERVER_SECRET_ENV_VARS {
            std::env::remove_var(name);
        }
    }
}

/// A server secret, from the environment or from before it was withheld from children.
pub(crate) fn var(name: &str) -> Result<String, VarError> {
    debug_assert!(SERVER_SECRET_ENV_VARS.contains(&name), "{name}");
    match WITHHELD.get() {
        Some(values) => values
            .get(name)
            .ok_or(VarError::NotPresent)?
            .clone()
            .into_string()
            .map_err(VarError::NotUnicode),
        None => std::env::var(name),
    }
}

/// A V4 runtime child opens this account's vault itself, so it alone gets the vault key.
pub(crate) fn pass_vault_key(command: &mut tokio::process::Command) {
    if let Ok(key) = var("VAULT_ENCRYPTION_KEY") {
        command.env("VAULT_ENCRYPTION_KEY", key);
    }
}

/// Signing key for access tokens, in order: `JWT_SECRET`, the file named by `JWT_SECRET_FILE`,
/// then a random key generated once and kept (owner-only) at `<data_dir>/jwt-secret.key`.
pub fn resolve_jwt_secret(data_dir: &Path) -> Result<String, String> {
    resolve_jwt_secret_from(
        data_dir,
        configured(var("JWT_SECRET"), "JWT_SECRET")?.as_deref(),
        configured(var("JWT_SECRET_FILE"), "JWT_SECRET_FILE")?.as_deref(),
    )
}

fn configured(
    value: Result<String, std::env::VarError>,
    name: &str,
) -> Result<Option<String>, String> {
    match value {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(format!("{name} must be valid Unicode")),
    }
}

pub(crate) fn resolve_jwt_secret_from(
    data_dir: &Path,
    secret: Option<&str>,
    secret_file: Option<&str>,
) -> Result<String, String> {
    // Used verbatim, as before; a blank value is rejected by `validate_runtime`.
    if let Some(secret) = secret {
        return Ok(secret.to_string());
    }
    if let Some(path) = secret_file {
        let secret = std::fs::read_to_string(path)
            .map_err(|error| format!("Cannot read JWT_SECRET_FILE at {path}: {error}"))?;
        let secret = secret.trim();
        if secret.is_empty() {
            return Err(format!("JWT_SECRET_FILE at {path} is empty"));
        }
        return Ok(secret.to_string());
    }
    load_or_create_installation_secret(data_dir)
}

fn load_or_create_installation_secret(data_dir: &Path) -> Result<String, String> {
    let path = data_dir.join(JWT_SECRET_FILE_NAME);
    match std::fs::symlink_metadata(&path) {
        Ok(metadata) => {
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err(format!("{} must be a regular file", path.display()));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if metadata.permissions().mode() & 0o077 != 0 {
                    return Err(format!("{} permissions must be 0600", path.display()));
                }
            }
            let secret = std::fs::read_to_string(&path)
                .map_err(|error| format!("Cannot read {}: {error}", path.display()))?;
            if secret.len() != 64 || !secret.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err(format!(
                    "{} is invalid; restore it or remove it to sign everyone out",
                    path.display()
                ));
            }
            Ok(secret)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(data_dir).map_err(|error| error.to_string())?;
            let mut bytes = [0u8; 32];
            rand::rng().fill_bytes(&mut bytes);
            let secret = hex::encode(bytes);
            // Owner-only temp file, published atomically; a concurrent creator wins unchanged.
            let mut temporary =
                tempfile::NamedTempFile::new_in(data_dir).map_err(|error| error.to_string())?;
            temporary
                .write_all(secret.as_bytes())
                .and_then(|_| temporary.as_file().sync_all())
                .map_err(|error| error.to_string())?;
            match temporary.persist_noclobber(&path) {
                Ok(_) => Ok(secret),
                Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    load_or_create_installation_secret(data_dir)
                }
                Err(error) => Err(error.to_string()),
            }
        }
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn withheld_secrets_reach_the_server_but_no_child_process() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "server_secrets::tests::withholding_fixture",
                "--ignored",
                "--nocapture",
            ])
            .env("V4_WITHHOLD_FIXTURE", "1")
            .env("JWT_SECRET", "synthetic-signing-key")
            .env("VAULT_ENCRYPTION_KEY", "synthetic-vault-key")
            .env("GROQ_API_KEY", "synthetic-groq-key")
            .env("STORAGE_DATABASE_URL", "postgres://synthetic")
            .env("TERMINAL_V4_RELAY_KEY", "synthetic-relay-key")
            .env("V4_UNRELATED_SETTING", "kept")
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "{stdout}{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(stdout.contains("WITHHOLD-OK"), "{stdout}");
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "subprocess fixture"]
    fn withholding_fixture() {
        if std::env::var_os("V4_WITHHOLD_FIXTURE").is_none() {
            return;
        }
        withhold_from_children();
        let child = std::process::Command::new("/usr/bin/env").output().unwrap();
        let child_env = String::from_utf8_lossy(&child.stdout);
        let leaked: Vec<_> = SERVER_SECRET_ENV_VARS
            .iter()
            .filter(|name| {
                child_env
                    .lines()
                    .any(|line| line.starts_with(&format!("{name}=")))
            })
            .collect();
        assert_eq!(leaked, Vec::<&&str>::new(), "{child_env}");
        assert!(child_env.contains("V4_UNRELATED_SETTING=kept"));
        assert_eq!(var("JWT_SECRET").as_deref(), Ok("synthetic-signing-key"));
        assert_eq!(var("GROQ_API_KEY").as_deref(), Ok("synthetic-groq-key"));
        assert_eq!(
            var("TERMINAL_V4_RELAY_SERVER_KEY"),
            Err(VarError::NotPresent)
        );
        let mut runtime = tokio::process::Command::new("/usr/bin/env");
        pass_vault_key(&mut runtime);
        let runtime_output = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async move { runtime.output().await })
            .unwrap();
        let runtime_env = String::from_utf8_lossy(&runtime_output.stdout).into_owned();
        assert!(runtime_env.contains("VAULT_ENCRYPTION_KEY=synthetic-vault-key"));
        assert!(!runtime_env.contains("JWT_SECRET="));
        println!("WITHHOLD-OK");
    }

    #[test]
    fn an_unset_secret_is_generated_once_and_reused() {
        let directory = tempfile::tempdir().unwrap();
        let first = resolve_jwt_secret_from(directory.path(), None, None).unwrap();
        let second = resolve_jwt_secret_from(directory.path(), None, None).unwrap();
        let other = tempfile::tempdir().unwrap();
        let elsewhere = resolve_jwt_secret_from(other.path(), None, None).unwrap();
        assert_eq!(first, second);
        assert_ne!(first, elsewhere);
        assert_eq!(first.len(), 64);
        assert_ne!(first, terminal_v4_core::DEFAULT_JWT_SECRET);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(directory.path().join(JWT_SECRET_FILE_NAME))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn configured_secrets_take_precedence_and_a_broken_file_is_an_error() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("configured");
        std::fs::write(&file, "  from-file\n").unwrap();
        let file = file.to_str().unwrap();
        let empty = directory.path().join("empty");
        std::fs::write(&empty, "\n").unwrap();
        let missing = directory.path().join("missing");
        assert_eq!(
            [
                resolve_jwt_secret_from(directory.path(), Some(" explicit "), Some(file)),
                resolve_jwt_secret_from(directory.path(), None, Some(file)),
            ],
            [Ok(" explicit ".to_string()), Ok("from-file".to_string())]
        );
        let missing_error =
            resolve_jwt_secret_from(directory.path(), None, missing.to_str()).unwrap_err();
        let empty_error =
            resolve_jwt_secret_from(directory.path(), None, empty.to_str()).unwrap_err();
        assert!(
            missing_error.contains("Cannot read JWT_SECRET_FILE"),
            "{missing_error}"
        );
        assert!(empty_error.contains("is empty"), "{empty_error}");
        assert!(!directory.path().join(JWT_SECRET_FILE_NAME).exists());
    }

    #[cfg(unix)]
    #[test]
    fn an_exposed_or_damaged_installation_secret_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(JWT_SECRET_FILE_NAME);
        resolve_jwt_secret_from(directory.path(), None, None).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let exposed = resolve_jwt_secret_from(directory.path(), None, None).unwrap_err();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::write(&path, "short").unwrap();
        let damaged = resolve_jwt_secret_from(directory.path(), None, None).unwrap_err();
        assert!(exposed.contains("0600"), "{exposed}");
        assert!(damaged.contains("invalid"), "{damaged}");
    }
}
