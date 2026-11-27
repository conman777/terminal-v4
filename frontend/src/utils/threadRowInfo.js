import { getAiProvider, normalizeAiType } from './aiProviders';

// The agent behind a thread, reduced to the few marks the sidebar draws.
export function threadProvider(session) {
  if (session?.runtime === 'v4') return { id: 'v4', label: 'V4' };
  const agent = session?.runtime === 'codex' ? 'codex' : normalizeAiType(session?.aiType);
  if (agent === 'codex') return { id: 'codex', label: 'Codex' };
  if (agent === 'claude') return { id: 'claude', label: 'Claude Code' };
  const provider = agent ? getAiProvider(agent) : null;
  return provider ? { id: 'other', label: provider.label } : { id: 'terminal', label: 'Terminal' };
}

export function formatWorkingDuration(elapsedMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 60000) return '';
  const minutes = Math.floor(elapsedMs / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function describePullRequest(pullRequest) {
  if (!Number.isInteger(pullRequest?.number)) return null;
  const { number, title = '', state, isDraft, checks = {} } = pullRequest;
  const failed = Number(checks.failed) || 0;
  const pending = Number(checks.pending) || 0;
  let tone = 'open';
  let status = 'is open';
  if (state === 'MERGED') { tone = 'merged'; status = 'is merged'; }
  else if (state === 'CLOSED') { tone = 'closed'; status = 'is closed'; }
  else if (isDraft) { tone = 'draft'; status = 'is a draft'; }
  else if (failed) { tone = 'failing'; status = `is open, ${plural(failed, 'check')} failing`; }
  else if (pending) { tone = 'pending'; status = `is open, ${plural(pending, 'check')} running`; }
  return { tone, label: `#${number}`, title: `Pull request #${number} ${status}${title ? `: ${title}` : ''}` };
}

export function describeDiffCounts(diff) {
  const { files, added, removed } = diff || {};
  if (![files, added, removed].every(Number.isInteger) || files < 1) return null;
  return {
    added,
    removed,
    title: `${plural(files, 'file')} with uncommitted changes: ${plural(added, 'line')} added, ${removed} removed`,
  };
}

export function rowGitPath(session) {
  return session?.cwd || session?.thread?.projectPath || '';
}

const activityTime = session => {
  const value = Date.parse(session?.thread?.lastActivityAt || session?.updatedAt || session?.createdAt || '');
  return Number.isFinite(value) ? value : 0;
};

// Threads sharing a folder share its changes and pull request, so those facts are shown once,
// on the folder's most recently active thread. Returns thread id → folder path.
export function gitFactOwners(sessions) {
  const owners = new Map();
  for (const session of sessions) {
    const path = rowGitPath(session);
    const owner = owners.get(path);
    if (path && (!owner || activityTime(session) > activityTime(owner))) owners.set(path, session);
  }
  return new Map([...owners].map(([path, session]) => [session.id, path]));
}
