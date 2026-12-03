export const SNOOZE_MIN_SECONDS = 60;
export const SNOOZE_MAX_SECONDS = 2592000;
const MAX_TIMER_MS = 2147483647;
const RANGE_MESSAGE = 'Pick a time between 1 minute and 30 days from now.';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const EVENING_CUTOFF_HOUR = 17;

const pad = value => String(value).padStart(2, '0');

export function clockLabel(date, now = new Date()) {
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay ? time : `${WEEKDAYS[date.getDay()]} ${time}`;
}

// The "Later" menu. `at` is when the thread comes back; the seconds are measured again when a choice is clicked.
export function laterChoices(now = new Date()) {
  const dayAt = (days, hour) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, 0, 0, 0);
  const tomorrow = dayAt(1, 9);
  const daysToMonday = (8 - now.getDay()) % 7 || 7;
  const nextWeek = dayAt(daysToMonday, 9);
  const choices = [
    { id: '1h', label: 'In 1 hour', seconds: 3600, at: new Date(now.getTime() + 3600 * 1000) },
    { id: '3h', label: 'In 3 hours', seconds: 3 * 3600, at: new Date(now.getTime() + 3 * 3600 * 1000) },
    ...(now.getHours() < EVENING_CUTOFF_HOUR ? [{ id: 'evening', label: 'This evening', at: dayAt(0, 18) }] : []),
    { id: 'tomorrow', label: 'Tomorrow morning', at: tomorrow },
    ...(nextWeek.getTime() === tomorrow.getTime() ? [] : [{ id: 'next-week', label: 'Next week', at: nextWeek }]),
  ];
  return choices.map(choice => ({ ...choice, detail: clockLabel(choice.at, now) }));
}

export function secondsUntil(date, now = Date.now()) {
  return Math.round((date.getTime() - now) / 1000);
}

// "In 1 hour" is an hour from the click, however long the menu was open; clock-time choices are measured to their time.
export function laterSeconds(choice, now = Date.now()) {
  return choice.seconds ?? Math.max(SNOOZE_MIN_SECONDS, secondsUntil(choice.at, now));
}

export function toLocalInputValue(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function pickedTimeBounds(now = new Date()) {
  return {
    min: toLocalInputValue(new Date(now.getTime() + SNOOZE_MIN_SECONDS * 1000)),
    max: toLocalInputValue(new Date(now.getTime() + SNOOZE_MAX_SECONDS * 1000)),
  };
}

// `value` comes from <input type="datetime-local">, which is local time.
export function parsePickedTime(value, now = Date.now()) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value ?? ''));
  if (!match) throw new Error(RANGE_MESSAGE);
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const seconds = secondsUntil(new Date(year, month - 1, day, hour, minute, 0, 0), now);
  if (!Number.isSafeInteger(seconds) || seconds < SNOOZE_MIN_SECONDS || seconds > SNOOZE_MAX_SECONDS) throw new Error(RANGE_MESSAGE);
  return seconds;
}

export function settlementUnavailableReason(session) {
  const lifecycle = session?.threadLifecycle;
  if (typeof session?.id !== 'string') return null;
  if (!session.id.startsWith('ss-')) return 'Terminal sessions cannot be wrapped up: Terminal V4 cannot verify their running processes.';
  if (lifecycle?.settlementSupported === false) return lifecycle.settlementUnavailableReason || 'Queued work or background commands cannot be verified for this thread right now.';
  return null;
}

export function nextSnoozeExpiryAt(sessions, now = Date.now()) {
  let soonest = null;
  for (const session of sessions || []) {
    const lifecycle = session?.threadLifecycle;
    if (lifecycle?.snoozed !== true || !Number.isFinite(lifecycle.snoozedUntilMs) || lifecycle.snoozedUntilMs <= now) continue;
    if (soonest === null || lifecycle.snoozedUntilMs < soonest) soonest = lifecycle.snoozedUntilMs;
  }
  return soonest;
}

export function nextSnoozeExpiryDelay(sessions, now = Date.now()) {
  const at = nextSnoozeExpiryAt(sessions, now);
  return at === null ? null : Math.min(at - now, MAX_TIMER_MS);
}
