import { projectNameFromPath } from './projectBadge';
import { normalizeProjectPath } from './projectPaths';

// Fixed palette: mid-tone hues that read on both themes once the CSS mixes them with the text colour.
export const APP_COLORS = [
  '#2dd4bf', '#f5b83d', '#a78bfa', '#f472b6', '#60a5fa', '#fb923c',
  '#4ade80', '#f87171', '#22d3ee', '#c084fc', '#a3e635', '#e879f9',
];

const GLYPH_PATHS = {
  terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 10 3 2-3 2M12 15h4"/>',
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18"/>',
  game: '<rect x="2.5" y="7" width="19" height="10" rx="5"/><path d="M7 10v4M5 12h4M15.5 11h.01M18 13h.01"/>',
  library: '<path d="M5 4h4v16H5zM11 4h4v16h-4z"/><path d="m17.5 5.5 3.5 1-4 13.5-3.5-1"/>',
  generic: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  cube: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
  puzzle: '<path d="M10 3h4v3a2 2 0 1 0 4 0V3h3v7h-3a2 2 0 1 0 0 4h3v7h-7v-3a2 2 0 1 0-4 0v3H3v-7h3a2 2 0 1 0 0-4H3V3h7z"/>',
  brush: '<path d="M18 3 9 12l3 3 9-9-3-3zM9 12c-3 0-5 2-5 5 0 1-1 2-2 2 2 2 7 2 9-1 1-1 1-3 1-3"/>',
  camera: '<path d="M3 7h3l2-3h8l2 3h3v12H3z"/><circle cx="12" cy="13" r="3.5"/>',
  bolt: '<path d="m13 2-9 12h7l-1 8 9-12h-7z"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>',
  none: '<rect x="4" y="4" width="16" height="16" rx="3" stroke-dasharray="3 3"/>',
};

export const APP_GLYPH_KEYS = Object.keys(GLYPH_PATHS).filter(key => key !== 'none');
export const APP_GLYPH_LABELS = {
  terminal: 'Terminal', web: 'Web', game: 'Game', library: 'Library', generic: 'Folder',
  cube: 'Cube', puzzle: 'Puzzle', brush: 'Brush', camera: 'Camera', bolt: 'Bolt', star: 'Star',
};
export const NO_PROJECT_KEY = '__ungrouped__';

export function glyphPath(key) {
  return GLYPH_PATHS[key] || GLYPH_PATHS.generic;
}

export function hashPath(path) {
  let hash = 2166136261;
  for (const char of normalizeProjectPath(path)) hash = Math.imul(hash ^ char.codePointAt(0), 16777619) >>> 0;
  return hash;
}

export function appColorFor(path) {
  return APP_COLORS[hashPath(path) % APP_COLORS.length];
}

const NAME_KINDS = [
  ['terminal', /(^|[^a-z])(cli|term(inal)?|shell|tui|console|tray)([^a-z]|$)/i],
  ['game', /(game|3d|factorio|voxel|puzzle|sprite|unity|godot|arcade)/i],
  ['library', /(^|[^a-z])(lib|library|sdk|kit|core|utils?|package|crate|plugin)([^a-z]|$)/i],
  ['web', /(web|site|portal|app|ui|frontend|dashboard|page|landing|next|react|vite)/i],
];

// Used until the server reports what the folder holds (see `kind` from the project appearance endpoint).
export function glyphKindFromName(name) {
  const text = String(name || '');
  return NAME_KINDS.find(([, pattern]) => pattern.test(text))?.[0] || 'generic';
}

const SERVER_KINDS = new Set(['terminal', 'web', 'game', 'library', 'generic']);

export function resolveAppAppearance({ path, name, override, kind }) {
  const color = /^#[0-9a-f]{6}$/i.test(override?.color || '') ? override.color : appColorFor(path || name);
  const overrideGlyph = APP_GLYPH_KEYS.includes(override?.glyph) ? override.glyph : '';
  const glyph = overrideGlyph || (SERVER_KINDS.has(kind) && kind !== 'generic' ? kind : glyphKindFromName(name));
  return { color, glyph };
}

export function abbreviateCount(value) {
  const number = Math.max(0, Math.trunc(Number(value) || 0));
  if (number < 1000) return String(number);
  const scaled = (divisor, suffix) => {
    const amount = number / divisor;
    const text = amount < 10 ? (Math.floor(amount * 10) / 10).toFixed(1).replace(/\.0$/, '') : String(Math.floor(amount));
    return `${text}${suffix}`;
  };
  return number < 1000000 ? scaled(1000, 'k') : scaled(1000000, 'M');
}

export function isDefaultBranch(branch) {
  return /^(main|master)$/i.test(String(branch || '').trim());
}

const RECOVERY_STATUSES = ['cleanup_required', 'reconciliation_required'];

// One answer to "is this thread waiting on the person?" for rows, counters and the phone drawer.
export function threadNeedsUser(session) {
  return session?.threadLifecycle?.requiresAttention === true || RECOVERY_STATUSES.includes(session?.status);
}

export function threadIsWorking(session, activity) {
  const busy = typeof activity?.isBusy === 'boolean' ? activity.isBusy : session?.isBusy === true;
  return busy && !threadNeedsUser(session);
}

export function summarizeApp(sessions, sessionActivity) {
  let needs = 0;
  let working = 0;
  for (const session of sessions) {
    if (threadNeedsUser(session)) needs += 1;
    else if (threadIsWorking(session, sessionActivity?.[session.id])) working += 1;
  }
  return { needs, working };
}

function activityTime(session) {
  const value = Date.parse(session?.thread?.lastActivityAt || session?.updatedAt || session?.createdAt || '');
  return Number.isFinite(value) ? value : 0;
}

// Cards for the sidebar and drawer. `projects` are { key, projectName, projectPath, sessions } in display
// order; `pinned` threads join their app's card at the top; `liveSessions` (every non-archived thread,
// including ones tucked into shelves) feeds the counters. The app holding the open thread comes first,
// then apps by latest activity.
export function buildAppCards({ projects, pinned = [], liveSessions = [], pathOf, activeSessionId, sessionActivity }) {
  const cards = new Map();
  const cardFor = (key, projectName, projectPath) => {
    if (!cards.has(key)) cards.set(key, { key, projectName, projectPath, sessions: [], latestActivity: 0 });
    return cards.get(key);
  };
  for (const project of projects) {
    const card = cardFor(project.key || NO_PROJECT_KEY, project.projectName, project.projectPath);
    card.sessions.push(...project.sessions);
    card.latestActivity = Math.max(card.latestActivity, project.latestActivity || 0);
  }
  const pinnedByKey = new Map();
  for (const session of pinned) {
    const key = pathOf(session) || NO_PROJECT_KEY;
    pinnedByKey.set(key, [...(pinnedByKey.get(key) || []), session]);
  }
  for (const [key, sessions] of pinnedByKey) {
    const rawPath = sessions[0].thread?.projectPath || sessions[0].groupPath || sessions[0].cwd || '';
    const card = cardFor(key, projectNameFromPath(rawPath), key === NO_PROJECT_KEY ? '' : rawPath);
    card.sessions = [...sessions, ...card.sessions.filter(session => !sessions.includes(session))];
    card.latestActivity = Math.max(card.latestActivity, ...sessions.map(activityTime));
  }
  const liveByKey = new Map();
  for (const session of liveSessions) {
    const key = pathOf(session) || NO_PROJECT_KEY;
    liveByKey.set(key, [...(liveByKey.get(key) || []), session]);
  }
  return [...cards.values()]
    .map(card => ({
      ...card,
      projectName: card.key === NO_PROJECT_KEY ? 'No project' : card.projectName || card.key,
      noProject: card.key === NO_PROJECT_KEY,
      threadCount: new Set([...card.sessions, ...(liveByKey.get(card.key) || [])].map(session => session.id)).size,
      ...summarizeApp(liveByKey.get(card.key) || card.sessions, sessionActivity),
      hasActive: card.sessions.some(session => session.id === activeSessionId),
    }))
    .sort((a, b) => Number(b.hasActive) - Number(a.hasActive) || b.latestActivity - a.latestActivity);
}

// Drawer groups ({ projectPath, sessions }) in card order: the app holding the open thread, then newest activity.
export function orderAppGroups(groups, activeSessionId) {
  const rank = group => [group.sessions.some(session => session.id === activeSessionId) ? 1 : 0, Math.max(0, ...group.sessions.map(activityTime))];
  return [...groups].sort((a, b) => rank(b)[0] - rank(a)[0] || rank(b)[1] - rank(a)[1]);
}

export function homeDeviceName(locationLike = window.location, platform = navigator.platform || navigator.userAgent || '') {
  const host = String(locationLike?.hostname || '').toLowerCase();
  const loopback = !host || host === 'localhost' || host === '[::1]' || /^127\./.test(host) || host.endsWith('.localhost');
  if (loopback) {
    if (/mac/i.test(platform)) return 'This Mac';
    if (/win/i.test(platform)) return 'This PC';
    return 'This computer';
  }
  const label = host.split('.')[0];
  const isAddress = /^\d+$/.test(label) || host.includes(':');
  return isAddress ? 'Home server' : label;
}

// A thread belongs to the machine whose server holds it. The sidebar lists one environment at a time,
// so threads are remote exactly when a paired environment is open (or the thread says so itself).
export function threadMachine(session, environment, homeName) {
  const owner = session?.environment?.id ? session.environment : environment;
  if (!owner?.id) return { remote: false, id: 'home', name: homeName };
  return { remote: true, id: owner.id, name: owner.label || owner.hostname || owner.url || 'Remote device' };
}

export function machineColor(machine) {
  return machine?.remote ? appColorFor(`machine:${machine.id}`) : '';
}
