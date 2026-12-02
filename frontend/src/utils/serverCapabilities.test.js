import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOOK_ONLY_API_LEVEL,
  REQUIRED_API_LEVEL,
  checkServerInfo,
  dismissBanner,
  getServerInfo,
  installServerLevelChecks,
  isBannerDismissed,
  isServerOlderThanScreen,
  parseServerInfo,
  resetServerCapabilitiesForTests,
  serverSupports,
} from './serverCapabilities';
import { setActiveEnvironment } from './remoteEnvironments';

const answer = body => vi.fn(async () => ({ ok: true, json: async () => body }));

beforeEach(() => {
  resetServerCapabilitiesForTests();
  sessionStorage.clear();
  setActiveEnvironment(null);
});
afterEach(() => vi.useRealTimers());

describe('parseServerInfo', () => {
  it('reads the level, commit and build time, and treats a missing or invalid level as 0', () => {
    expect([
      parseServerInfo({ status: 'ok', apiLevel: 2, gitSha: 'abc123', builtAt: '2026-12-01T19:47:28Z' }),
      parseServerInfo({ status: 'ok' }),
      parseServerInfo({ apiLevel: '2' }),
      parseServerInfo({ apiLevel: 1.5, gitSha: 7 }),
      parseServerInfo(null),
    ]).toEqual([
      { apiLevel: 2, gitSha: 'abc123', builtAt: '2026-12-01T19:47:28Z' },
      { apiLevel: 0, gitSha: '', builtAt: '' },
      { apiLevel: 2, gitSha: '', builtAt: '' },
      { apiLevel: 0, gitSha: '', builtAt: '' },
      { apiLevel: 0, gitSha: '', builtAt: '' },
    ]);
  });
});

describe('serverSupports', () => {
  it('is false until the server has answered, then follows its level', async () => {
    const before = serverSupports(2);
    await checkServerInfo({ fetcher: answer({ status: 'ok', apiLevel: 2 }), force: true });
    expect([before, serverSupports(1), serverSupports(2), serverSupports(3)]).toEqual([false, true, true, false]);
  });

  it('treats a server without apiLevel as older than every level', async () => {
    await checkServerInfo({ fetcher: answer({ status: 'ok' }), force: true });
    expect([serverSupports(1), isServerOlderThanScreen()]).toEqual([false, true]);
  });
});

describe('isServerOlderThanScreen', () => {
  it('is false while unknown, after a failed check, and for a server at or above the required level', async () => {
    const unknown = isServerOlderThanScreen();
    await checkServerInfo({ fetcher: vi.fn(async () => { throw new Error('offline'); }), force: true });
    const failed = isServerOlderThanScreen();
    await checkServerInfo({ fetcher: answer({ apiLevel: REQUIRED_API_LEVEL }), force: true });
    const current = isServerOlderThanScreen();
    await checkServerInfo({ fetcher: answer({ apiLevel: REQUIRED_API_LEVEL + 1 }), force: true });
    expect([unknown, failed, current, isServerOlderThanScreen()]).toEqual([false, false, false, false]);
  });

  it('is true for a lower level and carries the server build time', async () => {
    await checkServerInfo({ fetcher: answer({ apiLevel: REQUIRED_API_LEVEL - 1, builtAt: '2026-10-01T00:00:00Z' }), force: true });
    expect([isServerOlderThanScreen(), getServerInfo().builtAt]).toEqual([true, '2026-10-01T00:00:00Z']);
  });
});

describe('look-only level', () => {
  it('is offered from level 3 while a level 2 server is still accepted by the screen', async () => {
    const levels = [];
    for (const apiLevel of [2, 3, 4]) {
      await checkServerInfo({ fetcher: answer({ apiLevel }), force: true });
      levels.push([serverSupports(LOOK_ONLY_API_LEVEL), isServerOlderThanScreen()]);
    }
    expect([LOOK_ONLY_API_LEVEL, REQUIRED_API_LEVEL, levels]).toEqual([3, 2, [[false, false], [true, false], [true, false]]]);
  });
});

describe('checkServerInfo', () => {
  it('asks again only after five minutes unless forced, and shares a request already in flight', async () => {
    const fetcher = answer({ apiLevel: 2 });
    let at = 1_000_000;
    const now = () => at;
    await checkServerInfo({ fetcher, now });
    at += 4 * 60_000;
    await checkServerInfo({ fetcher, now });
    at += 61_000;
    await checkServerInfo({ fetcher, now });
    await checkServerInfo({ fetcher, now, force: true });
    const slow = vi.fn(() => new Promise(() => {}));
    resetServerCapabilitiesForTests();
    checkServerInfo({ fetcher: slow, now, force: true });
    checkServerInfo({ fetcher: slow, now, force: true });
    expect([fetcher.mock.calls.length, slow.mock.calls.length]).toEqual([3, 1]);
  });

  it('keeps what it knew when the server answers with an error status', async () => {
    await checkServerInfo({ fetcher: answer({ apiLevel: 2 }), force: true });
    await checkServerInfo({ fetcher: vi.fn(async () => ({ ok: false })), force: true });
    expect(serverSupports(2)).toBe(true);
  });

  it('forgets the answer of one environment when another is active', async () => {
    await checkServerInfo({ fetcher: answer({ apiLevel: 2 }), force: true });
    setActiveEnvironment({ id: 'other-device' });
    expect(serverSupports(2)).toBe(false);
  });
});

describe('installServerLevelChecks', () => {
  it('checks on load and on focus, at most once per five minutes, and not while hidden', async () => {
    const fetcher = answer({ apiLevel: 2 });
    let at = 5_000_000;
    const stop = installServerLevelChecks({ fetcher, now: () => at });
    await vi.waitFor(() => expect(getServerInfo().known).toBe(true));
    window.dispatchEvent(new Event('focus'));
    const withinTheGap = fetcher.mock.calls.length;
    at += 6 * 60_000;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    window.dispatchEvent(new Event('focus'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(getServerInfo().known).toBe(true));
    stop();
    at += 6 * 60_000;
    window.dispatchEvent(new Event('focus'));
    expect([withinTheGap, fetcher.mock.calls.length]).toEqual([1, 2]);
  });
});

describe('dismissBanner', () => {
  it('is remembered for the session and not before', () => {
    const before = isBannerDismissed();
    dismissBanner();
    expect([before, isBannerDismissed(), sessionStorage.getItem('terminal-v4-server-banner-dismissed')]).toEqual([false, true, '1']);
  });

  it('still holds for this page when session storage is unavailable', () => {
    const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
    dismissBanner(broken);
    expect(isBannerDismissed(broken)).toBe(true);
  });
});
