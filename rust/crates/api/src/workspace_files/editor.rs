use super::*;
use axum::http::{header, StatusCode};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct EditRequest {
    session_id: String,
    root: String,
    path: String,
    change: Option<Change>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    revision: String,
    text: String,
}

pub(super) async fn edit_content(
    State(state): State<AppState>,
    Extension(user): Extension<AuthenticatedUser>,
    Json(input): Json<EditRequest>,
) -> Result<Response, ApiError> {
    let root = session_workspace(&state, &user.user_id, &input.session_id).await?;
    if input.root.len() > 2048
        || !Path::new(&input.root).is_absolute()
        || crate::files::resolve_existing_contained_path(&input.root)
            .ok()
            .as_deref()
            != Some(&root)
    {
        return Err(ApiError::bad_request("Workspace changed. Reopen the file."));
    }
    let path = input.path;
    let change = input.change;
    let result = tokio::task::spawn_blocking(move || edit(&root, &path, change))
        .await
        .map_err(|_| ApiError::internal("File editor failed"))??;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(result)).into_response())
}

fn changed() -> ApiError {
    ApiError {
        status: StatusCode::CONFLICT,
        message: "File changed on disk. Copy your edits before reopening.".into(),
    }
}

fn supported(text: &str) -> bool {
    text.len() as u64 <= MAX_CONTENT_FILE_BYTES
        && !text.contains('\0')
        && (!text.contains('\r') || !text.replace("\r\n", "").contains(['\n', '\r']))
}

fn edit(root: &Path, path: &str, change: Option<Change>) -> Result<Value, ApiError> {
    use crate::file_access::{FileAccess, FileDenyRules};
    use sha2::{Digest, Sha256};
    use std::{io::Read, os::unix::fs::MetadataExt};
    // Serialize saves so two editor tabs cannot both replace the same revision.
    static SAVE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = if change.is_some() {
        Some(
            SAVE.lock()
                .map_err(|_| ApiError::internal("File editor unavailable"))?,
        )
    } else {
        None
    };
    let rules = FileDenyRules::current();
    if path
        .split('/')
        .any(|part| part.eq_ignore_ascii_case(".git"))
        || rules.denies_unresolved(&root.join(path), FileAccess::Write)
        || rules.denies_unresolved(&root.join(path), FileAccess::Read)
    {
        return Err(ApiError::bad_request("This file cannot be edited"));
    }
    let directory = open_workspace_root(root).map_err(ApiError::bad_request)?;
    let file = open_workspace_file(&directory, path).map_err(ApiError::bad_request)?;
    let meta = file.metadata().map_err(|_| changed())?;
    if meta.nlink() != 1
        || meta.mode() & 0o200 == 0
        || meta.mode() & 0o7000 != 0
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.len() > MAX_CONTENT_FILE_BYTES
    {
        return Err(ApiError::bad_request(
            "Only writable, individually owned files up to 256 KiB can be edited",
        ));
    }
    let mut text = String::new();
    file.take(MAX_CONTENT_FILE_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|_| ApiError::bad_request("Cannot read this file as UTF-8"))?;
    if !supported(&text) {
        return Err(ApiError::bad_request(
            "The editor requires UTF-8 text with consistent line endings",
        ));
    }
    let revision = format!("{:x}", Sha256::digest(text.as_bytes()));
    let Some(change) = change else {
        return Ok(json!({"text":text,"revision":revision}));
    };
    if revision != change.revision {
        return Err(changed());
    }
    if !supported(&change.text) {
        return Err(ApiError::bad_request("Save valid text up to 256 KiB"));
    }
    let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
    let parent = open_workspace_directory(&directory, folder).map_err(ApiError::bad_request)?;
    replace(&parent, name, &meta, change.text.as_bytes())?;
    Ok(json!({"saved":true}))
}

fn replace(
    parent: &std::fs::File,
    name: &str,
    before: &std::fs::Metadata,
    text: &[u8],
) -> Result<(), ApiError> {
    use std::{
        ffi::CString,
        io::Write,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::fs::{MetadataExt, PermissionsExt},
        },
    };
    let name = CString::new(name).map_err(|_| ApiError::bad_request("Invalid file name"))?;
    let temp = CString::new(format!(".v4-edit-{}", uuid::Uuid::new_v4())).unwrap();
    let dir = parent.as_raw_fd();
    let failure =
        || ApiError::internal("Could not save changes. Check disk space and file permissions.");
    // Keep all operations relative to the checked directory, even if a path is swapped.
    let fd = unsafe {
        libc::openat(
            dir,
            temp.as_ptr(),
            libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_CLOEXEC,
            0o600 as libc::c_int,
        )
    };
    if fd < 0 {
        return Err(failure());
    }
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    let result = (|| {
        file.write_all(text)
            .and_then(|_| {
                file.set_permissions(std::fs::Permissions::from_mode(before.mode() & 0o777))
            })
            .and_then(|_| file.sync_all())
            .map_err(|_| failure())?;
        let current = open_child(parent, &name)
            .ok_or_else(changed)?
            .metadata()
            .map_err(|_| changed())?;
        let version = |m: &std::fs::Metadata| {
            (
                m.dev(),
                m.ino(),
                m.len(),
                m.ctime(),
                m.ctime_nsec(),
                m.mtime(),
                m.mtime_nsec(),
            )
        };
        if version(before) != version(&current) {
            return Err(changed());
        }
        if unsafe { libc::renameat(dir, temp.as_ptr(), dir, name.as_ptr()) } != 0 {
            return Err(failure());
        }
        Ok(())
    })();
    if result.is_err() {
        unsafe {
            libc::unlinkat(dir, temp.as_ptr(), 0);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[test]
    fn refuses_unsupported_files_without_replacing_them() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for (path, bytes) in [
            ("binary", b"abc\0def".to_vec()),
            ("mixed", b"a\r\nb\n".to_vec()),
            ("large", vec![b'a'; MAX_CONTENT_FILE_BYTES as usize + 1]),
        ] {
            std::fs::write(root.join(path), &bytes).unwrap();
            assert!(edit(&root, path, None).is_err());
            assert_eq!(std::fs::read(root.join(path)).unwrap(), bytes);
        }
        let path = root.join("source");
        std::fs::write(&path, "original").unwrap();
        let opened = edit(&root, "source", None).unwrap();
        let save = || {
            Some(Change {
                revision: opened["revision"].as_str().unwrap().into(),
                text: "changed".into(),
            })
        };
        symlink(&path, root.join("alias")).unwrap();
        assert!(edit(&root, "alias", save()).is_err());
        std::fs::hard_link(&path, root.join("linked")).unwrap();
        assert!(edit(&root, "source", save()).is_err());
        std::fs::remove_file(root.join("linked")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o400)).unwrap();
        assert!(edit(&root, "source", save()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
    }
}
