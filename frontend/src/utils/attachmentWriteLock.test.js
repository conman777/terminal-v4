import { afterEach, describe, expect, it, vi } from 'vitest';

vi.unmock('./attachmentWriteLock');

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

describe('withAttachmentWriteLock', () => {
  it('times out a hung open, closes a late connection, and retries on the next selection', async () => {
    vi.useFakeTimers();
    const request = {}, close = vi.fn();
    const open = vi.fn(() => request);
    vi.stubGlobal('indexedDB', { open });
    const { withAttachmentWriteLock } = await import('./attachmentWriteLock');
    const action = vi.fn();
    const result = expect(withAttachmentWriteLock(action)).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10000); await result;
    request.result = { close }; request.onsuccess();
    expect(close).toHaveBeenCalledOnce();
    const retry = expect(withAttachmentWriteLock(action)).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10000); await retry;
    expect(open).toHaveBeenCalledTimes(2);
    expect(action).not.toHaveBeenCalled();
  });

  it('reopens after a cached connection closes', async () => {
    const connections = [];
    vi.stubGlobal('indexedDB', { open: vi.fn(() => {
      const request = {};
      queueMicrotask(() => {
        const db = { close: vi.fn(), transaction: () => {
          const get = {}, tx = { objectStore: () => ({ get: () => get }) };
          queueMicrotask(() => { get.onsuccess(); tx.oncomplete(); });
          return tx;
        } };
        connections.push(db); request.result = db; request.onsuccess();
      });
      return request;
    }) });
    const { withAttachmentWriteLock } = await import('./attachmentWriteLock');
    await expect(withAttachmentWriteLock(() => 'first')).resolves.toBe('first');
    connections[0].onclose();
    await expect(withAttachmentWriteLock(() => 'second')).resolves.toBe('second');
    expect(indexedDB.open).toHaveBeenCalledTimes(2);
  });

  function fakeDatabase() {
    const connections = [];
    vi.stubGlobal('indexedDB', { open: vi.fn(() => {
      const request = {};
      queueMicrotask(() => {
        const db = { close: vi.fn(), transaction: () => {
          const get = {}, tx = { objectStore: () => ({ get: () => get }) };
          tx.abort = () => { tx.aborting = true; queueMicrotask(() => tx.onabort()); };
          queueMicrotask(() => { get.onsuccess(); if (!tx.aborting) tx.oncomplete(); });
          return tx;
        } };
        connections.push(db); request.result = db; request.onsuccess();
      });
      return request;
    }) });
    return connections;
  }

  it('keeps the shared connection open when the caller\'s action throws', async () => {
    const connections = fakeDatabase();
    const { withAttachmentWriteLock } = await import('./attachmentWriteLock');
    await expect(withAttachmentWriteLock(() => { throw new Error('bad selection'); })).rejects.toThrow('bad selection');
    await expect(withAttachmentWriteLock(() => 'next')).resolves.toBe('next');
    expect([indexedDB.open.mock.calls.length, connections[0].close.mock.calls.length]).toEqual([1, 0]);
  });

  it('keeps the shared connection open when the action returns a promise', async () => {
    const connections = fakeDatabase();
    const { withAttachmentWriteLock } = await import('./attachmentWriteLock');
    await expect(withAttachmentWriteLock(async () => 'late')).rejects.toThrow('must be synchronous');
    await expect(withAttachmentWriteLock(() => 'next')).resolves.toBe('next');
    expect([indexedDB.open.mock.calls.length, connections[0].close.mock.calls.length]).toEqual([1, 0]);
  });

  it('drops the connection when the database aborts the transaction itself', async () => {
    const connections = fakeDatabase();
    vi.stubGlobal('indexedDB', { open: vi.fn(() => {
      const request = {};
      queueMicrotask(() => {
        const db = { close: vi.fn(), transaction: () => { const tx = { objectStore: () => ({ get: () => ({}) }) }; queueMicrotask(() => tx.onabort()); return tx; } };
        connections.push(db); request.result = db; request.onsuccess();
      });
      return request;
    }) });
    const { withAttachmentWriteLock } = await import('./attachmentWriteLock');
    await expect(withAttachmentWriteLock(() => 'x')).rejects.toThrow('coordination failed');
    expect(connections[0].close).toHaveBeenCalledOnce();
  });
});
