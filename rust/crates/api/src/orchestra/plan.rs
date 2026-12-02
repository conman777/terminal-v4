//! Reads an Orchestra team plan from the lead thread's stored history, the same way the
//! canvas does (frontend/src/utils/orchestraTeam.js, orchestraGraph.js, orchestraCards.js).

use crate::structured::PLAN_MARKER;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use terminal_v4_core::StructuredSessionEvent;

pub(crate) const TEAM_START_TEXT: &str = "Start the plan. V4 is giving each task to its agent.";
pub(crate) const TEAM_RESULTS_PREFIX: &str =
    "The team has finished the plan. Here is what each agent reported:";
const BLOCK_OPEN: &str = "<orchestra-mode>\n";
const BLOCK_CLOSE: &str = "\n</orchestra-mode>";
const TEAM_LINE: &str = "\nTeam: ";
const EDITS_OPEN: &str = "<orchestra-plan-edits>";
const EDITS_CLOSE: &str = "</orchestra-plan-edits>";
const CARD_FENCE: &str = "```orchestra";
const MAX_TASKS: usize = 12;
/// Mirrors MAX_TEAM_BUILDERS in frontend/src/utils/orchestraTeam.js.
const MAX_BUILDERS: usize = 8;
const MAIN_CARDS: [&str; 3] = ["questions", "plan", "done"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Member {
    pub role: String,
    pub agent_id: String,
    pub model: String,
    #[serde(default)]
    pub reasoning: String,
    pub label: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Team {
    pub members: Vec<Member>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlanTask {
    pub title: String,
    #[serde(default)]
    pub brief: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub parallel: bool,
}

/// A started team plan as the lead's history records it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TeamPlan {
    pub team: Team,
    pub tasks: Vec<PlanTask>,
    pub request: String,
    /// The `<orchestra-mode>` block the start message carried; the results message repeats it.
    pub instructions: String,
    /// The start message's position in the lead's history: one run per start.
    pub start_seq: i64,
    /// The lead already got the team's results for this start (an earlier team runner sent them).
    pub reported: bool,
    /// The start message asked for a look-only run: agents read, nobody changes anything.
    pub look_only: bool,
}

/// What the `<orchestra-plan-edits>` block of a start message carries.
#[derive(Default)]
struct PlanEdits {
    tasks: Option<Vec<PlanTask>>,
    look_only: bool,
}

fn clip(value: &Value, max: usize) -> String {
    value
        .as_str()
        .map(|text| text.trim().chars().take(max).collect())
        .unwrap_or_default()
}

pub(crate) fn normalize_team(value: &Value) -> Option<Team> {
    let members: Vec<_> = value["members"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|member| Member {
            role: if member["role"] == "reviewer" {
                "reviewer".into()
            } else {
                "builder".into()
            },
            agent_id: clip(&member["agentId"], 40),
            model: clip(&member["model"], 80),
            reasoning: clip(&member["reasoning"], 20),
            label: clip(&member["label"], 80),
            name: String::new(),
        })
        .filter(|member| !member.agent_id.is_empty() && !member.model.is_empty())
        .collect();
    let mut team: Vec<Member> = members
        .iter()
        .filter(|member| member.role == "builder")
        .take(MAX_BUILDERS)
        .enumerate()
        .map(|(index, member)| Member {
            name: format!("builder-{}", index + 1),
            label: if member.label.is_empty() {
                member.model.clone()
            } else {
                member.label.clone()
            },
            ..member.clone()
        })
        .collect();
    if team.is_empty() {
        return None;
    }
    if let Some(reviewer) = members.iter().find(|member| member.role == "reviewer") {
        team.push(Member {
            name: "reviewer".into(),
            label: if reviewer.label.is_empty() {
                reviewer.model.clone()
            } else {
                reviewer.label.clone()
            },
            ..reviewer.clone()
        });
    }
    Some(Team { members: team })
}

pub(crate) fn member_for<'a>(team: &'a Team, task: &PlanTask, index: usize) -> &'a Member {
    if let Some(named) = team.members.iter().find(|member| member.name == task.agent) {
        return named;
    }
    let builders: Vec<_> = team
        .members
        .iter()
        .filter(|member| member.role == "builder")
        .collect();
    builders[index % builders.len()]
}

/// Neighbouring parallel tasks run together; every other task waits for the ones before it.
pub(crate) fn team_waves(parallel: &[bool]) -> Vec<Vec<usize>> {
    let mut waves: Vec<Vec<usize>> = Vec::new();
    for (index, &task) in parallel.iter().enumerate() {
        match waves.last_mut() {
            Some(last) if task && parallel[last[0]] => last.push(index),
            _ => waves.push(vec![index]),
        }
    }
    waves
}

/// Claude's Auto-edit refuses commands without asking, so team agents on Claude ask instead.
pub(crate) fn team_access_mode(provider: &str, mode: Option<&str>) -> String {
    let current = mode.unwrap_or("auto-edit");
    if provider == "claude" && current == "auto-edit" {
        "supervised".into()
    } else {
        current.into()
    }
}

/// The hidden instructions block at the end of a message, when it has one.
fn instructions_block(text: &str) -> Option<usize> {
    if !text.ends_with(BLOCK_CLOSE) {
        return None;
    }
    let open = text.find(BLOCK_OPEN)?;
    (open + BLOCK_OPEN.len() <= text.len() - BLOCK_CLOSE.len())
        .then(|| text[..open].trim_end_matches('\n').len())
}

fn strip_instructions(text: &str) -> &str {
    instructions_block(text).map_or(text, |start| &text[..start])
}

fn split_plan_edits(text: &str) -> (&str, PlanEdits) {
    let trimmed = text.trim_end();
    if !trimmed.ends_with(EDITS_CLOSE) {
        return (text, PlanEdits::default());
    }
    let Some(open) = trimmed.rfind(EDITS_OPEN) else {
        return (text, PlanEdits::default());
    };
    let inner = &trimmed[open + EDITS_OPEN.len()..trimmed.len() - EDITS_CLOSE.len()];
    let shown = text[..open].trim_end();
    let Some(json_start) = inner.find('{') else {
        return (shown, PlanEdits::default());
    };
    let edits = serde_json::from_str::<Value>(inner[json_start..].trim())
        .ok()
        .map(|value| PlanEdits {
            tasks: Some(clean_tasks(&value["tasks"])).filter(|tasks| !tasks.is_empty()),
            look_only: value["lookOnly"] == true,
        })
        .unwrap_or_default();
    (shown, edits)
}

fn clean_tasks(value: &Value) -> Vec<PlanTask> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let title: String = clip(&item["title"], 200);
            (!title.is_empty()).then(|| PlanTask {
                title,
                brief: clip(&item["brief"], 2000),
                agent: clip(&item["agent"], 40),
                parallel: item["parallel"] == true,
            })
        })
        .take(MAX_TASKS)
        .collect()
}

/// What the user sees of a message: no hidden blocks, plan marker or step reference.
fn visible_text(content: &str) -> String {
    let (text, _) = split_plan_edits(strip_instructions(content));
    let text = text.strip_prefix(PLAN_MARKER).unwrap_or(text);
    if let Some(rest) = text.strip_prefix("[Re: ") {
        if let Some(end) = rest.find("] ") {
            if end <= 120 && !rest[..end].contains(['\n', ']']) {
                return rest[end + 2..].to_owned();
            }
        }
    }
    text.to_owned()
}

fn team_line(content: &str) -> Option<Team> {
    let body = content.strip_suffix(BLOCK_CLOSE)?;
    let line = body.rfind(TEAM_LINE)?;
    let json = &body[line + TEAM_LINE.len()..];
    if !json.starts_with('{') || json.contains('\n') {
        return None;
    }
    normalize_team(&serde_json::from_str(json).ok()?)
}

/// Every valid fenced card in an assistant reply, in order.
pub(crate) fn cards(text: &str) -> Vec<Value> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(open) = rest.find(CARD_FENCE) {
        let after = rest[open + CARD_FENCE.len()..].trim_start_matches([' ', '\t']);
        let Some(body) = after.strip_prefix('\n') else {
            rest = &rest[open + CARD_FENCE.len()..];
            continue;
        };
        let Some(close) = body.find("```") else {
            break;
        };
        if let Ok(card) = serde_json::from_str::<Value>(body[..close].trim_end_matches('\n')) {
            found.push(card);
        }
        rest = &body[close + 3..];
    }
    found
}

enum Message<'a> {
    User(&'a str),
    Assistant(&'a str),
}

fn message(event: &StructuredSessionEvent) -> Option<(i64, Message<'_>)> {
    match event {
        StructuredSessionEvent::UserMessageAccepted { seq, content, .. } => {
            Some((*seq, Message::User(content)))
        }
        StructuredSessionEvent::MessageCompleted {
            seq, role, content, ..
        } if role == "user" => Some((*seq, Message::User(content))),
        StructuredSessionEvent::MessageCompleted {
            seq, role, content, ..
        } if role == "assistant" => Some((*seq, Message::Assistant(content))),
        _ => None,
    }
}

pub(crate) fn is_delivery(content: &str) -> bool {
    content
        .strip_prefix("Delegated task ")
        .and_then(|rest| rest.split_once(' '))
        .is_some_and(|(id, rest)| {
            !id.is_empty()
                && rest.starts_with('(')
                && rest
                    .split('\n')
                    .next()
                    .is_some_and(|line| line.ends_with("):"))
        })
}

/// The latest started team plan in the lead's history, or why there is none.
pub(crate) fn started_plan(events: &[StructuredSessionEvent]) -> Result<TeamPlan, &'static str> {
    let messages: Vec<_> = events
        .iter()
        .filter_map(message)
        .filter(|(_, message)| !matches!(message, Message::User(text) if is_delivery(text)))
        .collect();
    let start = messages
        .iter()
        .rposition(|(_, message)| {
            matches!(message, Message::User(text) if visible_text(text) == TEAM_START_TEXT)
        })
        .ok_or("This thread has no started team plan")?;
    let Message::User(start_text) = messages[start].1 else {
        unreachable!()
    };
    let block = instructions_block(start_text).ok_or("The team plan has no team instructions")?;
    let team = messages[..=start]
        .iter()
        .rev()
        .find_map(|(_, message)| match message {
            Message::User(text) => team_line(text),
            Message::Assistant(_) => None,
        })
        .ok_or("This thread has no team")?;
    let mut plan = None;
    for (_, message) in messages[..start].iter().rev() {
        let Message::Assistant(text) = message else {
            continue;
        };
        let Some(card) = cards(text)
            .into_iter()
            .rfind(|card| MAIN_CARDS.iter().any(|kind| card["type"] == *kind))
        else {
            continue;
        };
        if card["type"] == "plan" {
            plan = Some(clean_tasks(&card["tasks"]));
        }
        break;
    }
    let (_, edits) = split_plan_edits(strip_instructions(start_text));
    let tasks = edits
        .tasks
        .or(plan)
        .filter(|tasks| !tasks.is_empty())
        .ok_or("The team plan has no tasks")?;
    let request = messages
        .iter()
        .find_map(|(_, message)| match message {
            Message::User(text) => Some(visible_text(text)),
            Message::Assistant(_) => None,
        })
        .unwrap_or_default();
    Ok(TeamPlan {
        team,
        tasks,
        request,
        instructions: start_text[block..].to_owned(),
        start_seq: messages[start].0,
        look_only: edits.look_only,
        reported: messages[start + 1..].iter().any(|(_, message)| {
            matches!(message, Message::User(text) if visible_text(text).starts_with(TEAM_RESULTS_PREFIX))
        }),
    })
}
