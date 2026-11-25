import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveEnvironment } from '../utils/remoteEnvironments';
vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));
vi.mock('../utils/auth', () => ({ getAccessToken: () => 'fixture-token', isAccessTokenExpired: () => false, refreshTokens: vi.fn() }));
vi.mock('../utils/windowActivity', () => ({ isWindowActive: () => true, subscribeWindowActivity: () => () => {} }));
import { useStructuredSession } from './useStructuredSession';

class Socket {
  static instances = [];
  constructor() { Socket.instances.push(this); }
  close() { this.onclose?.({ code: 1000 }); }
}
const originalSocket = globalThis.WebSocket;
const emit = event => act(() => { Socket.instances.at(-1).onmessage({ data: JSON.stringify({ __terminal_meta: true, type: 'structured_event', event }) }); });

describe('approval expiry', () => {
  beforeEach(() => { setActiveEnvironment(null); Socket.instances = []; globalThis.WebSocket = Socket; });
  afterEach(() => { globalThis.WebSocket = originalSocket; });

  it.each([['claude', { provider: 'claude' }], ['v4', { runtime: 'v4' }]])('shows an expired %s approval as expired, not declined', async (_name, props) => {
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-expiry', active: true, ...props }));
    await act(async () => { await Promise.resolve(); });
    emit({ type: 'approval_required', seq: 1, approvalId: 'approval-1', toolName: 'Bash', toolInput: { command: 'ls' }, description: 'Claude wants to use Bash.' });
    emit({ type: 'approval_resolved', seq: 2, approvalId: 'approval-1', turnId: '', approved: false, reason: 'Approval expired' });
    expect({ pending: result.current.pendingApproval, notices: result.current.messages.map(({ role, content }) => ({ role, content })) }).toEqual({
      pending: null,
      notices: [{ role: 'error', content: 'The Bash approval expired before anyone answered it. Ask again if it is still needed.' }],
    });
  });

  it('adds no notice for a decision the user made', async () => {
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-declined', active: true, provider: 'claude' }));
    await act(async () => { await Promise.resolve(); });
    emit({ type: 'approval_required', seq: 1, approvalId: 'approval-1', toolName: 'Bash', toolInput: {}, description: 'Claude wants to use Bash.' });
    emit({ type: 'approval_resolved', seq: 2, approvalId: 'approval-1', turnId: '', approved: false });
    expect({ pending: result.current.pendingApproval, messages: result.current.messages }).toEqual({ pending: null, messages: [] });
  });
});
