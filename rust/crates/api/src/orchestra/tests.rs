use super::plan::{
    member_for, normalize_team, started_plan, team_waves, PlanTask, TEAM_RESULTS_PREFIX,
    TEAM_START_TEXT,
};
use super::run::{next_step, worker_outcome, Outcome, Run, RunStatus, SkipCause, Step, TaskState};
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
        extra_folders: Vec::new(),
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
    interrupted: SyncMutex<Vec<String>>,
    refuse_interrupt: SyncMutex<Option<String>>,
    fail_session: SyncMutex<Option<String>>,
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
        if self.fail_session.lock().unwrap().as_deref() == Some(id) {
            return Err("The session store is unavailable".into());
        }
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
    async fn project_of(&self, _: &str, id: &str) -> Result<Option<String>, String> {
        Ok(self.sessions.lock().unwrap().get(id).map(|session| {
            session
                .thread
                .as_ref()
                .and_then(|thread| thread.project_path.clone())
                .unwrap_or_else(|| session.cwd.clone())
        }))
    }
    async fn set_project(&self, _: &str, id: &str, project: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap();
        let session = sessions.get_mut(id).ok_or("Session not found")?;
        let thread =
            session
                .thread
                .get_or_insert_with(|| terminal_v4_core::StructuredThreadMetadata {
                    topic: None,
                    topic_auto_generated: false,
                    pinned: false,
                    archived: false,
                    project_path: None,
                    last_activity_at: String::new(),
                    snooze: None,
                    settlement: None,
                });
        thread.project_path = Some(project.into());
        Ok(())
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
    async fn interrupt(&self, _: &str, id: &str) -> Result<(), String> {
        if let Some(error) = self.refuse_interrupt.lock().unwrap().clone() {
            return Err(error);
        }
        self.interrupted.lock().unwrap().push(id.into());
        self.stop(id);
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
fn stopping_a_run_with_nothing_left_to_stop_is_refused() {
    let plan = started_plan(&lead_events(default_tasks())).unwrap();
    let lead = snapshot(LEAD, "/repo", "claude", Vec::new());
    let mut run = Run::new(OWNER, &lead, plan, Err("shared".into()));
    for task in &mut run.tasks {
        task.state = TaskState::Done;
    }
    assert_eq!(
        run.stop_all().unwrap_err(),
        "Nothing is left to stop: every task has finished"
    );
    assert_eq!(run.status, RunStatus::Running);
    run.tasks[2].state = TaskState::Waiting;
    assert_eq!(run.stop_all().unwrap(), Vec::<String>::new());
    assert_eq!(
        (run.status, run.tasks[2].state),
        (RunStatus::Interrupted, TaskState::Skipped)
    );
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
    // A failed task no longer lets the next wave start: it is skipped, after the wave's other
    // tasks are merged (this pinned the old behaviour, which started task 3 here).
    run.tasks[1].state = TaskState::Failed;
    assert_eq!(next_step(&run), Step::Skip(vec![2], SkipCause::Failed(1)));
    run.tasks[2].state = TaskState::Skipped;
    assert_eq!(next_step(&run), Step::Merge(0));
    run.tasks[0].merge = run::MergeState::Merged;
    assert_eq!(next_step(&run), Step::Report);
    run.status = RunStatus::Reported;
    assert_eq!(next_step(&run), Step::Finished);
    run.tasks[2].skipped_because = Some(1);
    run.retry(1).unwrap();
    assert_eq!(
        (run.status, run.tasks[2].state, next_step(&run)),
        (RunStatus::Running, TaskState::Waiting, Step::Start(1))
    );
    run.tasks[1].state = TaskState::Done;
    run.tasks[1].merge = run::MergeState::Merged;
    assert_eq!(next_step(&run), Step::Start(2));
    run.tasks[2].state = TaskState::Done;
    assert_eq!(next_step(&run), Step::Merge(2));
    run.tasks[2].merge = run::MergeState::Merged;
    assert_eq!(next_step(&run), Step::Report);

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
    assert!(
        host.access.lock().unwrap().is_empty(),
        "an Auto lead and its workers all stay on Auto"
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
async fn workers_get_the_access_mode_the_lead_was_set_to() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    host.sessions
        .lock()
        .unwrap()
        .get_mut(LEAD)
        .unwrap()
        .access_mode = Some("supervised".into());
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    for worker in ["ss-w1", "ss-w2", "ss-w3"] {
        eventually(worker, || host.sent_to(worker).pop()).await;
        host.finish(worker, "Done.");
    }
    until_status(&coordinator, "reported").await;
    assert_eq!(
        host.access.lock().unwrap().clone(),
        ["ss-w1", "ss-w2", "ss-w3"].map(|worker| (worker.to_owned(), "supervised".to_owned()))
    );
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
    assert_eq!(
        run["tasks"][1]["mergeNote"],
        "It clashes with other changes in app.js."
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
    let prompt = text::worker_prompt(
        &saved.request,
        &saved.plan_tasks(),
        1,
        text::Workspace::Shared,
    );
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

// This used to pin that the team carried on after a task could not start. Now a failed task
// skips the tasks of every later wave, and the lead still gets a report that says so.
#[tokio::test]
async fn a_worker_that_cannot_start_skips_the_later_tasks_and_is_reported() {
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
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(host.created(), Vec::<Created>::new());
    assert_eq!(
        (
            run["tasks"][1]["state"].clone(),
            run["tasks"][1]["error"].clone(),
            run["tasks"][1]["skippedBecause"].clone()
        ),
        (
            json!("skipped"),
            json!("Skipped because task 1 failed"),
            json!(0)
        )
    );
    let report = host.sent_to(LEAD).pop().unwrap();
    assert!(report.contains("Task 1 · Add filters (Codex)\nCould not start: codex is unavailable"));
    assert!(report.contains("Task 2 · Add editing (Sonnet)\nSkipped because task 1 failed"));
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
            "/api/orchestra/runs/nope/tasks/0/revise",
            r#"{"workerId":"ss-w1","message":"Change it"}"#,
            false,
            StatusCode::UNAUTHORIZED,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/tasks/0/revise",
            r#"{"workerId":"ss-w1","message":"   "}"#,
            true,
            StatusCode::BAD_REQUEST,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/tasks/0/revise",
            r#"{"workerId":"ss-w1","message":"Change it"}"#,
            true,
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/tasks/0/retry",
            "",
            true,
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/tasks/0/cancel",
            "",
            true,
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/tasks/0/merge",
            "",
            true,
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/cancel",
            "",
            true,
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/resume",
            "",
            true,
            StatusCode::NOT_FOUND,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/tasks/0/cancel",
            "",
            false,
            StatusCode::UNAUTHORIZED,
        ),
        (
            "POST",
            "/api/orchestra/runs/nope/cancel",
            "",
            false,
            StatusCode::UNAUTHORIZED,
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
    // The lead merged the task itself, then its worker was asked for more: that work is only here.
    edit("reported", "merged");
    let branch = git(Path::new(&conflicted), &["symbolic-ref", "--short", "HEAD"]);
    git(&root, &["merge", "--no-edit", "-s", "ours", branch.trim()]);
    let later = Path::new(&conflicted).join("later.js");
    std::fs::write(&later, "more\n").unwrap();
    let with_new_work = super::remove_merged_leftovers(data.path()).await;
    assert_eq!((with_new_work, later.exists()), ((0, 0), true));
    std::fs::remove_file(&later).unwrap();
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

// ---- Run controls: stop, deadlines, skipping, merging again, clean-up, step failures ----

const T0: i64 = 10_000_000_000;
const MINUTE: i64 = 60_000;

fn clocked(
    data: &Path,
    host: &Arc<FakeHost>,
    clock: &Arc<std::sync::atomic::AtomicI64>,
) -> Arc<Coordinator> {
    let reader = clock.clone();
    Coordinator::with_timing(
        data.into(),
        host.clone(),
        Timing {
            recheck: Duration::from_millis(40),
            retry_delay: Duration::from_millis(30),
            clock: Arc::new(move || reader.load(Ordering::SeqCst)),
        },
    )
}

fn set_clock(clock: &Arc<std::sync::atomic::AtomicI64>, to: i64) {
    clock.store(to, Ordering::SeqCst);
}

fn busy_at(host: &FakeHost, id: &str, ts: i64) {
    host.push(id, |seq| Event::Status {
        ts,
        seq,
        status: "running".into(),
    });
}

fn ask_at(host: &FakeHost, id: &str, ts: i64) {
    host.push(id, |seq| Event::ApprovalRequired {
        outside_folder: None,
        expires_at: None,
        approval_id: Some("approval-1".into()),
        turn_id: Some("t1".into()),
        tool_call_id: None,
        ts,
        seq,
        tool_name: "Bash".into(),
        tool_input: json!({"command": "npm test"}),
        description: "Run the tests".into(),
    });
}

async fn task_view(coordinator: &Arc<Coordinator>, index: usize) -> Value {
    coordinator.list(OWNER, LEAD).await[0]["tasks"][index].clone()
}

async fn until_task(coordinator: &Arc<Coordinator>, index: usize, state: &str) -> Value {
    for _ in 0..400 {
        let task = task_view(coordinator, index).await;
        if task["state"] == state {
            return task;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!(
        "task {index} never became {state}: {:#}",
        task_view(coordinator, index).await
    );
}

fn conflict(result: Result<Value, Failure>, contains: &str) {
    match result {
        Err(Failure::Conflict(message)) => {
            assert!(message.contains(contains), "{message}")
        }
        Err(_) => panic!("expected a conflict mentioning {contains}"),
        Ok(_) => panic!("expected a conflict mentioning {contains}, got a run"),
    }
}

#[tokio::test]
async fn stopping_a_task_interrupts_its_worker_and_the_run_goes_on_by_the_wave_rule() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let id = started["id"].as_str().unwrap().to_owned();
    until_task(&coordinator, 0, "working").await;

    *host.refuse_interrupt.lock().unwrap() = Some("The provider is busy".into());
    conflict(
        coordinator.stop_task(OWNER, &id, 0).await,
        "Could not stop the worker",
    );
    assert_eq!(task_view(&coordinator, 0).await["state"], "working");
    assert_eq!(task_view(&coordinator, 2).await["state"], "waiting");
    *host.refuse_interrupt.lock().unwrap() = None;
    conflict(
        coordinator.stop_task(OWNER, &id, 1).await,
        "Only a running task",
    );
    assert!(matches!(
        coordinator.stop_task("someone-else", &id, 0).await,
        Err(Failure::NotFound(_))
    ));

    let view = coordinator.stop_task(OWNER, &id, 0).await.ok().unwrap();
    assert_eq!(
        (
            view["tasks"][0]["state"].clone(),
            view["tasks"][0]["error"].clone()
        ),
        (json!("failed"), json!("Stopped by you"))
    );
    assert_eq!(
        host.interrupted.lock().unwrap().clone(),
        vec!["ss-w1".to_owned()]
    );

    // Its own wave carries on; the reviewer in the later wave is skipped.
    eventually("sibling", || host.sent_to("ss-w2").pop()).await;
    host.finish("ss-w2", "Added editing.");
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(
        (
            run["tasks"][2]["state"].clone(),
            run["tasks"][2]["error"].clone(),
            run["tasks"][2]["skippedBecause"].clone()
        ),
        (
            json!("skipped"),
            json!("Skipped because task 1 failed"),
            json!(0)
        )
    );
    assert_eq!(host.created().len(), 2, "the reviewer never starts");
    let report = host.sent_to(LEAD).pop().unwrap();
    assert!(report.contains("Task 1 · Add filters (Codex)\nStopped by you"));
    assert!(report.contains("Task 2 · Add editing (Sonnet)\nAdded editing."));
    assert!(report.contains("Task 3 · Check it all (Opus)\nSkipped because task 1 failed"));

    // A skipped task waits for the failed one; retrying the failed one re-queues it.
    conflict(coordinator.retry(OWNER, &id, 2).await, "Retry task 1 first");
    let view = coordinator.retry(OWNER, &id, 0).await.ok().unwrap();
    assert_eq!(
        (view["status"].clone(), view["tasks"][2]["state"].clone()),
        (json!("running"), json!("waiting"))
    );
    eventually("replacement", || host.sent_to("ss-w3").pop()).await;
    host.finish("ss-w3", "Added filters.");
    eventually("reviewer", || host.sent_to("ss-w4").pop()).await;
    host.finish("ss-w4", "Reviewed.");
    until_status(&coordinator, "reported").await;
    assert_eq!(
        host.sent_to(LEAD).len(),
        2,
        "the lead gets the results again"
    );
    coordinator.shutdown().await;
}

#[tokio::test]
async fn stopping_the_run_stops_every_worker_skips_the_rest_and_sends_no_report() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let id = started["id"].as_str().unwrap().to_owned();
    until_task(&coordinator, 0, "working").await;

    assert!(matches!(
        coordinator.stop_run("someone-else", &id).await,
        Err(Failure::NotFound(_))
    ));
    let view = coordinator.stop_run(OWNER, &id).await.ok().unwrap();
    assert_eq!(
        (
            view["status"].clone(),
            view["error"].clone(),
            view["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|task| (
                    task["state"].clone(),
                    task["error"].clone(),
                    task["skippedBecause"].clone()
                ))
                .collect::<Vec<_>>(),
        ),
        (
            json!("interrupted"),
            json!("You stopped the run. Retry a task to carry on."),
            vec![
                (json!("failed"), json!("Stopped by you"), Value::Null),
                (
                    json!("skipped"),
                    json!("Not started: you stopped the run."),
                    Value::Null
                ),
                (
                    json!("skipped"),
                    json!("Not started: you stopped the run."),
                    json!(0)
                ),
            ]
        )
    );
    assert_eq!(
        host.interrupted.lock().unwrap().clone(),
        vec!["ss-w1".to_owned()]
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        (host.created().len(), host.sent_to(LEAD).len()),
        (1, 0),
        "nothing more starts and the lead is not told"
    );
    conflict(coordinator.stop_run(OWNER, &id).await, "not running");

    // Retrying the stopped task brings back the later wave that was waiting for it.
    coordinator.retry(OWNER, &id, 0).await.ok().unwrap();
    eventually("replacement", || host.sent_to("ss-w2").pop()).await;
    host.finish("ss-w2", "Added filters.");
    eventually("reviewer", || host.sent_to("ss-w3").pop()).await;
    host.finish("ss-w3", "Reviewed.");
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(run["tasks"][1]["state"], "skipped");
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_task_with_no_activity_for_20_minutes_or_two_hours_in_total_is_stopped() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    let clock = Arc::new(std::sync::atomic::AtomicI64::new(T0));
    let coordinator = clocked(data.path(), &host, &clock);
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    until_task(&coordinator, 0, "working").await;

    // Activity within the last 20 minutes keeps the task going.
    busy_at(&host, "ss-w1", T0 + 19 * MINUTE);
    set_clock(&clock, T0 + 30 * MINUTE);
    tokio::time::sleep(Duration::from_millis(250)).await;
    let task = task_view(&coordinator, 0).await;
    assert_eq!(
        (
            task["state"].clone(),
            task["lastActivityAt"].clone(),
            task["waitingForApprovalSince"].clone()
        ),
        (json!("working"), json!(T0 + 19 * MINUTE), Value::Null)
    );
    assert!(host.interrupted.lock().unwrap().is_empty());

    set_clock(&clock, T0 + 40 * MINUTE);
    let task = until_task(&coordinator, 0, "failed").await;
    assert_eq!(
        task["error"],
        "No activity for 20 minutes, so V4 stopped it."
    );
    assert_eq!(
        host.interrupted.lock().unwrap().clone(),
        vec!["ss-w1".to_owned()]
    );

    // The next task has been busy all along, but two hours in total is the limit.
    let second = T0 + 40 * MINUTE;
    until_task(&coordinator, 1, "working").await;
    busy_at(&host, "ss-w2", second + 119 * MINUTE);
    set_clock(&clock, second + 120 * MINUTE);
    let task = until_task(&coordinator, 1, "failed").await;
    assert_eq!(task["error"], "Ran for 2 hours, so V4 stopped it.");
    assert_eq!(
        host.interrupted.lock().unwrap().clone(),
        vec!["ss-w1".to_owned(), "ss-w2".to_owned()]
    );
    until_status(&coordinator, "reported").await;
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_worker_that_is_still_closing_its_turn_has_not_failed_unless_it_stays_that_way() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let tasks = json!([
        {"title": "One", "brief": "Do one.", "agent": "builder-1"},
        {"title": "Two", "brief": "Do two.", "agent": "builder-1"},
    ]);
    let host = FakeHost::with_lead(folder.path(), lead_events(tasks));
    let clock = Arc::new(std::sync::atomic::AtomicI64::new(T0));
    let coordinator = clocked(data.path(), &host, &clock);
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let close = |id: &str| {
        let mut sessions = host.sessions.lock().unwrap();
        let session = sessions.get_mut(id).unwrap();
        session.status = Some("cleanup_required".into());
        let seq = session.events.len() as i64 + 1;
        session.events.push(assistant(seq, "Finished."));
        session.events.push(Event::TurnCompleted {
            ts: T0,
            seq: seq + 1,
            turn_id: "t1".into(),
            status: "completed".into(),
        });
    };
    until_task(&coordinator, 0, "working").await;
    let first = host.created()[0].id.clone();
    close(&first);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(task_view(&coordinator, 0).await["state"], "working");
    host.sessions
        .lock()
        .unwrap()
        .get_mut(&first)
        .unwrap()
        .status = Some("idle".into());
    assert_eq!(
        until_task(&coordinator, 0, "done").await["reply"],
        "Finished."
    );
    until_task(&coordinator, 1, "working").await;
    close(&host.created()[1].id.clone());
    set_clock(&clock, T0 + 30_000);
    until_task(&coordinator, 1, "failed").await;
}

#[tokio::test]
async fn a_task_waiting_for_an_approval_is_shown_so_and_is_not_timed_out_for_being_idle() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(
        folder.path(),
        lead_events(json!([{"title":"Only","agent":"builder-1"}])),
    );
    let clock = Arc::new(std::sync::atomic::AtomicI64::new(T0));
    let coordinator = clocked(data.path(), &host, &clock);
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    until_task(&coordinator, 0, "working").await;

    ask_at(&host, "ss-w1", T0 + MINUTE);
    set_clock(&clock, T0 + 45 * MINUTE);
    tokio::time::sleep(Duration::from_millis(250)).await;
    let task = task_view(&coordinator, 0).await;
    assert_eq!(
        (
            task["state"].clone(),
            task["waitingForApprovalSince"].clone(),
            task["lastActivityAt"].clone()
        ),
        (json!("working"), json!(T0 + MINUTE), json!(T0 + MINUTE)),
        "waiting for the user is not idleness"
    );

    host.push("ss-w1", |seq| Event::ApprovalResolved {
        ts: T0 + 46 * MINUTE,
        seq,
        approval_id: "approval-1".into(),
        turn_id: "t1".into(),
        approved: true,
        reason: None,
    });
    set_clock(&clock, T0 + 47 * MINUTE);
    tokio::time::sleep(Duration::from_millis(250)).await;
    let task = task_view(&coordinator, 0).await;
    assert_eq!(
        (
            task["state"].clone(),
            task["waitingForApprovalSince"].clone()
        ),
        (json!("working"), Value::Null)
    );

    ask_at(&host, "ss-w1", T0 + 48 * MINUTE);
    set_clock(&clock, T0 + 121 * MINUTE);
    let task = until_task(&coordinator, 0, "failed").await;
    assert_eq!(task["error"], "Ran for 2 hours, so V4 stopped it.");
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_failed_task_leaves_its_own_wave_alone_but_skips_the_reviewer() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    *host.refuse_provider.lock().unwrap() = Some("codex".into());
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("sibling", || host.sent_to("ss-w1").pop()).await;
    host.finish("ss-w1", "Added editing.");
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(
        run["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| task["state"].clone())
            .collect::<Vec<_>>(),
        vec![json!("failed"), json!("done"), json!("skipped")]
    );
    let report = host.sent_to(LEAD).pop().unwrap();
    assert!(report.contains("Task 2 · Add editing (Sonnet)\nAdded editing."));
    assert!(report.contains("Task 3 · Check it all (Opus)\nSkipped because task 1 failed"));
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_refused_merge_can_be_merged_again_and_the_skipped_tasks_then_run() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let id = started["id"].as_str().unwrap().to_owned();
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

    let task = run["tasks"][1].clone();
    assert_eq!(
        (
            task["state"].clone(),
            task["merge"].clone(),
            task["skippedBecause"].clone()
        ),
        (json!("done"), json!("notMerged"), Value::Null)
    );
    assert!(
        task["mergeNote"].as_str().unwrap().contains("app.js"),
        "{task}"
    );
    assert_eq!(
        (
            run["tasks"][2]["state"].clone(),
            run["tasks"][2]["skippedBecause"].clone()
        ),
        (json!("skipped"), json!(1))
    );
    conflict(
        coordinator.retry(OWNER, &id, 2).await,
        "Merge task 2 again first",
    );
    conflict(
        coordinator.merge_again(OWNER, &id, 0).await,
        "merge was refused",
    );

    // The user fixes the work in its worktree, then asks for the merge again.
    let tree = Path::new(task["worktree"]["path"].as_str().unwrap()).to_path_buf();
    std::fs::write(tree.join("app.js"), "one\ntwo\nthree\nfour\n").unwrap();
    let view = coordinator.merge_again(OWNER, &id, 1).await.ok().unwrap();
    assert_eq!(
        (
            view["status"].clone(),
            view["attention"].clone(),
            view["tasks"][2]["state"].clone()
        ),
        (json!("running"), json!([]), json!("waiting"))
    );
    eventually("reviewer", || host.sent_to("ss-w3").pop()).await;
    host.finish("ss-w3", "Reviewed.");
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(run["tasks"][1]["merge"], "merged");
    assert_eq!(
        std::fs::read_to_string(root.join("app.js")).unwrap(),
        "one\nFILTERS\nthree\nfour\n"
    );
    assert!(!tree.exists(), "the merged worktree is removed");
    assert_eq!(host.sent_to(LEAD).len(), 2);
    assert_eq!(git(&root, &["status", "--porcelain"]), "");
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_task_the_lead_merged_itself_is_shown_as_merged_and_its_skipped_tasks_can_run() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let id = started["id"].as_str().unwrap().to_owned();
    eventually("both builders", || {
        (host.created().len() == 2).then_some(())
    })
    .await;
    let created = host.created();
    for (worker, line) in [(0, "FILTERS"), (1, "EDITING")] {
        std::fs::write(
            Path::new(&created[worker].cwd).join("app.js"),
            format!("one\n{line}\nthree\n"),
        )
        .unwrap();
    }
    eventually("prompts", || {
        (host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;
    host.finish("ss-w1", "Changed line two for filters.");
    host.finish("ss-w2", "Changed line two for editing.");
    let run = until_status(&coordinator, "reported").await;
    let merge_state = |run: &Value| (run["tasks"][1]["merge"].clone(), run["attention"].clone());
    assert_eq!(run["tasks"][1]["merge"], "notMerged");

    // The lead settles the clash in its own folder, but has not committed the merge yet.
    let tree = &run["tasks"][1]["worktree"];
    let branch = tree["branch"].as_str().unwrap();
    let checkout = Path::new(tree["path"].as_str().unwrap());
    let _ = std::process::Command::new("git")
        .current_dir(&root)
        .args(["merge", "--no-edit", branch])
        .output()
        .unwrap();
    std::fs::write(root.join("app.js"), "one\nBOTH\nthree\n").unwrap();
    let half = coordinator.list(OWNER, LEAD).await.remove(0);
    assert_eq!(half["tasks"][1]["merge"], "notMerged");
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "--no-edit"]);

    // Work in the task's folder that no commit holds keeps it unmerged.
    std::fs::write(checkout.join("extra.js"), "more\n").unwrap();
    let dirty = coordinator.list(OWNER, LEAD).await.remove(0);
    assert_eq!(dirty["tasks"][1]["merge"], "notMerged");
    std::fs::remove_file(checkout.join("extra.js")).unwrap();

    let fixed = coordinator.list(OWNER, LEAD).await.remove(0);
    assert_eq!(
        (merge_state(&fixed), fixed["tasks"][1]["mergeNote"].clone()),
        ((json!("merged"), json!([])), Value::Null)
    );
    assert_eq!(
        (
            fixed["tasks"][2]["state"].clone(),
            fixed["tasks"][2]["error"].clone(),
            fixed["tasks"][2]["skippedBecause"].clone(),
        ),
        (
            json!("skipped"),
            json!("Not started: it was waiting for task 2, which is in the project now. Retry runs it."),
            Value::Null
        )
    );
    assert_eq!(host.created().len(), 2, "nothing starts by itself");
    coordinator.retry(OWNER, &id, 2).await.ok().unwrap();
    eventually("reviewer", || host.sent_to("ss-w3").pop()).await;
    coordinator.shutdown().await;
}

#[tokio::test]
async fn one_conflict_does_not_stop_the_clean_tasks_of_its_wave_from_merging() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(
        &root,
        lead_events(json!([
            {"title":"First","agent":"builder-1","parallel":true},
            {"title":"Second","agent":"builder-2","parallel":true},
            {"title":"Third","agent":"builder-1","parallel":true}
        ])),
    );
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("three builders", || {
        (host.created().len() == 3).then_some(())
    })
    .await;
    let created = host.created();
    std::fs::write(
        Path::new(&created[0].cwd).join("app.js"),
        "one\nFIRST\nthree\n",
    )
    .unwrap();
    std::fs::write(
        Path::new(&created[1].cwd).join("app.js"),
        "one\nSECOND\nthree\n",
    )
    .unwrap();
    std::fs::write(Path::new(&created[2].cwd).join("third.js"), "third\n").unwrap();
    eventually("prompts", || {
        (host.sent_to("ss-w3").len() == 1).then_some(())
    })
    .await;
    for (id, reply) in [
        ("ss-w1", "First."),
        ("ss-w2", "Second."),
        ("ss-w3", "Third."),
    ] {
        host.finish(id, reply);
    }
    let run = until_status(&coordinator, "reported").await;
    assert_eq!(
        run["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| task["merge"].clone())
            .collect::<Vec<_>>(),
        vec![json!("merged"), json!("notMerged"), json!("merged")]
    );
    assert_eq!(run["attention"].as_array().unwrap().len(), 1);
    assert!(run["attention"][0]
        .as_str()
        .unwrap()
        .starts_with("Task 2 · Second: Branch"));
    assert_eq!(
        std::fs::read_to_string(root.join("third.js")).unwrap(),
        "third\n"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("app.js")).unwrap(),
        "one\nFIRST\nthree\n"
    );
    assert_eq!(git(&root, &["status", "--porcelain"]), "");
    coordinator.shutdown().await;
}

#[tokio::test]
async fn retrying_removes_an_unused_worktree_and_keeps_and_lists_one_that_holds_work() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let id = started["id"].as_str().unwrap().to_owned();
    eventually("both builders", || {
        (host.created().len() == 2).then_some(())
    })
    .await;
    let created = host.created();
    std::fs::write(Path::new(&created[1].cwd).join("partial.js"), "half done\n").unwrap();
    eventually("prompts", || {
        (host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;
    host.stop("ss-w1");
    host.stop("ss-w2");
    let run = until_status(&coordinator, "reported").await;
    let unused = run["tasks"][0]["worktree"].clone();
    let used = run["tasks"][1]["worktree"].clone();
    let unused_path = unused["path"].as_str().unwrap().to_owned();
    let used_path = used["path"].as_str().unwrap().to_owned();
    assert!(Path::new(&unused_path).exists() && Path::new(&used_path).exists());

    let view = coordinator.retry(OWNER, &id, 0).await.ok().unwrap();
    assert_eq!(view["leftovers"], json!([]));
    assert!(
        !Path::new(&unused_path).exists(),
        "an unused worktree is removed"
    );
    assert_eq!(
        git(
            &root,
            &["branch", "--list", unused["branch"].as_str().unwrap()]
        ),
        ""
    );

    let view = coordinator.retry(OWNER, &id, 1).await.ok().unwrap();
    assert_eq!(
        view["leftovers"],
        json!([{"task": 1, "id": used["id"].clone(), "path": used_path.clone(), "branch": used["branch"].clone()}])
    );
    assert_eq!(
        std::fs::read_to_string(Path::new(&used_path).join("partial.js")).unwrap(),
        "half done\n",
        "the work in it is kept"
    );
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_step_that_keeps_failing_stops_the_run_with_its_error_and_resume_carries_on() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(
        folder.path(),
        lead_events(json!([{"title":"Only","agent":"builder-1"}])),
    );
    let clock = Arc::new(std::sync::atomic::AtomicI64::new(T0));
    let coordinator = clocked(data.path(), &host, &clock);
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let id = started["id"].as_str().unwrap().to_owned();
    until_task(&coordinator, 0, "working").await;

    *host.fail_session.lock().unwrap() = Some("ss-w1".into());
    let run = until_status(&coordinator, "failed").await;
    assert_eq!(
        run["error"],
        "The team stopped after 5 failed attempts at the same step: The session store is unavailable"
    );
    assert!(matches!(
        coordinator.restart_run(OWNER, "missing").await,
        Err(Failure::NotFound(_))
    ));
    *host.fail_session.lock().unwrap() = None;
    let view = coordinator.restart_run(OWNER, &id).await.ok().unwrap();
    assert_eq!(
        (view["status"].clone(), view["error"].clone()),
        (json!("running"), Value::Null)
    );
    conflict(
        coordinator.restart_run(OWNER, &id).await,
        "Only a stopped team run",
    );
    host.finish("ss-w1", "Done.");
    until_status(&coordinator, "reported").await;
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_run_saved_before_the_run_controls_still_loads_and_resumes() {
    let old: Run = serde_json::from_str(include_str!("fixtures/old_run.json")).unwrap();
    assert_eq!(
        (
            old.tasks
                .iter()
                .map(|task| (
                    task.started_at,
                    task.skipped_because,
                    task.merge_note.clone()
                ))
                .collect::<Vec<_>>(),
            old.leftovers.len(),
            old.tasks[1].state,
        ),
        (vec![(None, None, None); 3], 0, TaskState::Working)
    );
    let data = tempfile::tempdir().unwrap();
    run::save(data.path(), &old).unwrap();
    assert_eq!(run::load_owner(data.path(), OWNER), vec![old]);
    assert!(!run::load_owner(data.path(), OWNER)[0].look_only);

    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    host.put(snapshot("ss-w2", "/repo", "claude", Vec::new()));
    host.push("ss-w2", |seq| user(seq, "the task prompt"));
    host.stop("ss-w2");
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.resume().await;
    let run = until_status(&coordinator, "interrupted").await;
    assert_eq!(
        (
            run["tasks"][1]["state"].clone(),
            run["tasks"][1]["error"].clone(),
            run["tasks"][2]["state"].clone(),
            run["leftovers"].clone()
        ),
        (
            json!("failed"),
            json!(run::RESTART_STOP),
            json!("waiting"),
            json!([])
        )
    );
    coordinator.shutdown().await;
}

// ---- Look-only runs ----

const SWITCH_ON_START: &str = "Start the plan. V4 is giving each task to its agent.\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n{\"tasks\":[{\"title\":\"Look\",\"parallel\":false,\"agent\":\"builder-1\",\"brief\":\"Read it.\"}],\"lookOnly\":true}\n</orchestra-plan-edits>";

fn look_only_events(tasks: Value) -> Vec<Event> {
    let start = format!(
        "{TEAM_START_TEXT}\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n{}\n</orchestra-plan-edits>{}",
        json!({"tasks": tasks, "lookOnly": true}),
        block()
    );
    let mut events = lead_events(tasks);
    events[3] = user(4, &start);
    events
}

#[test]
fn the_look_only_switch_travels_in_the_plan_edits_block_of_the_start_message() {
    let with_switch = vec![
        user(1, &format!("Review it{}", block())),
        assistant(2, &plan_card(default_tasks())),
        user(3, &format!("{SWITCH_ON_START}{}", block())),
    ];
    let bare = lead_events(default_tasks());
    let edited_without_switch = |flag: &str| {
        vec![
            user(1, &format!("Review it{}", block())),
            assistant(2, &plan_card(default_tasks())),
            user(
                3,
                &format!(
                    "{TEAM_START_TEXT}\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n{{\"tasks\":[{{\"title\":\"Look\"}}]{flag}}}\n</orchestra-plan-edits>{}",
                    block()
                ),
            ),
        ]
    };
    let on = started_plan(&with_switch).unwrap();
    assert_eq!(
        (
            on.look_only,
            on.tasks
                .iter()
                .map(|t| t.title.as_str())
                .collect::<Vec<_>>(),
            on.start_seq,
        ),
        (true, vec!["Look"], 3)
    );
    assert_eq!(
        (
            started_plan(&bare).unwrap().look_only,
            started_plan(&edited_without_switch("")).unwrap().look_only,
            started_plan(&edited_without_switch(",\"lookOnly\":false"))
                .unwrap()
                .look_only,
            started_plan(&edited_without_switch(",\"lookOnly\":\"true\""))
                .unwrap()
                .look_only,
        ),
        (false, false, false, false)
    );
}

#[test]
fn a_look_only_worker_prompt_starts_in_plan_mode_and_asks_for_findings_not_changes() {
    let tasks = [PlanTask {
        title: "Review the API".into(),
        brief: "Read the handlers.".into(),
        agent: "builder-1".into(),
        parallel: true,
    }];
    let prompt = text::worker_prompt("Review it", &tasks, 0, text::Workspace::LookOnly);
    assert!(crate::structured::is_plan_request(&prompt));
    for expected in [
        "Your task: 1. Review the API\nRead the handlers.",
        "This run is look only. Do not change, create or delete any file",
        "not a planning request",
        "end with a short report: what you found",
    ] {
        assert!(prompt.contains(expected), "{expected}");
    }
    for unexpected in [
        "check.mjs",
        "what you changed",
        "own copy of the project",
        "Change only what your task needs",
    ] {
        assert!(!prompt.contains(unexpected), "{unexpected}");
    }
    assert!(!crate::structured::is_plan_request(&text::worker_prompt(
        "Review it",
        &tasks,
        0,
        text::Workspace::Shared
    )));
}

#[test]
fn a_look_only_results_message_says_nothing_was_changed_and_only_mentions_merging_to_rule_it_out() {
    let plan = started_plan(&look_only_events(default_tasks())).unwrap();
    let lead = snapshot(LEAD, "/repo", "claude", Vec::new());
    let repository = git::LeadRepository {
        root: "/repo".into(),
        branch: "main".into(),
        relative: "".into(),
    };
    let mut run = Run::new(OWNER, &lead, plan, Ok(repository));
    for task in &mut run.tasks {
        task.state = TaskState::Done;
        task.reply = "Nothing wrong.".into();
    }
    let text = run.results_text();
    assert_eq!(
        (
            text.starts_with(TEAM_RESULTS_PREFIX),
            text.ends_with(
                "so summarise what they found and do not change anything unless the user asks."
            ),
            text.to_lowercase().matches("merge").count(),
            run.repository.is_none(),
            run.waves(),
        ),
        (true, true, 1, true, vec![vec![0, 1], vec![2]])
    );
}

#[tokio::test]
async fn a_look_only_run_reads_the_leads_folder_in_parallel_and_never_touches_git() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let head = git(&root, &["rev-parse", "HEAD"]);
    let host = FakeHost::with_lead(&root, look_only_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let started = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    assert_eq!(
        (
            started["lookOnly"].clone(),
            started["repository"].clone(),
            started["sharedReason"].clone()
        ),
        (json!(true), Value::Null, Value::Null)
    );
    eventually("both workers of the wave, neither finished", || {
        (host.sent_to("ss-w1").len() == 1 && host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;
    let root_text = root.to_str().unwrap().to_owned();
    assert_eq!(
        host.created()
            .iter()
            .map(|worker| worker.cwd.clone())
            .collect::<Vec<_>>(),
        vec![root_text.clone(), root_text.clone()]
    );
    for worker in ["ss-w1", "ss-w2"] {
        let prompt = &host.sent_to(worker)[0];
        assert!(crate::structured::is_plan_request(prompt), "{prompt}");
        assert!(prompt.contains("This run is look only"));
        assert!(!prompt.contains("own copy of the project"));
    }
    assert_eq!(
        host.access.lock().unwrap().clone(),
        Vec::<(String, String)>::new(),
        "plan mode replaces the team access mode"
    );
    assert_eq!(git(&root, &["worktree", "list"]).lines().count(), 1);

    host.finish("ss-w1", "Filters look fine.");
    host.finish("ss-w2", "Editing looks fine.");
    eventually("reviewer", || host.sent_to("ss-w3").pop()).await;
    assert_eq!(host.created()[2].cwd, root_text);
    host.finish("ss-w3", "All good.");
    let run = until_status(&coordinator, "reported").await;

    assert_eq!(
        (
            run["attention"].clone(),
            run["leftovers"].clone(),
            run["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|task| (task["worktree"].clone(), task["merge"].clone()))
                .collect::<Vec<_>>(),
        ),
        (
            json!([]),
            json!([]),
            vec![(Value::Null, json!("pending")); 3]
        )
    );
    let report = host.sent_to(LEAD).pop().unwrap();
    assert!(report.starts_with(TEAM_RESULTS_PREFIX));
    assert!(report.contains("Task 1 · Add filters (Codex)\nFilters look fine."));
    assert!(report.contains(
        "This was a look-only run: the agents only read the project and nobody changed any files."
    ));
    assert!(
        report.ends_with(&block()),
        "the lead's standing instructions follow unchanged"
    );
    assert!(!report.contains("Needs attention"));
    assert_eq!(
        (
            git(&root, &["worktree", "list"]).lines().count(),
            git(&root, &["branch", "--format=%(refname:short)"]),
            git(&root, &["rev-parse", "HEAD"]),
            git(&root, &["status", "--porcelain"]),
        ),
        (1, "main".to_owned(), head, String::new())
    );
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_look_only_run_in_a_folder_that_is_not_a_git_project_still_runs_a_wave_together() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), look_only_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("both workers", || {
        (host.sent_to("ss-w1").len() == 1 && host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;
    host.finish("ss-w1", "One.");
    host.finish("ss-w2", "Two.");
    eventually("reviewer", || host.sent_to("ss-w3").pop()).await;
    host.finish("ss-w3", "Three.");
    until_status(&coordinator, "reported").await;
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_provider_with_no_look_only_mode_is_refused_and_never_started_with_write_access() {
    let team = json!({"members":[
        {"role":"builder","agentId":"mystery","model":"m-1","label":"Mystery"}
    ]});
    let mystery_block = format!(
        "\n\n<orchestra-mode>\nOrchestra mode is on for this thread. You lead a team of agents.\nTeam: {team}\n</orchestra-mode>"
    );
    let tasks = json!([{"title":"Look","agent":"builder-1"},{"title":"Later","agent":"builder-1"}]);
    let mut events = look_only_events(tasks.clone());
    events[0] = user(1, &format!("Review it{mystery_block}"));
    events[3] = user(
        4,
        &format!(
            "{TEAM_START_TEXT}\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n{}\n</orchestra-plan-edits>{mystery_block}",
            json!({"tasks": tasks, "lookOnly": true})
        ),
    );
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), events);
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let failed = until_task(&coordinator, 0, "failed").await;
    assert_eq!(
        failed["error"],
        "Could not start: Mystery has no look-only mode."
    );
    until_task(&coordinator, 1, "skipped").await;
    assert_eq!(host.created(), Vec::<Created>::new());
    assert!(host
        .sent
        .lock()
        .unwrap()
        .iter()
        .all(|(to, _, _)| to == LEAD));
    coordinator.shutdown().await;
}

// ---- Worker projects ----

const LEAD_PROJECT: &str = "/projects/terminal-v4";

fn listed_under(host: &FakeHost, id: &str) -> Option<String> {
    block_on(host.project_of(OWNER, id)).unwrap()
}

fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(future))
}

async fn reported_team_run(host: &Arc<FakeHost>, data: &Path) -> Arc<Coordinator> {
    let coordinator = Coordinator::new(data.into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("both builders", || {
        (host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;
    host.finish("ss-w1", "Added filters.");
    host.finish("ss-w2", "Added editing.");
    eventually("reviewer", || host.sent_to("ss-w3").pop()).await;
    host.finish("ss-w3", "Reviewed.");
    until_status(&coordinator, "reported").await;
    coordinator
}

#[tokio::test(flavor = "multi_thread")]
async fn new_workers_are_listed_under_the_leads_project_but_run_in_their_worktree() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    host.set_project(OWNER, LEAD, LEAD_PROJECT).await.unwrap();
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    coordinator.start(OWNER, LEAD).await.ok().unwrap();
    eventually("both builders", || {
        (host.sent_to("ss-w2").len() == 1).then_some(())
    })
    .await;

    let workers: Vec<_> = host
        .created()
        .into_iter()
        .map(|worker| {
            (
                Path::new(&worker.cwd).starts_with(&root),
                projects::is_managed_checkout(&worker.cwd),
                listed_under(&host, &worker.id),
            )
        })
        .collect();

    assert_eq!(
        workers,
        vec![(false, true, Some(LEAD_PROJECT.to_owned())); 2]
    );
    coordinator.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn workers_of_a_lead_without_a_saved_project_use_the_leads_folder() {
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

    assert_eq!(
        listed_under(&host, "ss-w1"),
        Some(root.to_str().unwrap().to_owned())
    );
    coordinator.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn old_workers_listed_under_a_deleted_worktree_move_to_the_leads_project() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    host.set_project(OWNER, LEAD, LEAD_PROJECT).await.unwrap();
    let coordinator = reported_team_run(&host, data.path()).await;
    let old: Vec<_> = host
        .created()
        .into_iter()
        .map(|worker| worker.cwd)
        .collect();
    assert!(old.iter().all(|cwd| !Path::new(cwd).exists()));
    for (worker, cwd) in ["ss-w1", "ss-w2", "ss-w3"].iter().zip(&old) {
        host.set_project(OWNER, worker, cwd).await.unwrap();
    }
    let normal = snapshot("ss-normal", "/projects/other", "claude", Vec::new());
    host.put(normal);

    let failures = projects::move_workers_to_lead_projects(host.as_ref(), data.path()).await;

    assert_eq!(
        (
            failures,
            ["ss-w1", "ss-w2", "ss-w3", "ss-normal", LEAD].map(|id| listed_under(&host, id))
        ),
        (
            0,
            [
                Some(LEAD_PROJECT.to_owned()),
                Some(LEAD_PROJECT.to_owned()),
                Some(LEAD_PROJECT.to_owned()),
                Some("/projects/other".to_owned()),
                Some(LEAD_PROJECT.to_owned()),
            ]
        )
    );
    assert_eq!(
        host.sessions.lock().unwrap()["ss-w1"].cwd,
        old[0],
        "the worker keeps its folder"
    );
    coordinator.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_in_a_worktree_that_no_run_names_is_left_alone() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    let coordinator = reported_team_run(&host, data.path()).await;
    let stray = "/data/workspace-git/aa/bb/checkouts/8f6f641a-d852-49ef-909b-7662db8924e9";
    host.put(snapshot("ss-stray", stray, "claude", Vec::new()));

    projects::move_workers_to_lead_projects(host.as_ref(), data.path()).await;

    assert_eq!(listed_under(&host, "ss-stray"), Some(stray.to_owned()));
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_lead_that_is_itself_in_a_worktree_gives_no_project() {
    let host = FakeHost::default();
    let inside = "/data/workspace-git/aa/bb/checkouts/8f6f641a-d852-49ef-909b-7662db8924e9";
    host.put(snapshot(LEAD, inside, "claude", Vec::new()));

    let project = projects::lead_project(&host, OWNER, LEAD, Some(inside)).await;
    let gone = projects::lead_project(&host, OWNER, "ss-gone", Some(inside)).await;
    let kept = projects::lead_project(&host, OWNER, "ss-gone", Some(LEAD_PROJECT)).await;

    assert_eq!(
        (project, gone, kept),
        (None, None, Some(LEAD_PROJECT.to_owned()))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_earlier_worker_that_only_the_leads_forks_list_moves_too() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    host.set_project(OWNER, LEAD, LEAD_PROJECT).await.unwrap();
    let coordinator = reported_team_run(&host, data.path()).await;
    let gone = "/data/workspace-git/aa/bb/checkouts/8f6f641a-d852-49ef-909b-7662db8924e9";
    host.put(snapshot("ss-earlier", gone, "claude", Vec::new()));
    crate::thread_lineage::record_orchestra_worker(
        data.path(),
        OWNER,
        "ss-earlier",
        LEAD,
        "orchestra:earlier:task:0",
        None,
    )
    .unwrap();

    projects::move_workers_to_lead_projects(host.as_ref(), data.path()).await;

    assert_eq!(
        listed_under(&host, "ss-earlier"),
        Some(LEAD_PROJECT.to_owned())
    );
    coordinator.shutdown().await;
}

#[path = "verification_tests.rs"]
mod verification;

#[test]
fn workers_run_at_the_leads_reasoning_level_when_their_model_accepts_it() {
    let mut team = team_json();
    team["members"][1] =
        json!({"role":"builder","agentId":"codex","model":"gpt-6-luna","label":"Luna"});
    team["members"].as_array_mut().unwrap().insert(
        2,
        json!({"role":"builder","agentId":"codex","model":"gpt-6-astra","reasoning":"high","label":"High"}),
    );
    let mut events = lead_events(json!([
        {"title":"Same model","agent":"builder-1"},
        {"title":"Other model","agent":"builder-2"},
        {"title":"Own level","agent":"builder-3"},
        {"title":"Other agent","agent":"reviewer"}
    ]));
    for index in [0, 3] {
        if let Event::UserMessageAccepted { content, .. } = &mut events[index] {
            *content = content.replace(&team_json().to_string(), &team.to_string());
        }
    }
    let levels = |provider: &str, model: &str, level: Option<&str>| {
        let mut lead = snapshot(LEAD, "/repo", provider, Vec::new());
        lead.model = Some(model.into());
        lead.reasoning = level.map(str::to_owned);
        let plan = started_plan(&events).unwrap();
        Run::new(OWNER, &lead, plan, Err("No repository".into()))
            .tasks
            .iter()
            .map(|task| task.member.reasoning.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        levels("codex", "gpt-6-astra", Some("low")),
        ["low", "", "high", ""]
    );
    assert_eq!(levels("codex", "gpt-6-astra", None), ["", "", "high", ""]);
    assert_eq!(
        levels("claude", "sonnet", Some("max")),
        ["", "", "high", "max"]
    );
    assert_eq!(
        levels("claude", "sonnet", Some("ultra")),
        ["", "", "high", ""]
    );
}

#[tokio::test]
async fn revising_a_result_keeps_the_task_and_rechecks_without_restarting_siblings() {
    let data = tempfile::tempdir().unwrap();
    let repo = repository();
    let root = repo.path().canonicalize().unwrap();
    let host = FakeHost::with_lead(&root, lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let run = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let id = run["id"].as_str().unwrap();
    let revise = |who: &str| Revision {
        worker_id: who.to_string(),
        message: "Make filters larger".into(),
    };
    assert!(coordinator
        .revise(OWNER, id, 0, revise("stale-worker"))
        .await
        .is_err());
    for worker in ["ss-w1", "ss-w2", "ss-w3"] {
        eventually(worker, || host.sent_to(worker).pop()).await;
        host.finish(worker, "Original result.");
    }
    until_status(&coordinator, "reported").await;
    host.finish(LEAD, "Reviewed.");
    assert!(coordinator
        .revise("other", id, 0, revise("ss-w1"))
        .await
        .is_err());
    assert!(coordinator
        .revise(OWNER, id, 0, revise("ss-w2"))
        .await
        .is_err());
    let next = coordinator
        .revise(OWNER, id, 0, revise("ss-w1"))
        .await
        .ok()
        .unwrap();
    assert_eq!(next["tasks"][1]["workerId"], "ss-w2");
    let prompt = eventually("revision", || host.sent_to("ss-w4").pop()).await;
    assert!(prompt.contains("Make filters larger"));
    std::fs::write(Path::new(&host.created()[3].cwd).join("large.txt"), "new").unwrap();
    host.finish("ss-w4", "Filters enlarged.");
    let check = eventually("review", || host.sent_to("ss-w5").pop()).await;
    assert!(check.contains("Make filters larger"));
    assert!(Path::new(&host.created()[4].cwd).join("large.txt").exists());
    host.finish("ss-w5", "Checked.");
    let result = until_status(&coordinator, "reported").await;
    assert_eq!(result["id"], id);
    assert!(host
        .sent_to(LEAD)
        .last()
        .unwrap()
        .contains("Make filters larger"));
    assert_eq!(result["tasks"][0]["attempt"], 2);
    assert_eq!(result["tasks"][0]["merge"], "merged");
    assert_eq!(
        result["tasks"][0]["previous"][0]["reply"],
        "Original result."
    );
    assert_eq!(host.created().len(), 5);
    assert!(coordinator
        .revise(OWNER, id, 0, revise("ss-w1"))
        .await
        .is_err());
    coordinator.shutdown().await;
}

#[tokio::test]
async fn a_working_task_accepts_one_followup_before_the_next_wave() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let host = FakeHost::with_lead(folder.path(), lead_events(default_tasks()));
    let coordinator = Coordinator::new(data.path().into(), host.clone());
    let run = coordinator.start(OWNER, LEAD).await.ok().unwrap();
    let id = run["id"].as_str().unwrap();
    eventually("worker", || host.sent_to("ss-w1").pop()).await;
    let update = || Revision {
        worker_id: "ss-w1".into(),
        message: "Use green filters".into(),
    };
    coordinator
        .revise(OWNER, id, 0, update())
        .await
        .ok()
        .unwrap();
    assert!(coordinator.revise(OWNER, id, 0, update()).await.is_err());
    host.finish("ss-w1", "Filters ready");
    let revised = eventually("new attempt", || host.sent_to("ss-w2").pop()).await;
    assert!(revised.contains("Use green filters"));
    assert_eq!(host.created()[1].title, host.created()[0].title);
    host.finish("ss-w2", "Filters updated");
    eventually("second builder", || host.sent_to("ss-w3").pop()).await;
    assert_eq!(host.created()[2].title, "Task 2 · Add editing");
    coordinator.shutdown().await;
}
