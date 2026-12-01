//! Locations that file access never reaches, whoever asks: the server's own data and secrets,
//! credential folders in the home directory, and (for writes) shell start-up files.
//!
//! The rules are a plain value built from injected paths, so every rule is testable without
//! touching the real home directory. Paths are compared after resolving symlinks, and for targets
//! that do not exist yet the nearest existing ancestor is resolved and the missing remainder is
//! appended, so neither a link nor a not-yet-created file can slip past.

use std::collections::VecDeque;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

pub(crate) const CREDENTIALS_DENIED: &str =
    "Access denied: this location holds credentials or the server's own data and is not available through file access.";
pub(crate) const STARTUP_DENIED: &str =
    "Access denied: shell start-up files and login items cannot be changed through file access.";

const MAX_REGISTERED_DATA_DIRS: usize = 32;
static SERVER_DATA_DIRS: Mutex<VecDeque<PathBuf>> = Mutex::new(VecDeque::new());

/// Called once the server knows its data folder, so the file routes can never serve it.
pub(crate) fn protect_server_data_dir(data_dir: &Path) {
    let Ok(mut registered) = SERVER_DATA_DIRS.lock() else {
        return;
    };
    if registered.iter().any(|existing| existing == data_dir) {
        return;
    }
    if registered.len() >= MAX_REGISTERED_DATA_DIRS {
        registered.pop_front();
    }
    registered.push_back(data_dir.to_path_buf());
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FileAccess {
    Read,
    Write,
}

#[derive(Debug, Clone)]
struct Protected {
    forms: Vec<PathBuf>,
    except: Vec<PathBuf>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct FileDenyRules {
    always: Vec<Protected>,
    writes: Vec<Protected>,
}

/// A folder the server owns, plus sub-folders inside it that hold user checkouts and stay reachable.
pub(crate) struct ServerDir {
    pub(crate) path: PathBuf,
    pub(crate) except: Vec<PathBuf>,
}

impl FileDenyRules {
    pub(crate) fn new(home: Option<&Path>, server_dirs: &[ServerDir]) -> Self {
        let mut rules = Self::default();
        for dir in server_dirs {
            rules.always.push(protected(&dir.path, &dir.except));
        }
        if let Some(home) = home {
            for relative in HOME_ALWAYS_DENIED {
                rules.always.push(protected(&home.join(relative), &[]));
            }
            for relative in HOME_WRITE_DENIED {
                rules.writes.push(protected(&home.join(relative), &[]));
            }
        }
        rules
    }

    /// The rules for this running server.
    pub(crate) fn current() -> Self {
        let home = terminal_v4_core::home_dir();
        let mut server_dirs: Vec<ServerDir> = Vec::new();
        let mut add_data_dir = |path: PathBuf| {
            if !server_dirs.iter().any(|dir| dir.path == path) {
                server_dirs.push(ServerDir {
                    except: vec![path.join("workspace-git")],
                    path,
                });
            }
        };
        if let Ok(registered) = SERVER_DATA_DIRS.lock() {
            registered.iter().cloned().for_each(&mut add_data_dir);
        }
        for name in ["TERMINAL_DATA_DIR", "DATA_DIR"] {
            if let Some(value) = std::env::var_os(name).filter(|value| !value.is_empty()) {
                add_data_dir(PathBuf::from(value));
            }
        }
        add_data_dir(terminal_v4_core::AppConfig::default().data_dir);
        if let Some(home) = &home {
            server_dirs.push(ServerDir {
                path: home.join(APP_SETTINGS_DIR),
                except: Vec::new(),
            });
        }
        if let Ok(secret_file) = crate::server_secrets::var("JWT_SECRET_FILE") {
            let secret_file = PathBuf::from(secret_file);
            if let Some(folder) = secret_file.parent().filter(|folder| {
                !folder.as_os_str().is_empty()
                    && home.as_deref().is_none_or(|home| !contains(folder, home))
            }) {
                server_dirs.push(ServerDir {
                    path: folder.to_path_buf(),
                    except: Vec::new(),
                });
            }
            server_dirs.push(ServerDir {
                path: secret_file,
                except: Vec::new(),
            });
        }
        Self::new(home.as_deref(), &server_dirs)
    }

    /// Refuses a path the caller may not read (or write).
    pub(crate) fn check(&self, path: &Path, access: FileAccess) -> Result<(), String> {
        self.check_forms(&forms(path), access)
    }

    fn check_forms(&self, candidates: &[PathBuf], access: FileAccess) -> Result<(), String> {
        if self.hits(&self.always, candidates) {
            return Err(CREDENTIALS_DENIED.to_string());
        }
        if access == FileAccess::Write && self.hits(&self.writes, candidates) {
            return Err(STARTUP_DENIED.to_string());
        }
        Ok(())
    }

    pub(crate) fn denies(&self, path: &Path, access: FileAccess) -> bool {
        self.check(path, access).is_err()
    }

    /// For a path under an already-resolved root that is walked without following links:
    /// judged as written, with no file system lookups.
    pub(crate) fn denies_unresolved(&self, path: &Path, access: FileAccess) -> bool {
        self.check_forms(&[clean(path)], access).is_err()
    }

    /// Refuses to delete or move a path that is, or contains, a protected location.
    /// A link is judged as the link itself, since removing it leaves its target alone.
    pub(crate) fn check_removable(&self, path: &Path) -> Result<(), String> {
        let candidates = unfollowed_forms(path);
        self.check_forms(&candidates, FileAccess::Write)?;
        let contains_protected = self
            .always
            .iter()
            .chain(self.writes.iter())
            .flat_map(|protected| protected.forms.iter())
            .any(|form| candidates.iter().any(|candidate| contains(candidate, form)));
        if contains_protected {
            return Err(CREDENTIALS_DENIED.to_string());
        }
        Ok(())
    }

    fn hits(&self, group: &[Protected], candidates: &[PathBuf]) -> bool {
        group.iter().any(|protected| {
            candidates.iter().any(|candidate| {
                protected.forms.iter().any(|form| contains(form, candidate))
                    && !protected
                        .except
                        .iter()
                        .any(|except| contains(except, candidate))
            })
        })
    }
}

const APP_SETTINGS_DIR: &str = "Library/Application Support/com.conor.terminalv4";

const HOME_ALWAYS_DENIED: [&str; 9] = [
    ".ssh",
    ".gnupg",
    ".aws",
    ".config/gh",
    ".docker/config.json",
    ".netrc",
    ".npmrc",
    ".git-credentials",
    "Library/Keychains",
];

const HOME_WRITE_DENIED: [&str; 12] = [
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".zlogin",
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".profile",
    ".zlogout",
    ".bash_logout",
    ".config/fish",
    "Library/LaunchAgents",
];

fn protected(path: &Path, except: &[PathBuf]) -> Protected {
    Protected {
        forms: forms(path),
        except: except.iter().flat_map(|path| forms(path)).collect(),
    }
}

/// The path as written and as resolved, so a link to or from a protected place is caught.
fn forms(path: &Path) -> Vec<PathBuf> {
    let mut forms = vec![clean(path)];
    let resolved = resolve_leniently(path);
    if !forms.contains(&resolved) {
        forms.push(resolved);
    }
    forms
}

fn unfollowed_forms(path: &Path) -> Vec<PathBuf> {
    let cleaned = clean(path);
    let is_link =
        std::fs::symlink_metadata(&cleaned).is_ok_and(|meta| meta.file_type().is_symlink());
    match (is_link, cleaned.parent(), cleaned.file_name()) {
        (true, Some(parent), Some(name)) => {
            let mut forms = vec![cleaned.clone()];
            let resolved = resolve_leniently(parent).join(name);
            if resolved != cleaned {
                forms.push(resolved);
            }
            forms
        }
        _ => forms(path),
    }
}

fn clean(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    absolute
        .components()
        .filter(|component| *component != Component::CurDir)
        .collect()
}

/// Resolves the nearest existing ancestor and appends what does not exist yet.
fn resolve_leniently(path: &Path) -> PathBuf {
    let path = clean(path);
    let mut existing = path.as_path();
    let mut missing: Vec<&std::ffi::OsStr> = Vec::new();
    while std::fs::symlink_metadata(existing).is_err() {
        let (Some(name), Some(parent)) = (existing.file_name(), existing.parent()) else {
            return path;
        };
        missing.push(name);
        existing = parent;
    }
    let Ok(mut resolved) = std::fs::canonicalize(existing) else {
        return path;
    };
    for name in missing.into_iter().rev() {
        resolved.push(name);
    }
    resolved
}

/// Whether `inner` is `outer` or lies inside it. Case-insensitive where the file system is.
fn contains(outer: &Path, inner: &Path) -> bool {
    let mut outer = outer.components();
    let mut inner = inner.components();
    loop {
        match (outer.next(), inner.next()) {
            (None, _) => return true,
            (Some(_), None) => return false,
            (Some(a), Some(b)) => {
                if !same_component(&a, &b) {
                    return false;
                }
            }
        }
    }
}

#[cfg(any(target_os = "macos", windows))]
fn same_component(a: &Component, b: &Component) -> bool {
    a == b
        || a.as_os_str().to_string_lossy().to_lowercase()
            == b.as_os_str().to_string_lossy().to_lowercase()
}

#[cfg(not(any(target_os = "macos", windows)))]
fn same_component(a: &Component, b: &Component) -> bool {
    a == b
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    struct Fixture {
        _root: tempfile::TempDir,
        home: PathBuf,
        data: PathBuf,
        rules: FileDenyRules,
    }

    fn fixture() -> Fixture {
        let root = tempdir().unwrap();
        let base = std::fs::canonicalize(root.path()).unwrap();
        let home = base.join("home");
        let data = base.join("server-data");
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("jwt-secret.key"), "secret").unwrap();
        std::fs::write(data.join("terminal.db"), "db").unwrap();
        std::fs::create_dir_all(data.join("workspace-git").join("owner")).unwrap();
        let rules = FileDenyRules::new(
            Some(&home),
            &[ServerDir {
                path: data.clone(),
                except: vec![data.join("workspace-git")],
            }],
        );
        Fixture {
            _root: root,
            home,
            data,
            rules,
        }
    }

    #[test]
    fn server_data_secrets_and_database_are_refused_for_reads_and_writes() {
        let fixture = fixture();
        for name in ["jwt-secret.key", "terminal.db", "vault-encryption.key"] {
            let path = fixture.data.join(name);
            for access in [FileAccess::Read, FileAccess::Write] {
                assert_eq!(
                    fixture.rules.check(&path, access),
                    Err(CREDENTIALS_DENIED.to_string()),
                    "{name} {access:?}"
                );
            }
        }
    }

    #[test]
    fn managed_checkouts_inside_the_data_folder_stay_reachable() {
        let fixture = fixture();
        let checkout = fixture
            .data
            .join("workspace-git")
            .join("owner")
            .join("repo");
        assert_eq!(fixture.rules.check(&checkout, FileAccess::Read), Ok(()));
        assert_eq!(fixture.rules.check(&checkout, FileAccess::Write), Ok(()));
    }

    #[test]
    fn every_home_credential_location_is_refused_even_when_it_does_not_exist_yet() {
        let fixture = fixture();
        for relative in [
            ".ssh/id_ed25519",
            ".ssh/authorized_keys",
            ".gnupg/private-keys-v1.d/key",
            ".aws/credentials",
            ".config/gh/hosts.yml",
            ".docker/config.json",
            ".netrc",
            ".npmrc",
            ".git-credentials",
            "Library/Keychains/login.keychain-db",
        ] {
            let path = fixture.home.join(relative);
            assert_eq!(
                fixture.rules.check(&path, FileAccess::Read),
                Err(CREDENTIALS_DENIED.to_string()),
                "{relative}"
            );
        }
    }

    #[test]
    fn a_missing_target_two_levels_under_a_denied_folder_is_refused() {
        let fixture = fixture();
        let path = fixture
            .home
            .join(".aws")
            .join("sso")
            .join("cache")
            .join("token");
        assert!(!fixture.home.join(".aws").exists());
        assert!(fixture.rules.denies(&path, FileAccess::Write));
    }

    #[test]
    fn neighbouring_names_are_not_mistaken_for_denied_ones() {
        let fixture = fixture();
        for relative in [
            ".sshd-notes",
            ".config/ghost",
            ".docker/contexts",
            "projects/.ssh-demo",
        ] {
            let path = fixture.home.join(relative);
            assert_eq!(
                fixture.rules.check(&path, FileAccess::Write),
                Ok(()),
                "{relative}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_into_a_denied_folder_is_refused_after_resolution() {
        let fixture = fixture();
        let link = fixture.home.join("shortcut");
        std::os::unix::fs::symlink(&fixture.data, &link).unwrap();
        assert!(fixture
            .rules
            .denies(&link.join("jwt-secret.key"), FileAccess::Read));
        let ssh_link = fixture.home.join("docs-link");
        std::os::unix::fs::symlink(fixture.home.join(".ssh"), &ssh_link).unwrap();
        assert!(fixture
            .rules
            .denies(&ssh_link.join("new-file"), FileAccess::Write));
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn differently_cased_names_are_refused_where_the_file_system_ignores_case() {
        let fixture = fixture();
        assert!(fixture
            .rules
            .denies(&fixture.home.join(".SSH").join("id_rsa"), FileAccess::Read));
        assert!(fixture
            .rules
            .denies(&fixture.home.join(".Zshrc"), FileAccess::Write));
        assert!(fixture
            .rules
            .denies(&fixture.data.join("JWT-Secret.key"), FileAccess::Read));
    }

    #[test]
    fn shell_start_up_files_and_login_items_are_refused_for_writes_only() {
        let fixture = fixture();
        for relative in [
            ".zshrc",
            ".zshenv",
            ".zprofile",
            ".bashrc",
            ".bash_profile",
            ".profile",
            ".config/fish/config.fish",
            "Library/LaunchAgents/com.example.plist",
        ] {
            let path = fixture.home.join(relative);
            assert_eq!(
                fixture.rules.check(&path, FileAccess::Write),
                Err(STARTUP_DENIED.to_string()),
                "{relative}"
            );
            assert_eq!(
                fixture.rules.check(&path, FileAccess::Read),
                Ok(()),
                "{relative}"
            );
        }
    }

    #[test]
    fn removing_a_folder_that_contains_protected_paths_is_refused() {
        let fixture = fixture();
        assert_eq!(
            fixture.rules.check_removable(&fixture.home),
            Err(CREDENTIALS_DENIED.to_string())
        );
        assert_eq!(
            fixture.rules.check_removable(&fixture.home.join(".ssh")),
            Err(CREDENTIALS_DENIED.to_string())
        );
        assert_eq!(
            fixture
                .rules
                .check_removable(&fixture.home.join("projects")),
            Ok(())
        );
    }

    #[test]
    fn registered_data_folders_are_protected_by_the_running_rules() {
        let root = tempdir().unwrap();
        let data = std::fs::canonicalize(root.path())
            .unwrap()
            .join("registered");
        std::fs::create_dir_all(&data).unwrap();
        protect_server_data_dir(&data);
        assert!(FileDenyRules::current().denies(&data.join("terminal.db"), FileAccess::Read));
    }
}
