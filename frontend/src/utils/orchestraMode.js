import { PLAN_MARKER, isPlanMessage, stripPlanMarker } from './planMode';
import { teamInstructionLines } from './orchestraTeam';

// Orchestra mode sends its orchestrator instructions with each message, tagged so the
// conversation views can hide them. The agents have no per-thread prompt switch yet.
export const ORCHESTRA_INSTRUCTIONS = [
  'Orchestra mode is on for this thread. Act as the orchestrator. The user sees your cards as buttons, so write each card exactly in this format. Questions, plan and done cards go at the very end of your message, then end your turn.',
  '- Only if the request is unclear, ask up to three short questions, each with two to four options, and wait for the answers. If the request is clear, skip the questions and go straight to the plan.',
  '```orchestra',
  '{"type":"questions","questions":[{"question":"Which part should I review?","options":["Option A","Option B"]}]}',
  '```',
  '- Propose a short plan, one line per task, marking tasks that can run at the same time with "parallel": true, and wait for the user to agree. Do not change files before they agree.',
  '```orchestra',
  '{"type":"plan","tasks":[{"title":"Check the home screen","parallel":true},{"title":"Fix what we find","parallel":false}]}',
  '```',
  '- While working through an agreed plan, post a progress card each time you start, finish or get stuck on a task (task is the plan number, status is working, done or blocked, note is one short line; for done, say what you found or changed). Post the done card for a task before starting the next one. Do not end your turn after a progress card.',
  '```orchestra',
  '{"type":"progress","task":2,"status":"done","note":"Found 3 issues in the composer"}',
  '```',
  '- If you need the user to do something before you can continue, say so in a needs card.',
  '```orchestra',
  '{"type":"needs","note":"Turn on Settings → Agent browser so I can check the live app"}',
  '```',
  '- After the user agrees, hand independent investigation or drafting to sub-agents if you have a tool for it (delegate_tasks or delegate_task, or the Task/Agent tool), giving each a precise, self-contained brief, and run independent ones together. Make the file changes yourself from their results. Without such a tool, work through the plan one task at a time and say which task you are on.',
  '- When finished, check the work and end with a done card: what changed, how to try it, and up to three next steps.',
  '```orchestra',
  '{"type":"done","summary":"Fixed 3 layout issues.","tryIt":"Open a new thread at phone width.","next":["Review the diff","Commit the fixes"]}',
  '```',
  'Keep any text before a card to one or two sentences. Use valid JSON in cards. A message starting with [Re: …] refers to that step of the plan.',
].join('\n');

const OPEN = '<orchestra-mode>';
const CLOSE = '</orchestra-mode>';
const BLOCK = `\n\n${OPEN}\n${ORCHESTRA_INSTRUCTIONS}\n${CLOSE}`;
const BLOCK_PATTERN = /\n*<orchestra-mode>\n[\s\S]*\n<\/orchestra-mode>$/;
const STEP_PATTERN = /^\[Re: ([^\]\n]{1,120})\] ([\s\S]*)$/;
const VIEW_KEY = 'terminalV4OrchestraView';

// The plan marker has to stay first: the backend only recognises it at the start.
// A team swaps in the lead's instructions, which end with the team itself.
export function withOrchestraInstructions(text, { step, team } = {}) {
  const plan = isPlanMessage(text);
  const block = team ? `\n\n${OPEN}\n${teamInstructionLines(team).join('\n')}\n${CLOSE}` : BLOCK;
  return `${plan ? PLAN_MARKER : ''}${step ? `[Re: ${step}] ` : ''}${plan ? stripPlanMarker(text) : text}${block}`;
}

export function isOrchestraMessage(text) {
  return typeof text === 'string' && BLOCK_PATTERN.test(text);
}

export function stripOrchestraInstructions(text) {
  return isOrchestraMessage(text) ? text.replace(BLOCK_PATTERN, '') : text;
}

export function parseStepReference(text) {
  const body = stripPlanMarker(text);
  const match = typeof body === 'string' ? STEP_PATTERN.exec(body) : null;
  return match ? { ref: match[1], body: match[2] } : { ref: null, body };
}

const listeners = new Set();

function readViews() {
  try {
    const views = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}');
    return views && typeof views === 'object' && !Array.isArray(views) ? views : {};
  } catch {
    return {};
  }
}

// The thread's explicit choice: true, false, or null when the user never chose.
export function readOrchestraChoice(sessionId) {
  const choice = sessionId ? readViews()[sessionId] : undefined;
  return typeof choice === 'boolean' ? choice : null;
}

export function writeOrchestraView(sessionId, enabled) {
  if (!sessionId) return;
  const views = readViews();
  views[sessionId] = Boolean(enabled);
  try { localStorage.setItem(VIEW_KEY, JSON.stringify(views)); } catch { /* optional preference */ }
  listeners.forEach(listener => listener());
}

export function subscribeOrchestraViews(listener) {
  const onStorage = event => { if (event.key === VIEW_KEY) listener(); };
  listeners.add(listener);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

// A thread started in Orchestra opens on the canvas on any device until the user picks Chat.
export function threadUsesOrchestra(messages) {
  return Array.isArray(messages) && messages.some(message => message?.role === 'user' && isOrchestraMessage(message.content));
}
