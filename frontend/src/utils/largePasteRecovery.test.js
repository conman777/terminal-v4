import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLargePasteRecovery } from './largePasteRecovery';

afterEach(() => vi.useRealTimers());

describe('large paste storage open', () => {
  it('times out a hung open and closes any late connection', async () => {
    vi.useFakeTimers();
    const request = {}, close = vi.fn();
    const store = createLargePasteRecovery({ scope: ['owner', 'http://localhost', 'home', 'thread'], isCurrent: () => true, indexedDB: { open: () => request } });
    const result = expect(store.read()).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10000); await result;
    request.result = { close }; request.onsuccess();
    expect(close).toHaveBeenCalledOnce();
    store.close();
  });
});
