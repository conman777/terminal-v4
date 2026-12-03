import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBrowserApprovals } from './useBrowserApprovals';
import { useSessionBrowserApprovals } from './useSessionBrowserApprovals';
import { setUser } from '../utils/auth';
import { setActiveEnvironment, setEnvironmentIdentity } from '../utils/remoteEnvironments';

const ports = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('../utils/api', () => ({ apiFetch: ports.apiFetch }));
vi.mock('../utils/apiBase', () => ({ resolveHomeApiUrl: path => `https://home.test/${path.replace(/^\//, '')}` }));
const answer = requests => ({ ok: true, status: 200, json: async () => ({ requests }) });
const reads = () => ports.apiFetch.mock.calls.filter(([url, options]) => url === '/api/workspace-browser/approvals' && !options?.method).length;
const run = async ms => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

describe('the app and the open thread watching the same browser approvals', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setUser({ id: 'account-a' }); setEnvironmentIdentity('account-a', 'https://home.test/'); setActiveEnvironment(null);
    ports.apiFetch.mockReset();
    ports.apiFetch.mockImplementation(async () => answer([]));
  });
  afterEach(() => { vi.useRealTimers(); setEnvironmentIdentity(null); setActiveEnvironment(null); });

  it('asks the server once per idle round, not once per watcher', async () => {
    renderHook(() => useBrowserApprovals(true, 2500, 10000));
    await run(4000);
    renderHook(() => useSessionBrowserApprovals({ sessionId: 'ss-1', enabled: true, canDecide: true, busy: false }));
    await run(36000);
    // Two watchers asking every 10 seconds for 40 seconds: five reads, where one each would be about nine.
    expect(reads()).toBeLessThanOrEqual(5);
    expect(reads()).toBeGreaterThanOrEqual(4);
  });

  it('gives both watchers the same pending request, and keeps asking fast while one is pending', async () => {
    ports.apiFetch.mockImplementation(async () => answer([{ id: 'r1', label: 'codex:ss-1:nonce', name: 'browser_tabs', arguments: {}, target: {} }]));
    const app = renderHook(() => useBrowserApprovals(true, 2500, 10000));
    const thread = renderHook(() => useSessionBrowserApprovals({ sessionId: 'ss-1', enabled: true, canDecide: true, busy: true }));
    await run(5);
    expect([app.result.current.map(request => request.id), thread.result.current.requests.map(request => request.id)]).toEqual([['r1'], ['r1']]);
    const after = reads();
    await run(2500);
    expect(reads() - after).toBeGreaterThanOrEqual(1);
    expect(reads() - after).toBeLessThanOrEqual(6);
  });
});
