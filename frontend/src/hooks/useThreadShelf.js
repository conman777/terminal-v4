import { useEffect, useMemo, useState } from 'react';
import { groupShelf, shelfDueSoon, shelfNextWake } from '../utils/threadShelf';

// Everything shelved, grouped, plus whether something returns within the hour. One timer, set only while a
// Back later thread exists, wakes the view when the soonest return enters the one-hour window and again when it returns.
export function useThreadShelf({ sessions, archived, activity, sessionLoadError = false }) {
  const [tick, setTick] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const groups = useMemo(() => groupShelf({ sessions, archived, activity, sessionLoadError }), [sessions, archived, activity, sessionLoadError, tick]);
  const now = Date.now();
  const dueSoon = shelfDueSoon(groups.later, now);
  const wakeIn = shelfNextWake(groups.later, now);
  useEffect(() => {
    if (wakeIn === null) return undefined;
    const timer = setTimeout(() => setTick(value => value + 1), wakeIn);
    return () => clearTimeout(timer);
  }, [wakeIn, tick]);
  return { groups, dueSoon };
}
