import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../utils/api';
import { isWindowActive, subscribeWindowActivity } from '../utils/windowActivity';

const REFRESH_MS = 30000;
const EMPTY = Object.freeze({ branches: {}, details: {} });

// One batched request for every listed folder, refreshed every 30s while the window is visible.
// With `details`, the server also returns uncommitted line counts and the branch's pull request.
function useBranchLookup(paths, { details = false, enabled = true } = {}) {
  const key = useMemo(() => JSON.stringify([...new Set((paths || []).filter(path => typeof path === 'string' && path))].sort()), [paths]);
  const [result, setResult] = useState(EMPTY);

  useEffect(() => {
    const unique = JSON.parse(key);
    if (unique.length === 0 || !enabled) return undefined;
    let cancelled = false;
    let timer;
    const scheduleRefresh = () => { timer = setTimeout(() => (isWindowActive() ? load() : scheduleRefresh()), REFRESH_MS); };
    const load = async () => {
      try {
        const response = await apiFetch('/api/workspace/git/branches', { method: 'POST', body: details ? { paths: unique, details: true } : { paths: unique } });
        const data = response.ok ? await response.json() : null;
        if (!cancelled && data?.branches && typeof data.branches === 'object') {
          setResult({ branches: data.branches, details: data.details && typeof data.details === 'object' ? data.details : {} });
        }
      } catch { /* Branch labels are optional decoration. */ }
      if (!cancelled) scheduleRefresh();
    };
    load();
    const unsubscribe = subscribeWindowActivity(active => { if (active && !cancelled) { clearTimeout(timer); load(); } });
    return () => { cancelled = true; clearTimeout(timer); unsubscribe(); };
  }, [key, details, enabled]);

  return result;
}

export function useProjectBranches(paths) {
  return useBranchLookup(paths).branches;
}

export function useProjectGitSummary(paths, { enabled = true } = {}) {
  return useBranchLookup(paths, { details: true, enabled });
}
