import { isOrchestraMessage, parseStepReference, stripOrchestraInstructions } from './orchestraMode';
import { parseOrchestraCards } from './orchestraCards';
import { TEAM_START_TEXT, isTeamResultsText } from './orchestraTeam';

// Turns a structured agent thread into the steps the Orchestra canvas draws: the conversation
// spine, grouped ordinary work, delegated tasks as branches, and pending approvals.
// Claude Code's sub-agent tool is named Task (older) or Agent (newer).
const DELEGATION_SOURCES = { delegate_task: 'single', delegate_tasks: 'parallel', delegate_task_background: 'background', Task: 'subagent', Agent: 'subagent', task: 'subagent' };
const DELIVERY_PATTERN = /^Delegated task (\S+) \([^\n]*\):\n?([\s\S]*)$/;
const FAILED_TASK_STATUSES = new Set(['failed', 'cancelled', 'interrupted']);

const WORK_KINDS = [
  { test: name => ['read_file', 'read_session', 'read_skill_file', 'read_context_archive', 'read', 'notebookread'].includes(name), one: 'file', many: 'files', verb: 'Read' },
  { test: name => ['write_file', 'apply_patch', 'replace_text', 'edit_files', 'write', 'edit', 'multiedit', 'notebookedit'].includes(name), one: 'file', many: 'files', verb: 'Edited' },
  { test: name => ['search_text', 'list_files', 'discover_skills', 'list_skill_files', 'recall_sessions', 'inspect_knowledge', 'grep', 'glob', 'ls'].includes(name), one: 'time', many: 'times', verb: 'Searched' },
  { test: name => ['run_command', 'exec_command', 'bash', 'bashoutput'].includes(name) || name.startsWith('background_'), one: 'command', many: 'commands', verb: 'Ran' },
  { test: name => name.startsWith('browser_') || name.startsWith('mcp__terminal_v4_browser__'), one: 'time', many: 'times', verb: 'Used the browser' },
  { test: name => ['webfetch', 'websearch', 'web_search', 'web_extract'].includes(name), one: 'time', many: 'times', verb: 'Searched the web' },
];

export function summarizeWork(names) {
  const counts = WORK_KINDS.map(() => 0);
  let other = 0;
  for (const name of names) {
    const index = WORK_KINDS.findIndex(kind => kind.test(String(name || '').toLowerCase()));
    if (index >= 0) counts[index] += 1;
    else other += 1;
  }
  const parts = WORK_KINDS.flatMap((kind, index) => counts[index]
    ? [`${kind.verb} ${counts[index]} ${counts[index] === 1 ? kind.one : kind.many}`] : []);
  if (other) parts.push(`${other} other ${other === 1 ? 'step' : 'steps'}`);
  if (!parts.length) return 'Worked';
  return parts.map((part, index) => (index === 0 ? part : part.charAt(0).toLowerCase() + part.slice(1))).join(' · ');
}

export function taskTitle(prompt) {
  const line = String(prompt || '').replace(/[*`_#>]/g, '').trim().split('\n')[0].trim();
  if (!line) return 'Task';
  const sentence = /^(.+?)[.!?](\s|$)/.exec(line);
  const title = sentence ? sentence[1] : line;
  return title.length > 72 ? `${title.slice(0, 71)}…` : title;
}

function resultText(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result.toolResult === 'string') return result.toolResult;
  return '';
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function promptsFor(toolName, input, fallback) {
  if (toolName === 'delegate_tasks') {
    const prompts = Array.isArray(input?.prompts) ? input.prompts.filter(prompt => typeof prompt === 'string') : [];
    if (prompts.length) return prompts;
  } else if (typeof input?.prompt === 'string') {
    return [DELEGATION_SOURCES[toolName] === 'subagent' && typeof input.description === 'string' && input.description.trim()
      ? `${input.description.trim()}.\n\n${input.prompt}` : input.prompt];
  } else if (typeof input?.description === 'string') {
    return [input.description];
  }
  return [fallback || 'Delegated task'];
}

function makeTask(branchKey, index, prompt, fields) {
  return { key: `${branchKey}:${index}`, index, prompt, title: taskTitle(prompt), status: 'running', result: null, error: null, taskId: null, ...fields };
}

function finishedTasks(branchKey, message, deliveries, workspaceTasks) {
  const prompts = promptsFor(message.toolName, message.toolInput);
  const text = resultText(message.result);
  if (message.isError) return prompts.map((prompt, index) => makeTask(branchKey, index, prompt, { status: 'failed', error: text || 'Failed' }));
  const parsed = parseJson(text);
  if (message.toolName === 'delegate_tasks' && Array.isArray(parsed?.results)) {
    return prompts.map((prompt, index) => {
      const item = parsed.results[index];
      return item?.status === 'failed'
        ? makeTask(branchKey, index, prompt, { status: 'failed', error: item.error || 'Failed' })
        : makeTask(branchKey, index, prompt, { status: 'done', result: typeof item?.result === 'string' ? item.result : null });
    });
  }
  if (message.toolName === 'delegate_task_background' && parsed?.status === 'running') {
    const taskId = typeof parsed.taskId === 'string' ? parsed.taskId : null;
    const delivered = taskId ? deliveries.get(taskId) : undefined;
    const record = workspaceTasks.find(task => (taskId && task.id === taskId) || (parsed.childSessionId && task.childSessionId === parsed.childSessionId));
    let fields = { status: 'running', taskId };
    if (delivered !== undefined) fields = { status: 'done', result: delivered, taskId };
    else if (record?.status === 'completed') fields = { status: 'done', result: record.result ?? record.output ?? null, taskId };
    else if (FAILED_TASK_STATUSES.has(record?.status)) fields = { status: 'failed', error: record.error || `Task ${record.status}`, taskId };
    return [makeTask(branchKey, 0, prompts[0], fields)];
  }
  const single = parsed?.status === 'completed' && typeof parsed.result === 'string' ? parsed.result : text || null;
  return prompts.map((prompt, index) => makeTask(branchKey, index, prompt, { status: 'done', result: single }));
}

function branchStep(key, toolName, tasks, approval = null) {
  return { kind: 'branch', key, source: DELEGATION_SOURCES[toolName], needsApproval: Boolean(approval), approval, tasks };
}

export function buildOrchestraGraph({ messages = [], toolCalls = [], pendingApproval = null, tasks = [] } = {}) {
  const deliveries = new Map();
  for (const message of messages) {
    const match = message?.role === 'user' && typeof message.content === 'string' ? DELIVERY_PATTERN.exec(message.content) : null;
    if (match) deliveries.set(match[1], match[2]);
  }

  const steps = [];
  const addWork = (name, key, running) => {
    const last = steps[steps.length - 1];
    if (last?.kind === 'work') {
      last.names.push(name);
      last.running = last.running || running;
      last.summary = summarizeWork(last.names);
      return;
    }
    steps.push({ kind: 'work', key: `work:${key}`, names: [name], running, summary: summarizeWork([name]) });
  };

  // Claude Code starts parallel sub-agents as separate Task calls in one turn; draw them as one fork.
  const pushBranch = (branch) => {
    const last = steps[steps.length - 1];
    if (branch.source === 'subagent' && last?.kind === 'branch' && last.source === 'subagent' && !last.needsApproval && !branch.needsApproval) {
      last.tasks.push(...branch.tasks.map((task, offset) => ({ ...task, index: last.tasks.length + offset })));
      return;
    }
    steps.push(branch);
  };

  messages.forEach((message, index) => {
    const key = message?.messageId || message?.toolCallId || (Number.isSafeInteger(message?.seq) ? `seq:${message.seq}` : `m${index}`);
    if (message?.role === 'user') {
      if (typeof message.content === 'string' && DELIVERY_PATTERN.test(message.content)) return;
      const stripped = stripOrchestraInstructions(message.content);
      const { text: unedited, tasks: planEdits } = parsePlanEdits(stripped);
      const { ref, body } = parseStepReference(unedited);
      steps.push({ kind: 'user', key, text: body, stepRef: ref, orchestra: isOrchestraMessage(message.content), ...(planEdits ? { planEdits } : {}) });
    } else if (message?.role === 'assistant') {
      if (typeof message.content === 'string' && !message.content.trim() && !message.streaming) return;
      const { text, cards, card, pending } = parseOrchestraCards(message.content || '');
      steps.push({ kind: 'assistant', key, text, cards, card, cardPending: pending, streaming: Boolean(message.streaming) });
    } else if (message?.role === 'tool') {
      if (DELEGATION_SOURCES[message.toolName]) {
        const branchKey = `branch:${key}`;
        pushBranch(branchStep(branchKey, message.toolName, finishedTasks(branchKey, message, deliveries, tasks)));
      } else {
        addWork(message.toolName, key, false);
      }
    } else if (message?.role === 'error' && typeof message.content === 'string' && message.content.trim()) {
      steps.push({ kind: 'error', key, text: message.content.trim() });
    }
  });

  const approvalIsDelegation = Boolean(pendingApproval && DELEGATION_SOURCES[pendingApproval.toolName]);
  let approvalShown = false;
  for (const call of toolCalls) {
    if (call?.status !== 'running') continue;
    const key = call.toolCallId || `call${steps.length}`;
    if (DELEGATION_SOURCES[call.toolName]) {
      const waiting = approvalIsDelegation && !approvalShown && pendingApproval.toolName === call.toolName;
      if (waiting) approvalShown = true;
      const branchKey = `branch:${key}`;
      const prompts = promptsFor(call.toolName, call.toolInput);
      pushBranch(branchStep(branchKey, call.toolName, prompts.map((prompt, index) => makeTask(branchKey, index, prompt, { status: waiting ? 'ask' : 'running' })), waiting ? pendingApproval : null));
    } else {
      addWork(call.toolName, key, true);
    }
  }

  if (pendingApproval && !approvalShown) {
    if (approvalIsDelegation) {
      const branchKey = `branch:approval:${pendingApproval.approvalId}`;
      const prompts = promptsFor(pendingApproval.toolName, pendingApproval.toolInput, pendingApproval.description);
      steps.push(branchStep(branchKey, pendingApproval.toolName, prompts.map((prompt, index) => makeTask(branchKey, index, prompt, { status: 'ask' })), pendingApproval));
    } else {
      steps.push({ kind: 'approval', key: `approval:${pendingApproval.approvalId}`, approval: pendingApproval });
    }
  }

  return { steps: focusBuild(steps), flow: orchestraFlow(steps) };
}

export const PLAN_ACCEPTED_TEXT = 'Looks good. Start the plan.';
export const PLAN_CHANGE_PREFIX = 'Change the plan: ';
export const RESULT_REVISE_PREFIX = 'Revise the result: ';

// When the user edits the proposed tasks before starting, the full edited task list rides along
// with the start message. The canvas hides it and the build uses it in place of the proposed tasks.
const PLAN_EDITS_PATTERN = /\s*<orchestra-plan-edits>[^{]*(\{[\s\S]*\})\s*<\/orchestra-plan-edits>\s*$/;
const MAX_PLAN_TASKS = 12;

function cleanEditedTask(item) {
  const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 200) : '';
  if (!title) return null;
  const agent = typeof item.agent === 'string' ? item.agent.trim().slice(0, 40) : '';
  const brief = typeof item.brief === 'string' ? item.brief.trim().slice(0, 2000) : '';
  return { title, parallel: item.parallel === true, ...(agent ? { agent } : {}), ...(brief ? { brief } : {}) };
}

// `lookOnly` rides in the same block (rust/crates/api/src/orchestra/plan.rs reads it): the server then
// runs the team with read-only agents in the lead's folder, with no worktrees or merges.
export function withPlanEdits(text, tasks, { lookOnly = false, autoRepair = false } = {}) {
  const edited = (Array.isArray(tasks) ? tasks : []).map(cleanEditedTask).filter(Boolean).slice(0, MAX_PLAN_TASKS);
  if (!edited.length) return text;
  const json = JSON.stringify(lookOnly ? { tasks: edited, lookOnly: true } : autoRepair ? { tasks: edited, autoRepair: true } : { tasks: edited }).replace(/</g, '\\u003c');
  return `${text}\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n${json}\n</orchestra-plan-edits>`;
}

// Splits a start message into what the user sees and the tasks they edited (null when none or invalid);
// `lookOnly: true` is present only when the user switched it on.
export function parsePlanEdits(text) {
  const match = typeof text === 'string' ? PLAN_EDITS_PATTERN.exec(text) : null;
  if (!match) return { text, tasks: null };
  const shown = text.slice(0, match.index);
  try {
    const parsed = JSON.parse(match[1]);
    const tasks = (Array.isArray(parsed?.tasks) ? parsed.tasks : []).map(cleanEditedTask).filter(Boolean).slice(0, MAX_PLAN_TASKS);
    return { text: shown, tasks: tasks.length ? tasks : null, ...(parsed?.lookOnly === true ? { lookOnly: true } : {}) };
  } catch {
    return { text: shown, tasks: null };
  }
}

// The plan's tasks in the shape the canvas draws, before any progress arrives. Edited tasks
// replace the proposed ones once the user started the plan with changes.
export function planTasks(planStep, edits = null) {
  const proposed = edits?.length ? edits : planStep.card.tasks;
  return proposed.map((task, index) => ({ ...task, index, key: `${planStep.key}:task:${index}`, status: 'waiting', note: '', branches: [], activity: [] }));
}

function firstLine(text) {
  return String(text || '').replace(/[*`_#>]/g, '').trim().split('\n')[0] || '';
}

// Once a plan is accepted, the work that follows is folded into one build step: task progress
// from progress cards, what needs the user, approvals and sub-agents stay visible, and routine
// notes and tool calls move behind "Show all activity". A later questions, plan or done card ends it.
export function focusBuild(steps) {
  const focused = [];
  let index = 0;
  while (index < steps.length) {
    const step = steps[index];
    let accept = -1;
    if (step.kind === 'assistant' && step.card?.type === 'plan') {
      for (let at = index + 1; at < steps.length; at += 1) {
        const candidate = steps[at];
        if (candidate.kind === 'assistant' && candidate.card) break;
        if (candidate.kind === 'user' && candidate.text.startsWith(PLAN_CHANGE_PREFIX)) break;
        if (candidate.kind === 'user' && [PLAN_ACCEPTED_TEXT, TEAM_START_TEXT].includes(candidate.text)) { accept = at; break; }
      }
    }
    if (accept < 0) {
      focused.push(step);
      index += 1;
      continue;
    }
    focused.push(...steps.slice(index + 1, accept).filter(item => item.kind !== 'assistant'));
    let end = accept + 1;
    while (end < steps.length && !(steps[end].kind === 'assistant' && steps[end].card)) end += 1;
    focused.push(buildStep(step, steps[accept], steps.slice(accept + 1, end), steps[end]?.card?.type === 'done'));
    index = end;
  }
  return focused;
}

function buildStep(planStep, acceptStep, block, finished) {
  const tasks = planTasks(planStep, acceptStep.planEdits);
  const events = [PLAN_ACCEPTED_TEXT, TEAM_START_TEXT].includes(acceptStep.text) ? [] : [{ kind: 'reply', key: acceptStep.key, text: acceptStep.text }];
  const approvals = [];
  const activity = [];
  let current = -1;
  let tracked = false;
  let needs = null;
  let latestNote = '';
  let allWork = [];
  let currentWork = [];
  let working = false;
  let notes = 0;
  for (const step of block) {
    if (step.kind === 'assistant') {
      for (const card of step.cards || []) {
        if (card.type === 'needs') needs = { key: step.key, note: card.note };
        if (card.type !== 'progress' || !tasks[card.task - 1]) continue;
        tracked = true;
        // Agents often move on without closing the last task, so a later task closes earlier
        // open ones, except those running in parallel with it.
        let parallel = tasks[card.task - 1].parallel;
        for (let earlier = card.task - 2; earlier >= 0; earlier -= 1) {
          parallel = parallel && tasks[earlier].parallel;
          if (!parallel && (tasks[earlier].status === 'waiting' || tasks[earlier].status === 'working')) tasks[earlier].status = 'done';
        }
        Object.assign(tasks[card.task - 1], { status: card.status, note: card.note });
        if (card.status !== 'done') { current = card.task - 1; currentWork = []; }
      }
      if (step.text) {
        latestNote = step.text;
        notes += 1;
        activity.push({ key: step.key, text: firstLine(step.text) });
        tasks[current]?.activity.push({ key: step.key, text: firstLine(step.text) });
      }
      working = working || step.streaming;
    } else if (step.kind === 'work') {
      allWork = [...allWork, ...step.names];
      currentWork = [...currentWork, ...step.names];
      working = working || step.running;
      activity.push({ key: step.key, text: step.summary });
      tasks[current]?.activity.push({ key: step.key, text: step.summary });
    } else if (step.kind === 'branch') {
      if (current >= 0) tasks[current].branches.push(step); else events.push(step);
    } else if (step.kind === 'user') {
      events.push(isTeamResultsText(step.text) ? { kind: 'results', key: step.key } : { kind: 'reply', key: step.key, text: step.text });
      needs = null;
    } else if (step.kind === 'approval') {
      approvals.push(step);
    } else if (step.kind === 'error') {
      events.push(step);
    }
  }
  if (finished) tasks.forEach(task => { if (task.status === 'working') task.status = 'done'; });
  const currentTask = tasks[current];
  return {
    kind: 'build',
    key: `build:${planStep.key}`,
    text: planStep.text,
    tasks,
    current: currentTask && currentTask.status !== 'done' ? current : -1,
    done: tasks.filter(task => task.status === 'done').length,
    tracked,
    latest: tracked ? '' : firstLine(latestNote),
    work: summarizeWork(tracked ? currentWork : allWork),
    hasWork: (tracked ? currentWork : allWork).length > 0,
    working,
    needs,
    events,
    approvals,
    activity,
    notes,
    toolSteps: allWork.length,
    finished,
  };
}

// Finds the same build in another projection of the thread. Keys are exact when both sides carry
// the same message identity; Claude's live messages have no seq, so their keys are positional and
// only the plan text and task titles identify the build across projections.
export function findMatchingBuild(steps, build) {
  const builds = steps.filter(step => step.kind === 'build');
  const exact = builds.find(step => step.key === build.key);
  if (exact) return exact;
  const signature = candidate => JSON.stringify([candidate.text, candidate.tasks.map(task => task.title)]);
  const wanted = signature(build);
  return [...builds].reverse().find(step => signature(step) === wanted) || null;
}

// The card awaiting the user's answer, if any.
export function orchestraFlow(steps) {
  let cardIndex = -1;
  steps.forEach((step, index) => { if (step.kind === 'assistant' && step.card) cardIndex = index; });
  if (cardIndex < 0) return { cardKey: null };
  const card = steps[cardIndex].card;
  const answered = steps.slice(cardIndex + 1).some(step => step.kind === 'user' && (card.type !== 'plan'
    || [PLAN_ACCEPTED_TEXT, TEAM_START_TEXT].includes(step.text) || step.text.startsWith(PLAN_CHANGE_PREFIX)));
  return { cardKey: answered ? null : steps[cardIndex].key };
}

const clip = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function toolActivity(call) {
  const input = call.toolInput && typeof call.toolInput === 'object' ? call.toolInput : {};
  if (typeof input.description === 'string' && input.description.trim()) return clip(input.description.trim(), 90);
  const file = input.file_path || input.path || input.notebook_path;
  if (typeof file === 'string' && file) {
    const name = file.split(/[\\/]/).filter(Boolean).pop();
    const verb = /edit|write|patch|replace/i.test(call.toolName) ? 'Editing' : 'Reading';
    return `${verb} ${name}`;
  }
  if (typeof input.command === 'string' && input.command.trim()) return clip(`Running ${input.command.trim()}`, 90);
  return summarizeWork([call.toolName]);
}

// The helpers (sub-agents and delegated tasks) a worker started during its current turn.
const HELPER_STATUS = { running: 'working', done: 'done', failed: 'failed' };

function workerHelpers({ turn, toolCalls, pendingApproval }) {
  // `turn` starts at the worker's last real prompt, so it also holds the deliveries of background helpers.
  const deliveries = new Map();
  for (const message of turn) {
    const match = message?.role === 'user' && typeof message.content === 'string' ? DELIVERY_PATTERN.exec(message.content) : null;
    if (match) deliveries.set(match[1], match[2]);
  }
  const helpers = [];
  const seen = new Set();
  const add = (key, task) => {
    const status = HELPER_STATUS[task.status] || 'working';
    const result = status === 'done' ? task.result || '' : '';
    const error = status === 'failed' ? task.error || '' : '';
    const note = status === 'working' ? 'Working…' : clip(firstLine(status === 'done' ? result : error), 120);
    helpers.push({ key, title: task.title, status, note, result, error });
  };
  turn.forEach((message, index) => {
    if (message?.role !== 'tool' || !DELEGATION_SOURCES[message.toolName]) return;
    const key = message.toolCallId || message.messageId || `m${index}`;
    if (message.toolCallId) seen.add(message.toolCallId);
    finishedTasks(`helper:${key}`, message, deliveries, []).forEach(task => add(task.key, task));
  });
  // One running call of the approved tool is the one still waiting for approval, not a started helper.
  let awaiting = pendingApproval && DELEGATION_SOURCES[pendingApproval.toolName] ? pendingApproval.toolName : null;
  toolCalls.forEach((call, index) => {
    if (call?.status !== 'running' || !DELEGATION_SOURCES[call.toolName]) return;
    if (awaiting && call.toolName === awaiting) { awaiting = null; return; }
    const key = call.toolCallId || `call${index}`;
    if (seen.has(key)) return;
    promptsFor(call.toolName, call.toolInput).forEach((prompt, offset) => add(`helper:${key}:${offset}`, makeTask(`helper:${key}`, offset, prompt, { status: 'running' })));
  });
  return helpers;
}

const STEP_LOG_LIMIT = 40;
const PAST_TENSE = [[/^Editing /, 'Edited '], [/^Reading /, 'Read '], [/^Running /, 'Ran ']];
// A finished step reads as done: "Editing app.js" becomes "Edited app.js".
const finishedStep = message => PAST_TENSE.reduce((text, [pattern, past]) => text.replace(pattern, past), toolActivity(message));

// What an Orchestra worker thread is doing now: its state, one line of activity, its last reply,
// the tool steps it finished this turn (a count and a short list) and any helpers it delegated to. Steps and helpers are left
// out when there are none. `taskRunning` is the server's word that the task is still going: a session can
// read as idle while its turn runs, so without a reply that alone is then not a failure.
export function workerSnapshot({ messages = [], toolCalls = [], pendingApproval = null, isStreaming = false, status, taskRunning = false } = {}) {
  const lastUser = messages.map(message => message?.role).lastIndexOf('user');
  if (lastUser < 0) return { state: 'working', activity: 'Starting…', reply: '' };
  const turn = messages.slice(lastUser + 1);
  const isDelivery = message => message?.role === 'user' && typeof message.content === 'string' && DELIVERY_PATTERN.test(message.content);
  const lastPrompt = messages.map(message => message?.role === 'user' && !isDelivery(message)).lastIndexOf(true);
  const helpers = workerHelpers({ turn: messages.slice(lastPrompt + 1), toolCalls, pendingApproval });
  const finished = messages.slice(lastPrompt + 1).filter(message => message?.role === 'tool');
  const steps = finished.length;
  const log = finished.slice(-STEP_LOG_LIMIT).map(finishedStep);
  const withHelpers = snapshot => ({ ...snapshot, ...(steps ? { steps, log } : {}), ...(helpers.length ? { helpers } : {}) });
  const answer = turn.filter(message => message?.role === 'assistant' && typeof message.content === 'string' && message.content.trim()).at(-1);
  const reply = answer && !answer.streaming ? answer.content : '';
  if (pendingApproval) {
    const command = typeof pendingApproval.toolInput?.command === 'string' ? pendingApproval.toolInput.command.trim() : '';
    return withHelpers({ state: 'needs', activity: command ? clip(`Wants to run ${command}`, 90) : pendingApproval.description || 'Needs your approval', reply });
  }
  const running = toolCalls.find(call => call?.status === 'running');
  const failed = ['failed', 'interrupted', 'cancelled', 'cleanup_required', 'reconciliation_required', 'error'];
  if (failed.includes(status) || !taskRunning && ['idle', 'completed', 'stopped'].includes(status) && !reply
    || !isStreaming && (failed.includes(answer?.completionStatus) || turn.some(message => message?.role === 'error'))) {
    return withHelpers({ state: 'failed', activity: 'Worker ended without a reply.', reply: '' });
  }
  if (isStreaming || running || !reply) {
    return withHelpers({ state: 'working', activity: running ? toolActivity(running) : firstLine(answer?.content) || 'Working…', reply: '' });
  }
  return withHelpers({ state: 'done', activity: firstLine(reply), reply });
}
