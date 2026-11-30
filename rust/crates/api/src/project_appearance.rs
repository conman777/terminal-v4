//! Reads a project's icon file and guesses what kind of project it is, so the thread list can draw it.
//!
//! The folder must sit inside the allowed file roots, every candidate file is resolved and has to stay
//! inside that folder (no symlink escapes), only small raster/SVG icons are returned, and the answer may
//! be cached by the browser for a few minutes.
use crate::{auth::AuthenticatedUser, files, ApiError};
use axum::{
    extract::Query,
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

use crate::state::AppState;

const MAX_ICON_BYTES: u64 = 96 * 1024;
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_PATH_LEN: usize = 4096;
const ICON_DIRECTORIES: [&str; 5] = ["", "public", "static", "assets", "frontend/public"];
const ICON_NAMES: [&str; 10] = [
    "favicon.svg",
    "favicon.png",
    "favicon.ico",
    "icon.svg",
    "icon.png",
    "app-icon.svg",
    "app-icon.png",
    "appicon.png",
    "logo.svg",
    "logo.png",
];

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/api/workspace/project-appearance", get(read_appearance))
}

#[derive(Deserialize)]
struct AppearanceQuery {
    path: String,
}

async fn read_appearance(
    Extension(_user): Extension<AuthenticatedUser>,
    Query(query): Query<AppearanceQuery>,
) -> Result<Response, ApiError> {
    if query.path.is_empty()
        || query.path.len() > MAX_PATH_LEN
        || query.path.chars().any(char::is_control)
        || !Path::new(&query.path).is_absolute()
    {
        return Err(ApiError::bad_request(
            "An absolute project directory is required",
        ));
    }
    let root = files::resolve_existing_contained_path(&query.path).map_err(|_| ApiError {
        status: StatusCode::FORBIDDEN,
        message: "Project directory is not available".into(),
    })?;
    if !root.is_dir() {
        return Err(ApiError::bad_request("Project path is not a directory"));
    }
    let body = tokio::task::spawn_blocking(move || appearance(&root))
        .await
        .map_err(|_| ApiError::internal("Project appearance lookup failed"))?;
    let mut response = Json(body).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=300"),
    );
    Ok(response)
}

fn appearance(root: &Path) -> Value {
    json!({ "kind": detect_kind(root), "icon": find_icon(root) })
}

/// Favicons beat app icons beat logos; within one name the project root beats `public`, `static` and so on.
fn find_icon(root: &Path) -> Option<Value> {
    let listings: Vec<HashMap<String, PathBuf>> = ICON_DIRECTORIES
        .iter()
        .filter_map(|directory| fs::read_dir(root.join(directory)).ok())
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| {
                    Some((
                        entry.file_name().to_str()?.to_ascii_lowercase(),
                        entry.path(),
                    ))
                })
                .collect()
        })
        .collect();
    ICON_NAMES.iter().find_map(|name| {
        listings
            .iter()
            .find_map(|listing| listing.get(*name).and_then(|path| read_icon(root, path)))
    })
}

fn read_icon(root: &Path, candidate: &Path) -> Option<Value> {
    let resolved = fs::canonicalize(candidate).ok()?;
    if !resolved.starts_with(root) {
        return None;
    }
    let metadata = fs::metadata(&resolved).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_ICON_BYTES {
        return None;
    }
    let bytes = fs::read(&resolved).ok()?;
    let mime = icon_mime(&resolved, &bytes)?;
    Some(json!({ "mime": mime, "data": STANDARD.encode(bytes) }))
}

/// The type is decided by the file's own bytes; the extension only has to agree with them.
fn icon_mime(path: &Path, bytes: &[u8]) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "png" if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) => {
            Some("image/png")
        }
        "ico" if bytes.starts_with(&[0, 0, 1, 0]) => Some("image/x-icon"),
        "svg" => {
            let text = std::str::from_utf8(bytes).ok()?;
            text.contains("<svg").then_some("image/svg+xml")
        }
        _ => None,
    }
}

fn read_small(path: &Path) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_MANIFEST_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn detect_kind(root: &Path) -> &'static str {
    let package = read_small(&root.join("package.json")).unwrap_or_default();
    let cargo = read_small(&root.join("Cargo.toml")).unwrap_or_default();
    let has = |relative: &str| root.join(relative).exists();
    let mentions = |text: &str, names: &[&str]| {
        names.iter().any(|name| {
            text.contains(&format!("\"{name}\"")) || text.contains(&format!("{name} ="))
        })
    };
    if has("project.godot")
        || has("ProjectSettings")
        || mentions(
            &package,
            &["three", "phaser", "pixi.js", "babylonjs", "@babylonjs/core"],
        )
        || mentions(&cargo, &["bevy", "macroquad", "ggez"])
    {
        return "game";
    }
    if mentions(
        &package,
        &[
            "react",
            "vue",
            "svelte",
            "next",
            "vite",
            "astro",
            "@angular/core",
        ],
    ) || has("index.html")
        || has("public/index.html")
    {
        return "web";
    }
    let binary = cargo.contains("[[bin]]")
        || has("src/main.rs")
        || package.contains("\"bin\"")
        || (has("go.mod") && has("cmd"))
        || read_small(&root.join("pyproject.toml"))
            .is_some_and(|text| text.contains("[project.scripts]"));
    if binary {
        return "terminal";
    }
    if has("src/lib.rs")
        || package.contains("\"main\"")
        || package.contains("\"exports\"")
        || has("pyproject.toml")
        || has("setup.py")
    {
        return "library";
    }
    "generic"
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: [u8; 12] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];

    fn project() -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        (directory, root)
    }

    #[test]
    fn finds_an_icon_in_public_and_prefers_svg_favicons_over_logos() {
        let (_guard, root) = project();
        fs::create_dir(root.join("public")).unwrap();
        fs::write(
            root.join("public/Favicon.SVG"),
            "<svg xmlns='http://www.w3.org/2000/svg'/>",
        )
        .unwrap();
        fs::write(root.join("logo.png"), PNG).unwrap();
        let icon = find_icon(&root).unwrap();
        assert_eq!(icon["mime"], "image/svg+xml");
    }

    #[test]
    fn rejects_icons_whose_bytes_do_not_match_their_extension_or_that_are_too_large() {
        let (_guard, root) = project();
        fs::write(root.join("favicon.png"), "not a png").unwrap();
        fs::write(root.join("favicon.ico"), vec![0u8; 4]).unwrap();
        assert!(find_icon(&root).is_none());
        let mut big = PNG.to_vec();
        big.resize(MAX_ICON_BYTES as usize + 1, 0);
        fs::write(root.join("logo.png"), big).unwrap();
        assert!(find_icon(&root).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_a_symlink_that_leaves_the_project() {
        let (_guard, root) = project();
        let (_outside_guard, outside) = project();
        fs::write(outside.join("secret.svg"), "<svg>secret</svg>").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.svg"), root.join("favicon.svg")).unwrap();
        assert!(find_icon(&root).is_none());
    }

    #[test]
    fn returns_the_icon_as_base64_with_its_type() {
        let (_guard, root) = project();
        fs::write(root.join("icon.png"), PNG).unwrap();
        let icon = find_icon(&root).unwrap();
        assert_eq!(icon["data"], STANDARD.encode(PNG));
        assert_eq!(icon["mime"], "image/png");
    }

    #[test]
    fn guesses_the_project_kind_from_its_manifests() {
        let kinds = [
            (
                vec![("package.json", r#"{"dependencies":{"react":"18"}}"#)],
                "web",
            ),
            (
                vec![("package.json", r#"{"dependencies":{"three":"1"}}"#)],
                "game",
            ),
            (
                vec![("Cargo.toml", "[package]\nname='x'\n[[bin]]\nname='x'")],
                "terminal",
            ),
            (
                vec![("Cargo.toml", "[dependencies]\nbevy = \"0.14\"")],
                "game",
            ),
            (vec![("pyproject.toml", "[project]\nname='x'")], "library"),
            (vec![], "generic"),
        ];
        for (files, expected) in kinds {
            let (_guard, root) = project();
            for (name, text) in files {
                fs::write(root.join(name), text).unwrap();
            }
            assert_eq!(detect_kind(&root), expected);
        }
    }
}
