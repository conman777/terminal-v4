import { describe, expect, it, vi } from 'vitest';
import { readLaunchThread, syncThreadLocation, threadLink } from './threadLink';

const SESSION = 'ss-0c4e8a1b-77d2-4f3a-9a10-5b6c7d8e9f01';

function fakeWindow(href) {
  const url = new URL(href);
  const replaceState = vi.fn();
  return {
    location: { href: url.href, origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash },
    history: { state: { keep: 1 }, replaceState },
    replaceState,
  };
}

describe('threadLink', () => {
  it('puts the session id, unmodified, in the thread parameter of the current origin', () => {
    expect(threadLink(SESSION, { href: 'https://mac.tail.ts.net:8443/' })).toBe(`https://mac.tail.ts.net:8443/?thread=${SESSION}`);
  });

  it('keeps other query parameters and the hash, and replaces an older thread parameter', () => {
    expect(threadLink(SESSION, { href: 'http://localhost:3030/?x=1&thread=old#pane' })).toBe(`http://localhost:3030/?x=1&thread=${SESSION}#pane`);
  });
});

describe('readLaunchThread', () => {
  it('reads the thread parameter and leaves the address bar alone', () => {
    const win = fakeWindow(`http://localhost:3030/?thread=${SESSION}&x=1`);
    expect([readLaunchThread(win), win.replaceState.mock.calls.length]).toEqual([SESSION, 0]);
  });

  it('returns null without a thread parameter', () => {
    expect(readLaunchThread(fakeWindow('http://localhost:3030/?x=1'))).toBe(null);
  });
});

describe('syncThreadLocation', () => {
  it('replaces the address with the thread link, keeping state, other parameters and the hash', () => {
    const win = fakeWindow('http://localhost:3030/?x=1#h');
    syncThreadLocation(SESSION, win);
    expect(win.replaceState.mock.calls).toEqual([[{ keep: 1 }, '', `/?x=1&thread=${SESSION}#h`]]);
  });

  it('removes only the thread parameter when no thread is active', () => {
    const win = fakeWindow(`http://localhost:3030/?x=1&thread=${SESSION}#h`);
    syncThreadLocation(null, win);
    expect(win.replaceState.mock.calls).toEqual([[{ keep: 1 }, '', '/?x=1#h']]);
  });

  it('does not touch history when the address already matches', () => {
    const withThread = fakeWindow(`http://localhost:3030/?thread=${SESSION}`);
    const without = fakeWindow('http://localhost:3030/?a=b%20c');
    syncThreadLocation(SESSION, withThread);
    syncThreadLocation(null, without);
    expect([withThread.replaceState.mock.calls.length, without.replaceState.mock.calls.length]).toEqual([0, 0]);
  });
});
