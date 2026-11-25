import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveEnvironment, setEnvironmentIdentity } from '../utils/remoteEnvironments';
vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));
vi.mock('../utils/auth', () => ({ getAccessToken: () => 'fixture-token', isAccessTokenExpired: () => false, refreshTokens: vi.fn(), captureAuthScope: () => ({ userId: 'claude-fixture', home: window.location.origin, session: 'fixture' }), isAuthScopeCurrent: () => true, subscribeAuth: () => () => {} }));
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
// Claude receipts have no turn ID: a Claude turn is identified by its user message.
const receipt = requestId => ({ status: 'accepted', requestId, messageId: 'claude-user', acceptedSeq: 3 });
const inputCalls = () => apiFetch.mock.calls.filter(([url, options]) => url.endsWith('/input') && options?.method === 'POST');

describe('Claude chat send receipts', () => {
  beforeEach(() => { localStorage.clear(); setEnvironmentIdentity('claude-fixture'); setActiveEnvironment(null); apiFetch.mockReset(); Socket.instances = []; globalThis.WebSocket = Socket; });
  afterEach(() => { setEnvironmentIdentity(null); globalThis.WebSocket = originalSocket; });

  it('sends a client request ID and merges the journaled message into the accepted one', async () => {
    apiFetch.mockImplementation(async (_url, options) => ({ ok: true, status: 202, json: async () => receipt(options.body.requestId) }));
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-claude-receipt', active: true, provider: 'claude' }));
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await result.current.sendMessage('Inspect this project'); });
    const requestId = inputCalls()[0][1].body.requestId;
    act(() => emit({ type: 'message_completed', role: 'user', content: 'Inspect this project', messageId: 'claude-user', seq: 3 }));
    expect({ body: inputCalls()[0][1].body, messages: result.current.messages.map(({ role, content, requestId: id, messageId }) => ({ role, content, requestId: id, messageId })) }).toEqual({
      body: { text: 'Inspect this project\n', fallbackToMessage: true, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i) },
      messages: [{ role: 'user', content: 'Inspect this project', requestId, messageId: 'claude-user' }],
    });
  });

  it('retries an unconfirmed send with the same request ID and accepts the saved receipt without posting again', async () => {
    let lookups = 0;
    apiFetch.mockImplementation(async (url, options) => {
      if (url.includes('/requests/')) {
        lookups += 1;
        const requestId = inputCalls()[0][1].body.requestId;
        return lookups === 1 ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, status: 200, json: async () => receipt(requestId) };
      }
      if (options?.method === 'POST') throw new TypeError('Failed to fetch');
      return { ok: true, json: async () => ({}) };
    });
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-claude-retry', active: true, provider: 'claude' }));
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await expect(result.current.sendMessage('Run the tests')).rejects.toThrow('Retry this draft'); });
    await act(async () => { await result.current.sendMessage('Run the tests'); });
    const requestId = inputCalls()[0][1].body.requestId;
    expect({ posts: inputCalls().length, lookups: apiFetch.mock.calls.filter(([url]) => url.includes('/requests/')).map(([url]) => url), messages: result.current.messages.map(({ content, requestId: id }) => ({ content, requestId: id })) }).toEqual({
      posts: 1,
      lookups: [`/api/structured/sessions/ss-claude-retry/requests/${requestId}`, `/api/structured/sessions/ss-claude-retry/requests/${requestId}`],
      messages: [{ content: 'Run the tests', requestId }],
    });
  });

  it('accepts a send from an older host that returns no Claude receipt', async () => {
    apiFetch.mockImplementation(async () => ({ ok: true, status: 202, json: async () => ({ status: 'accepted' }) }));
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-claude-old-host', active: true, provider: 'claude' }));
    await act(async () => { await Promise.resolve(); });
    let outcome;
    await act(async () => { outcome = await result.current.sendMessage('Inspect this project'); });
    act(() => emit({ type: 'message_completed', role: 'user', content: 'Inspect this project', messageId: 'old-host-user', seq: 1 }));
    expect({ accepted: outcome.accepted, error: result.current.actionError, messages: result.current.messages.map(({ role, content, messageId }) => ({ role, content, messageId })) }).toEqual({
      accepted: true, error: '', messages: [{ role: 'user', content: 'Inspect this project', messageId: 'old-host-user' }],
    });
  });

  it('sends a rejected Claude message again with a new request ID instead of reusing its receipt', async () => {
    let posts = 0;
    apiFetch.mockImplementation(async (url, options) => {
      if (url.includes('/requests/')) return { ok: true, status: 200, json: async () => receipt(inputCalls()[0][1].body.requestId) };
      posts += 1;
      return posts === 1
        ? { ok: false, status: 409, json: async () => ({ error: 'Could not start Claude' }) }
        : { ok: true, status: 202, json: async () => ({ ...receipt(options.body.requestId), messageId: 'claude-retry' }) };
    });
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-claude-launch-failed', active: true, provider: 'claude' }));
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await expect(result.current.sendMessage('Run the tests')).rejects.toThrow('Could not start Claude'); });
    await act(async () => { await result.current.sendMessage('Run the tests'); });
    const [first, second] = inputCalls().map(([, options]) => options.body.requestId);
    expect({ posts: inputCalls().length, distinct: first !== second, lookups: apiFetch.mock.calls.filter(([url]) => url.includes('/requests/')).length })
      .toEqual({ posts: 2, distinct: true, lookups: 0 });
  });

  it('shows a Claude turn recovered after a server restart as finished', async () => {
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-claude-recovered', active: true, provider: 'claude' }));
    await act(async () => { await Promise.resolve(); });
    act(() => {
      emit({ type: 'session_started', sessionId: 'claude-thread', provider: 'claude', seq: 1 });
      emit({ type: 'tool_started', toolCallId: 'call-1', toolName: 'Bash', toolInput: {}, seq: 2 });
      emit({ type: 'approval_required', approvalId: 'approval-1', toolName: 'Bash', toolInput: {}, description: 'Claude wants to use Bash.', seq: 3 });
      emit({ type: 'approval_resolved', approvalId: 'approval-1', turnId: '', approved: false, reason: 'Session restarted', seq: 4 });
      emit({ type: 'session_ended', sessionId: 'claude-thread', reason: 'interrupted', seq: 5 });
    });
    expect({ streaming: result.current.isStreaming, approval: result.current.pendingApproval, tools: result.current.currentToolCalls, status: result.current.turnStatus })
      .toEqual({ streaming: false, approval: null, tools: [], status: 'idle' });
  });

  it('keeps the legacy streaming lifecycle for Claude turns', async () => {
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-claude-stream', active: true, provider: 'claude' }));
    await act(async () => { await Promise.resolve(); });
    act(() => emit({ type: 'session_started', sessionId: 'ss-claude-stream', provider: 'claude', seq: 1 }));
    act(() => emit({ type: 'message_completed', role: 'assistant', content: 'Done.', seq: 2 }));
    const midTurn = result.current.isStreaming;
    act(() => emit({ type: 'session_ended', reason: 'completed', seq: 3 }));
    expect({ midTurn, ended: result.current.isStreaming }).toEqual({ midTurn: true, ended: false });
  });
});
