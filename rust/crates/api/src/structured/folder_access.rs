//! Folders outside a Claude chat's project that the user can open to it.
//!
//! Claude refuses to read outside its working folders unless asked through the permission
//! prompt. The approval card offers the one folder a request reaches, and a granted folder is
//! passed to the next turn as `--add-dir`, like Claude Code's own `/add-dir`.

use serde_json::Value;
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

pub(super) const MAX_EXTRA_FOLDERS: usize = 16;

const FILE_READ_TOOLS: [&str; 4] = ["read", "grep", "glob", "ls"];

pub(super) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
}

fn normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

/// Follows symlinks for the part of the path that exists, so a link cannot lead out of a folder.
pub(super) fn resolve(path: &Path) -> PathBuf {
    let path = normalize(path);
    let mut existing = path.as_path();
    let mut missing: Vec<&OsStr> = Vec::new();
    loop {
        if let Ok(real) = existing.canonicalize() {
            return missing
                .iter()
                .rev()
                .fold(real, |folder, part| folder.join(part));
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                missing.push(name);
                existing = parent;
            }
            _ => return path,
        }
    }
}

/// An absolute path, or one starting with `~`, as a resolved path.
pub(super) fn parse_path(raw: &str, home: Option<&Path>) -> Option<PathBuf> {
    let raw = raw.trim();
    let expanded = if raw == "~" {
        home?.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home?.join(rest)
    } else {
        PathBuf::from(raw)
    };
    expanded.is_absolute().then(|| resolve(&expanded))
}

/// Whether the whole folder may be opened to a chat. Never `/`, the home folder or a parent of it.
pub(super) fn is_grantable(folder: &Path, home: Option<&Path>) -> bool {
    folder.is_absolute()
        && folder.parent().is_some()
        && home.is_none_or(|home| !resolve(home).starts_with(folder))
}

pub(super) fn display(folder: &Path, home: Option<&Path>) -> String {
    if let Some(home) = home {
        if let Ok(rest) = folder.strip_prefix(resolve(home)) {
            return if rest.as_os_str().is_empty() {
                "~".into()
            } else {
                format!("~/{}", rest.display())
            };
        }
    }
    folder.display().to_string()
}

/// The `--add-dir` values for a chat: the project first, then each granted folder once.
pub(super) fn add_dir_values(cwd: &str, folders: &[String], home: Option<&Path>) -> Vec<String> {
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut values = Vec::new();
    if !cwd.trim().is_empty() {
        seen.push(resolve(Path::new(cwd)));
        values.push(cwd.to_owned());
    }
    for folder in folders {
        let resolved = resolve(Path::new(folder));
        if !is_grantable(&resolved, home) || seen.contains(&resolved) {
            continue;
        }
        seen.push(resolved);
        values.push(folder.clone());
    }
    values
}

pub(super) fn is_file_read_tool(tool: &str) -> bool {
    FILE_READ_TOOLS.contains(&tool.to_ascii_lowercase().as_str())
}

fn is_inside_any(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| path.starts_with(root))
}

fn folder_of(path: &Path) -> PathBuf {
    if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent().unwrap_or(path).to_path_buf()
    }
}

/// The path a file-reading tool is pointed at.
fn file_tool_path(tool: &str, input: &Value, home: Option<&Path>) -> Option<PathBuf> {
    let key = if tool.eq_ignore_ascii_case("read") {
        "file_path"
    } else {
        "path"
    };
    parse_path(input.get(key)?.as_str()?, home)
}

/// Absolute or `~` words in a shell command.
fn command_paths(command: &str, home: Option<&Path>) -> Vec<PathBuf> {
    command
        .split(|c: char| c.is_whitespace() || "|&;<>()'\"`".contains(c))
        .filter(|word| word.starts_with('/') || word.starts_with('~'))
        .filter(|word| !word.starts_with("/dev/"))
        .filter_map(|word| parse_path(word, home))
        .collect()
}

/// The one folder outside `roots` that a request reaches, when there is exactly one.
pub(super) fn outside_folder(
    tool: &str,
    input: &Value,
    roots: &[PathBuf],
    home: Option<&Path>,
) -> Option<PathBuf> {
    let paths = if is_file_read_tool(tool) {
        file_tool_path(tool, input, home).into_iter().collect()
    } else {
        command_paths(input.get("command")?.as_str()?, home)
    };
    let mut folders: Vec<PathBuf> = Vec::new();
    for path in paths.iter().filter(|path| !is_inside_any(path, roots)) {
        let folder = folder_of(path);
        if !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    (folders.len() == 1).then(|| folders.remove(0))
}

/// A file-reading call that stays inside folders the user already opened to this chat.
pub(super) fn is_covered_read(
    tool: &str,
    input: &Value,
    granted: &[PathBuf],
    home: Option<&Path>,
) -> bool {
    if !is_file_read_tool(tool) || granted.is_empty() {
        return false;
    }
    let pattern = input.get("pattern").and_then(Value::as_str).unwrap_or("");
    if tool.eq_ignore_ascii_case("glob")
        && (pattern.starts_with('/') || pattern.starts_with('~') || pattern.contains(".."))
    {
        return false;
    }
    file_tool_path(tool, input, home).is_some_and(|path| is_inside_any(&path, granted))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn home() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("users/ada");
        std::fs::create_dir_all(&home).unwrap();
        let home = resolve(&home);
        (dir, home)
    }

    #[test]
    fn root_home_and_its_parents_cannot_be_granted() {
        let (_dir, home) = home();
        let parent = home.parent().unwrap().to_path_buf();
        let grantable = |folder: &Path| is_grantable(folder, Some(&home));
        assert_eq!(
            [
                Path::new("/"),
                parent.as_path(),
                home.as_path(),
                home.join(".codex").as_path(),
                home.join(".codex/sessions").as_path(),
                Path::new("/srv/data"),
                Path::new("relative/dir"),
            ]
            .map(grantable),
            [false, false, false, true, true, true, false]
        );
    }

    #[test]
    fn add_dir_values_keep_the_project_first_and_skip_duplicates_root_and_home() {
        let (_dir, home) = home();
        let home_text = home.display().to_string();
        let folders: Vec<String> = [
            "/srv/data",
            "/",
            home_text.as_str(),
            "/srv/data",
            "/srv/data/../data",
            "/srv/other",
            "/work/project",
        ]
        .map(String::from)
        .into();
        assert_eq!(
            add_dir_values("/work/project", &folders, Some(&home)),
            ["/work/project", "/srv/data", "/srv/other"]
        );
    }

    #[test]
    fn add_dir_values_without_a_project_list_only_granted_folders() {
        assert_eq!(
            add_dir_values(" ", &["/srv/data".to_owned()], Some(&home().1)),
            ["/srv/data"]
        );
    }

    #[test]
    fn display_shows_the_home_folder_as_a_tilde() {
        let (_dir, home) = home();
        let lookalike = format!("{}m/x", home.display());
        assert_eq!(
            [
                home.display().to_string(),
                home.join(".codex/sessions").display().to_string(),
                lookalike.clone(),
                "/srv/data".to_owned(),
            ]
            .map(|folder| display(Path::new(&folder), Some(&home))),
            [
                "~".to_owned(),
                "~/.codex/sessions".to_owned(),
                lookalike,
                "/srv/data".to_owned()
            ]
        );
    }

    #[test]
    fn a_read_names_the_parent_folder_of_the_file() {
        let outside = tempfile::tempdir().unwrap();
        let sub = outside.path().join("sessions");
        std::fs::create_dir(&sub).unwrap();
        let file = sub.join("a.jsonl");
        std::fs::write(&file, "x").unwrap();
        let roots = [resolve(Path::new("/nonexistent-project"))];
        assert_eq!(
            outside_folder("Read", &json!({"file_path": file}), &roots, None),
            Some(resolve(&sub))
        );
    }

    #[test]
    fn a_search_names_the_folder_it_searches() {
        let outside = tempfile::tempdir().unwrap();
        let roots = [resolve(Path::new("/nonexistent-project"))];
        assert_eq!(
            ["Grep", "Glob", "LS"].map(|tool| outside_folder(
                tool,
                &json!({"path": outside.path(), "pattern": "x"}),
                &roots,
                None
            )),
            [0; 3].map(|_| Some(resolve(outside.path())))
        );
    }

    #[test]
    fn reads_inside_the_project_are_not_outside() {
        let project = tempfile::tempdir().unwrap();
        let roots = [resolve(project.path())];
        let inside = project.path().join("src/../a.txt");
        assert_eq!(
            outside_folder("Read", &json!({"file_path": inside}), &roots, None),
            None
        );
    }

    #[test]
    fn dot_dot_cannot_slip_out_of_the_project() {
        let project = tempfile::tempdir().unwrap();
        let roots = [resolve(project.path())];
        let escape = format!("{}/../elsewhere/a.txt", project.path().display());
        assert_eq!(
            outside_folder("Read", &json!({"file_path": escape}), &roots, None)
                .map(|folder| folder.ends_with("elsewhere")),
            Some(true)
        );
    }

    #[test]
    fn a_sibling_with_the_same_prefix_is_not_inside_the_project() {
        let parent = tempfile::tempdir().unwrap();
        let project = parent.path().join("app");
        let sibling = parent.path().join("app-secrets");
        std::fs::create_dir_all(&sibling).unwrap();
        let roots = [resolve(&project)];
        assert_eq!(
            outside_folder(
                "Read",
                &json!({"file_path": sibling.join("k")}),
                &roots,
                None
            ),
            Some(resolve(&sibling))
        );
    }

    #[test]
    fn a_symlink_out_of_the_project_counts_as_outside() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("n.txt"), "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), project.path().join("link")).unwrap();
        let roots = [resolve(project.path())];
        assert_eq!(
            outside_folder(
                "Read",
                &json!({"file_path": project.path().join("link/n.txt")}),
                &roots,
                None
            ),
            Some(resolve(outside.path()))
        );
    }

    #[test]
    fn a_command_names_its_one_outside_folder() {
        let outside = tempfile::tempdir().unwrap();
        let roots = [resolve(Path::new("/nonexistent-project"))];
        let command = format!(
            "grep -rl needle {} | wc -l > /dev/null",
            outside.path().display()
        );
        assert_eq!(
            outside_folder("Bash", &json!({"command": command}), &roots, None),
            Some(resolve(outside.path()))
        );
    }

    #[test]
    fn a_command_reaching_two_outside_folders_names_none() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let roots = [resolve(Path::new("/nonexistent-project"))];
        let command = format!(
            "diff {} {}",
            first.path().display(),
            second.path().display()
        );
        assert_eq!(
            outside_folder("Bash", &json!({"command": command}), &roots, None),
            None
        );
    }

    #[test]
    fn a_command_expands_a_leading_tilde() {
        let home = tempfile::tempdir().unwrap();
        let codex = home.path().join(".codex/sessions");
        std::fs::create_dir_all(&codex).unwrap();
        let roots = [resolve(Path::new("/nonexistent-project"))];
        assert_eq!(
            outside_folder(
                "Bash",
                &json!({"command": "ls ~/.codex/sessions"}),
                &roots,
                Some(home.path())
            ),
            Some(resolve(&codex))
        );
    }

    #[test]
    fn a_command_without_paths_or_a_tool_without_files_names_nothing() {
        let roots = [resolve(Path::new("/nonexistent-project"))];
        assert_eq!(
            [
                outside_folder("Bash", &json!({"command": "ls -la"}), &roots, None),
                outside_folder("Edit", &json!({"file_path": "/etc/hosts"}), &roots, None),
                outside_folder("Bash", &json!({}), &roots, None),
            ],
            [None, None, None]
        );
    }

    #[test]
    fn only_file_reads_under_a_granted_folder_are_covered() {
        let granted = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let roots = [resolve(granted.path())];
        let inside = granted.path().join("sub/a.txt");
        let escape = format!("{}/../{}/a.txt", granted.path().display(), "x");
        let covered = |tool: &str, input: Value| is_covered_read(tool, &input, &roots, None);
        assert_eq!(
            [
                covered("Read", json!({"file_path": inside})),
                covered("Grep", json!({"path": granted.path(), "pattern": "x"})),
                covered("Read", json!({"file_path": other.path().join("a")})),
                covered("Read", json!({"file_path": escape})),
                covered("Glob", json!({"path": granted.path(), "pattern": "/etc/*"})),
                covered("Glob", json!({"path": granted.path(), "pattern": "../*"})),
                covered("Edit", json!({"file_path": inside})),
                covered("Bash", json!({"command": "cat a"})),
            ],
            [true, true, false, false, false, false, false, false]
        );
    }
}
