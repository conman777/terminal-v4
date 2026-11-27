import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({ drafts: new Map(), requests: [], status: null }));
vi.mock('./api', () => ({
  apiFetch: vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    const sessionId = decodeURIComponent(url.match(/sessions\/([^/]+)\/draft/)[1]);
    server.requests.push({ method, sessionId, body: options.body ?? null });
    const respond = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (server.status) return respond(server.status, { error: 'unavailable' });
    const current = server.drafts.get(sessionId) || { revision: 0, text: '', attachments: [], pending: null };
    if (method === 'GET') return respond(200, current);
    const body = options.body;
    if (body.expectedRevision != null && body.expectedRevision !== current.revision) return respond(409, { error: 'changed', current });
    const next = { revision: current.revision + 1, text: body.text, attachments: body.attachments || [], pending: body.pending || null };
    server.drafts.set(sessionId, next);
    return respond(200, next);
  }),
}));

import { createComposerDraftStore } from './composerDraftStore';

const SESSION = 'ss-0123456789abcdef0123456789abcdef';
const HOME = 'http://localhost:3000';

function memoryStorage() {
  const values = new Map();
  return { getItem: key => (values.has(key) ? values.get(key) : null), setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
}
function device() {
  const controller = new AbortController(), storage = memoryStorage();
  return { open: () => createComposerDraftStore(SESSION, { home: HOME, signal: controller.signal, storage, sync: true }) };
}
const puts = () => server.requests.filter(request => request.method === 'PUT');
async function settle() { for (let index = 0; index < 5; index += 1) await Promise.resolve(); await vi.advanceTimersByTimeAsync(0); }

beforeEach(() => {
  vi.useFakeTimers();
  server.drafts.clear(); server.requests.length = 0; server.status = null;
});
afterEach(() => { vi.useRealTimers(); });

describe('composer draft server sync', () => {
  it('saves typing once after a second of idle time and leaves no timer running', async () => {
    const store = device().open();
    await settle();
    store.setText('h'); store.setText('he'); store.setText('hello');
    await vi.advanceTimersByTimeAsync(900);
    expect(puts()).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect({ bodies: puts().map(request => request.body.text), server: server.drafts.get(SESSION).text, timers: vi.getTimerCount() })
      .toEqual({ bodies: ['hello'], server: 'hello', timers: 0 });
  });

  it('shows the newer draft when the thread is opened on another device', async () => {
    const laptop = device().open();
    await settle();
    laptop.setText('started on the laptop');
    await vi.advanceTimersByTimeAsync(1000); await settle();
    const phone = device().open();
    await settle();
    expect(phone.getSnapshot()).toMatchObject({ text: 'started on the laptop', pending: null });
    expect(phone.getSnapshot().remoteDraft).toBeUndefined();
  });

  it('keeps text being typed locally and offers the other device draft instead', async () => {
    const phone = device().open();
    await settle();
    const laptop = device().open();
    await settle();
    laptop.setText('from the laptop');
    await vi.advanceTimersByTimeAsync(1000); await settle();
    phone.setText('typing on the phone');
    phone.pullServer(true);
    await settle();
    expect({ text: phone.getSnapshot().text, offer: phone.getSnapshot().remoteDraft?.text })
      .toEqual({ text: 'typing on the phone', offer: 'from the laptop' });
    phone.useRemoteDraft();
    expect({ text: phone.getSnapshot().text, offer: phone.getSnapshot().remoteDraft }).toEqual({ text: 'from the laptop', offer: undefined });
  });

  it('clears the server draft once a send is confirmed', async () => {
    const store = device().open();
    await settle();
    store.setText('send me');
    const revision = store.getSnapshot().revision;
    const intent = await store.syncIntent(store.prepareIntent('send me'));
    expect(server.drafts.get(SESSION).pending).toMatchObject({ requestId: intent.requestId, text: 'send me' });
    store.confirmIntent(intent.requestId);
    store.clearIfUnchanged(revision, 'send me');
    await vi.advanceTimersByTimeAsync(1000); await settle();
    expect(server.drafts.get(SESSION)).toMatchObject({ text: '', pending: null });
  });

  it('reuses the request id from an uncertain send on another device that opens the thread later', async () => {
    const laptop = device().open();
    await settle();
    laptop.setText('deploy it');
    const sent = await laptop.syncIntent(laptop.prepareIntent('deploy it'));
    // The laptop's POST outcome is unknown; its draft keeps the pending request.
    const phone = device().open();
    await settle();
    const retry = await phone.syncIntent(phone.prepareIntent('deploy it'));
    expect({ requestId: retry.requestId, reused: retry.reused }).toEqual({ requestId: sent.requestId, reused: true });
  });

  it('reuses the request id when the other device already had the thread open', async () => {
    const laptop = device().open();
    const phone = device().open();
    await settle();
    laptop.setText('deploy it');
    await vi.advanceTimersByTimeAsync(1000); await settle();
    phone.pullServer(true); await settle();
    const sent = await laptop.syncIntent(laptop.prepareIntent('deploy it'));
    const local = phone.prepareIntent('deploy it');
    expect(local.requestId).not.toBe(sent.requestId);
    const retry = await phone.syncIntent(local);
    expect({ requestId: retry.requestId, reused: retry.reused, stored: phone.getSnapshot().pending.requestId })
      .toEqual({ requestId: sent.requestId, reused: true, stored: sent.requestId });
  });

  it('never drops a pending request the server has not seen', async () => {
    server.drafts.set(SESSION, { revision: 1, text: 'offline send', attachments: [], pending: null });
    const phone = device().open();
    await settle();
    server.status = 503;
    const intent = await phone.syncIntent(phone.prepareIntent('offline send'));
    server.status = null;
    server.drafts.set(SESSION, { revision: 7, text: 'other device', attachments: [], pending: null });
    phone.pullServer(true); await settle();
    expect({ text: phone.getSnapshot().text, pending: phone.getSnapshot().pending.requestId })
      .toEqual({ text: 'other device', pending: intent.requestId });
  });

  it('stays local-only without retrying when the host keeps no drafts', async () => {
    server.status = 404;
    const store = device().open();
    await settle();
    store.setText('local only');
    await vi.advanceTimersByTimeAsync(5000); await settle();
    expect({ requests: server.requests.length, text: store.getSnapshot().text, timers: vi.getTimerCount() }).toEqual({ requests: 1, text: 'local only', timers: 0 });
  });

  it('lets a saved large paste finish when another device draft arrives mid-paste', async () => {
    const store = device().open();
    await settle();
    store.setText('before PASTE after');
    const { text, revision } = store.getSnapshot();
    expect(store.ensureSavedForPaste(text, revision)).toBe(true);
    server.drafts.set(SESSION, { revision: 9, text: 'other device', attachments: [], pending: null });
    store.pullServer(true); await settle();
    const finished = store.finalizeSavedPaste({ baseText: text, baseRevision: revision, remaining: 'before after' });
    expect({ finished, text: store.getSnapshot().text, offer: store.getSnapshot().remoteDraft?.text })
      .toEqual({ finished: true, text: 'before after', offer: 'other device' });
  });
});
