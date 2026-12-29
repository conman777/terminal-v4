import { apiFetch } from './api';
import { getEnvironmentCacheScope } from './remoteEnvironments';

// A lead's runs are read by whoever shows the lead, sometimes several times in the same moment
// (the thread's history loads in steps). Callers that just opened the thread share one request;
// a caller that needs the server's latest word after a change or on the timer asks for a fresh one.
const REUSE_MS = 1000;
const reads = new Map();

const keyFor = leadId => JSON.stringify([getEnvironmentCacheScope(), leadId]);

export function resetOrchestraRunsCache() {
  reads.clear();
}

// Resolves to the lead's runs, or null when the server did not give a list.
export function readOrchestraRuns(leadId, { fresh = false } = {}) {
  const key = keyFor(leadId);
  const known = reads.get(key);
  if (!fresh && known && (known.pending || Date.now() - known.settledAt < REUSE_MS)) return known.promise;
  const entry = { pending: true, settledAt: 0, promise: null };
  entry.promise = (async () => {
    try {
      const response = await apiFetch(`/api/orchestra/runs?${new URLSearchParams({ leadId })}`, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
      if (!response.ok) return null;
      const data = await response.json();
      return Array.isArray(data?.runs) ? data.runs : null;
    } finally {
      entry.pending = false;
      entry.settledAt = Date.now();
    }
  })();
  // A failed read is never reused.
  entry.promise.then(runs => { if (runs === null && reads.get(key) === entry) reads.delete(key); }, () => { if (reads.get(key) === entry) reads.delete(key); });
  reads.set(key, entry);
  return entry.promise;
}
