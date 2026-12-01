use super::*;
use serde_json::json;
use std::time::Duration;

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

async fn approval_ids(manager: &StructuredSessionManager, id: &str, count: usize) -> Vec<String> {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let events = manager
                .get_session("owner", id)
                .await
                .unwrap()
                .unwrap()
                .events;
            let ids: Vec<_> = events
                .iter()
                .filter_map(|event| match event {
                    StructuredSessionEvent::ApprovalRequired {
                        approval_id: Some(id),
                        ..
                    } => Some(id.clone()),
                    _ => None,
                })
                .collect();
            if ids.len() >= count {
                return ids;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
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

fn resolved(events: &[StructuredSessionEvent]) -> Vec<(String, bool)> {
    events
        .iter()
        .filter_map(|event| match event {
            StructuredSessionEvent::ApprovalResolved {
                approval_id,
                approved,
                ..
            } => Some((approval_id.clone(), *approved)),
            _ => None,
        })
        .collect()
}

#[test]
fn allow_keys_are_exact_for_commands_and_tool_wide_for_everything_else() {
    let key = |tool: &str, input: Value| claude_allow_key(tool, &input);
    assert_eq!(
        (
            key("Bash", json!({"command": "ls -la"})),
            key("Bash", json!({"command": "ls"})),
            key("Bash", json!({})),
            key("Bash", json!({"command": "  "})),
            key("mcp__shell__exec", json!({"command": "ls"})),
            key("Edit", json!({"file_path": "/work/a.txt"})),
            key("Edit", json!({"file_path": "/work/b.txt"})),
            key("Read", Value::Null),
        ),
        (
            Some("Bash\u{0}ls -la".into()),
            Some("Bash\u{0}ls".into()),
            None,
            None,
            Some("mcp__shell__exec\u{0}ls".into()),
            Some("Edit".into()),
            Some("Edit".into()),
            Some("Read".into()),
        )
    );
}

#[tokio::test]
async fn allowing_one_command_for_the_chat_allows_only_that_exact_command() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;

    let first = ask(&manager, &id, "Bash", json!({"command": "ls"}));
    let approval = approval_ids(&manager, &id, 1).await.remove(0);
    manager
        .approve_bound_for_session("owner", &id, &approval)
        .await
        .unwrap();
    assert!(first.await.unwrap().unwrap());

    let same = manager
        .request_claude_permission("owner", &id, "Bash", json!({"command": "ls"}))
        .await
        .unwrap();
    let different = ask(&manager, &id, "Bash", json!({"command": "rm -rf build"}));
    let second = approval_ids(&manager, &id, 2).await.remove(1);
    manager
        .approve_bound("owner", &id, Some(&second), false, None)
        .await
        .unwrap();
    assert_eq!((same, different.await.unwrap().unwrap()), (true, false));
}

#[tokio::test]
async fn allowing_an_edit_for_the_chat_stays_tool_wide() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;

    let first = ask(&manager, &id, "Edit", json!({"file_path": "/work/a.txt"}));
    let approval = approval_ids(&manager, &id, 1).await.remove(0);
    manager
        .approve_bound_for_session("owner", &id, &approval)
        .await
        .unwrap();
    assert!(first.await.unwrap().unwrap());

    let other_file = manager
        .request_claude_permission("owner", &id, "Edit", json!({"file_path": "/work/b.txt"}))
        .await
        .unwrap();
    let asked = manager
        .get_session("owner", &id)
        .await
        .unwrap()
        .unwrap()
        .events
        .iter()
        .filter(|event| matches!(event, StructuredSessionEvent::ApprovalRequired { .. }))
        .count();
    assert_eq!((other_file, asked), (true, 1));
}

#[tokio::test]
async fn a_command_tool_without_a_command_is_never_remembered() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;

    let first = ask(&manager, &id, "Bash", json!({}));
    let approval = approval_ids(&manager, &id, 1).await.remove(0);
    manager
        .approve_bound_for_session("owner", &id, &approval)
        .await
        .unwrap();
    assert!(first.await.unwrap().unwrap());

    let again = ask(&manager, &id, "Bash", json!({}));
    let second = approval_ids(&manager, &id, 2).await.remove(1);
    assert_ne!(approval, second);
    manager
        .approve_bound("owner", &id, Some(&second), true, None)
        .await
        .unwrap();
    assert!(again.await.unwrap().unwrap());
}

#[tokio::test]
async fn stopping_a_chat_declines_and_records_every_pending_approval() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;

    let asking: Vec<_> = (0..8)
        .map(|index| {
            ask(
                &manager,
                &id,
                "Bash",
                json!({"command": format!("echo {index}")}),
            )
        })
        .collect();
    let shown = approval_ids(&manager, &id, 8).await;
    assert_eq!(manager.inner.claude_permissions.lock().unwrap().len(), 8);

    manager.interrupt("owner", &id).await.unwrap();
    let mut answers = Vec::new();
    for waiting in asking {
        answers.push(waiting.await.unwrap().unwrap());
    }

    let events = manager
        .get_session("owner", &id)
        .await
        .unwrap()
        .unwrap()
        .events;
    let mut recorded = resolved(&events);
    recorded.sort();
    let mut expected: Vec<_> = shown
        .into_iter()
        .map(|approval| (approval, false))
        .collect();
    expected.sort();
    assert_eq!(
        (
            answers,
            manager.inner.claude_permissions.lock().unwrap().len(),
            recorded
        ),
        (vec![false; 8], 0, expected)
    );

    let fresh = ask(&manager, &id, "Bash", json!({"command": "echo again"}));
    approval_ids(&manager, &id, 9).await;
    fresh.abort();
}

#[tokio::test]
async fn a_finished_turn_declines_its_pending_approvals() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = claude_chat(&manager, workspace.path()).await;

    let waiting = ask(&manager, &id, "Bash", json!({"command": "sleep 1"}));
    let shown = approval_ids(&manager, &id, 1).await;
    manager.clear_generation("owner", &id, 0).await.unwrap();

    assert_eq!(waiting.await.unwrap().unwrap(), false);
    let events = manager
        .get_session("owner", &id)
        .await
        .unwrap()
        .unwrap()
        .events;
    assert_eq!(resolved(&events), vec![(shown[0].clone(), false)]);
}
