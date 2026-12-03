import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadProjectAppearance, parseProjectAppearance, resetProjectAppearanceCache } from './projectIcon';

const apiFetch = vi.fn();
vi.mock('./api', () => ({ apiFetch: (...args) => apiFetch(...args) }));

beforeEach(() => { apiFetch.mockReset(); resetProjectAppearanceCache(); });

describe('parseProjectAppearance', () => {
  it('turns a server icon into a data URL and keeps the kind', () => {
    expect(parseProjectAppearance({ kind: 'web', icon: { mime: 'image/png', data: 'iVBORw0KGgo=' } })).toEqual({ kind: 'web', iconUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  });

  it.each([
    ['an unknown mime type', { mime: 'text/html', data: 'AAAA' }],
    ['data that is not base64', { mime: 'image/png', data: 'a"onerror="x' }],
    ['an oversized payload', { mime: 'image/png', data: 'A'.repeat(200 * 1024 + 1) }],
    ['a missing icon', null],
  ])('drops %s but keeps the kind', (_label, icon) => {
    expect(parseProjectAppearance({ kind: 'game', icon })).toEqual({ kind: 'game', iconUrl: '' });
  });

  it('falls back to a generic kind and rejects non-objects', () => {
    expect([parseProjectAppearance({ kind: 'spaceship' }), parseProjectAppearance([]), parseProjectAppearance(null)]).toEqual([{ kind: 'generic', iconUrl: '' }, null, null]);
  });
});

describe('loadProjectAppearance', () => {
  it('asks once per folder, even when several cards want it', async () => {
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({ kind: 'terminal', icon: null }) });
    const results = await Promise.all([loadProjectAppearance('/dev/app'), loadProjectAppearance('/dev/app')]);
    expect([results[0], results[1] === results[0], apiFetch.mock.calls.map(([url]) => url)]).toEqual([
      { kind: 'terminal', iconUrl: '' }, true, ['/api/workspace/project-appearance?path=%2Fdev%2Fapp'],
    ]);
  });

  it('skips folders that are not absolute paths and remembers failures', async () => {
    apiFetch.mockResolvedValue({ ok: false });
    const results = [await loadProjectAppearance(''), await loadProjectAppearance('relative/dir'), await loadProjectAppearance('/gone'), await loadProjectAppearance('/gone')];
    expect([results, apiFetch.mock.calls.length]).toEqual([[null, null, null, null], 1]);
  });
});

describe('loadProjectAppearance across reloads', () => {
  const urls = () => apiFetch.mock.calls.map(([url]) => url);
  beforeEach(() => sessionStorage.clear());

  it.each([403, 404])('does not ask again after a %i, even after the page reloads', async status => {
    apiFetch.mockResolvedValue({ ok: false, status });
    await loadProjectAppearance('/data/outside');
    resetProjectAppearanceCache();
    expect([await loadProjectAppearance('/data/outside'), urls().length]).toEqual([null, 1]);
  });

  it.each([500, 502])('asks again after a %i on the next page load, since the server may have been busy', async status => {
    apiFetch.mockResolvedValue({ ok: false, status });
    await loadProjectAppearance('/data/busy');
    resetProjectAppearanceCache();
    await loadProjectAppearance('/data/busy');
    expect(urls().length).toBe(2);
  });

  it('asks again after a network failure on the next page load', async () => {
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await loadProjectAppearance('/data/offline');
    resetProjectAppearanceCache();
    await loadProjectAppearance('/data/offline');
    expect(urls().length).toBe(2);
  });

  it('remembers a miss for that folder only', async () => {
    apiFetch.mockResolvedValueOnce({ ok: false, status: 403 }).mockResolvedValue({ ok: true, json: async () => ({ kind: 'web', icon: null }) });
    await loadProjectAppearance('/data/outside');
    resetProjectAppearanceCache();
    expect([await loadProjectAppearance('/dev/app'), urls().length]).toEqual([{ kind: 'web', iconUrl: '' }, 2]);
  });

  it.each([
    '/Users/me/Library/Application Support/terminal-v4/data/workspace-git/owner-1/abc123/checkouts/8f6f641a-d852-49ef-909b-7c1f',
    'C:\\Users\\me\\AppData\\terminal-v4\\data\\workspace-git\\owner-1\\abc123\\checkouts\\8f6f641a',
  ])('does not ask about a managed checkout: %s', async path => {
    expect([await loadProjectAppearance(path), urls()]).toEqual([null, []]);
  });

  it('still asks about an ordinary folder whose name only looks similar', async () => {
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({ kind: 'library', icon: null }) });
    await loadProjectAppearance('/dev/checkouts/workspace-git-notes');
    expect(urls().length).toBe(1);
  });
});
