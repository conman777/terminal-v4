//! The messages a team run sends: worker prompts and the lead's results message.
//! They match frontend/src/utils/orchestraTeam.js so the lead's instructions keep working.

use super::plan::{Member, PlanTask, TEAM_RESULTS_PREFIX};
use crate::structured::PLAN_MARKER;

const REPLY_LIMIT: usize = 1200;
const TITLE_BYTES: usize = 80;

// One-shot checks only: a server or watcher keeps an agent's turn open until someone stops it.
const CHECK_LINES: [&str; 2] = [
    "Only run commands that finish on their own. Never start dev servers, watchers or anything else that keeps running: your turn cannot end while it runs.",
    "To check a web page in a real browser, write a short script outside the project, for example /tmp/check.mjs, and run it with \"$PLAYWRIGHT_NODE_BIN\" /tmp/check.mjs. Load Playwright with `const { chromium } = await import(process.env.TERMINAL_V4_BROWSER_RUNTIME_DIR + '/node_modules/playwright/index.mjs')`, launch it with chromium.launch({ channel: 'chromium' }), open the page with a file:// URL, use it like a person would, print page errors, save a screenshot under /tmp and look at it, then close the browser.",
];
const SHARED_FOLDER: &str = "Other agents share this project folder and may be editing other files right now. Change only what your task needs and never undo changes you did not make.";
const OWN_WORKTREE: &str = "You work in your own copy of the project: a Git worktree on its own branch. Other agents work in their own copies at the same time. When your part of the plan finishes, V4 commits your changes and merges your branch into the lead's branch, so change only what your task needs, do not switch branches and do not commit yourself.";

const LOOK_ONLY: &str = "This run is look only. Do not change, create or delete any file and do not commit. Other agents are reading the project folder at the same time.";
const LOOK_ONLY_REPLY: &str = "This is not a planning request: do not write an implementation plan. Read what you need, then reply with your findings.";
const LOOK_ONLY_CLOSE: &str = "Do the task fully, then end with a short report: what you found, with file paths and line numbers where they help, and anything you could not check.";
const LOOK_ONLY_RESULT: &str = "This was a look-only run: the agents only read the project and nobody changed any files. There is nothing to merge or check in changed files, so summarise what they found and do not change anything unless the user asks.";

/// Where a worker runs, which decides what its prompt tells it about the folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Workspace {
    /// Its own Git worktree; V4 merges the branch afterwards.
    Worktree,
    /// An isolated copy of the merged work. Its changes are never merged.
    Verification,
    /// The lead's folder, shared with writers.
    Shared,
    /// The lead's folder, read only. The prompt starts with the plan marker so the provider runs
    /// the turn in its own read-only plan mode.
    LookOnly,
}

pub(crate) fn worker_title(index: usize, title: &str) -> String {
    let full = format!("Task {} · {title}", index + 1);
    if full.len() <= TITLE_BYTES {
        return full;
    }
    let mut cut: Vec<char> = full.chars().collect();
    loop {
        let candidate = format!("{}…", cut.iter().collect::<String>().trim_end());
        if candidate.len() <= TITLE_BYTES {
            return candidate;
        }
        cut.pop();
    }
}

/// A worktree name for the task: letters, digits, spaces and hyphens only.
pub(crate) fn worktree_name(index: usize, title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                ' '
            }
        })
        .collect();
    let words = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let name = format!("Task {} {words}", index + 1);
    name.chars()
        .take(80)
        .collect::<String>()
        .trim_end()
        .to_owned()
}

pub(crate) fn worker_prompt(
    request: &str,
    tasks: &[PlanTask],
    index: usize,
    workspace: Workspace,
) -> String {
    let plan = tasks
        .iter()
        .enumerate()
        .map(|(position, task)| {
            format!(
                "{}. {}{}",
                position + 1,
                task.title,
                if position == index {
                    " ← your task"
                } else {
                    ""
                }
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let task = &tasks[index];
    let brief = if task.brief.is_empty() {
        String::new()
    } else {
        format!("\n{}", task.brief)
    };
    let mut parts = vec![
        "You are one agent in a team working on a request. A lead agent made the plan below and gave you one task.".to_owned(),
        format!("Request: {request}"),
        format!("Plan:\n{plan}"),
        format!("Your task: {}. {}{brief}", index + 1, task.title),
    ];
    match workspace {
        Workspace::Worktree => parts.push(OWN_WORKTREE.to_owned()),
        Workspace::Shared => parts.push(SHARED_FOLDER.to_owned()),
        Workspace::Verification => {
            parts.push("You are checking the merged project in an isolated worktree. Do not edit files, switch branches or commit. Your changes will never be merged.".into());
            parts.extend(CHECK_LINES.iter().map(|line| (*line).to_owned()));
            return parts.join("\n\n");
        }
        Workspace::LookOnly => {
            parts.extend(
                [LOOK_ONLY, LOOK_ONLY_REPLY, CHECK_LINES[0], LOOK_ONLY_CLOSE].map(str::to_owned),
            );
            return format!("{PLAN_MARKER}{}", parts.join("\n\n"));
        }
    }
    parts.extend(CHECK_LINES.iter().map(|line| (*line).to_owned()));
    parts.push("Do the task fully, check your own work, then end with a short summary: what you changed, how you checked it, and anything you could not do.".into());
    parts.join("\n\n")
}

pub(crate) struct TaskResult<'a> {
    pub title: &'a str,
    pub member: &'a Member,
    pub reply: String,
}

pub(crate) fn results_text(
    results: &[TaskResult<'_>],
    attention: &[String],
    look_only: bool,
) -> String {
    let mut parts = vec![TEAM_RESULTS_PREFIX.to_owned()];
    for (index, result) in results.iter().enumerate() {
        let reply: String = result.reply.trim().chars().take(100_000).collect();
        let reply = if reply.is_empty() {
            "No reply.".to_owned()
        } else {
            reply
        };
        let short = if reply.chars().count() > REPLY_LIMIT {
            format!(
                "{}…",
                reply.chars().take(REPLY_LIMIT - 1).collect::<String>()
            )
        } else {
            reply
        };
        parts.push(format!(
            "Task {} · {} ({})\n{short}",
            index + 1,
            result.title,
            result.member.label
        ));
    }
    if look_only {
        parts.push(LOOK_ONLY_RESULT.to_owned());
    } else if !attention.is_empty() {
        let items: Vec<_> = attention.iter().map(|item| format!("- {item}")).collect();
        parts.push(format!(
            "Needs attention (V4 stopped instead of forcing these):\n{}",
            items.join("\n")
        ));
    }
    parts.join("\n\n")
}
