import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveEnvironment } from './remoteEnvironments';
import { notifyCatalogUpdated } from './catalogEvents';

vi.mock('./auth', () => ({
  getAccessToken: vi.fn(() => 'token-1'),
  clearTokens: vi.fn(),
  refreshTokens: vi.fn(async () => ({ accessToken: 'token-2' })),
  getAuthInitializing: vi.fn(() => false),
  captureAuthScope: vi.fn(() => 'fixture-auth-scope'),
  isAuthScopeCurrent: vi.fn(() => true),
}));

import { apiFetch } from './api';
import { resetSharedReads } from './sharedReads';

const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const callsTo = path => global.fetch.mock.calls.filter(([url]) => String(url).endsWith(path));

describe('shared reads', () => {
  beforeEach(() => {
    resetSharedReads();
    let serial = 0;
    global.fetch = vi.fn(async () => answer({ serial: ++serial }));
  });
  afterEach(() => { vi.useRealTimers(); setActiveEnvironment(null); });

  it('gives callers that ask in the same moment one request, each with a body it can read', async () => {
    const responses = await Promise.all([apiFetch('/api/settings'), apiFetch('/api/settings'), apiFetch('/api/settings')]);
    expect([callsTo('/api/settings').length, await Promise.all(responses.map(response => response.json()))]).toEqual([1, [{ serial: 1 }, { serial: 1 }, { serial: 1 }]]);
  });

  it('keeps sharing the settings for a few seconds, then asks again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await apiFetch('/api/settings');
    vi.advanceTimersByTime(4900);
    await apiFetch('/api/settings');
    expect(callsTo('/api/settings').length).toBe(1);
    vi.advanceTimersByTime(200);
    const later = await apiFetch('/api/settings');
    expect([callsTo('/api/settings').length, await later.json()]).toEqual([2, { serial: 2 }]);
  });

  it('shares the agent catalog the same way, and keeps the two reads apart', async () => {
    await Promise.all([apiFetch('/api/agent/catalog'), apiFetch('/api/agent/catalog'), apiFetch('/api/settings')]);
    expect([callsTo('/api/agent/catalog').length, callsTo('/api/settings').length]).toEqual([1, 1]);
  });

  it('asks again after the settings are saved, which also changes what the catalog says', async () => {
    await Promise.all([apiFetch('/api/settings'), apiFetch('/api/agent/catalog')]);
    await apiFetch('/api/settings', { method: 'PATCH', body: { theme: 'light' } });
    await Promise.all([apiFetch('/api/settings'), apiFetch('/api/agent/catalog')]);
    expect([callsTo('/api/settings').filter(([, options]) => !options.method).length, callsTo('/api/agent/catalog').length]).toEqual([2, 2]);
  });

  it('asks again for the catalog after a provider change, an explicit refresh and a catalog update event', async () => {
    await apiFetch('/api/agent/catalog');
    await apiFetch('/api/agent/providers/codex', { method: 'PUT', body: { enabled: false } });
    await apiFetch('/api/agent/catalog');
    await apiFetch('/api/agent/catalog?refresh=true');
    await apiFetch('/api/agent/catalog');
    notifyCatalogUpdated();
    await apiFetch('/api/agent/catalog');
    expect(callsTo('/api/agent/catalog').length + callsTo('/api/agent/catalog?refresh=true').length).toBe(5);
    expect(callsTo('/api/agent/catalog?refresh=true').length).toBe(1);
  });

  it('never shares a read that asks to skip the cache', async () => {
    await apiFetch('/api/settings', { cache: 'no-store' });
    await apiFetch('/api/settings', { cache: 'no-store' });
    expect(callsTo('/api/settings').length).toBe(2);
  });

  it('does not keep a failed answer', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(answer({ error: 'down' }, 500)).mockResolvedValue(answer({ ok: true }));
    const first = await apiFetch('/api/agent/catalog');
    const second = await apiFetch('/api/agent/catalog');
    expect([first.status, second.status, callsTo('/api/agent/catalog').length]).toEqual([500, 200, 2]);
  });

  it('lets one caller leave without cancelling the request the others share', async () => {
    const leaving = new AbortController();
    const leaves = apiFetch('/api/agent/catalog', { signal: leaving.signal });
    const stays = apiFetch('/api/agent/catalog');
    leaving.abort();
    await expect(leaves).rejects.toMatchObject({ name: 'AbortError' });
    expect([(await stays).status, callsTo('/api/agent/catalog').length, global.fetch.mock.calls[0][1].signal.aborted]).toEqual([200, 1, false]);
  });

  it('cancels the shared request once every caller waiting on it has left', async () => {
    global.fetch = vi.fn((_url, options) => new Promise((_resolve, reject) => { options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))); }));
    const first = new AbortController();
    const second = new AbortController();
    const waiting = [apiFetch('/api/agent/catalog', { signal: first.signal }), apiFetch('/api/agent/catalog', { signal: second.signal })].map(request => request.catch(error => error.name));
    first.abort();
    await Promise.resolve();
    expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(false);
    second.abort();
    expect([await Promise.all(waiting), global.fetch.mock.calls[0][1].signal.aborted]).toEqual([['AbortError', 'AbortError'], true]);
  });

  it('leaves nothing behind on a signal that outlives its reads', async () => {
    const lasting = new AbortController();
    const added = vi.spyOn(lasting.signal, 'addEventListener');
    const removed = vi.spyOn(lasting.signal, 'removeEventListener');
    for (let poll = 0; poll < 5; poll += 1) await apiFetch('/api/settings', { signal: lasting.signal, home: poll % 2 === 0 });
    await Promise.resolve();
    expect(added.mock.calls.length - removed.mock.calls.length).toBe(0);
  });

  it('does not hand a paired device the home server\'s answer', async () => {
    await apiFetch('/api/settings');
    setActiveEnvironment({ id: 'remote' });
    await apiFetch('/api/settings');
    expect(global.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/settings', '/api/environments/remote/proxy/api/settings']);
  });
});
