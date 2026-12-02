use super::*;
use serde_json::json;
use std::time::Duration;

const PROMPT_TOOL: &str = "mcp__terminal_v4_browser__permission_prompt";

fn manager(data: &Path) -> StructuredSessionManager {
    StructuredSessionManager::new(AppConfig {
        data_dir: data.into(),
        ..Default::default()
    })
}

async fn claude_chat(manager: &StructuredSessionManager, workspace: &Path) -> String {
    manager
        .create_session(
            "owner",
            workspace.to_str().unwrap(),
            Some("claude"),
            None,
            None,
        )
        .await
        .unwrap()
        .id
}

fn ask(
    manager: &StructuredSessionManager,
    id: &str,
    tool: &'static str,
    input: Value,
) -> tokio::task::JoinHandle<Result<bool, String>> {
    let manager = manager.clone();
    let id = id.to_owned();
    tokio::spawn(async move {
        manager
            .request_claude_permission("owner", &id, tool, input)
            .await
    })
}

async fn cards(manager: &StructuredSessionManager, id: &str) -> Vec<StructuredSessionEvent> {
    manager
        .get_session("owner", id)
        .await
        .unwrap()
        .unwrap()
        .events
        .into_iter()
        .filter(|event| matches!(event, StructuredSessionEvent::ApprovalRequired { .. }))
        .collect()
}

async fn nth_card_id(manager: &StructuredSessionManager, id: &str, count: usize) -> String {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let shown = cards(manager, id).await;
            if shown.len() >= count {
                return match &shown[count - 1] {
                    StructuredSessionEvent::ApprovalRequired {
                        approval_id: Some(id),
                        ..
                    } => id.clone(),
                    other => panic!("not an approval: {other:?}"),
                };
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

fn outside_of(event: &StructuredSessionEvent) -> Option<terminal_v4_core::OutsideFolder> {
    match event {
        StructuredSessionEvent::ApprovalRequired { outside_folder, .. } => outside_folder.clone(),
        _ => None,
    }
}

fn canonical(path: &Path) -> String {
    path.canonicalize().unwrap().to_string_lossy().into_owned()
}

fn browser() -> (
    tempfile::TempDir,
    crate::workspace_browser::AgentBrowserConnection,
) {
    let dir = tempfile::tempdir().unwrap();
    let connection = crate::workspace_browser::agent_connection(
        &AppConfig {
            data_dir: dir.path().into(),
            ..Default::default()
        },
        "owner",
        "claude:fixture:turn",
    )
    .unwrap();
    (dir, connection)
}

fn options(
    access: Option<&str>,
    folders: &[&str],
    connection: Option<crate::workspace_browser::AgentBrowserConnection>,
) -> StructuredSpawnOptions {
    StructuredSpawnOptions {
        prompt: "Question".into(),
        cwd: "/work/project".into(),
        session_id: None,
        model: None,
        reasoning: None,
        service_tier: None,
        access_mode: access.map(Into::into),
        extra_folders: folders.iter().map(|folder| (*folder).to_owned()).collect(),
        plan: false,
        turn_id: None,
        browser: connection,
    }
}

fn values_after(args: &[String], flag: &str) -> Vec<String> {
    args.windows(2)
        .filter(|pair| pair[0] == flag)
        .map(|pair| pair[1].clone())
        .collect()
}

#[test]
fn auto_claude_runs_in_auto_mode_and_asks_through_the_prompt_tool() {
    let (_dir, connection) = browser();
    let prompt_tool = |access: Option<&str>, connection| {
        let args = ClaudeStructuredProvider::args(&options(access, &[], connection), false);
        (
            values_after(&args, "--permission-mode"),
            values_after(&args, "--permission-prompt-tool"),
        )
    };
    let tool = vec![PROMPT_TOOL.to_owned()];
    assert_eq!(
        [
            prompt_tool(None, Some(connection.clone())),
            prompt_tool(Some("auto-edit"), Some(connection.clone())),
            prompt_tool(Some("supervised"), Some(connection.clone())),
            prompt_tool(Some("full"), Some(connection.clone())),
            prompt_tool(Some("auto-edit"), None),
        ],
        [
            (vec!["auto".to_owned()], tool.clone()),
            (vec!["auto".to_owned()], tool.clone()),
            (vec!["manual".to_owned()], tool),
            (vec![], vec![]),
            (vec!["auto".to_owned()], vec![]),
        ]
    );
}

#[test]
fn an_older_claude_cli_keeps_accept_edits_with_the_prompt_tool() {
    let (_dir, connection) = browser();
    let args = ClaudeStructuredProvider::args_with_default_mode(
        &options(Some("auto-edit"), &[], Some(connection)),
        false,
        "acceptEdits",
    );
    assert_eq!(
        (
            values_after(&args, "--permission-mode"),
            values_after(&args, "--permission-prompt-tool")
        ),
        (vec!["acceptEdits".to_owned()], vec![PROMPT_TOOL.to_owned()])
    );
}

#[test]
fn the_fallback_mode_never_changes_supervised_full_or_plan() {
    let (_dir, connection) = browser();
    let modes = |access: Option<&str>, plan: bool| {
        let mut options = options(access, &[], Some(connection.clone()));
        options.plan = plan;
        let args = ClaudeStructuredProvider::args_with_default_mode(&options, false, "acceptEdits");
        (
            values_after(&args, "--permission-mode"),
            args.iter()
                .any(|arg| arg == "--dangerously-skip-permissions"),
        )
    };
    assert_eq!(
        [
            modes(Some("supervised"), false),
            modes(Some("full"), false),
            modes(Some("auto-edit"), true),
        ],
        [
            (vec!["manual".to_owned()], false),
            (vec![], true),
            (vec!["plan".to_owned()], false),
        ]
    );
}

#[test]
fn plan_turns_never_get_the_prompt_tool() {
    let (_dir, connection) = browser();
    let mut plan = options(Some("auto-edit"), &[], Some(connection));
    plan.plan = true;
    let args = ClaudeStructuredProvider::args(&plan, false);
    assert_eq!(
        (
            values_after(&args, "--permission-mode"),
            values_after(&args, "--permission-prompt-tool")
        ),
        (vec!["plan".to_owned()], vec![])
    );
}

#[test]
fn granted_folders_follow_the_project_in_order_once_and_never_root_or_home() {
    let home = std::env::var("HOME").unwrap();
    let args = ClaudeStructuredProvider::args(
        &options(
            Some("auto-edit"),
            &[
                "/srv/b",
                "/",
                &home,
                "/srv/a",
                "/srv/b",
                "/srv/x/../b",
                "/work/project",
            ],
            None,
        ),
        false,
    );
    assert_eq!(
        values_after(&args, "--add-dir"),
        ["/work/project", "/srv/b", "/srv/a"]
    );
}

#[test]
fn a_chat_with_no_granted_folders_passes_only_the_project() {
    let args = ClaudeStructuredProvider::args(&options(None, &[], None), false);
    assert_eq!(values_after(&args, "--add-dir"), ["/work/project"]);
}

#[test]
fn a_snapshot_saved_before_extra_folders_existed_still_loads() {
    let old = json!({
        "id": "ss-old", "title": "t", "cwd": "/w", "provider": "claude",
        "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
        "accessMode": "auto-edit", "events": []
    });
    let loaded: StructuredSessionSnapshot = serde_json::from_value(old).unwrap();
    let saved = serde_json::to_value(&loaded).unwrap();
    assert_eq!(
        (loaded.extra_folders, saved.get("extraFolders")),
        (Vec::<String>::new(), None)
    );
}

#[tokio::test]
async fn an_outside_read_card_names_the_folder_and_allowing_it_stores_it_for_the_next_turn() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let sessions = outside.path().join("sessions");
    std::fs::create_dir(&sessions).unwrap();
    let file = sessions.join("a.jsonl");
    std::fs::write(&file, "x").unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;

    let first = ask(&manager, &id, "Read", json!({"file_path": file}));
    let approval = nth_card_id(&manager, &id, 1).await;
    let shown = outside_of(&cards(&manager, &id).await[0]).unwrap();
    manager
        .approve_bound_for_session("owner", &id, &approval)
        .await
        .unwrap();
    let allowed = first.await.unwrap().unwrap();

    let stored = manager
        .get_session("owner", &id)
        .await
        .unwrap()
        .unwrap()
        .extra_folders;
    let reloaded = StructuredSessionManager::new(AppConfig {
        data_dir: data.path().into(),
        ..Default::default()
    })
    .get_session("owner", &id)
    .await
    .unwrap()
    .unwrap()
    .extra_folders;
    assert_eq!(
        (allowed, shown.grantable, stored.clone(), reloaded),
        (true, true, vec![canonical(&sessions)], stored)
    );
    assert_eq!(shown.path, canonical(&sessions));
}

#[tokio::test]
async fn allowing_once_stores_nothing_and_asks_again() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let file = outside.path().join("a.txt");
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;

    let first = ask(&manager, &id, "Read", json!({"file_path": file}));
    let approval = nth_card_id(&manager, &id, 1).await;
    manager
        .approve_bound("owner", &id, Some(&approval), true, None)
        .await
        .unwrap();
    assert!(first.await.unwrap().unwrap());
    let second = ask(&manager, &id, "Read", json!({"file_path": file}));
    let again = nth_card_id(&manager, &id, 2).await;
    manager
        .approve_bound("owner", &id, Some(&again), false, None)
        .await
        .unwrap();
    assert_eq!(
        (
            second.await.unwrap().unwrap(),
            manager
                .get_session("owner", &id)
                .await
                .unwrap()
                .unwrap()
                .extra_folders
        ),
        (false, Vec::<String>::new())
    );
}

#[tokio::test]
async fn reads_under_a_granted_folder_make_no_card_but_other_folders_still_do() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let granted = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;

    let grant = ask(
        &manager,
        &id,
        "Grep",
        json!({"path": granted.path(), "pattern": "x"}),
    );
    let approval = nth_card_id(&manager, &id, 1).await;
    manager
        .approve_bound_for_session("owner", &id, &approval)
        .await
        .unwrap();
    assert!(grant.await.unwrap().unwrap());

    let inside = manager
        .request_claude_permission(
            "owner",
            &id,
            "Read",
            json!({"file_path": granted.path().join("deep/b.txt")}),
        )
        .await
        .unwrap();
    let searched = manager
        .request_claude_permission(
            "owner",
            &id,
            "Glob",
            json!({"path": granted.path(), "pattern": "**/*.rs"}),
        )
        .await
        .unwrap();
    assert_eq!(
        (inside, searched, cards(&manager, &id).await.len()),
        (true, true, 1)
    );

    let elsewhere = ask(
        &manager,
        &id,
        "Read",
        json!({"file_path": other.path().join("c.txt")}),
    );
    let card = nth_card_id(&manager, &id, 2).await;
    manager
        .approve_bound("owner", &id, Some(&card), false, None)
        .await
        .unwrap();
    assert!(!elsewhere.await.unwrap().unwrap());
}

#[tokio::test]
async fn a_folder_grant_never_widens_bash_beyond_its_exact_command() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let granted = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;
    let command = format!("grep -rl needle {}", granted.path().display());

    let first = ask(&manager, &id, "Bash", json!({"command": command}));
    let approval = nth_card_id(&manager, &id, 1).await;
    let shown = outside_of(&cards(&manager, &id).await[0]).unwrap();
    manager
        .approve_bound_for_session("owner", &id, &approval)
        .await
        .unwrap();
    assert!(first.await.unwrap().unwrap());

    let same = manager
        .request_claude_permission("owner", &id, "Bash", json!({"command": command}))
        .await
        .unwrap();
    let different = ask(
        &manager,
        &id,
        "Bash",
        json!({"command": format!("cat {}/secret.txt", granted.path().display())}),
    );
    let card = nth_card_id(&manager, &id, 2).await;
    manager
        .approve_bound("owner", &id, Some(&card), false, None)
        .await
        .unwrap();
    assert_eq!(
        (
            shown.path,
            manager
                .get_session("owner", &id)
                .await
                .unwrap()
                .unwrap()
                .extra_folders,
            same,
            different.await.unwrap().unwrap(),
        ),
        (
            canonical(granted.path()),
            vec![canonical(granted.path())],
            true,
            false
        )
    );
}

#[tokio::test]
async fn the_whole_disk_cannot_be_granted_and_its_card_offers_no_folder() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;
    let input = json!({"file_path": "/terminal-v4-no-such-file.txt"});

    let first = ask(&manager, &id, "Read", input.clone());
    let approval = nth_card_id(&manager, &id, 1).await;
    let shown = outside_of(&cards(&manager, &id).await[0]).unwrap();
    manager
        .approve_bound_for_session("owner", &id, &approval)
        .await
        .unwrap();
    assert!(first.await.unwrap().unwrap());
    let second = ask(&manager, &id, "Read", input);
    let again = nth_card_id(&manager, &id, 2).await;
    manager
        .approve_bound("owner", &id, Some(&again), false, None)
        .await
        .unwrap();
    assert_eq!(
        (
            shown.path,
            shown.grantable,
            second.await.unwrap().unwrap(),
            manager
                .get_session("owner", &id)
                .await
                .unwrap()
                .unwrap()
                .extra_folders
        ),
        ("/".to_owned(), false, false, Vec::<String>::new())
    );
}

#[tokio::test]
async fn supervised_chats_keep_their_existing_cards_and_never_get_a_folder_offer() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;
    manager
        .update_access_mode("owner", &id, "supervised")
        .await
        .unwrap();

    let first = ask(
        &manager,
        &id,
        "Read",
        json!({"file_path": outside.path().join("a.txt")}),
    );
    let approval = nth_card_id(&manager, &id, 1).await;
    let shown = outside_of(&cards(&manager, &id).await[0]);
    manager
        .approve_bound_for_session("owner", &id, &approval)
        .await
        .unwrap();
    assert!(first.await.unwrap().unwrap());
    let next_read = manager
        .request_claude_permission(
            "owner",
            &id,
            "Read",
            json!({"file_path": outside.path().join("b.txt")}),
        )
        .await
        .unwrap();
    assert_eq!(
        (
            shown,
            next_read,
            manager
                .get_session("owner", &id)
                .await
                .unwrap()
                .unwrap()
                .extra_folders
        ),
        (None, true, Vec::<String>::new())
    );
}

#[tokio::test]
async fn removing_a_granted_folder_drops_it_and_survives_a_reload() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let kept = tempfile::tempdir().unwrap();
    let dropped = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;
    for folder in [kept.path(), dropped.path()] {
        let granted = ask(
            &manager,
            &id,
            "Read",
            json!({"file_path": folder.join("f")}),
        );
        let count = cards(&manager, &id).await.len() + 1;
        let approval = nth_card_id(&manager, &id, count).await;
        manager
            .approve_bound_for_session("owner", &id, &approval)
            .await
            .unwrap();
        assert!(granted.await.unwrap().unwrap());
    }

    let after = manager
        .remove_extra_folder("owner", &id, &canonical(dropped.path()))
        .await
        .unwrap();
    let missing = manager
        .remove_extra_folder("owner", &id, "/not/granted")
        .await
        .unwrap_err();
    let reloaded = StructuredSessionManager::new(AppConfig {
        data_dir: data.path().into(),
        ..Default::default()
    })
    .get_session("owner", &id)
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        (after.extra_folders, missing.code, reloaded.extra_folders),
        (
            vec![canonical(kept.path())],
            "not_found",
            vec![canonical(kept.path())]
        )
    );
}

#[tokio::test]
async fn a_chat_keeps_at_most_sixteen_extra_folders() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;
    let roots: Vec<_> = (0..=folder_access::MAX_EXTRA_FOLDERS)
        .map(|_| tempfile::tempdir().unwrap())
        .collect();
    let mut last = None;
    for (index, folder) in roots.iter().enumerate() {
        let granted = ask(
            &manager,
            &id,
            "Read",
            json!({"file_path": folder.path().join("f")}),
        );
        let approval = nth_card_id(&manager, &id, index + 1).await;
        last = Some(shown_grantable(&manager, &id, index).await);
        let outcome = manager
            .approve_bound_for_session("owner", &id, &approval)
            .await;
        assert!(outcome.is_ok());
        assert!(granted.await.unwrap().unwrap());
    }
    assert_eq!(
        (
            last,
            manager
                .get_session("owner", &id)
                .await
                .unwrap()
                .unwrap()
                .extra_folders
                .len()
        ),
        (Some(false), folder_access::MAX_EXTRA_FOLDERS)
    );
}

async fn shown_grantable(manager: &StructuredSessionManager, id: &str, index: usize) -> bool {
    outside_of(&cards(manager, id).await[index])
        .unwrap()
        .grantable
}

#[cfg(unix)]
#[tokio::test]
async fn a_folder_grant_is_refused_once_the_owner_is_logging_out() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let state = crate::state::AppState::new_runtime(AppConfig {
        data_dir: data.path().into(),
        ..Default::default()
    })
    .unwrap();
    let manager = state.structured_session_manager();
    let id = claude_chat(&manager, workspace.path()).await;
    let task = ask(
        &manager,
        &id,
        "Read",
        json!({"file_path": outside.path().join("f")}),
    );
    let approval = nth_card_id(&manager, &id, 1).await;
    let live = manager.owned_session("owner", &id).await.unwrap().unwrap();
    manager.stop_owner_cleanup_workers().await.unwrap();
    let logout = state.clone();
    tokio::task::spawn_blocking(move || logout.logout_user("owner"))
        .await
        .unwrap()
        .unwrap();

    let refused = manager.resolve_claude_session_permission(
        &id,
        &approval,
        &mut *live.state.lock().await,
        None,
    );
    let stored = live.state.lock().await.extra_folders.clone();
    manager.start_owner_cleanup_workers().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(3), task).await;
    assert_eq!((refused.is_err(), stored), (true, Vec::<String>::new()));
}
