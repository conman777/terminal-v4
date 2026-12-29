use super::*;

const FAILURE: &str = r#"{"verdict":"fail","task":1,"evidence":"The filter hides active items.","fix":"Keep matching active rows visible."}"#;

fn auto_events(tasks: Value, flag: Value, look_only: bool) -> Vec<Event> {
    let mut events = lead_events(tasks.clone());
    events[3] = user(
        4,
        &format!(
            "{TEAM_START_TEXT}\n\n<orchestra-plan-edits>\n{}\n</orchestra-plan-edits>{}",
            json!({"tasks": tasks, "autoRepair": flag, "lookOnly": look_only}),
            block()
        ),
    );
    events
}

#[tokio::test]
async fn repair_one_merged_task_in_a_fresh_worktree_then_review_the_combined_result_once() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let tasks = json!([
        {"title":"Filter","agent":"builder-1","parallel":true},
        {"title":"Edit","agent":"builder-2","parallel":true},
        {"title":"Test","agent":"reviewer","parallel":true}
    ]);
    let host = FakeHost::with_lead(&root, auto_events(tasks, json!(true), false));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    assert_eq!(started["autoRepair"], true);
    assert_eq!(started["tasks"][2]["parallel"], false);
    eventually("the second builder", || host.sent_to("ss-w2").pop()).await;
    let original = host.created();
    std::fs::write(Path::new(&original[0].cwd).join("filter.js"), "broken").unwrap();
    std::fs::write(Path::new(&original[1].cwd).join("edit.js"), "ok").unwrap();
    host.finish("ss-w1", "Added filters.");
    host.finish("ss-w2", "Added editing.");
    let check = eventually("review", || host.sent_to("ss-w3").pop()).await;
    assert!(check.contains(r#""verdict":"fail""#));
    assert!(!check.contains("V4 commits your changes"));
    assert!(!check.contains("check your own work"));
    host.finish("ss-w3", FAILURE);
    let repair = eventually("repair", || host.sent_to("ss-w4").pop()).await;
    assert!(repair.contains("The filter hides active items."));
    assert!(repair.contains("Keep matching active rows visible."));
    assert!(host.sent_to(LEAD).is_empty());
    let repair_worker = host.created()[3].clone();
    assert_eq!(repair_worker.model, original[0].model);
    assert_ne!(repair_worker.cwd, original[0].cwd);
    let folder = Path::new(&repair_worker.cwd);
    assert_eq!(
        std::fs::read_to_string(folder.join("edit.js")).unwrap(),
        "ok"
    );
    std::fs::write(folder.join("filter.js"), "fixed").unwrap();
    host.finish("ss-w4", "Repaired filters.");
    eventually("review again", || host.sent_to("ss-w5").pop()).await;
    assert_eq!(
        std::fs::read_to_string(root.join("filter.js")).unwrap(),
        "fixed"
    );
    host.finish("ss-w5", FAILURE);
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(run["repairTask"], 1);
    assert_eq!(run["tasks"][1]["attempt"], 1);
    assert_eq!(run["tasks"][0]["attempt"], 2);
    assert_eq!(run["tasks"][2]["attempt"], 2);
    assert_eq!(host.created().len(), 5);
    assert_eq!(host.sent_to(LEAD).len(), 1);
    assert!(host.sent_to(LEAD)[0].contains("Do not make more edits"));
    assert!(run["attention"][0]
        .as_str()
        .unwrap()
        .contains("still failed"));
    host.finish(LEAD, "One check still failed.");
    coordinator
        .revise(
            OWNER,
            run["id"].as_str().unwrap(),
            0,
            Revision {
                worker_id: "ss-w4".into(),
                message: "Keep all active filters visible".into(),
            },
        )
        .await
        .ok()
        .unwrap();
    eventually("manual revision", || host.sent_to("ss-w6").pop()).await;
    host.finish("ss-w6", "Fixed the active filters.");
    let check = eventually("manual recheck", || host.sent_to("ss-w7").pop()).await;
    assert!(check.contains("Keep all active filters visible"));
    host.finish(
        "ss-w7",
        r#"{"verdict":"pass","evidence":"The active filter test passed."}"#,
    );
    let revised = until_status(&coordinator, "reported").await;
    assert_eq!(revised["attention"], json!([]));
    assert_eq!(revised["repairTask"], 1);
    assert_eq!(revised["tasks"][1]["attempt"], 1);
    assert_eq!(host.sent_to(LEAD).len(), 2);
    coordinator.shutdown().await;
}

fn merged_run(events: &[Event]) -> Run {
    let plan = started_plan(events).unwrap();
    let lead = snapshot(LEAD, "/repo", "claude", Vec::new());
    let repository = git::LeadRepository {
        root: "/repo".into(),
        branch: "main".into(),
        relative: Default::default(),
    };
    let mut run = Run::new(OWNER, &lead, plan, Ok(repository));
    for task in &mut run.tasks {
        task.state = TaskState::Done;
        task.merge = MergeState::Merged;
    }
    run
}

#[test]
fn auto_repair_requires_explicit_opt_in_isolated_builders_and_a_final_reviewer() {
    let mut reviewer_first = default_tasks();
    reviewer_first.as_array_mut().unwrap().swap(0, 2);
    let mut twice = default_tasks();
    twice[1]["agent"] = "reviewer".into();
    for events in [
        lead_events(default_tasks()),
        auto_events(default_tasks(), json!("true"), false),
        auto_events(default_tasks(), json!(true), true),
        auto_events(reviewer_first, json!(true), false),
        auto_events(twice, json!(true), false),
    ] {
        assert_eq!(merged_run(&events).view()["autoRepair"], false);
    }
    let events = auto_events(default_tasks(), json!(true), false);
    let shared = Run::new(
        OWNER,
        &snapshot(LEAD, "/shared", "claude", Vec::new()),
        started_plan(&events).unwrap(),
        Err("No repository".into()),
    );
    assert_eq!(shared.view()["autoRepair"], false);
    assert!(shared.attention[0].contains("Git"));
    let old: Run = serde_json::from_str(include_str!("fixtures/old_run.json")).unwrap();
    assert_eq!(old.view()["autoRepair"], false);
}

#[test]
fn malformed_unattributed_or_inconclusive_reviews_require_user_attention_without_new_work() {
    let initial = merged_run(&auto_events(default_tasks(), json!(true), false));
    for verdict in [
        "The tests failed".to_owned(),
        FAILURE.replace(":1,", ":0,"),
        FAILURE.replace(":1,", ":3,"),
        FAILURE.replace(":1,", ":13,"),
        FAILURE.replace("Keep matching active rows visible.", " "),
        FAILURE.replace("The filter hides active items.", ""),
        FAILURE.replace("The filter hides active items.", &"a".repeat(2049)),
        FAILURE.replace("\"task\":1", r#""task":1,"other":2"#),
        format!("Report: {FAILURE}"),
        r#"{"verdict":"inconclusive","evidence":"No browser."}"#.to_owned(),
    ] {
        let mut run = initial.clone();
        run.tasks[2].reply = verdict;
        run.finish_verification(2);
        assert_eq!(
            (run.tasks[2].state, next_step(&run)),
            (TaskState::Failed, Step::Report)
        );
        assert!(run.attention[0].starts_with("Verification: "));
        run.retry(2).unwrap();
        assert!(run.attention.is_empty());
    }
}

#[test]
fn approvals_provider_failures_and_user_stops_are_not_repair_signals() {
    let mut initial = merged_run(&auto_events(default_tasks(), json!(true), false));
    initial.tasks[2].reply = FAILURE.into();
    let mut stopped = initial.clone();
    stopped.status = RunStatus::Interrupted;
    let mut held = initial.clone();
    held.tasks[2].state = TaskState::Working;
    let mut crash = initial.clone();
    crash.tasks[2].state = TaskState::Failed;
    let mut unmerged = initial;
    unmerged.tasks[0].merge = MergeState::NotMerged;
    for mut run in [stopped, held, crash, unmerged] {
        let original = run.clone();
        run.finish_verification(2);
        assert_eq!(run, original);
    }
}

#[test]
fn repair_limit_survives_restart_and_passing_review_reports_normally() {
    let mut run = merged_run(&auto_events(default_tasks(), json!(true), false));
    run.tasks[2].reply = FAILURE.into();
    run.finish_verification(2);
    assert_eq!(next_step(&run), Step::Start(0));
    let mut restored: Run = serde_json::from_value(serde_json::to_value(&run).unwrap()).unwrap();
    for task in &mut restored.tasks {
        task.state = TaskState::Done;
        task.merge = MergeState::Merged;
    }
    let mut passing = restored.clone();
    passing.tasks[2].reply = r#"{"verdict":"pass","evidence":"All five tests passed."}"#.into();
    passing.finish_verification(2);
    assert_eq!(passing.tasks[2].state, TaskState::Done);
    assert!(passing.attention.is_empty());
    assert_eq!(next_step(&passing), Step::Report);
    restored.tasks[2].reply = FAILURE.into();
    restored.finish_verification(2);
    assert_eq!(
        (restored.tasks[2].state, next_step(&restored)),
        (TaskState::Failed, Step::Report)
    );
}

#[tokio::test]
async fn reviewer_changes_are_kept_in_its_worktree_and_never_merged_or_used_for_repairs() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let tasks = json!([
        {"title":"Filter","agent":"builder-1"},
        {"title":"Test","agent":"reviewer"}
    ]);
    let host = FakeHost::with_lead(&root, auto_events(tasks, json!(true), false));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("builder", || host.sent_to("ss-w1").pop()).await;
    host.finish("ss-w1", "Added filters.");
    eventually("review", || host.sent_to("ss-w2").pop()).await;
    let edit = Path::new(&host.created()[1].cwd).join("unwanted.js");
    std::fs::write(&edit, "must stay isolated").unwrap();
    host.finish("ss-w2", FAILURE);
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(run["tasks"][1]["state"], "failed");
    assert_eq!(run["tasks"][1]["merge"], "notMerged");
    assert!(run["repairTask"].is_null());
    assert_eq!(host.created().len(), 2);
    assert_eq!(
        std::fs::read_to_string(&edit).unwrap(),
        "must stay isolated"
    );
    assert!(!root.join("unwanted.js").exists());
    coordinator.shutdown().await;
}

#[test]
fn a_refused_approval_blocks_automatic_repair() {
    let denied = Event::ApprovalResolved {
        ts: 2,
        seq: 2,
        approval_id: "check".into(),
        turn_id: "t1".into(),
        approved: false,
        reason: None,
    };
    let snapshot = snapshot(
        "worker",
        "/repo",
        "claude",
        vec![
            user(1, "Test it"),
            denied,
            assistant(3, FAILURE),
            turn_end(4, "completed"),
        ],
    );
    assert!(super::super::verification::approval_declined(&snapshot));
}

const PLAIN_FAILURE: &str = "I opened the page and clicked each filter.\n\n{\"verdict\":\"fail\",\"evidence\":\"The filter hides active items.\"}";

fn plain_run(reply: &str) -> Run {
    let mut run = merged_run(&lead_events(default_tasks()));
    run.tasks[2].reply = reply.into();
    run.finish_verification(2);
    run
}

#[test]
fn a_failed_review_without_auto_repair_needs_attention_and_starts_no_repair() {
    for (reply, problem) in [
        (PLAIN_FAILURE.to_owned(), "The filter hides active items."),
        (
            format!("Checked.\n```json\n{FAILURE}\n```\n"),
            "The filter hides active items.",
        ),
        (
            r#"{"verdict":"inconclusive","evidence":"No browser."}"#.to_owned(),
            "No browser.",
        ),
        (
            r#"{"verdict":"fail"}"#.to_owned(),
            "The reviewer found a problem.",
        ),
    ] {
        let mut run = plain_run(&reply);
        assert_eq!(
            (run.tasks[2].state, next_step(&run), run.repair_task),
            (TaskState::Failed, Step::Report, None),
            "{reply}"
        );
        assert!(run.tasks[2].error.as_ref().unwrap().contains(problem));
        assert!(run.attention[0].starts_with("Verification: "));
        assert!(run.results_text().contains(problem));
        assert!(!run.results_text().contains("\"verdict\""));
        run.retry(2).unwrap();
        assert!(run.attention.is_empty());
    }
    assert!(plain_run(PLAIN_FAILURE)
        .results_text()
        .contains("I opened the page and clicked each filter."));
}

#[test]
fn a_review_without_a_clear_failure_stays_done() {
    for (reply, kept) in [
        ("The tests failed.", "The tests failed."),
        ("fail: a filter is wrong", "fail: a filter is wrong"),
        (r#"{"verdict":"maybe"}"#, r#"{"verdict":"maybe"}"#),
        (
            "Quoted {\"verdict\":\"fail\",\"evidence\":\"old\"} earlier, but all is well now.",
            "Quoted {\"verdict\":\"fail\",\"evidence\":\"old\"} earlier, but all is well now.",
        ),
        ("All good.\n{\"verdict\":\"pass\"}", "All good."),
        (r#"{"verdict":"pass"}"#, r#"{"verdict":"pass"}"#),
    ] {
        let run = plain_run(reply);
        assert_eq!(
            (run.tasks[2].state, run.tasks[2].reply.as_str()),
            (TaskState::Done, kept)
        );
        assert!(run.attention.is_empty());
    }
}

#[test]
fn only_the_final_reviewer_is_asked_for_a_verdict() {
    let run = merged_run(&lead_events(default_tasks()));
    let asks = |run: &Run, index| {
        run.verification_prompt(index, "Work.".into())
            .contains(r#""verdict""#)
    };
    assert_eq!(
        [0, 1, 2].map(|index| asks(&run, index)),
        [false, false, true]
    );
    let mut builder_last = run.clone();
    builder_last.tasks[2].member.role = "builder".into();
    let mut reviewers_only = run.clone();
    for task in &mut reviewers_only.tasks {
        task.member.role = "reviewer".into();
    }
    let mut look_only = run;
    look_only.look_only = true;
    assert_eq!(
        [&builder_last, &reviewers_only, &look_only].map(|run| asks(run, 2)),
        [false, false, false]
    );
}

#[tokio::test]
async fn after_a_failed_review_in_a_shared_folder_the_user_can_revise_a_task() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    let tasks = json!([
        {"title":"Filter","agent":"builder-1"},
        {"title":"Test","agent":"reviewer"}
    ]);
    let host = FakeHost::with_lead(&root, lead_events(tasks));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("builder", || host.sent_to("ss-w1").pop()).await;
    host.finish("ss-w1", "Added filters.");
    eventually("review", || host.sent_to("ss-w2").pop()).await;
    host.finish("ss-w2", PLAIN_FAILURE);
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(run["tasks"][1]["state"], "failed");
    assert!(host.sent_to(LEAD)[0].contains("The filter hides active items."));
    host.finish(LEAD, "One check failed.");
    coordinator
        .revise(
            OWNER,
            run["id"].as_str().unwrap(),
            0,
            Revision {
                worker_id: "ss-w1".into(),
                message: "Show active items".into(),
            },
        )
        .await
        .ok()
        .unwrap();
    eventually("revision", || host.sent_to("ss-w3").pop()).await;
    host.finish("ss-w3", "Active items show now.");
    eventually("review again", || host.sent_to("ss-w4").pop()).await;
    host.finish("ss-w4", "All good.\n{\"verdict\":\"pass\"}");
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(run["tasks"][1]["state"], "done");
    assert_eq!(run["attention"], json!([]));
    coordinator.shutdown().await;
}
