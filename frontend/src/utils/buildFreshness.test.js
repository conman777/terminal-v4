import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildFreshReloadUrl,
  getCurrentMainScriptPath,
  installBuildFreshnessReloader,
  normalizeAssetPath,
  shouldReloadForBuild,
} from './buildFreshness';

describe('buildFreshness', () => {
  it('finds the currently loaded Vite entry script', () => {
    const documentRef = document.implementation.createHTMLDocument();
    const vendor = documentRef.createElement('script');
    vendor.src = '/assets/vendor-react.js';
    const main = documentRef.createElement('script');
    main.src = '/assets/index-OLD123.js';
    documentRef.body.append(vendor, main);

    expect(getCurrentMainScriptPath(documentRef, 'https://example.test/app')).toBe('/assets/index-OLD123.js');
  });

  it('detects stale clients when the server reports a different entry script', () => {
    expect(shouldReloadForBuild('/assets/index-OLD123.js', {
      mainScript: '/assets/index-NEW456.js'
    })).toBe(true);

    expect(shouldReloadForBuild('/assets/index-NEW456.js', {
      mainScript: '/assets/index-NEW456.js'
    })).toBe(false);
  });

  it('builds a cache-busting reload URL for mobile Safari', () => {
    const locationRef = new URL('https://example.test/terminal?thread=1');
    const reloadUrl = buildFreshReloadUrl(locationRef, '/assets/index-NEW456.js');

    expect(reloadUrl).toContain('https://example.test/terminal?thread=1');
    expect(reloadUrl).toContain('_v4_build=');
    expect(normalizeAssetPath('https://example.test/assets/index-NEW456.js')).toBe('/assets/index-NEW456.js');
  });
});

describe('installBuildFreshnessReloader', () => {
  let remove;
  const fetcher = () => vi.fn(async () => ({ ok: true, json: async () => ({ mainScript: '/assets/index-OLD123.js' }) }));
  const install = (fetchBuild, intervalMs = 60000) => {
    const documentRef = document.implementation.createHTMLDocument();
    const main = documentRef.createElement('script');
    main.src = '/assets/index-OLD123.js';
    documentRef.body.append(main);
    const target = new EventTarget();
    const windowRef = Object.assign(target, {
      location: new URL('https://example.test/'), setInterval: (...args) => setInterval(...args), clearInterval: id => clearInterval(id),
      setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id),
    });
    Object.defineProperty(documentRef, 'visibilityState', { configurable: true, value: 'visible' });
    remove = installBuildFreshnessReloader({ windowRef, documentRef, fetcher: fetchBuild, intervalMs });
    return { windowRef, documentRef };
  };
  const settle = async ms => { await vi.advanceTimersByTimeAsync(ms); };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { remove?.(); vi.useRealTimers(); });

  it('checks shortly after the page opens and then once a minute', async () => {
    const fetchBuild = fetcher();
    install(fetchBuild);
    await settle(2100);
    expect(fetchBuild).toHaveBeenCalledTimes(1);
    await settle(60000);
    expect(fetchBuild).toHaveBeenCalledTimes(2);
  });

  it.each(['focus', 'online', 'pageshow'])('does not check again on every %s within the minute', async name => {
    const fetchBuild = fetcher();
    const { windowRef } = install(fetchBuild);
    await settle(2100);
    for (let tap = 0; tap < 5; tap += 1) windowRef.dispatchEvent(new Event(name));
    await settle(1000);
    expect(fetchBuild).toHaveBeenCalledTimes(1);
  });

  it('does not check on every tap that moves focus', async () => {
    const fetchBuild = fetcher();
    const { documentRef } = install(fetchBuild);
    await settle(2100);
    for (let tap = 0; tap < 8; tap += 1) { documentRef.dispatchEvent(new Event('focusout')); await settle(500); }
    expect(fetchBuild).toHaveBeenCalledTimes(1);
  });

  it('checks on a focus change once a minute has passed since the last check', async () => {
    const fetchBuild = fetcher();
    const { documentRef } = install(fetchBuild, 3600000);
    await settle(2100);
    await settle(61000);
    documentRef.dispatchEvent(new Event('focusout'));
    await settle(10);
    expect(fetchBuild).toHaveBeenCalledTimes(2);
  });

  it('checks whenever the page becomes visible again, however soon after the last check', async () => {
    const fetchBuild = fetcher();
    const { documentRef } = install(fetchBuild);
    await settle(2100);
    documentRef.dispatchEvent(new Event('visibilitychange'));
    await settle(10);
    expect(fetchBuild).toHaveBeenCalledTimes(2);
  });

  it('reloads for a newer build that was waiting while the reader typed, as soon as focus leaves the field', async () => {
    const fetchBuild = vi.fn(async () => ({ ok: true, json: async () => ({ mainScript: '/assets/index-NEW456.js' }) }));
    const { documentRef, windowRef } = install(fetchBuild);
    const field = documentRef.createElement('textarea');
    documentRef.body.append(field);
    Object.defineProperty(documentRef, 'activeElement', { configurable: true, value: field });
    await settle(2100);
    expect(fetchBuild).toHaveBeenCalledTimes(1);
    Object.defineProperty(documentRef, 'activeElement', { configurable: true, value: documentRef.body });
    const replace = vi.fn();
    windowRef.location = { href: 'https://example.test/', replace };
    documentRef.dispatchEvent(new Event('focusout'));
    expect([replace.mock.calls.length, fetchBuild.mock.calls.length]).toEqual([1, 1]);
  });
});
