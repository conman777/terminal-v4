import { apiFetch } from './api';
import { createUuid } from './createUuid';
import { UUID, integer, validateSnapshot } from './followupQueueSnapshot';

const endpoint = sessionId => `/api/structured/sessions/${encodeURIComponent(sessionId)}/queue`;
const UNAVAILABLE = new Set([400, 403, 404, 409, 422]);

export async function probeServerFollowupQueue(sessionId, signal) {
  try {
    const response = await apiFetch(endpoint(sessionId), { signal });
    const data = await response.json().catch(() => null);
    if (response.ok) return { status: 'available', snapshot: validateSnapshot(data) };
    if (UNAVAILABLE.has(response.status)) return { status: 'unavailable', reason: data?.error || 'This conversation has no server-owned follow-up queue.' };
  } catch { /* An unreachable host is not proof that no queue exists. */ }
  return { status: 'unknown' };
}

async function readSnapshot(sessionId) {
  const response = await apiFetch(endpoint(sessionId));
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Could not read the queue (${response.status}).`);
  return validateSnapshot(data);
}

async function lookupReceipt(sessionId, operationId) {
  const response = await apiFetch(`${endpoint(sessionId)}/operations/${operationId}`);
  if (!response.ok) return null;
  const data = await response.json().catch(() => null);
  return data?.operationId === operationId && integer(data.queueRevision) ? data : null;
}

// `resumeEmpty` also restarts a paused queue that has nothing waiting. V4's own agent pauses its queue
// after Stop, a failed turn or a restart, which should not hold back the message the user sends next.
export async function enqueueServerFollowup(sessionId, text, { resumeEmpty = false } = {}) {
  let lastRejection = 'The queue changed on another device. Try again.';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const snapshot = await readSnapshot(sessionId);
    const mutation = { operationId: createUuid(), expectedQueueRevision: snapshot.revision, operation: { kind: 'enqueue', itemId: createUuid(), text, runWhenIdle: true } };
    let response;
    try { response = await apiFetch(endpoint(sessionId), { method: 'POST', body: mutation }); }
    catch {
      const found = await lookupReceipt(sessionId, mutation.operationId).catch(() => null);
      if (found) return { mode: snapshot.mode, queueRevision: found.queueRevision };
      throw Object.assign(new Error('The queue request could not be confirmed. Check the queue before sending this message again.'), { uncertain: true });
    }
    const data = await response.json().catch(() => null);
    if (response.ok) {
      const queued = { mode: snapshot.mode, queueRevision: data?.queueRevision };
      if (!resumeEmpty || snapshot.mode !== 'held' || snapshot.order.length || !integer(queued.queueRevision)) return queued;
      const resumed = await apiFetch(endpoint(sessionId), { method: 'POST', body: { operationId: createUuid(), expectedQueueRevision: queued.queueRevision, operation: { kind: 'resume' } } })
        .catch(() => null);
      return resumed?.ok ? { ...queued, mode: 'running' } : queued;
    }
    if (response.status !== 409) throw new Error(data?.error || `The queue rejected this message (${response.status}).`);
    lastRejection = data?.error || lastRejection;
  }
  throw new Error(lastRejection);
}

// Browser-tab queue items that were never sent. Held, sending and editing items may already
// have been delivered, so they stay in the tab for review and are never moved automatically.
export const MIGRATABLE_FOLLOWUPS = new Set(['queued', 'waiting', 'recovered']);

// Moves unsent browser-tab follow-ups into the host queue once, in order. The local id is the
// host item id (and the first operation id), so a retry after a lost response cannot add a copy.
// Returns the ids that are now on the host; stops at the first one it cannot confirm.
export async function migrateLocalFollowups(sessionId, items) {
  const moved = [];
  for (const item of items) {
    if (!MIGRATABLE_FOLLOWUPS.has(item.status) || !UUID.test(item.id) || typeof item.text !== 'string') continue;
    let done = Boolean(await lookupReceipt(sessionId, item.id).catch(() => null));
    for (let attempt = 0; attempt < 2 && !done; attempt += 1) {
      let snapshot;
      try { snapshot = await readSnapshot(sessionId); } catch { return moved; }
      if (snapshot.items.some(entry => entry.itemId === item.id)) { done = true; break; }
      const operationId = attempt === 0 ? item.id : createUuid();
      let response;
      try {
        response = await apiFetch(endpoint(sessionId), { method: 'POST', body: { operationId, expectedQueueRevision: snapshot.revision,
          operation: { kind: 'enqueue', itemId: item.id, text: item.text, runWhenIdle: true } } });
      } catch { return moved; }
      if (response.ok) done = true;
      else if (response.status !== 409) return moved;
    }
    if (!done) return moved;
    moved.push(item.id);
  }
  return moved;
}
