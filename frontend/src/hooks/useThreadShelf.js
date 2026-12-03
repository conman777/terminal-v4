import { useEffect, useMemo, useState } from 'react';
import { groupShelf, shelfDueSoon, shelfWakeAt } from '../utils/threadShelf';

const MAX_TIMER_MS = 2147483647;

// Everything shelved, grouped, plus whether something returns within the hour. One timer, set only while a
// Back later thread exists, wakes the view when the soonest return enters the one-hour window and again when it returns.
export function useThreadShelf({ sessions, archived, activity, sessionLoadError = false }) {
  const [tick, setTick] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const groups = useMemo(() => groupShelf({ sessions, archived, activity, sessionLoadError }), [sessions, archived, activity, sessionLoadError, tick]);
  const now = Date.now();
  const dueSoon = shelfDueSoon(groups.later, now);
  // The absolute time keeps the timer in place across renders; only a real change in what returns when resets it.
  const wakeAt = shelfWakeAt(groups.later, now);
  useEffect(() => {
    if (wakeAt === null) return undefined;
    const timer = setTimeout(() => setTick(value => value + 1), Math.min(Math.max(0, wakeAt - Date.now()), MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [wakeAt, tick]);
  return { groups, dueSoon };
}
