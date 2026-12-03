import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/auth', () => ({
  getAccessToken: vi.fn(() => 'token-1'), clearTokens: vi.fn(), refreshTokens: vi.fn(), getAuthInitializing: vi.fn(() => false),
  captureAuthScope: vi.fn(() => 'scope'), isAuthScopeCurrent: vi.fn(() => true),
}));
import { useCatalogAgents } from './useCatalogAgents';
import { notifyCatalogUpdated } from '../utils/catalogEvents';

const catalogCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/agent/catalog')).length;

describe('useCatalogAgents on the shared catalog read', () => {
  let agents;
  beforeEach(() => {
    agents = [{ id: 'claude' }];
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ agents }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  });

  it('shares one request between hooks mounted together, and reads again after the providers change', async () => {
    const first = renderHook(() => useCatalogAgents());
    const second = renderHook(() => useCatalogAgents());
    await waitFor(() => expect([first.result.current, second.result.current]).toEqual([[{ id: 'claude' }], [{ id: 'claude' }]]));
    expect(catalogCalls()).toBe(1);
    agents = [{ id: 'claude' }, { id: 'codex' }];
    act(() => notifyCatalogUpdated());
    await waitFor(() => expect(first.result.current).toEqual([{ id: 'claude' }, { id: 'codex' }]));
    expect(catalogCalls()).toBe(2);
  });
});
