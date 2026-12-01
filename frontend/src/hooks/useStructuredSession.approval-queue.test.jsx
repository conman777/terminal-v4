import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveEnvironment } from '../utils/remoteEnvironments';
vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));
vi.mock('../utils/auth', () => ({ getAccessToken: () => 'fixture-token', isAccessTokenExpired: () => false, refreshTokens: vi.fn() }));
vi.mock('../utils/windowActivity', () => ({ isWindowActive: () => true, subscribeWindowActivity: () => () => {} }));
import { apiFetch } from '../utils/api';
import { useStructuredSession } from './useStructuredSession';

class Socket {
  static instances = [];
  constructor() { Socket.instances.push(this); }
  close() { this.onclose?.({ code: 1000 }); }
}
const originalSocket = globalThis.WebSocket;
const emit = event => Socket.instances.at(-1).onmessage({ data: JSON.stringify({ __terminal_meta: true, type: 'structured_event', event }) });
const asks = (approvalId, command, seq) => ({ type: 'approval_required', approvalId, toolName: 'Bash', toolInput: { command }, seq });
const resolves = (approvalId, approved = true) => ({ type: 'approval_resolved', approvalId, approved });
const ids = list => list.map(approval => approval.approvalId);

describe('pending approvals queue', () => {
  beforeEach(() => { setActiveEnvironment(null); apiFetch.mockReset(); Socket.instances = []; globalThis.WebSocket = Socket; });
  afterEach(() => { globalThis.WebSocket = originalSocket; });

  async function open(sessionId) {
    const view = renderHook(() => useStructuredSession({ sessionId, active: true, runtime: 'claude' }));
    await act(async () => { await Promise.resolve(); });
    return view;
  }

  it('keeps every approval, oldest first, and shows the oldest', async () => {
    const { result } = await open('ss-queue-order');
    act(() => { emit(asks('a1', 'ls', 1)); emit(asks('a2', 'pwd', 2)); emit(asks('a3', 'whoami', 3)); });
    expect([result.current.pendingApproval.approvalId, ids(result.current.pendingApprovals)]).toEqual(['a1', ['a1', 'a2', 'a3']]);
  });

  it('shows the next approval once the oldest is resolved, and resolves a waiting one by id', async () => {
    const { result } = await open('ss-queue-resolve');
    act(() => { emit(asks('a1', 'ls', 1)); emit(asks('a2', 'pwd', 2)); emit(asks('a3', 'whoami', 3)); });
    act(() => emit(resolves('a2', false)));
    expect(ids(result.current.pendingApprovals)).toEqual(['a1', 'a3']);
    act(() => emit(resolves('a1')));
    expect([result.current.pendingApproval.approvalId, ids(result.current.pendingApprovals)]).toEqual(['a3', ['a3']]);
    act(() => emit(resolves('a3')));
    expect([result.current.pendingApproval, result.current.pendingApprovals]).toEqual([null, []]);
  });

  it('answering the shown approval sends its id and then shows the next one', async () => {
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const { result } = await open('ss-queue-answer');
    act(() => { emit(asks('a1', 'ls', 1)); emit(asks('a2', 'pwd', 2)); });
    await act(async () => { await result.current.approve(true, result.current.pendingApproval); });
    const body = apiFetch.mock.calls.at(-1)[1].body;
    expect([body.approvalId, result.current.pendingApproval.approvalId, ids(result.current.pendingApprovals)]).toEqual(['a1', 'a2', ['a2']]);
  });

  it('does not duplicate an approval the server sends again', async () => {
    const { result } = await open('ss-queue-repeat');
    act(() => { emit(asks('a1', 'ls', 1)); emit(asks('a2', 'pwd', 2)); emit(asks('a2', 'pwd', 2)); });
    expect(ids(result.current.pendingApprovals)).toEqual(['a1', 'a2']);
  });

  it('clears the whole queue when the session ends', async () => {
    const { result } = await open('ss-queue-ended');
    act(() => { emit(asks('a1', 'ls', 1)); emit(asks('a2', 'pwd', 2)); });
    act(() => emit({ type: 'session_ended', reason: 'interrupted' }));
    expect([result.current.pendingApproval, result.current.pendingApprovals]).toEqual([null, []]);
  });
});
