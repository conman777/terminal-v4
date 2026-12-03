import { useEffect, useState } from 'react';
import { apiFetch } from '../utils/api';
import { readBrowserApprovals } from '../utils/browserApprovalsRead';

export function useBrowserApprovals(enabled = true, interval = 900, idleInterval = interval) {
  const [requests, setRequests] = useState([]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController(); let timer; let delay = 0;
    async function poll() {
      let pending = false;
      try {
        if (document.visibilityState !== 'hidden') {
          const response = await readBrowserApprovals({ apiFetch, signal: controller.signal, maxAgeMs: delay / 2 });
          if (response.ok) {
            const value = await response.json();
            const next = Array.isArray(value.requests) ? value.requests : [];
            pending = next.length > 0;
            if (!controller.signal.aborted) setRequests(next);
          }
        }
      } catch { /* The workspace's connection UI handles network/auth recovery. */ }
      delay = pending ? interval : idleInterval;
      if (!controller.signal.aborted) timer = setTimeout(poll, delay);
    }
    poll(); return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled, interval, idleInterval]);
  return requests;
}
