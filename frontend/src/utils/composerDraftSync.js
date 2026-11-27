import { apiFetch } from './api';

// Server copy of a thread's composer draft, so it follows the user between devices.
// Network only: conflict rules live in composerDraftStore, which owns the local record.
let enabled = false;
const live = new Set();
let listening = false;

const endpoint = sessionId => `/api/structured/sessions/${encodeURIComponent(sessionId)}/draft`;
const LOCAL_ONLY = new Set([400, 401, 403, 404, 405, 501]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function enableComposerDraftSync(value = true) { enabled = Boolean(value); }
export function isComposerDraftSyncEnabled() { return enabled; }

function validDraft(data) {
  if (!data || !Number.isSafeInteger(data.revision) || data.revision < 0 || typeof data.text !== 'string' || !Array.isArray(data.attachments)) return null;
  if (data.attachments.some(item => !item || typeof item.name !== 'string' || typeof item.path !== 'string' || !item.path)) return null;
  const pending = data.pending;
  if (pending != null && (!UUID.test(pending.requestId) || typeof pending.text !== 'string')) return null;
  return {
    revision: data.revision, text: data.text,
    attachments: data.attachments.map(({ name, path }) => ({ name, path })),
    pending: pending ? { requestId: pending.requestId, text: pending.text, ...(typeof pending.draftRevision === 'string' ? { draftRevision: pending.draftRevision } : {}) } : null,
  };
}

// { status: 'ok', draft } | { status: 'local-only' } (this host keeps no drafts) | { status: 'offline' }
export async function fetchServerDraft(sessionId, signal) {
  try {
    const response = await apiFetch(endpoint(sessionId), { signal });
    if (LOCAL_ONLY.has(response.status)) return { status: 'local-only' };
    if (!response.ok) return { status: 'offline' };
    const draft = validDraft(await response.json().catch(() => null));
    return draft ? { status: 'ok', draft } : { status: 'offline' };
  } catch { return { status: 'offline' }; }
}

// { status: 'ok' | 'conflict', draft } | { status: 'local-only' | 'rejected' | 'offline' }
export async function putServerDraft(sessionId, body, signal) {
  try {
    const response = await apiFetch(endpoint(sessionId), { method: 'PUT', body, signal });
    const data = await response.json().catch(() => null);
    if (response.status === 409) {
      const draft = validDraft(data?.current);
      return draft ? { status: 'conflict', draft } : { status: 'offline' };
    }
    if (response.status === 400) return { status: 'rejected' };
    if (LOCAL_ONLY.has(response.status)) return { status: 'local-only' };
    if (!response.ok) return { status: 'offline' };
    const draft = validDraft(data);
    return draft ? { status: 'ok', draft } : { status: 'offline' };
  } catch { return { status: 'offline' }; }
}

function onVisibility() {
  const visible = document.visibilityState !== 'hidden';
  live.forEach(entry => (visible ? entry.onVisible() : entry.onHidden()));
}

// Pull when the page becomes visible again and flush unsaved typing when it is hidden.
// Event driven only: nothing runs while the page is idle.
export function watchComposerDraftVisibility(entry) {
  live.add(entry);
  if (!listening && typeof document !== 'undefined') {
    listening = true;
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', () => live.forEach(item => item.onHidden()));
    window.addEventListener('online', () => live.forEach(item => item.onVisible()));
  }
  return () => live.delete(entry);
}
