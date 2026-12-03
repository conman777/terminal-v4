//! Where the shared browser keeps sign-ins for one account. The worker reads and
//! writes `state.json` itself; the server only prepares the private folder, stores
//! the "Keep sign-ins" choice and removes the file when asked.
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    path::{Path, PathBuf},
};

const SETTINGS: &str = "settings.json";
pub(super) const STATE: &str = "state.json";

pub(super) fn directory(data: &Path, owner: &str) -> Result<PathBuf, String> {
    if owner.is_empty() || owner.len() > 512 || owner.chars().any(char::is_control) {
        return Err("Invalid browser account scope".into());
    }
    Ok(data
        .join("workspace-browser")
        .join("profiles")
        .join(hex::encode(Sha256::digest(owner.as_bytes()))))
}

fn private_directory(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err("Browser profile folder is not a private folder".into());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(path).map_err(|_| "Cannot create the browser profile folder")?;
        }
        Err(_) => return Err("Cannot inspect the browser profile folder".into()),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "Cannot protect the browser profile folder")?;
    }
    Ok(())
}

/// Creates `workspace-browser/profiles/<account hash>` with owner-only access.
pub(super) fn prepare(data: &Path, owner: &str) -> Result<PathBuf, String> {
    let profile = directory(data, owner)?;
    let root = data.join("workspace-browser");
    private_directory(&root)?;
    private_directory(&root.join("profiles"))?;
    private_directory(&profile)?;
    Ok(profile)
}

/// Sign-ins are kept unless the account turned it off.
pub(super) fn keep_sign_ins(profile: &Path) -> bool {
    let path = profile.join(SETTINGS);
    if std::fs::symlink_metadata(&path).is_ok_and(|metadata| !metadata.is_file()) {
        return true;
    }
    std::fs::read(&path)
        .ok()
        .filter(|bytes| bytes.len() <= 4096)
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|value| value["keepSignIns"].as_bool())
        .unwrap_or(true)
}

pub(super) fn set_keep_sign_ins(profile: &Path, keep: bool) -> Result<(), String> {
    let mut file = tempfile::NamedTempFile::new_in(profile)
        .map_err(|_| "Cannot save the browser sign-in setting")?;
    file.write_all(
        serde_json::json!({ "keepSignIns": keep })
            .to_string()
            .as_bytes(),
    )
    .and_then(|_| file.as_file().sync_all())
    .map_err(|_| "Cannot save the browser sign-in setting")?;
    file.persist(profile.join(SETTINGS))
        .map_err(|_| "Cannot save the browser sign-in setting")?;
    Ok(())
}

const VIEW: &str = "view.json";
/// Device presets the worker knows; `fit` follows the panel size.
pub(super) const DEVICES: [&str; 5] = ["fit", "iphone-15", "iphone-se", "ipad", "desktop"];

/// The account's last "View as" choice, as `{"name","rotated"}`, if it is valid.
pub(super) fn view(profile: &Path) -> Option<serde_json::Value> {
    let path = profile.join(VIEW);
    if !std::fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
        return None;
    }
    let value = std::fs::read(&path)
        .ok()
        .filter(|bytes| bytes.len() <= 1024)
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())?;
    let name = value["name"]
        .as_str()
        .filter(|name| DEVICES.contains(name))?;
    Some(serde_json::json!({ "name": name, "rotated": value["rotated"] == true }))
}

pub(super) fn set_view(profile: &Path, name: &str, rotated: bool) -> Result<(), String> {
    if !DEVICES.contains(&name) {
        return Err("Choose a supported device".into());
    }
    let mut file =
        tempfile::NamedTempFile::new_in(profile).map_err(|_| "Cannot save the browser device")?;
    file.write_all(
        serde_json::json!({ "name": name, "rotated": rotated })
            .to_string()
            .as_bytes(),
    )
    .and_then(|_| file.as_file().sync_all())
    .map_err(|_| "Cannot save the browser device")?;
    file.persist(profile.join(VIEW))
        .map_err(|_| "Cannot save the browser device")?;
    Ok(())
}

pub(super) fn forget_sign_ins(profile: &Path) -> Result<(), String> {
    match std::fs::remove_file(profile.join(STATE)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Cannot remove saved sign-ins".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_is_private_per_account_and_keeps_sign_ins_by_default() {
        let data = tempfile::tempdir().unwrap();
        let first = prepare(data.path(), "owner-a").unwrap();
        let second = prepare(data.path(), "owner-b").unwrap();
        assert_ne!(first, second);
        assert_eq!(
            first,
            data.path()
                .join("workspace-browser/profiles")
                .join(hex::encode(Sha256::digest(b"owner-a")))
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [
                data.path().join("workspace-browser"),
                data.path().join("workspace-browser/profiles"),
                first.clone(),
            ] {
                assert_eq!(
                    std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                    0o700
                );
            }
        }
        assert!(keep_sign_ins(&first));
        set_keep_sign_ins(&first, false).unwrap();
        assert!(!keep_sign_ins(&first));
        assert!(keep_sign_ins(&second));
        std::fs::write(first.join(STATE), b"{}").unwrap();
        forget_sign_ins(&first).unwrap();
        assert!(!first.join(STATE).exists());
        forget_sign_ins(&first).unwrap();
    }

    #[test]
    fn device_choice_is_remembered_per_account_and_validated() {
        let data = tempfile::tempdir().unwrap();
        let first = prepare(data.path(), "owner-a").unwrap();
        let second = prepare(data.path(), "owner-b").unwrap();
        assert_eq!(view(&first), None);
        set_view(&first, "iphone-se", true).unwrap();
        assert_eq!(
            view(&first),
            Some(serde_json::json!({"name":"iphone-se","rotated":true}))
        );
        assert_eq!(view(&second), None);
        assert!(set_view(&first, "watch", false).is_err());
        std::fs::write(first.join(VIEW), br#"{"name":"../etc","rotated":true}"#).unwrap();
        assert_eq!(view(&first), None);
    }

    #[cfg(unix)]
    #[test]
    fn profile_refuses_a_symlinked_folder() {
        let data = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), data.path().join("workspace-browser"))
            .unwrap();
        assert!(prepare(data.path(), "owner").is_err());
    }
}
