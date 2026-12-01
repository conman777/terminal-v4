import { useEffect, useRef, useState } from 'react';
import { readLaunchThread, syncThreadLocation } from '../utils/threadLink';

// Keeps the address bar on the active thread's link, and opens the thread a ?thread= link names.
// The link is left alone while that launch thread is still opening; if it cannot be opened
// (unknown or deleted id) the address falls back to whatever thread is really active.
export function useThreadLocation({ threadId, ready, open }) {
  const [launch, setLaunch] = useState(() => readLaunchThread());
  const openRef = useRef(open);
  openRef.current = open;
  const started = useRef(null);

  useEffect(() => {
    if (!launch || !ready || started.current === launch) return;
    started.current = launch;
    Promise.resolve()
      .then(() => openRef.current(launch))
      .catch(() => {})
      .finally(() => setLaunch(null));
  }, [launch, ready]);

  useEffect(() => {
    if (!launch) syncThreadLocation(threadId || null);
  }, [threadId, launch]);
}
