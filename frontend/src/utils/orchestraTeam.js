// Orchestra teams: the lead thread plans, and the server hands each task to its own worker thread on
// the model the user picked (rust/crates/api/src/orchestra.rs mirrors this protocol). The team rides in the lead's hidden instructions (a `Team:` line),
// so every device reads the same team from the conversation.
import { EIGHT_BUILDERS_API_LEVEL, serverSupports } from './serverCapabilities';

const TEAM_LINE = /\nTeam: (\{.*\})\n<\/orchestra-mode>$/;
const WORKER_TITLE = /^Task (\d{1,2}) · /;
const REPLY_LIMIT = 1200;
// Thread titles are limited to 80 bytes on the server.
const TITLE_BYTES = 80;

// Mirrors MAX_BUILDERS in rust/crates/api/src/orchestra/plan.rs: the server reads the same team.
export const MAX_TEAM_BUILDERS = 8;

// The most builders the canvas adds to a thread's team on a server that reads only 4 (older than
// EIGHT_BUILDERS_API_LEVEL): it would hand the tasks of builders 5 to 8 to the first four, which is
// not the model the canvas shows. A server that reports the newer API level reads all
// MAX_TEAM_BUILDERS, which inThreadBuilderLimit gives back.
export const IN_THREAD_BUILDER_LIMIT = 4;

export const inThreadBuilderLimit = (supportsEight = serverSupports(EIGHT_BUILDERS_API_LEVEL)) => (supportsEight ? MAX_TEAM_BUILDERS : IN_THREAD_BUILDER_LIMIT);

export const TEST_PLAN_PREFIX = 'UI test journeys ';
export const TEAM_START_TEXT = 'Start the plan. V4 is giving each task to its agent.';
export const TEAM_RESULTS_PREFIX = 'The team has finished the plan. Here is what each agent reported:';

// One-shot checks only: a server or watcher keeps an agent's turn open until someone stops it.
// V4 gives agents its bundled Node, Playwright and Chromium through these environment variables.
const CHECK_LINES = [
  'Only run commands that finish on their own. Never start dev servers, watchers or anything else that keeps running: your turn cannot end while it runs.',
  'To check a web page in a real browser, write a short script outside the project, for example /tmp/check.mjs, and run it with "$PLAYWRIGHT_NODE_BIN" /tmp/check.mjs.'
    + ' Load Playwright with `const { chromium } = await import(process.env.TERMINAL_V4_BROWSER_RUNTIME_DIR + \'/node_modules/playwright/index.mjs\')`,'
    + " launch it with chromium.launch({ channel: 'chromium' }), open the page with a file:// URL, use it like a person would, print page errors,"
    + ' save a screenshot under /tmp and look at it, then close the browser.',
];

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

export function normalizeTeam(team) {
  const members = (Array.isArray(team?.members) ? team.members : [])
    .map(member => ({ role: member?.role === 'reviewer' ? 'reviewer' : 'builder', agentId: text(member?.agentId, 40),
      model: text(member?.model, 80), reasoning: text(member?.reasoning, 20), label: text(member?.label, 80) }))
    .filter(member => member.agentId && member.model);
  const builders = members.filter(member => member.role === 'builder').slice(0, MAX_TEAM_BUILDERS)
    .map((member, index) => ({ ...member, name: `builder-${index + 1}`, label: member.label || member.model }));
  const reviewer = members.find(member => member.role === 'reviewer');
  if (!builders.length) return null;
  return { members: [...builders, ...(reviewer ? [{ ...reviewer, name: 'reviewer', label: reviewer.label || reviewer.model }] : [])] };
}

// How a team member is named wherever people pick or read one: the agent, then its model.
export const teamMemberLabel = (agent, model) => `${agent.label || agent.id} · ${model.label || model.id}`;

// The friendly name of a model id, looked up in the agent catalog. Prefers the lead's own agent when
// the same id is offered by two, and falls back to the raw id.
export function modelLabelFor(agents, model, agentId = '') {
  const id = String(model || '').trim();
  if (!id) return '';
  const candidates = (Array.isArray(agents) ? agents : []).filter(agent => (agent.models || []).some(item => item.id === id));
  const agent = candidates.find(item => item.id === agentId) || candidates[0];
  return agent ? teamMemberLabel(agent, agent.models.find(item => item.id === id)) : id;
}

export function teamInstructionLines(team) {
  const members = team.members.map(member => `- ${member.name}: ${member.label} (${member.role === 'reviewer' ? 'reviews' : 'builds'})`);
  const reviewer = team.members.some(member => member.role === 'reviewer');
  return [
    'Orchestra mode is on for this thread. You lead a team of agents. The user sees your cards as buttons, so write each card exactly in this format. Questions, plan and done cards go at the very end of your message, then end your turn.',
    '- Only if the request is unclear, ask up to three short questions, each with two to four options, and wait for the answers. If the request is clear, skip the questions and go straight to the plan.',
    '```orchestra',
    '{"type":"questions","questions":[{"question":"Which part should I review?","options":["Option A","Option B"]}]}',
    '```',
    'Your team (V4 starts each member as its own agent):',
    ...members,
    `- Propose a short plan and give each task to one team member with "agent". Keep each title to a few words and put what the member needs to know in "brief". Read the code first so each brief is precise. Mark tasks that can run at the same time with "parallel": true, but only when they change different files: in a Git project each member works in its own worktree and V4 merges their branches back in plan order, so overlapping edits conflict; in other folders the tasks run one at a time.${reviewer ? ' End with a task for the reviewer that checks everything works together.' : ''} Wait for the user to agree, and do not change files yourself.`,
    '```orchestra',
    `{"type":"plan","tasks":[{"title":"Add filter buttons","brief":"Add All, Active and Done buttons in index.html and filter in render() in app.js.","agent":"builder-1","parallel":true},{"title":"Write the README","brief":"Describe every feature in README.md.","agent":"${team.members[1]?.role === 'builder' ? 'builder-2' : 'builder-1'}","parallel":true}${reviewer ? ',{"title":"Check it all works","brief":"Try every feature together and report problems.","agent":"reviewer"}' : ''}]}`,
    '```',
    '- When the user starts the plan, reply with one short sentence and end your turn. V4 gives each task to its agent and sends you their results when they finish.',
    '- If you need the user to do something before the team can continue, say so in a needs card.',
    '```orchestra',
    '{"type":"needs","note":"Turn on Settings → Agent browser so the reviewer can check the live app"}',
    '```',
    '- When V4 sends you the team\'s results, check them (read the changed files and run checks), fix small problems yourself, and end with a done card: what changed, how to try it, and up to three next steps.',
    ...CHECK_LINES.map(line => `- ${line}`),
    '```orchestra',
    '{"type":"done","summary":"Added filters and editing.","tryIt":"Open index.html and switch filters.","next":["Review the diff","Commit the changes"]}',
    '```',
    'Keep any text before a card to one or two sentences. Use valid JSON in cards. A message starting with [Re: …] refers to that step of the plan.',
    `Team: ${JSON.stringify(team)}`,
  ];
}

export function readTeam(messages) {
  for (const message of [...(Array.isArray(messages) ? messages : [])].reverse()) {
    if (message?.role !== 'user' || typeof message.content !== 'string') continue;
    const match = TEAM_LINE.exec(message.content);
    if (!match) continue;
    try { return normalizeTeam(JSON.parse(match[1])); } catch { return null; }
  }
  return null;
}

export function memberFor(team, task, index) {
  const named = team.members.find(member => member.name === task?.agent);
  if (named) return named;
  const builders = team.members.filter(member => member.role === 'builder');
  return builders[index % builders.length];
}

const memberId = member => `${member.agentId}\n${member.model}`;
const teamSignature = team => (team?.members || []).map(member => `${member.role}\n${memberId(member)}`).join('\n\n');

// Two teams are the same when they hold the same agents and models in the same roles and order.
export const sameTeam = (a, b) => teamSignature(a) === teamSignature(b);

// After the team changed, where each task's member went. Builders keep their task by model (in order),
// the reviewer slot follows the reviewer, and a removed member's tasks go to the builder that took its
// place, or to the lead (agent '') once no builder remains. Tasks with no member stay as they are.
export function reassignAgents(names, oldTeam, newTeam) {
  const agents = [...names];
  if (!oldTeam) return { agents, moved: [], toLead: false };
  const oldBuilders = oldTeam.members.filter(member => member.role === 'builder');
  const newBuilders = newTeam ? newTeam.members.filter(member => member.role === 'builder') : [];
  const newReviewer = newTeam?.members.find(member => member.role === 'reviewer');
  const target = new Map();
  let cursor = 0;
  oldBuilders.forEach((member, ordinal) => {
    const found = newBuilders.findIndex((candidate, position) => position >= cursor && memberId(candidate) === memberId(member));
    if (found >= 0) { target.set(member.name, newBuilders[found].name); cursor = found + 1; }
    else target.set(member.name, newBuilders[Math.min(ordinal, newBuilders.length - 1)]?.name ?? '');
  });
  const oldReviewer = oldTeam.members.find(member => member.role === 'reviewer');
  if (oldReviewer) target.set(oldReviewer.name, newReviewer?.name ?? newBuilders[0]?.name ?? '');
  const moved = [];
  names.forEach((name, index) => {
    if (!target.has(name)) return;
    agents[index] = target.get(name);
    const kept = oldTeam.members.find(member => member.name === name);
    const now = newTeam?.members.find(member => member.name === agents[index]);
    const sameSlot = kept.role === 'reviewer' && now?.role === 'reviewer';
    if (!sameSlot && (!now || memberId(now) !== memberId(kept))) moved.push({ index, to: agents[index] });
  });
  return { agents, moved, toLead: Boolean(oldTeam) && !newTeam && moved.length > 0 };
}

// Tasks that name no member are handed out by position, which shifts when the team grows, so they
// are pinned to the member they resolve to now. Without a team nothing is pinned.
export function pinAgents(names, team) {
  if (!team) return [...names];
  return names.map((name, index) => (team.members.some(member => member.name === name) ? name : memberFor(team, { agent: name }, index).name));
}

// Gives a task to a model that may not be on the team yet: an identical member is reused (builder
// first, then reviewer), anything else joins as the last builder. `limit` is true when the team is full.
export function addBuilderFor(members, option, limit = MAX_TEAM_BUILDERS) {
  const list = Array.isArray(members) ? members : [];
  const named = normalizeTeam({ members: list })?.members || [];
  const same = member => member.agentId === option.agentId && member.model === option.model;
  const existing = named.find(member => member.role === 'builder' && same(member)) || named.find(same);
  if (existing) return { members: list, name: existing.name, limit: false };
  const builders = list.filter(member => member.role !== 'reviewer');
  if (builders.length >= limit) return { members: list, name: '', limit: true };
  const reviewer = list.filter(member => member.role === 'reviewer').slice(0, 1);
  const added = { role: 'builder', agentId: option.agentId, model: option.model, label: option.label };
  return { members: [...builders, added, ...reviewer], name: `builder-${builders.length + 1}`, limit: false };
}

export function workerTitle(index, title) {
  const full = `Task ${index + 1} · ${title}`;
  const encoder = new TextEncoder();
  if (encoder.encode(full).length <= TITLE_BYTES) return full;
  let cut = [...full];
  while (encoder.encode(`${cut.join('').trimEnd()}…`).length > TITLE_BYTES) cut = cut.slice(0, -1);
  return `${cut.join('').trimEnd()}…`;
}

export function workerTaskNumber(title) {
  const match = typeof title === 'string' ? WORKER_TITLE.exec(title) : null;
  return match ? Number(match[1]) : null;
}

export function teamResultsText(results) {
  const parts = results.map((result, index) => {
    const reply = text(result.reply, 100000) || 'No reply.';
    const short = reply.length > REPLY_LIMIT ? `${reply.slice(0, REPLY_LIMIT - 1)}…` : reply;
    return `Task ${index + 1} · ${result.title} (${result.member.label})\n${short}`;
  });
  return [TEAM_RESULTS_PREFIX, ...parts].join('\n\n');
}

export function isTeamResultsText(value) {
  return typeof value === 'string' && value.startsWith(TEAM_RESULTS_PREFIX);
}
