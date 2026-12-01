import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useThreadLocation } from './useThreadLocation';

const A = 'ss-aaaaaaaa-0000-4000-8000-000000000001';
const B = 'ss-bbbbbbbb-0000-4000-8000-000000000002';
const missing = 'ss-dddddddd-0000-4000-8000-00000000000d';

function visit(search) { window.history.replaceState({ keep: true }, '', `/${search}`); }
const thread = () => new URL(window.location.href).searchParams.get('thread');

describe('useThreadLocation', () => {
  let replaceState;
  beforeEach(() => { visit(''); replaceState = vi.spyOn(window.history, 'replaceState'); });
  afterEach(() => { replaceState.mockRestore(); visit(''); });

  it('follows the active thread without adding history entries or writing on rerender', () => {
    const push = vi.spyOn(window.history, 'pushState');
    const { rerender } = renderHook(props => useThreadLocation(props), { initialProps: { threadId: A, ready: true, open: vi.fn() } });
    expect(thread()).toBe(A);
    rerender({ threadId: A, ready: true, open: vi.fn() });
    rerender({ threadId: A, ready: true, open: vi.fn() });
    expect(replaceState).toHaveBeenCalledTimes(1);
    rerender({ threadId: B, ready: true, open: vi.fn() });
    expect([thread(), replaceState.mock.calls.length, push.mock.calls.length, window.history.state]).toEqual([B, 2, 0, { keep: true }]);
    push.mockRestore();
  });

  it('removes the thread parameter when no thread is active, keeping other parameters', () => {
    visit('?x=1');
    const { rerender } = renderHook(props => useThreadLocation(props), { initialProps: { threadId: A, ready: true, open: vi.fn() } });
    expect(window.location.search).toBe(`?x=1&thread=${A}`);
    rerender({ threadId: null, ready: true, open: vi.fn() });
    expect(window.location.search).toBe('?x=1');
  });

  it('opens the launch thread once sessions are ready and keeps the parameter', async () => {
    visit(`?thread=${B}`);
    let finish;
    const open = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const { rerender } = renderHook(props => useThreadLocation(props), { initialProps: { threadId: A, ready: false, open } });
    expect([open.mock.calls.length, thread()]).toEqual([0, B]);
    rerender({ threadId: A, ready: true, open });
    await waitFor(() => expect(open.mock.calls).toEqual([[B]]));
    rerender({ threadId: B, ready: true, open });
    await act(async () => { finish(); });
    expect([open.mock.calls.length, thread()]).toEqual([1, B]);
  });

  it('keeps the launch link while the open is still in flight, even when the active thread is another one', async () => {
    visit(`?thread=${B}`);
    let finish;
    const open = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    renderHook(props => useThreadLocation(props), { initialProps: { threadId: A, ready: true, open } });
    await waitFor(() => expect(open).toHaveBeenCalled());
    expect(thread()).toBe(B);
    await act(async () => { finish(); });
  });

  it('drops the parameter and falls back to the current thread when the id is unknown', async () => {
    visit(`?x=1&thread=${missing}`);
    const open = vi.fn().mockRejectedValue(new Error('Failed to update structured thread metadata (404)'));
    renderHook(props => useThreadLocation(props), { initialProps: { threadId: A, ready: true, open } });
    await waitFor(() => expect(thread()).toBe(A));
    expect(open.mock.calls).toEqual([[missing]]);
    expect(window.location.search).toBe(`?x=1&thread=${A}`);
  });

  it('falls back to the start state when the unknown id leaves no active thread', async () => {
    visit(`?thread=${missing}`);
    const open = vi.fn().mockRejectedValue(new Error('404'));
    renderHook(props => useThreadLocation(props), { initialProps: { threadId: null, ready: true, open } });
    await waitFor(() => expect(window.location.search).toBe(''));
  });

  it('does not open anything when there is no launch parameter', () => {
    const open = vi.fn();
    renderHook(props => useThreadLocation(props), { initialProps: { threadId: A, ready: true, open } });
    expect(open).not.toHaveBeenCalled();
  });
});
