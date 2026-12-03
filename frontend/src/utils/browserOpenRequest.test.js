import { describe, expect, it, vi } from 'vitest';

const environment = vi.hoisted(() => ({ active: null }));
vi.mock('./remoteEnvironments', () => ({ getActiveEnvironment: () => environment.active }));
const { browserCanOpenLocalApps, localAppAddress, opensInBrowser, phonePreviewOpensBrowser, localAppOrigin, requestBrowserOpen, subscribeBrowserOpenRequests, takeBrowserOpenRequest } = await import('./browserOpenRequest');

describe('localAppAddress', () => {
  it.each([
    ['localhost:5173', 'http://localhost:5173/'],
    ['http://127.0.0.1:3000/login?next=%2F', 'http://127.0.0.1:3000/login?next=%2F'],
    ['https://[::1]:8443/', 'https://[::1]:8443/'],
    ['http://0.0.0.0:4321', 'http://localhost:4321/'],
    ['http://app.localhost:5173/', 'http://app.localhost:5173/'],
    ['http://preview-5173.192.168.1.5.nip.io:3030/cart?previewToken=secret&x=1#top', 'http://localhost:5173/cart?x=1#top'],
    ['http://127.0.0.1:3030/preview/8787/docs/?_cb=1', 'http://localhost:8787/docs/'],
  ])('accepts %s', (input, expected) => expect(localAppAddress(input)).toBe(expected));
  it.each(['https://example.com:5173', 'http://localhost', 'file:///tmp/index.html', '/Users/me/site/index.html', 'http://user:pw@localhost:5173', '', null])('refuses %s', input => {
    expect(localAppAddress(input)).toBeNull();
  });
});

describe('localAppOrigin', () => {
  it('returns the exact origin and never one of Terminal V4\'s own ports', () => {
    expect(['http://localhost:5173/a', 'http://localhost:3030/', 'http://127.0.0.1:8080', 'https://example.com:5173'].map(localAppOrigin))
      .toEqual(['http://localhost:5173', null, null, null]);
  });
});

describe('browser open requests', () => {
  it('keeps the latest request until the panel takes it, and tells open listeners', () => {
    const seen = [];
    const unsubscribe = subscribeBrowserOpenRequests(request => seen.push(request));
    requestBrowserOpen('localhost:5173');
    requestBrowserOpen('http://127.0.0.1:3000/');
    unsubscribe();
    requestBrowserOpen(null);
    expect([seen, takeBrowserOpenRequest(), takeBrowserOpenRequest()]).toEqual([
      [{ url: 'http://localhost:5173/' }, { url: 'http://127.0.0.1:3000/' }],
      { url: null },
      null,
    ]);
  });
  it('stays on Simple preview while a remote environment is active', () => {
    environment.active = { id: 'remote-fixture' };
    expect(browserCanOpenLocalApps()).toBe(false);
    expect(opensInBrowser('http://localhost:5173')).toBe(false);
    environment.active = null;
    expect(browserCanOpenLocalApps()).toBe(true);
  });
  it('opens local apps in the Browser but keeps empty, file and other-site previews in Simple preview', () => {
    expect([null, 'http://localhost:5173/', '/Users/me/site/index.html', 'https://example.com/'].map(opensInBrowser)).toEqual([false, true, false, false]);
  });
});

describe('phonePreviewOpensBrowser', () => {
  it('opens the Browser for no address or a local app, and keeps files and websites in Simple preview', () => {
    expect([null, '', 'http://localhost:5173/', '/Users/me/site/index.html', 'https://example.com/'].map(phonePreviewOpensBrowser)).toEqual([true, true, true, false, false]);
  });
});
