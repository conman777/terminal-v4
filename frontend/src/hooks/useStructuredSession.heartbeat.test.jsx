import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveEnvironment } from '../utils/remoteEnvironments';
vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));
vi.mock('../utils/auth', () => ({ getAccessToken: () => 'fixture-token', isAccessTokenExpired: () => false, refreshTokens: vi.fn() }));
const windowState = { active: true, listener: null };
vi.mock('../utils/windowActivity', () => ({
  isWindowActive: () => windowState.active,
  subscribeWindowActivity: listener => { windowState.listener = listener; return () => { windowState.listener = null; }; },
}));
import { useStructuredSession } from './useStructuredSession';

class Socket {
  static instances = [];
  constructor(url) { this.url = url; Socket.instances.push(this); }
  close() { this.closed = true; this.onclose?.({ code: 1000 }); }
}
const originalSocket = globalThis.WebSocket;
const send = (socket, data) => act(() => { socket.onmessage({ data: JSON.stringify(data) }); });
const heartbeat = socket => send(socket, { __terminal_meta: true, type: 'heartbeat' });
const event = (socket, seq) => send(socket, { __terminal_meta: true, type: 'structured_event', event: { type: 'message_completed', role: 'assistant', content: `Reply ${seq}`, seq } });
const lastSeq = socket => new URL(socket.url).searchParams.get('last_seq');

describe('structured conversation heartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    setActiveEnvironment(null); Socket.instances = []; globalThis.WebSocket = Socket;
    windowState.active = true;
  });
  afterEach(() => { vi.useRealTimers(); globalThis.WebSocket = originalSocket; });

  it('reconnects from the last event when a heartbeat-capable socket goes silent', async () => {
    const { result } = renderHook(() => useStructuredSession({ sessionId: 'ss-heartbeat', active: true, runtime: 'codex' }));
    await act(async () => { await Promise.resolve(); });
    const first = Socket.instances[0];
    act(() => first.onopen?.());
    heartbeat(first);
    event(first, 1);
    await act(async () => { vi.advanceTimersByTime(60_000); await Promise.resolve(); });
    expect({ sockets: Socket.instances.length, firstClosed: first.closed, resumeFrom: lastSeq(Socket.instances.at(-1)), messages: result.current.messages.map(message => message.content) })
      .toEqual({ sockets: 2, firstClosed: true, resumeFrom: '1', messages: ['Reply 1'] });
  });

  it('keeps a socket open while heartbeats keep arriving', async () => {
    renderHook(() => useStructuredSession({ sessionId: 'ss-heartbeat-live', active: true, runtime: 'codex' }));
    await act(async () => { await Promise.resolve(); });
    const socket = Socket.instances[0];
    for (let beat = 0; beat < 6; beat += 1) {
      heartbeat(socket);
      await act(async () => { vi.advanceTimersByTime(20_000); await Promise.resolve(); });
    }
    expect({ sockets: Socket.instances.length, closed: Boolean(socket.closed) }).toEqual({ sockets: 1, closed: false });
  });

  it('never times out a host that does not send heartbeats', async () => {
    renderHook(() => useStructuredSession({ sessionId: 'ss-heartbeat-legacy', active: true, runtime: 'codex' }));
    await act(async () => { await Promise.resolve(); });
    event(Socket.instances[0], 1);
    await act(async () => { vi.advanceTimersByTime(180_000); await Promise.resolve(); });
    expect(Socket.instances.length).toBe(1);
  });

  it('replaces a stale socket as soon as a hidden page becomes visible again', async () => {
    renderHook(() => useStructuredSession({ sessionId: 'ss-heartbeat-hidden', active: true, runtime: 'codex' }));
    await act(async () => { await Promise.resolve(); });
    const first = Socket.instances[0];
    heartbeat(first);
    event(first, 7);
    await act(async () => { windowState.active = false; windowState.listener?.(false); });
    vi.setSystemTime(Date.now() + 120_000);
    // The visibility handlers run before React re-renders with the new activity state.
    await act(async () => { windowState.active = true; windowState.listener?.(true); document.dispatchEvent(new Event('visibilitychange')); await Promise.resolve(); });
    expect({ sockets: Socket.instances.length, firstClosed: first.closed, resumeFrom: lastSeq(Socket.instances.at(-1)) }).toEqual({ sockets: 2, firstClosed: true, resumeFrom: '7' });
  });

  it.each(['visibilitychange', 'pageshow', 'online'])('checks a stale socket immediately on %s', async name => {
    renderHook(() => useStructuredSession({ sessionId: `ss-heartbeat-${name}`, active: true, runtime: 'codex' }));
    await act(async () => { await Promise.resolve(); });
    const first = Socket.instances[0];
    heartbeat(first);
    event(first, 4);
    // A suspended phone runs no timers; only the wall clock moves.
    vi.setSystemTime(Date.now() + 50_000);
    await act(async () => { (name === 'visibilitychange' ? document : window).dispatchEvent(new Event(name)); await Promise.resolve(); });
    expect({ sockets: Socket.instances.length, resumeFrom: lastSeq(Socket.instances.at(-1)) }).toEqual({ sockets: 2, resumeFrom: '4' });
  });
});
