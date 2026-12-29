use arboard::Clipboard;
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request};
use tempfile::TempDir;

// X11 needs a live clipboard owner. Pasting a file also requires its original bytes.
#[derive(Default)]
pub struct FileClipboard(Mutex<Option<(Clipboard, TempDir)>>);

impl FileClipboard {
    pub fn clear_staging(&self) {
        if let Ok(mut slot) = self.0.lock() {
            slot.take();
        }
    }
}

fn validate(encoded: &str, size: usize) -> Result<String, &'static str> {
    const INVALID: &str = "Invalid file name";
    if size > 16 * 1024 * 1024 {
        return Err("File exceeds 16 MiB");
    }
    let name = percent_encoding::percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|_| INVALID)?;
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if name.is_empty()
        || name.len() > 255
        || name.ends_with([' ', '.'])
        || name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
        || matches!(
            stem.as_str(),
            "CON" | "AUX" | "PRN" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.chars().count() == 4
            && stem.ends_with([
                '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³',
            ])
    {
        return Err(INVALID);
    }
    Ok(name.into_owned())
}

#[tauri::command]
pub fn copy_file(
    window: tauri::WebviewWindow,
    request: Request<'_>,
    state: tauri::State<'_, FileClipboard>,
) -> Result<(), &'static str> {
    let url = window.url().map_err(|_| "Unavailable window")?;
    if window.label() != "main"
        || url.origin().ascii_serialization() != "http://localhost:3030"
        || url.path() != "/"
    {
        return Err("Unavailable window");
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Invalid clipboard data");
    };
    let encoded = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .ok_or("Missing name")?;
    let name = validate(encoded, bytes.len())?;
    let mut slot = state.0.lock().map_err(|_| "Clipboard unavailable")?;
    let (folder, file) = stage(&name, bytes)?;
    let mut clipboard = Clipboard::new().map_err(|_| "Clipboard unavailable")?;
    clipboard
        .set()
        .file_list(&[file])
        .map_err(|_| "Clipboard update failed")?;
    *slot = Some((clipboard, folder));
    Ok(())
}

fn stage(name: &str, bytes: &[u8]) -> Result<(TempDir, std::path::PathBuf), &'static str> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let folder = builder
        .prefix("v4-copy-")
        .tempdir()
        .map_err(|_| "Cannot stage file")?;
    let file = folder.path().join(name);
    std::fs::write(&file, bytes).map_err(|_| "Cannot write file")?;
    Ok((folder, file))
}

#[cfg(test)]
mod tests {
    #[test]
    fn stages_a_private_copy_until_released() {
        let (folder, file) = super::stage("project.md", &[0, 255]).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), [0, 255]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                folder.path().metadata().unwrap().permissions().mode() & 0o077,
                0
            );
        }
        drop(folder);
        assert!(!file.exists());
    }

    #[test]
    fn validates_flat_names_and_size_before_staging() {
        assert_eq!(super::validate("caf%C3%A9%20a.md", 0).unwrap(), "café a.md");
        for name in [
            "",
            ".",
            "..",
            "%2Ftmp%2Fx",
            "..%5Cfoo",
            "c%3Afile",
            "file%00",
            "CON.txt",
            "a.",
        ] {
            assert!(super::validate(name, 1).is_err(), "{name}");
        }
        assert!(super::validate("test", 16 * 1024 * 1024 + 1).is_err());
    }
}
