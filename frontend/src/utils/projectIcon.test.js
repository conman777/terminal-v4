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
