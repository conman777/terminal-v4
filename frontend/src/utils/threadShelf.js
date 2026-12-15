import { isSettledThread, isSnoozedThread } from './threadLifecycle';
import { projectNameFromPath } from './projectBadge';
import { nextSnoozeExpiryAt } from './snoozeChoices';

export const DUE_SOON_MS = 3600 * 1000;
const MAX_TIMER_MS = 2147483647;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function shelfActivityTime(session) {
  const value = Date.parse(session?.thread?.lastActivityAt || session?.updatedAt || session?.createdAt || '');
  return Number.isFinite(value) ? value : 0;
}

// Sorts one kind: Back later by return time, the rest by newest activity first.
export function groupShelf({ sessions = [], archived = [], activity = {}, sessionLoadError = false, now = Date.now() } = {}) {
  const later = [];
  const wrapped = [];
  const seen = new Set();
  for (const session of sessions) {
    if (!session || seen.has(session.id) || session.thread?.archived) continue;
    seen.add(session.id);
    const live = activity?.[session.id];
    if (isSnoozedThread(session, live) && !(session.threadLifecycle.snoozedUntilMs <= now)) later.push(session);
    else if (!sessionLoadError && isSettledThread(session, live)) wrapped.push(session);
  }
  const archivedRows = [...new Map(archived.filter(session => session?.thread?.archived).map(session => [session.id, session])).values()];
  const returnsAt = session => (Number.isFinite(session.threadLifecycle.snoozedUntilMs) ? session.threadLifecycle.snoozedUntilMs : Infinity);
  later.sort((a, b) => (returnsAt(a) === returnsAt(b) ? 0 : returnsAt(a) < returnsAt(b) ? -1 : 1));
  const newestFirst = (a, b) => shelfActivityTime(b) - shelfActivityTime(a);
  wrapped.sort(newestFirst);
  archivedRows.sort(newestFirst);
  const kindById = new Map([
    ...later.map(session => [session.id, 'later']),
    ...wrapped.map(session => [session.id, 'wrapped']),
    ...archivedRows.map(session => [session.id, 'archived']),
  ]);
  return { later, wrapped, archived: archivedRows, kindById, count: kindById.size };
}

const startOfDay = date => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

// "in 42m", "18:00" later today, a weekday inside the next week, otherwise a date.
export function shelfTimeBadge(untilMs, now = Date.now()) {
  if (!Number.isFinite(untilMs)) return '';
  const diff = untilMs - now;
  if (diff <= 0) return 'now';
  if (diff < DUE_SOON_MS) return `in ${Math.max(1, Math.ceil(diff / 60000))}m`;
  const until = new Date(untilMs);
  const days = Math.round((startOfDay(until) - startOfDay(new Date(now))) / 86400000);
  if (days === 0) return `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`;
  if (days < 7) return WEEKDAYS[until.getDay()];
  return `${MONTHS[until.getMonth()]} ${until.getDate()}`;
}

export function shelfDueSoon(sessions, now = Date.now()) {
  const at = nextSnoozeExpiryAt(sessions, now);
  return at !== null && at - now <= DUE_SOON_MS;
}

// One timer is enough: wake when the soonest return enters the one-hour window, then when it returns.
export function shelfWakeAt(sessions, now = Date.now()) {
  const at = nextSnoozeExpiryAt(sessions, now);
  if (at === null) return null;
  return (at - now > DUE_SOON_MS ? at - DUE_SOON_MS : at) + 25;
}

export function shelfNextWake(sessions, now = Date.now()) {
  const wakeAt = shelfWakeAt(sessions, now);
  return wakeAt === null ? null : Math.min(wakeAt - now, MAX_TIMER_MS);
}

export function shelfKindLabel(kind) {
  return { later: 'Back later', wrapped: 'Wrapped up', archived: 'Archived' }[kind] || '';
}

export function shelfAge(iso, now = Date.now()) {
  const time = Date.parse(iso || '');
  if (!Number.isFinite(time)) return '';
  const minutes = Math.floor(Math.max(0, now - time) / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  return days > 0 ? `${days}d` : hours > 0 ? `${hours}h` : minutes > 0 ? `${minutes}m` : 'now';
}

// Done holds wrapped-up and archived threads together, newest first, grouped by project in order of their newest thread.
export function doneRows({ wrapped = [], archived = [] } = {}) {
  const rows = [
    ...wrapped.map(session => ({ session, kind: 'wrapped' })),
    ...archived.map(session => ({ session, kind: 'archived' })),
  ].sort((a, b) => shelfActivityTime(b.session) - shelfActivityTime(a.session));
  const byProject = new Map();
  for (const row of rows) {
    const path = row.session.thread?.projectPath || row.session.cwd || '';
    if (!byProject.has(path)) byProject.set(path, { key: path || '__none__', name: projectNameFromPath(path) || 'Threads', rows: [] });
    byProject.get(path).rows.push(row);
  }
  return [...byProject.values()];
}
