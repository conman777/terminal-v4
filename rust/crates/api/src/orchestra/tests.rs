use super::plan::{
    member_for, normalize_team, started_plan, team_waves, PlanTask, TEAM_RESULTS_PREFIX,
    TEAM_START_TEXT,
};
use super::run::{next_step, worker_outcome, Outcome, Run, RunStatus, Step, TaskState};
use super::*;
use serde_json::json;
use std::path::Path;
use std::sync::Mutex as SyncMutex;
use terminal_v4_core::StructuredSessionEvent as Event;

const OWNER: &str = "owner";
const LEAD: &str = "ss-lead";

fn team_json() -> Value {
    json!({"members":[
        {"role":"builder","agentId":"codex","model":"gpt-6-astra","label":"Codex"},
        {"role":"builder","agentId":"claude","model":"sonnet","label":"Sonnet"},
        {"role":"reviewer","agentId":"claude","model":"opus","label":"Opus"}
    ]})
}

fn block() -> String {
    format!(
        "\n\n<orchestra-mode>\nOrchestra mode is on for this thread. You lead a team of agents.\nTeam: {}\n</orchestra-mode>",
        team_json()
    )
}

fn plan_card(tasks: Value) -> String {
    format!(
        "Here is the plan.\n```orchestra\n{}\n```",
        json!({"type":"plan","tasks":tasks})
    )
}

fn default_tasks() -> Value {
    json!([
        {"title":"Add filters","brief":"Filter buttons in index.html.","agent":"builder-1","parallel":true},
        {"title":"Add editing","agent":"builder-2","parallel":true},
        {"title":"Check it all","agent":"reviewer"}
    ])
}

fn user(seq: i64, content: &str) -> Event {
    Event::UserMessageAccepted {
        ts: seq,
        seq,
        request_id: format!("r{seq}"),
        turn_id: format!("t{seq}"),
        message_id: format!("m{seq}"),
        content: content.into(),
        attachments: Vec::new(),
    }
}

fn claude_user(seq: i64, content: &str) -> Event {
    Event::MessageCompleted {
        message_id: Some(format!("m{seq}")),
        turn_id: None,
        ts: seq,
        seq,
        role: "user".into(),
        content: content.into(),
    }
}

fn assistant(seq: i64, content: &str) -> Event {
    Event::MessageCompleted {
        message_id: Some(format!("a{seq}")),
        turn_id: Some(format!("t{seq}")),
        ts: seq,
        seq,
        role: "assistant".into(),
        content: content.into(),
    }
}

fn turn_end(seq: i64, status: &str) -> Event {
    Event::TurnCompleted {
        ts: seq,
        seq,
        turn_id: format!("t{seq}"),
        status: status.into(),
    }
}

fn lead_events(tasks: Value) -> Vec<Event> {
    vec![
        user(1, &format!("Add filters and editing{}", block())),
        assistant(2, &plan_card(tasks)),
        turn_end(3, "completed"),
        user(4, &format!("{TEAM_START_TEXT}{}", block())),
        assistant(5, "Starting the team."),
        turn_end(6, "completed"),
    ]
}

fn snapshot(id: &str, cwd: &str, provider: &str, events: Vec<Event>) -> StructuredSessionSnapshot {
    StructuredSessionSnapshot {
        runtime: None,
        reasoning: None,
        service_tier: None,
        access_mode: None,
        status: Some("idle".into()),
        id: id.into(),
        title: String::new(),
        cwd: cwd.into(),
        provider: provider.into(),
        model: None,
        created_at: String::new(),
        updated_at: String::new(),
        thread: None,
        events,
    }
}

#[derive(Debug, Clone, PartialEq)]
struct Created {
    id: String,
    cwd: String,
    provider: String,
    model: String,
    title: String,
}

#[derive(Default)]
struct FakeHost {
    sessions: SyncMutex<HashMap<String, StructuredSessionSnapshot>>,
    channels: SyncMutex<HashMap<String, broadcast::Sender<Event>>>,
    created: SyncMutex<Vec<Created>>,
    sent: SyncMutex<Vec<(String, String, String)>>,
    access: SyncMutex<Vec<(String, String)>>,
    refuse_provider: SyncMutex<Option<String>>,
    live: SyncMutex<HashSet<String>>,
}

impl FakeHost {
    fn with_lead(cwd: &Path, events: Vec<Event>) -> Arc<Self> {
        let host = Arc::new(Self::default());
        host.put(snapshot(LEAD, cwd.to_str().unwrap(), "claude", events));
        host
    }
    fn put(&self, session: StructuredSessionSnapshot) {
        self.channels
            .lock()
            .unwrap()
            .entry(session.id.clone())
            .or_insert_with(|| broadcast::channel(16).0);
        self.sessions
            .lock()
            .unwrap()
            .insert(session.id.clone(), session);
    }
    fn push(&self, id: &str, event: impl FnOnce(i64) -> Event) {
        let event = {
            let mut sessions = self.sessions.lock().unwrap();
            let session = sessions.get_mut(id).unwrap();
            let event = event(session.events.len() as i64 + 1);
            session.events.push(event.clone());
            event
        };
        let _ = self.channels.lock().unwrap()[id].send(event);
    }
    fn finish(&self, id: &str, reply: &str) {
        self.push(id, |seq| assistant(seq, reply));
        self.push(id, |seq| turn_end(seq, "completed"));
    }
    fn stop(&self, id: &str) {
        self.push(id, |seq| Event::SessionEnded {
            ts: seq,
            seq,
            session_id: id.into(),
            reason: "interrupted".into(),
        });
    }
    fn created(&self) -> Vec<Created> {
        self.created.lock().unwrap().clone()
    }
    fn sent_to(&self, id: &str) -> Vec<String> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .filter(|(to, _, _)| to == id)
            .map(|(_, text, _)| text.clone())
            .collect()
    }
}

#[async_trait]
impl Host for FakeHost {
    async fn session(
        &self,
        _: &str,
        id: &str,
    ) -> Result<Option<StructuredSessionSnapshot>, String> {
        Ok(self.sessions.lock().unwrap().get(id).cloned())
    }
    async fn subscribe(&self, _: &str, id: &str) -> Result<broadcast::Receiver<Event>, String> {
        self.channels
            .lock()
            .unwrap()
            .get(id)
            .map(broadcast::Sender::subscribe)
            .ok_or_else(|| "Session not found".into())
    }
    async fn create(
        &self,
        _: &str,
        cwd: &str,
        provider: &str,
        model: &str,
        _: Option<&str>,
        title: &str,
    ) -> Result<StructuredSessionSnapshot, String> {
        if self.refuse_provider.lock().unwrap().as_deref() == Some(provider) {
            return Err(format!("{provider} is unavailable"));
        }
        let id = format!("ss-w{}", self.created.lock().unwrap().len() + 1);
        self.created.lock().unwrap().push(Created {
            id: id.clone(),
            cwd: cwd.into(),
            provider: provider.into(),
            model: model.into(),
            title: title.into(),
        });
        let session = snapshot(&id, cwd, provider, Vec::new());
        self.put(session.clone());
        Ok(session)
    }
    async fn live(&self, _: &str, id: &str) -> Result<bool, String> {
        Ok(self.live.lock().unwrap().contains(id))
    }
    async fn set_access(&self, _: &str, id: &str, mode: &str) -> Result<(), String> {
        self.access.lock().unwrap().push((id.into(), mode.into()));
        Ok(())
    }
    async fn send(&self, _: &str, id: &str, text: &str, request: &str) -> Result<(), String> {
        self.sent
            .lock()
            .unwrap()
            .push((id.into(), text.into(), request.into()));
        self.push(id, |seq| user(seq, text));
        Ok(())
    }
}

async fn eventually<T>(what: &str, mut check: impl FnMut() -> Option<T>) -> T {
    for _ in 0..400 {
        if let Some(value) = check() {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn until_status(coordinator: &Arc<Coordinator>, status: &str) -> Value {
    for _ in 0..400 {
        let runs = coordinator.list(OWNER, LEAD).await;
        if runs.first().is_some_and(|run| run["status"] == status) {
            return runs[0].clone();
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!(
        "run never became {status}: {:#}",
        coordinator.list(OWNER, LEAD).await[0]
    );
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .current_dir(dir)
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn repository() -> tempfile::TempDir {
    let repo = tempfile::tempdir().unwrap();
    let root = repo.path();
    git(root, &["init", "-q", "-b", "main"]);
    git(root, &["config", "user.name", "Team Test"]);
    git(root, &["config", "user.email", "team@example.invalid"]);
    std::fs::write(root.join("app.js"), "one\ntwo\nthree\n").unwrap();
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "-m", "start"]);
    repo
}

// ---- Plan protocol ----

#[test]
fn reads_the_started_plan_team_and_instructions_from_lead_history() {
    let plan = started_plan(&lead_events(default_tasks())).unwrap();
    assert_eq!(
        (
            plan.team
                .members
                .iter()
                .map(|m| (m.name.as_str(), m.label.as_str()))
                .collect::<Vec<_>>(),
            plan.tasks
                .iter()
                .map(|t| (t.title.as_str(), t.agent.as_str(), t.parallel))
                .collect::<Vec<_>>(),
            plan.request.as_str(),
            plan.instructions.clone(),
            plan.start_seq,
        ),
        (
            vec![
                ("builder-1", "Codex"),
                ("builder-2", "Sonnet"),
                ("reviewer", "Opus")
            ],
            vec![
                ("Add filters", "builder-1", true),
                ("Add editing", "builder-2", true),
                ("Check it all", "reviewer", false)
            ],
            "Add filters and editing",
            block(),
            4,
        )
    );
    assert_eq!(plan.tasks[0].brief, "Filter buttons in index.html.");
    assert!(!plan.reported);
}

#[tokio::test]
async fn a_plan_an_earlier_runner_already_reported_is_not_run_again() {
    let mut events = lead_events(default_tasks());
    events.push(user(
        7,
        &format!(
            "{TEAM_RESULTS_PREFIX}\n\nTask 1 · Add filters (Codex)\nDone{}",
            block()
        ),
    ));
    assert!(started_plan(&events).unwrap().reported);
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), events);
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    assert!(matches!(
        coordinator.start(OWNER, LEAD).await,
        Err(Failure::Conflict(_))
    ));
    assert!(host.created().is_empty());
}

#[test]
fn edited_tasks_replace_the_proposed_plan_and_claude_user_messages_count() {
    let edits = json!({"tasks":[{"title":"Only this","agent":"builder-2","parallel":false}]});
    let events = vec![
        claude_user(1, &format!("Add filters{}", block())),
        assistant(2, &plan_card(default_tasks())),
        claude_user(
            3,
            &format!(
                "{TEAM_START_TEXT}\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n{edits}\n</orchestra-plan-edits>{}",
                block()
            ),
        ),
    ];
    let plan = started_plan(&events).unwrap();
    assert_eq!(
        (plan.tasks, plan.start_seq),
        (
            vec![PlanTask {
                title: "Only this".into(),
                brief: String::new(),
                agent: "builder-2".into(),
                parallel: false
            }],
            3
        )
    );
}

#[test]
fn the_team_on_the_start_message_wins_over_the_one_the_plan_was_proposed_for() {
    let edited_team = json!({"members":[
        {"role":"builder","agentId":"claude","model":"opus","label":"Opus"}
    ]});
    let edited_block = format!(
        "\n\n<orchestra-mode>\nOrchestra mode is on for this thread. You lead a team of agents.\nTeam: {edited_team}\n</orchestra-mode>"
    );
    let edits = json!({"tasks":[{"title":"Add filters","agent":"builder-1","parallel":false}]});
    let events = vec![
        user(1, &format!("Add filters{}", block())),
        assistant(2, &plan_card(default_tasks())),
        user(
            3,
            &format!(
                "{TEAM_START_TEXT}\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n{edits}\n</orchestra-plan-edits>{edited_block}"
            ),
        ),
    ];
    let plan = started_plan(&events).unwrap();
    assert_eq!(
        (
            plan.team
                .members
                .iter()
                .map(|m| (m.name.as_str(), m.model.as_str()))
                .collect::<Vec<_>>(),
            member_for(&plan.team, &plan.tasks[0], 0).model.as_str(),
            plan.instructions.as_str(),
        ),
        (vec![("builder-1", "opus")], "opus", edited_block.as_str())
    );
}

#[test]
fn threads_without_a_started_team_plan_are_refused() {
    let mut no_start = lead_events(default_tasks());
    no_start.truncate(3);
    let plain_block = "\n\n<orchestra-mode>\nOrchestra mode is on.\n</orchestra-mode>";
    let no_team = vec![
        user(1, &format!("Add filters{plain_block}")),
        assistant(2, &plan_card(default_tasks())),
        user(3, &format!("{TEAM_START_TEXT}{plain_block}")),
    ];
    let no_plan = vec![
        user(1, &format!("Add filters{}", block())),
        assistant(
            2,
            "```orchestra\n{\"type\":\"done\",\"summary\":\"Done\"}\n```",
        ),
        user(3, &format!("{TEAM_START_TEXT}{}", block())),
    ];
    assert_eq!(
        [
            started_plan(&no_start).err(),
            started_plan(&no_team).err(),
            started_plan(&no_plan).err()
        ],
        [
            Some("This thread has no started team plan"),
            Some("This thread has no team"),
            Some("The team plan has no tasks")
        ]
    );
}

#[test]
fn waves_group_neighbouring_parallel_tasks() {
    assert_eq!(
        team_waves(&[true, true, false, true, true, true, false]),
        vec![vec![0, 1], vec![2], vec![3, 4, 5], vec![6]]
    );
    assert_eq!(team_waves(&[false, true, true]), vec![vec![0], vec![1, 2]]);
}

#[test]
fn a_wave_of_ten_tasks_runs_together_and_a_final_reviewer_runs_last() {
    let mut parallel = vec![true; 10];
    parallel.push(false);
    assert_eq!(
        team_waves(&parallel),
        vec![(0..10).collect::<Vec<_>>(), vec![10]]
    );
    assert_eq!(
        team_waves(&[false; 4]),
        vec![vec![0], vec![1], vec![2], vec![3]]
    );
}

#[test]
fn a_team_keeps_up_to_eight_builders_and_one_reviewer() {
    let members: Vec<Value> = (0..10)
        .map(|index| json!({"role":"builder","agentId":"claude","model":format!("m{index}"),"label":""}))
        .chain([json!({"role":"reviewer","agentId":"codex","model":"gpt-6-astra","label":"Codex"})])
        .collect();
    let team = normalize_team(&json!({ "members": members })).unwrap();
    assert_eq!(
        team.members
            .iter()
            .map(|member| (member.name.as_str(), member.model.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("builder-1", "m0"),
            ("builder-2", "m1"),
            ("builder-3", "m2"),
            ("builder-4", "m3"),
            ("builder-5", "m4"),
            ("builder-6", "m5"),
            ("builder-7", "m6"),
            ("builder-8", "m7"),
            ("reviewer", "gpt-6-astra"),
        ]
    );
}

#[test]
fn results_text_keeps_the_frontend_format_and_lists_attention_last() {
    let run_text = {
        let plan = started_plan(&lead_events(default_tasks())).unwrap();
        let lead = snapshot(LEAD, "/repo", "claude", Vec::new());
        let mut run = Run::new(OWNER, &lead, plan, Err("not git".into()));
        run.tasks[0].state = TaskState::Done;
        run.tasks[0].reply = "Added filters.".into();
        run.tasks[1].state = TaskState::Failed;
        run.tasks[1].error = Some("Could not start: claude is unavailable".into());
        run.tasks[2].state = TaskState::Done;
        run.tasks[2].reply = "x".repeat(1300);
        run.attention
            .push("Task 2 · Add editing: conflict in app.js".into());
        run.results_text()
    };
    let expected = format!(
        "{TEAM_RESULTS_PREFIX}\n\nTask 1 · Add filters (Codex)\nAdded filters.\n\nTask 2 · Add editing (Sonnet)\nCould not start: claude is unavailable\n\nTask 3 · Check it all (Opus)\n{}…\n\nNeeds attention (V4 stopped instead of forcing these):\n- Task 2 · Add editing: conflict in app.js",
        "x".repeat(1199)
    );
    assert_eq!(run_text, expected);
}

#[test]
fn worker_titles_and_worktree_names_fit_their_limits() {
    assert_eq!(text::worker_title(0, "Add filters"), "Task 1 · Add filters");
    let long = text::worker_title(2, &"é".repeat(60));
    assert!(long.len() <= 80 && long.ends_with('…'), "{long}");
    assert_eq!(
        text::worktree_name(1, "Fix the « login » page!"),
        "Task 2 Fix the login page"
    );
}

// ---- Worker outcomes ----

#[test]
fn a_worker_is_done_only_after_an_explicit_end_with_a_reply() {
    let prompt = || user(1, "Your task");
    let cases: Vec<(Vec<Event>, Outcome)> = vec![
        (vec![], Outcome::Working),
        (vec![prompt()], Outcome::Working),
        (vec![prompt(), assistant(2, "Done it")], Outcome::Working),
        (
            vec![prompt(), assistant(2, "Done it"), turn_end(3, "completed")],
            Outcome::Done("Done it".into()),
        ),
        (
            vec![
                claude_user(1, "Your task"),
                assistant(2, "Claude done"),
                Event::SessionEnded {
                    ts: 3,
                    seq: 3,
                    session_id: "c".into(),
                    reason: "completed".into(),
                },
            ],
            Outcome::Done("Claude done".into()),
        ),
        (
            vec![
                prompt(),
                assistant(2, "V4 done"),
                Event::Status {
                    ts: 3,
                    seq: 3,
                    status: "idle".into(),
                },
            ],
            Outcome::Done("V4 done".into()),
        ),
        (vec![prompt(), turn_end(2, "completed")], Outcome::Failed),
        (
            vec![prompt(), assistant(2, "Half"), turn_end(3, "interrupted")],
            Outcome::Failed,
        ),
        (
            vec![
                prompt(),
                assistant(2, "Half"),
                turn_end(3, "failed"),
                Event::Status {
                    ts: 4,
                    seq: 4,
                    status: "idle".into(),
                },
            ],
            Outcome::Failed,
        ),
        (
            vec![
                prompt(),
                Event::Error {
                    ts: 2,
                    seq: 2,
                    message: "boom".into(),
                    code: None,
                },
                assistant(3, "x"),
                turn_end(4, "completed"),
            ],
            Outcome::Failed,
        ),
        (
            vec![
                prompt(),
                assistant(2, "Old"),
                turn_end(3, "completed"),
                user(4, "Follow-up"),
            ],
            Outcome::Working,
        ),
    ];
    for (events, expected) in cases {
        let session = snapshot("w", "/repo", "codex", events.clone());
        assert_eq!(worker_outcome(&session), expected, "{events:?}");
    }
    let mut blocked = snapshot("w", "/repo", "codex", vec![user(1, "x")]);
    blocked.status = Some("reconciliation_required".into());
    assert_eq!(worker_outcome(&blocked), Outcome::Failed);
}

#[test]
fn next_step_runs_waves_in_order_and_merges_before_the_next_wave() {
    let plan = started_plan(&lead_events(default_tasks())).unwrap();
    let lead = snapshot(LEAD, "/repo", "claude", Vec::new());
    let repository = git::LeadRepository {
        root: "/repo".into(),
        branch: "main".into(),
        relative: Default::default(),
    };
    let mut run = Run::new(OWNER, &lead, plan.clone(), Ok(repository));
    assert_eq!(next_step(&run), Step::Start(0));
    run.tasks[0].state = TaskState::Working;
    assert_eq!(next_step(&run), Step::Start(1));
    run.tasks[1].state = TaskState::Working;
    assert_eq!(next_step(&run), Step::Watch(vec![0, 1]));
    run.tasks[0].state = TaskState::Done;
    assert_eq!(next_step(&run), Step::Watch(vec![1]));
    run.tasks[1].state = TaskState::Failed;
    assert_eq!(next_step(&run), Step::Merge(0));
    run.tasks[0].merge = run::MergeState::Merged;
    assert_eq!(next_step(&run), Step::Start(2));
    run.tasks[2].state = TaskState::Done;
    assert_eq!(next_step(&run), Step::Merge(2));
    run.tasks[2].merge = run::MergeState::Merged;
    assert_eq!(next_step(&run), Step::Report);
    run.status = RunStatus::Reported;
    assert_eq!(next_step(&run), Step::Finished);
    run.retry(1).unwrap();
    assert_eq!(
        (run.status, next_step(&run)),
        (RunStatus::Running, Step::Start(1))
    );

    let shared = Run::new(
        OWNER,
        &lead,
        plan,
        Err("The lead's folder is not a Git project".into()),
    );
    assert_eq!(shared.waves(), vec![vec![0], vec![1], vec![2]]);
}

// ---- Coordinator ----

#[tokio::test]
async fn a_shared_folder_team_runs_one_task_at_a_time_and_reports_once() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let first = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let again = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    assert_eq!(first["id"], again["id"]);
    assert_eq!(
        first["sharedReason"],
        "The lead's folder is not a Git project"
    );

    let w1 = eventually("first worker", || host.sent_to("ss-w1").pop()).await;
    assert!(w1.contains("Your task: 1. Add filters\nFilter buttons in index.html."));
    assert!(w1.contains("Other agents share this project folder"));
    assert!(
        w1.contains("Never start dev servers")
            && w1.contains("\"$PLAYWRIGHT_NODE_BIN\" /tmp/check.mjs")
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        host.created().len(),
        1,
        "a shared folder runs tasks one at a time"
    );
    host.finish("ss-w1", "Added filters.");
    eventually("second worker", || host.sent_to("ss-w2").pop()).await;
    host.finish("ss-w2", "Added editing.");
    eventually("reviewer", || host.sent_to("ss-w3").pop()).await;
    assert!(host.sent_to(LEAD).is_empty());
    host.finish("ss-w3", "All good.");
    let run = until_status(&coordinator, "reported").await;

    let cwd = folder.path().to_str().unwrap().to_owned();
    assert_eq!(
        host.created(),
        vec![
            Created {
                id: "ss-w1".into(),
                cwd: cwd.clone(),
                provider: "codex".into(),
                model: "gpt-6-astra".into(),
                title: "Task 1 · Add filters".into()
            },
            Created {
                id: "ss-w2".into(),
                cwd: cwd.clone(),
                provider: "claude".into(),
                model: "sonnet".into(),
                title: "Task 2 · Add editing".into()
            },
            Created {
                id: "ss-w3".into(),
                cwd,
                provider: "claude".into(),
                model: "opus".into(),
                title: "Task 3 · Check it all".into()
            },
        ]
    );
    let report = host.sent_to(LEAD);
    assert_eq!(report.len(), 1);
    assert!(report[0].starts_with(TEAM_RESULTS_PREFIX));
    assert!(report[0].contains("Task 2 · Add editing (Sonnet)\nAdded editing."));
    assert!(report[0].ends_with(&block()));
    assert_eq!(
        host.access.lock().unwrap().clone(),
        vec![
            ("ss-w2".to_owned(), "supervised".to_owned()),
            ("ss-w3".into(), "supervised".into()),
            (LEAD.into(), "supervised".into())
        ]
    );
    assert_eq!(run["tasks"][2]["workerId"], "ss-w3");
    assert!(run.get("owner").is_none() && run.get("instructions").is_none());
    let lineage = crate::thread_lineage::record_orchestra_worker(
        data.path(),
        OWNER,
        "intruder",
        LEAD,
        &format!("orchestra:{}:task:0", run["id"].as_str().unwrap()),
        None,
    );
    assert!(lineage.is_err(), "each task keeps one linked worker");
    coordinator.shutdown().await;
}

#[tokio::test]
async fn parallel_workers_get_their_own_worktrees_and_merge_in_order() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("both builders", || {
        (host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;
    let created = host.created();
    assert_eq!(created.len(), 2);
    assert_ne!(created[0].cwd, created[1].cwd);
    for worker in &created {
        assert!(!Path::new(&worker.cwd).starts_with(&root), "{}", worker.cwd);
        assert_eq!(
            git(Path::new(&worker.cwd), &["rev-parse", "HEAD"]),
            git(&root, &["rev-parse", "HEAD"])
        );
    }
    assert!(host.sent_to("ss-w1")[0].contains("You work in your own copy of the project"));
    std::fs::write(Path::new(&created[0].cwd).join("filters.js"), "filters\n").unwrap();
    std::fs::write(Path::new(&created[1].cwd).join("editing.js"), "editing\n").unwrap();
    host.finish("ss-w2", "Added editing.");
    host.finish("ss-w1", "Added filters.");

    eventually("reviewer", || host.sent_to("ss-w3").pop()).await;
    let reviewer = host.created()[2].cwd.clone();
    for file in ["filters.js", "editing.js"] {
        assert!(
            Path::new(&reviewer).join(file).exists(),
            "reviewer worktree lacks {file}"
        );
        assert!(root.join(file).exists(), "lead branch lacks {file}");
    }
    let log = git(&root, &["log", "--first-parent", "--format=%s", "main"]);
    assert_eq!(
        log.lines().collect::<Vec<_>>(),
        vec![
            "Merge Task 2: Add editing",
            "Merge Task 1: Add filters",
            "start"
        ]
    );
    for subject in ["Task 1: Add filters", "Task 2: Add editing"] {
        assert!(git(&root, &["log", "--format=%s", "main"])
            .lines()
            .any(|line| line == subject));
    }
    assert!(
        !Path::new(&created[0].cwd).exists(),
        "merged worktrees are removed"
    );
    host.finish("ss-w3", "Reviewed.");
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(
        run["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| task["merge"].clone())
            .collect::<Vec<_>>(),
        vec![json!("merged"), json!("merged"), json!("merged")]
    );
    assert_eq!(git(&root, &["status", "--porcelain"]), "");
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_merge_conflict_stops_the_team_and_tells_the_lead() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("both builders", || {
        (host.created().len() == 2).then_some(())
    })
    .await;
    let created = host.created();
    std::fs::write(
        Path::new(&created[0].cwd).join("app.js"),
        "one\nFILTERS\nthree\n",
    )
    .unwrap();
    std::fs::write(
        Path::new(&created[1].cwd).join("app.js"),
        "one\nEDITING\nthree\n",
    )
    .unwrap();
    eventually("prompts", || {
        (host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;
    host.finish("ss-w1", "Changed line two for filters.");
    host.finish("ss-w2", "Changed line two for editing.");
    let run = until_status(&coordinator, "reported").await;

    assert_eq!(host.created().len(), 2, "the reviewer never starts");
    assert_eq!(
        std::fs::read_to_string(root.join("app.js")).unwrap(),
        "one\nFILTERS\nthree\n"
    );
    assert_eq!(git(&root, &["status", "--porcelain"]), "");
    assert!(!root.join(".git/MERGE_HEAD").exists());
    assert_eq!(
        (
            run["tasks"][1]["merge"].clone(),
            run["tasks"][2]["state"].clone()
        ),
        (json!("notMerged"), json!("skipped"))
    );
    let attention = run["attention"][0].as_str().unwrap();
    assert!(
        attention.starts_with("Task 2 · Add editing: Branch codex/task-2-add-editing-"),
        "{attention}"
    );
    assert!(
        attention.contains("app.js") && Path::new(&created[1].cwd).exists(),
        "{attention}"
    );
    let report = host.sent_to(LEAD).pop().unwrap();
    assert!(report.contains("Task 3 · Check it all (Opus)\nNot started: an earlier task's changes need attention first."));
    assert!(report.contains(
        "Needs attention (V4 stopped instead of forcing these):\n- Task 2 · Add editing: Branch"
    ));
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_restart_marks_busy_workers_interrupted_and_retry_continues_the_team() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("first worker", || host.sent_to("ss-w1").pop()).await;
    eventually("working", || {
        run::load_owner(data.path(), OWNER)
            .first()
            .is_some_and(|run| run.tasks[0].state == TaskState::Working)
            .then_some(())
    })
    .await;
    coordinator.shutdown().await;
    host.stop("ss-w1");

    let restarted = Coordinator::new(data.path().into(), host.clone());
    restarted.resume().await;
    let run = until_status(&restarted, "interrupted").await;
    assert_eq!(run["id"], started["id"]);
    assert_eq!(
        (
            run["tasks"][0]["state"].clone(),
            run["tasks"][0]["error"].clone()
        ),
        (json!("failed"), json!(run::RESTART_STOP))
    );
    assert_eq!(
        host.created().len(),
        1,
        "nothing new starts after an interruption"
    );

    restarted
        .retry(OWNER, run["id"].as_str().unwrap(), 0)
        .await
        .ok()
        .unwrap();
    eventually("replacement", || host.sent_to("ss-w2").pop()).await;
    host.finish("ss-w2", "Added filters.");
    eventually("second", || host.sent_to("ss-w3").pop()).await;
    host.finish("ss-w3", "Added editing.");
    eventually("reviewer", || host.sent_to("ss-w4").pop()).await;
    host.finish("ss-w4", "Reviewed.");
    let run = until_status(&restarted, "reported").await;
    assert_eq!(run["tasks"][0]["workerId"], "ss-w2");
    assert!(host.sent_to(LEAD)[0].contains("Task 1 · Add filters (Codex)\nAdded filters."));
    restarted.shutdown().await;
}

#[tokio::test]
async fn a_restart_between_steps_resumes_without_repeating_work() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    let plan = started_plan(&lead_events(default_tasks())).unwrap();
    let lead = snapshot(LEAD, folder.path().to_str().unwrap(), "claude", Vec::new());
    let mut saved = Run::new(OWNER, &lead, plan, Err("not git".into()));
    saved.tasks[0].state = TaskState::Done;
    saved.tasks[0].reply = "Added filters.".into();
    saved.tasks[0].worker_id = Some("ss-old".into());
    // The second task was mid-start: its worker exists and its prompt was already delivered.
    host.put(snapshot(
        "ss-mid",
        folder.path().to_str().unwrap(),
        "claude",
        Vec::new(),
    ));
    saved.tasks[1].state = TaskState::Starting;
    saved.tasks[1].worker_id = Some("ss-mid".into());
    saved.tasks[1].prompt_request = Some(Uuid::new_v4().to_string());
    let prompt = text::worker_prompt(&saved.request, &saved.plan_tasks(), 1, false);
    host.push("ss-mid", |seq| user(seq, &prompt));
    run::save(data.path(), &saved).unwrap();

    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.resume().await;
    eventually("mid task working", || {
        run::load_owner(data.path(), OWNER)[0].tasks[1]
            .state
            .eq(&TaskState::Working)
            .then_some(())
    })
    .await;
    assert!(
        host.sent.lock().unwrap().is_empty(),
        "the delivered prompt is not sent again"
    );
    host.finish("ss-mid", "Added editing.");
    eventually("reviewer", || host.sent_to("ss-w1").pop()).await;
    host.finish("ss-w1", "Reviewed.");
    until_status(&coordinator, "reported").await;
    assert_eq!(host.created().len(), 1);
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_worker_that_cannot_start_is_reported_and_the_team_goes_on() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(
        folder.path(),
        lead_events(json!([
            {"title":"Add filters","agent":"builder-1"},
            {"title":"Add editing","agent":"builder-2"}
        ])),
    );
    *host.refuse_provider.lock().unwrap() = Some("codex".into());
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("second worker", || host.sent_to("ss-w1").pop()).await;
    host.finish("ss-w1", "Added editing.");
    until_status(&coordinator, "reported").await;
    assert!(host.sent_to(LEAD)[0]
        .contains("Task 1 · Add filters (Codex)\nCould not start: codex is unavailable"));
    coordinator.shutdown().await;
}

#[tokio::test]
async fn the_results_wait_for_a_busy_lead() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(
        folder.path(),
        lead_events(json!([{"title":"Only","agent":"builder-1"}])),
    );
    host.sessions.lock().unwrap().get_mut(LEAD).unwrap().status = Some("running".into());
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("worker", || host.sent_to("ss-w1").pop()).await;
    host.finish("ss-w1", "Done.");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(host.sent_to(LEAD).is_empty());
    host.sessions.lock().unwrap().get_mut(LEAD).unwrap().status = Some("completed".into());
    host.push(LEAD, |seq| turn_end(seq, "completed"));
    until_status(&coordinator, "reported").await;
    assert_eq!(host.sent_to(LEAD).len(), 1);
    coordinator.shutdown().await;
}

#[tokio::test]
async fn the_results_wait_for_a_lead_whose_provider_process_is_still_running() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(
        folder.path(),
        lead_events(json!([{"title":"Only","agent":"builder-1"}])),
    );
    host.live.lock().unwrap().insert(LEAD.into());
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("worker", || host.sent_to("ss-w1").pop()).await;
    host.finish("ss-w1", "Done.");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(host.sent_to(LEAD).is_empty());
    host.live.lock().unwrap().remove(LEAD);
    host.push(LEAD, |seq| turn_end(seq, "completed"));
    until_status(&coordinator, "reported").await;
    assert_eq!(host.sent_to(LEAD).len(), 1);
    coordinator.shutdown().await;
}

#[tokio::test]
async fn runs_are_private_to_their_owner() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let run = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    assert!(coordinator.list("someone-else", LEAD).await.is_empty());
    assert!(matches!(
        coordinator
            .retry("someone-else", run["id"].as_str().unwrap(), 0)
            .await,
        Err(Failure::NotFound(_))
    ));
    assert!(matches!(
        coordinator.start(OWNER, "ss-missing").await,
        Err(Failure::NotFound(_))
    ));
    coordinator.shutdown().await;
}

#[tokio::test]
async fn the_routes_require_sign_in_and_scope_runs_to_the_caller() {
    use crate::auth::{issue_access_token, require_auth};
    use axum::{body::Body, http::Request, middleware};
    use tower::ServiceExt;
    let state = AppState::new(terminal_v4_core::AppConfig {
        data_dir: tempfile::tempdir().unwrap().keep(),
        jwt_secret: "orchestra-test".into(),
        ..Default::default()
    })
    .unwrap();
    let router = routes()
        .route_layer(middleware::from_fn_with_state(state.clone(), require_auth))
        .with_state(state.clone());
    let request = |method: &str, uri: &str, body: &str, signed: bool| {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json");
        if signed {
            builder = builder.header(
                "authorization",
                format!(
                    "Bearer {}",
                    issue_access_token("orchestra-test", OWNER, OWNER)
                ),
            );
        }
        builder.body(Body::from(body.to_owned())).unwrap()
    };
    let cases = [
        (
            "GET",
            "/api/orchestra/runs?leadId=ss-lead",
            "",
            false,
            StatusCode::UNAUTHORIZED,
        ),
        (
            "GET",
            "/api/orchestra/runs?leadId=ss-lead",
            "",
            true,
            StatusCode::OK,
        ),
        (
            "POST",
            "/api/orchestra/runs",
            r#"{"leadId":"ss-missing"}"#,
            true,
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/api/orchestra/runs",
            r#"{"leadId":""}"#,
            true,
            StatusCode::BAD_REQUEST,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/tasks/0/retry",
            "",
            true,
            StatusCode::NOT_FOUND,
        ),
    ];
    for (method, uri, body, signed, expected) in cases {
        let response = router
            .clone()
            .oneshot(request(method, uri, body, signed))
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{method} {uri}");
        if expected == StatusCode::OK {
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
                .await
                .unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes).unwrap(),
                json!({"runs": []})
            );
        }
    }
    shutdown(&state).await;
}

#[tokio::test]
async fn leftover_merged_worktrees_are_swept_but_unmerged_and_unsettled_ones_are_not() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("both builders", || {
        (host.created().len() == 2).then_some(())
    })
    .await;
    let conflicted = host.created()[1].cwd.clone();
    for (worker, text) in [(0, "FILTERS"), (1, "EDITING")] {
        std::fs::write(
            Path::new(&host.created()[worker].cwd).join("app.js"),
            format!("one\n{text}\nthree\n"),
        )
        .unwrap();
    }
    eventually("prompts", || {
        (host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;
    host.finish("ss-w1", "Changed line two for filters.");
    host.finish("ss-w2", "Changed line two for editing.");
    until_status(&coordinator, "reported").await;
    coordinator.shutdown().await;
    let saved = std::fs::read_dir(data.path().join("orchestra-runs"))
        .unwrap()
        .flatten()
        .flat_map(|owner| std::fs::read_dir(owner.path()).unwrap().flatten())
        .map(|entry| entry.path())
        .next()
        .unwrap();
    let edit = |status: &str, merge: &str| {
        let mut run: Value = serde_json::from_slice(&std::fs::read(&saved).unwrap()).unwrap();
        run["status"] = json!(status);
        run["tasks"][1]["merge"] = json!(merge);
        std::fs::write(&saved, run.to_string()).unwrap();
    };

    let unmerged = super::remove_merged_leftovers(data.path()).await;
    edit("interrupted", "merged");
    let unsettled = super::remove_merged_leftovers(data.path()).await;
    let still_there = Path::new(&conflicted).exists();
    edit("reported", "merged");
    let swept = super::remove_merged_leftovers(data.path()).await;

    assert_eq!(
        (
            unmerged,
            unsettled,
            still_there,
            Path::new(&conflicted).exists()
        ),
        ((0, 0), (0, 0), true, false)
    );
    assert!(swept.0 == 1 && swept.1 > 0, "{swept:?}");
    assert_eq!(git(&root, &["status", "--porcelain"]), "");
}
