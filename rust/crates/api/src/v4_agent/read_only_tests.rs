use super::*;

#[test]
fn read_only_policy_is_explicit_allowlist_and_filters_definitions() {
    let allowed = [
        "list_files",
        "read_file",
        "search_text",
        "recall_sessions",
        "read_session",
        "read_context_archive",
        "discover_skills",
        "list_skill_files",
        "read_skill_file",
    ];
    let definitions = tool_definitions(
        ToolPolicy::ReadOnlyChild,
        Path::new("/nonexistent"),
        "owner",
    )
    .unwrap();
    let names: Vec<_> = definitions
        .iter()
        .map(|definition| definition["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, allowed);
    for name in allowed {
        assert!(ToolPolicy::ReadOnlyChild.allows(name));
    }
    for name in [
        "write_file",
        "replace_text",
        "run_command",
        "create_schedule",
        "todo_list",
        "propose_knowledge",
        "inspect_knowledge",
        "mcp_call_tool",
        "mcp_list_servers",
        "browser_open",
        "future_tool",
        "",
    ] {
        assert!(!ToolPolicy::ReadOnlyChild.allows(name), "{name}");
    }
}

#[test]
fn read_only_mode_requires_unattended_new_v4_child() {
    let base = ["--provider", "deepseek", "--owner-hex", "6f776e6572"];
    let child_id = "6873f484-883c-44fd-80be-d779060bead6";
    let args = |extra: &[&str]| {
        base.iter()
            .chain(extra.iter())
            .map(|s| s.to_string())
            .collect::<Vec<_>>()
    };
    assert!(options(&args(&[
        "--tool-policy",
        "read-only-child",
        "--query",
        "fixture",
        "--child-session",
        child_id,
    ]))
    .is_ok());
    for extra in [
        vec!["--tool-policy", "read-only-child"],
        vec!["--tool-policy", "read-only-child", "--query", "fixture"],
        vec!["--query", "fixture", "--child-session", child_id],
        vec![
            "--tool-policy",
            "read-only-child",
            "--query",
            "fixture",
            "--child-session",
            "00000000-0000-0000-0000-000000000000",
        ],
        vec![
            "--tool-policy",
            "read-only-child",
            "--query",
            "fixture",
            "--child-session",
            "not-a-uuid",
        ],
        vec!["--tool-policy", "unknown", "--query", "fixture"],
        vec![
            "--tool-policy",
            "read-only-child",
            "--query",
            "fixture",
            "--resume",
            "00000000-0000-0000-0000-000000000000",
        ],
    ] {
        assert!(options(&args(&extra)).is_err());
    }
    assert_eq!(
        options(&args(&[])).unwrap().tool_policy,
        ToolPolicy::Standard
    );
}

#[test]
fn child_launcher_carries_policy_and_rejects_other_agent_runtimes() {
    let root = tempfile::tempdir().unwrap();
    let child_id = uuid::Uuid::new_v4();
    let command = read_only_child_command(
        root.path(),
        "owner",
        "deepseek",
        "fixture",
        None,
        root.path(),
        child_id,
    )
    .unwrap();
    let args: Vec<_> = command
        .as_std()
        .get_args()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    assert!(args
        .windows(2)
        .any(|pair| pair == ["--tool-policy", "read-only-child"]));
    assert!(args
        .windows(2)
        .any(|pair| pair[0] == "--child-session" && pair[1] == child_id.to_string()));
    assert!(read_only_child_command(
        root.path(),
        "owner",
        "codex",
        "fixture",
        None,
        root.path(),
        child_id
    )
    .is_err());
    assert!(read_only_child_command(
        root.path(),
        "owner",
        "deepseek",
        "fixture",
        None,
        root.path(),
        uuid::Uuid::nil()
    )
    .is_err());
    let regular = owner_task_command(
        root.path(),
        "owner",
        "deepseek",
        "fixture",
        None,
        root.path(),
    )
    .unwrap();
    assert!(!regular
        .as_std()
        .get_args()
        .any(|arg| arg == "--tool-policy"));
}

#[test]
fn plan_turns_use_the_read_only_turn_policy() {
    assert_eq!(
        turn_policy("[Plan] Break this down"),
        ToolPolicy::ReadOnlyTurn
    );
    assert_eq!(turn_policy("Break this down"), ToolPolicy::Standard);
    assert_eq!(turn_policy("Explain [Plan] later"), ToolPolicy::Standard);
    let names: Vec<_> =
        tool_definitions(ToolPolicy::ReadOnlyTurn, Path::new("/nonexistent"), "owner")
            .unwrap()
            .iter()
            .map(|definition| definition["name"].as_str().unwrap().to_owned())
            .collect();
    let child: Vec<_> = tool_definitions(
        ToolPolicy::ReadOnlyChild,
        Path::new("/nonexistent"),
        "owner",
    )
    .unwrap()
    .iter()
    .map(|definition| definition["name"].as_str().unwrap().to_owned())
    .collect();
    assert_eq!(names, child);
}

#[cfg(unix)]
#[tokio::test]
async fn a_plan_turn_refuses_write_tools_even_when_the_model_calls_them() {
    use crate::v4_agent::interaction::{ApprovalRequest, Interaction};
    use axum::{routing::post, Json, Router};
    struct Allow;
    #[async_trait::async_trait]
    impl Interaction for Allow {
        async fn emit(&self, _: StructuredSessionEvent) -> Result<(), String> {
            Ok(())
        }
        async fn approve(&self, _: ApprovalRequest) -> Result<bool, String> {
            Ok(true)
        }
    }
    let requests = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let captured = requests.clone();
    let router = Router::new().fallback(post(move |Json(body): Json<Value>| {
        let captured = captured.clone();
        async move {
            let mut requests = captured.lock().unwrap();
            requests.push(body);
            Json(if requests.len() == 1 {
                json!({"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[
                    {"id":"write","type":"function","function":{"name":"write_file","arguments":"{\"path\":\"notes\",\"content\":\"changed\"}"}},
                    {"id":"run","type":"function","function":{"name":"run_command","arguments":"{\"command\":\"touch ran\"}"}},
                    {"id":"read","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"notes\"}"}}
                ]}}]})
            } else {
                json!({"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"1. Change notes"}}]})
            })
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let root = workspace.path().canonicalize().unwrap();
    std::fs::write(root.join("notes"), "original").unwrap();
    let mut session: Session = serde_json::from_value(json!({
        "id": uuid::Uuid::new_v4().to_string(), "provider":"deepseek", "model":"deepseek-chat",
        "workspace": root.to_str().unwrap(), "messages":[], "history":[], "updated_at":""
    }))
    .unwrap();
    let scope = ActionScope {
        owner: "owner".into(),
        session_id: "ss-plan".into(),
        turn_id: uuid::Uuid::new_v4().to_string(),
    };
    let output = test_provider_turn_with_policy(
        format!("http://{address}"),
        data.path(),
        &mut session,
        scope,
        &Allow,
        "[Plan] Change the notes",
        ToolPolicy::ReadOnlyTurn,
    )
    .await
    .unwrap();
    server.abort();
    assert_eq!(output, "1. Change notes");
    assert_eq!(
        std::fs::read_to_string(root.join("notes")).unwrap(),
        "original"
    );
    assert!(!root.join("ran").exists());
    let seen = requests.lock().unwrap();
    assert_eq!(seen.len(), 2);
    let offered: Vec<_> = seen[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap().to_owned())
        .collect();
    assert!(offered.contains(&"read_file".to_owned()));
    for name in [
        "write_file",
        "replace_text",
        "apply_patch",
        "run_command",
        "execute_code",
    ] {
        assert!(
            !offered.contains(&name.to_owned()),
            "{name} offered in a plan turn"
        );
    }
    assert!(seen[0].to_string().contains(PLAN_TURN_INSTRUCTIONS));
    let followup = seen[1].to_string();
    assert_eq!(followup.matches(PLAN_TURN_DENIAL).count(), 2, "{followup}");
    assert!(followup.contains("original"));
}

#[cfg(unix)]
#[tokio::test]
async fn a_refused_command_tells_the_agent_who_refused_it() {
    use crate::v4_agent::interaction::{ApprovalRequest, CliInteraction, Interaction, DECLINED};
    use axum::{routing::post, Json, Router};
    struct Refuse;
    #[async_trait::async_trait]
    impl Interaction for Refuse {
        async fn emit(&self, _: StructuredSessionEvent) -> Result<(), String> {
            Ok(())
        }
        async fn approve(&self, _: ApprovalRequest) -> Result<bool, String> {
            Ok(false)
        }
    }
    let unattended = CliInteraction {
        session_id: "ss-schedule".into(),
        interactive: false,
    };
    for (interaction, reason) in [
        (&Refuse as &dyn Interaction, DECLINED),
        (
            &unattended,
            "Command permission required. Unattended tasks cannot approve shell access.",
        ),
    ] {
        let requests = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let captured = requests.clone();
        let router = Router::new().fallback(post(move |Json(body): Json<Value>| {
            let captured = captured.clone();
            async move {
                let mut requests = captured.lock().unwrap();
                requests.push(body);
                Json(if requests.len() == 1 {
                    json!({"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[
                        {"id":"run","type":"function","function":{"name":"run_command","arguments":"{\"command\":\"touch ran\"}"}}
                    ]}}]})
                } else {
                    json!({"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"Stopped"}}]})
                })
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let data = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().canonicalize().unwrap();
        let mut session: Session = serde_json::from_value(json!({
            "id": uuid::Uuid::new_v4().to_string(), "provider":"deepseek", "model":"deepseek-chat",
            "workspace": root.to_str().unwrap(), "messages":[], "history":[], "updated_at":""
        }))
        .unwrap();
        let scope = ActionScope {
            owner: "owner".into(),
            session_id: "ss-refuse".into(),
            turn_id: uuid::Uuid::new_v4().to_string(),
        };
        test_provider_turn_with_policy(
            format!("http://{address}"),
            data.path(),
            &mut session,
            scope,
            interaction,
            "Create the file",
            ToolPolicy::Standard,
        )
        .await
        .unwrap();
        server.abort();
        assert!(!root.join("ran").exists());
        let seen = requests.lock().unwrap();
        let told = seen[1]["messages"].as_array().unwrap().last().unwrap()["content"].clone();
        assert_eq!(told, reason);
    }
}
