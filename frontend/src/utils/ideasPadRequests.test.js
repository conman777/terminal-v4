import { describe, expect, it, vi } from 'vitest';
import { registerIdeasPad, requestIdeasPad } from './ideasPadRequests';

describe('requestIdeasPad', () => {
  it('opens the most recently registered pad for the thread and reports unhandled requests', () => {
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = registerIdeasPad('thread-a', first);
    const stopSecond = registerIdeasPad('thread-a', second);
    const handled = [requestIdeasPad('thread-a'), requestIdeasPad('thread-b')];
    stopSecond();
    requestIdeasPad('thread-a');
    stopFirst();
    expect([handled, first.mock.calls.length, second.mock.calls.length, requestIdeasPad('thread-a')]).toEqual([[true, false], 1, 1, false]);
  });
});
