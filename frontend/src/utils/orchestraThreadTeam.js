import { normalizeTeam, sameTeam } from './orchestraTeam';

// The team a user set up inside an Orchestra thread before pressing Start. It is only an override: the
// thread's real team is the latest `Team:` line in its history, and every message sent afterwards writes
// the override into that line. Kept in this browser, so another device sees it from the next message on.
const KEY = 'terminalV4OrchestraThreadTeams';
const MAX_THREADS = 50;
const listeners = new Set();

const signature = team => (team?.members || []).map(member => `${member.role}:${member.agentId}:${member.model}`).join('|');
const rawMembers = members => (Array.isArray(members) ? members : []).map(({ role, agentId, model, reasoning, label }) => ({ role, agentId, model, ...(reasoning ? { reasoning } : {}), label }));

function readAll() {
  try {
    const records = JSON.parse(localStorage.getItem(KEY) || '{}');
    return records && typeof records === 'object' && !Array.isArray(records) ? records : {};
  } catch {
    return {};
  }
}

function writeAll(records) {
  try { localStorage.setItem(KEY, JSON.stringify(records)); } catch { /* optional preference */ }
  listeners.forEach(listener => listener());
}

// The edited team, `{ members }` (empty when the user took the team away), or null when the thread
// was not edited or a later message already wrote a different team into its history.
export function readThreadTeam(sessionId, historyTeam) {
  const record = sessionId ? readAll()[sessionId] : null;
  if (!record || !Array.isArray(record.members) || record.base !== signature(historyTeam)) return null;
  return { members: record.members };
}

export function writeThreadTeam(sessionId, members, historyTeam) {
  if (!sessionId) return;
  const records = readAll();
  delete records[sessionId];
  const edited = rawMembers(members);
  if (!sameTeam(normalizeTeam({ members: edited }), historyTeam)) records[sessionId] = { members: edited, base: signature(historyTeam) };
  // A rewritten key moves to the end, so the oldest edits are the first to go.
  writeAll(Object.fromEntries(Object.entries(records).slice(-MAX_THREADS)));
}

export function clearThreadTeam(sessionId) {
  const records = readAll();
  if (!(sessionId in records)) return;
  delete records[sessionId];
  writeAll(records);
}

// The stored text changes whenever any thread's override does, which is what a store snapshot needs.
export const threadTeamsSnapshot = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };

export function subscribeThreadTeams(listener) {
  const onStorage = event => { if (event.key === KEY) listener(); };
  listeners.add(listener);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}
