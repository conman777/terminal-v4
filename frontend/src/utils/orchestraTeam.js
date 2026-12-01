// Orchestra teams: the lead thread plans, and the server hands each task to its own worker thread on
// the model the user picked (rust/crates/api/src/orchestra.rs mirrors this protocol). The team rides in the lead's hidden instructions (a `Team:` line),
// so every device reads the same team from the conversation.
const TEAM_LINE = /\nTeam: (\{.*\})\n<\/orchestra-mode>$/;
const WORKER_TITLE = /^Task (\d{1,2}) · /;
const REPLY_LIMIT = 1200;
// Thread titles are limited to 80 bytes on the server.
const TITLE_BYTES = 80;

// Mirrors MAX_BUILDERS in rust/crates/api/src/orchestra/plan.rs: the server reads the same team.
export const MAX_TEAM_BUILDERS = 8;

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
