import { describe, expect, it } from 'vitest';
import {
  APP_COLORS, abbreviateCount, appColorFor, buildAppCards, glyphKindFromName, homeDeviceName, isDefaultBranch,
  machineColor, orderAppGroups, resolveAppAppearance, summarizeApp, threadMachine, threadNeedsUser,
} from './appCards';

const session = (id, projectPath, extra = {}) => ({ id, cwd: projectPath, thread: { projectPath, ...extra.thread }, ...extra });
const pathOf = value => (value.cwd || '').toLowerCase();

describe('abbreviateCount', () => {
  it.each([[0, '0'], [999, '999'], [1000, '1k'], [2214, '2.2k'], [9999, '9.9k'], [38120, '38k'], [999999, '999k'], [1500000, '1.5M'], [-4, '0'], [NaN, '0']])('%s → %s', (input, expected) => {
    expect(abbreviateCount(input)).toBe(expected);
  });
});

describe('isDefaultBranch', () => {
  it.each([['main', true], ['master', true], ['Main', true], ['feat/main', false], ['', false], [null, false]])('%s → %s', (branch, expected) => {
    expect(isDefaultBranch(branch)).toBe(expected);
  });
});

describe('app colour and icon', () => {
  it('picks the same palette colour for a path every time, ignoring case and trailing slashes', () => {
    const colours = ['/Users/me/Dev/App', '/users/me/dev/app/', '/Users/me/Dev/App'].map(appColorFor);
    expect([new Set(colours).size, APP_COLORS.includes(colours[0])]).toEqual([1, true]);
  });

  it('spreads different projects over several palette colours', () => {
    const colours = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(name => appColorFor(`/dev/${name}`)));
    expect(colours.size).toBeGreaterThan(3);
  });

  it.each([['my-cli', 'terminal'], ['3d factorio', 'game'], ['ui-lib', 'library'], ['portal3', 'web'], ['notes', 'generic']])('%s gets the %s glyph until the server says otherwise', (name, kind) => {
    expect(glyphKindFromName(name)).toBe(kind);
  });

  it('prefers the server-detected kind over the name guess, and the user choice over both', () => {
    const base = { path: '/dev/portal3', name: 'portal3' };
    expect([
      resolveAppAppearance({ ...base, kind: 'game' }).glyph,
      resolveAppAppearance({ ...base, kind: 'generic' }).glyph,
      resolveAppAppearance({ ...base, kind: 'game', override: { glyph: 'brush', color: '#112233' } }),
    ]).toEqual(['game', 'web', { glyph: 'brush', color: '#112233' }]);
  });

  it('ignores a malformed override', () => {
    expect(resolveAppAppearance({ path: '/dev/x', name: 'x', override: { color: 'red', glyph: 'nope' } })).toEqual({ color: appColorFor('/dev/x'), glyph: 'generic' });
  });
});

describe('thread status', () => {
  it('counts approvals, questions and recovery states as needing the person, and only others as working', () => {
    const sessions = [
      session('a', '/p', { threadLifecycle: { requiresAttention: true }, isBusy: true }),
      session('b', '/p', { status: 'cleanup_required' }),
      session('c', '/p', { isBusy: true }),
      session('d', '/p'),
      session('e', '/p'),
    ];
    expect([sessions.map(threadNeedsUser), summarizeApp(sessions, { e: { isBusy: true } })]).toEqual([[true, true, false, false, false], { needs: 2, working: 2 }]);
  });
});

describe('buildAppCards', () => {
  const alpha = [session('a1', '/alpha', { updatedAt: '2026-03-01T00:00:00Z' })];
  const beta = [session('b1', '/beta', { updatedAt: '2026-03-03T00:00:00Z' }), session('b2', '/beta', { isBusy: true, updatedAt: '2026-03-02T00:00:00Z' })];
  const projects = [
    { key: '/alpha', projectName: 'alpha', projectPath: '/alpha', sessions: alpha, latestActivity: Date.parse('2026-03-01T00:00:00Z') },
    { key: '/beta', projectName: 'beta', projectPath: '/beta', sessions: beta, latestActivity: Date.parse('2026-03-03T00:00:00Z') },
    { key: '__ungrouped__', projectName: 'Threads', projectPath: '', sessions: [session('n1', '')], latestActivity: 0 },
  ];

  it('orders apps by recent activity, puts the open thread’s app first, and names the folderless card', () => {
    const base = { projects, pathOf, sessionActivity: {} };
    expect([
      buildAppCards({ ...base, activeSessionId: '' }).map(card => card.projectName),
      buildAppCards({ ...base, activeSessionId: 'a1' }).map(card => card.projectName),
    ]).toEqual([['beta', 'alpha', 'No project'], ['alpha', 'beta', 'No project']]);
  });

  it('puts pinned threads at the top of their card and counts every live thread, including ones in shelves', () => {
    const pinned = session('b9', '/beta', { thread: { pinned: true } });
    const shelved = session('b3', '/beta', { isBusy: true });
    const [card] = buildAppCards({ projects, pinned: [pinned], liveSessions: [...beta, pinned, shelved], pathOf, activeSessionId: '', sessionActivity: {} });
    expect({ ids: card.sessions.map(item => item.id), needs: card.needs, working: card.working, threads: card.threadCount }).toEqual({ ids: ['b9', 'b1', 'b2'], needs: 0, working: 2, threads: 4 });
  });

  it('names a card made only of pinned threads after its folder, not its lowercased key', () => {
    const pinned = session('p1', '/Users/Me/Dev/Gamma', { thread: { pinned: true, projectPath: '/Users/Me/Dev/Gamma' } });
    const cards = buildAppCards({ projects: [], pinned: [pinned], liveSessions: [pinned], pathOf: value => value.cwd.toLowerCase(), activeSessionId: '', sessionActivity: {} });
    expect(cards.map(card => [card.key, card.projectName, card.projectPath, card.noProject])).toEqual([['/users/me/dev/gamma', 'Gamma', '/Users/Me/Dev/Gamma', false]]);
  });

  it('keeps an app whose threads are all shelved, with its counters', () => {
    const cards = buildAppCards({ projects: [{ key: '/gamma', projectName: 'gamma', projectPath: '/gamma', sessions: [], latestActivity: 0 }], liveSessions: [session('g1', '/gamma', { threadLifecycle: { requiresAttention: true } })], pathOf, activeSessionId: '', sessionActivity: {} });
    expect(cards.map(card => [card.projectName, card.needs, card.threadCount, card.sessions.length])).toEqual([['gamma', 1, 1, 0]]);
  });
});

describe('orderAppGroups', () => {
  it('puts the group with the open thread first, then newest activity', () => {
    const groups = [
      { projectPath: '/old', sessions: [session('o', '/old', { updatedAt: '2026-01-01T00:00:00Z' })] },
      { projectPath: '/new', sessions: [session('n', '/new', { updatedAt: '2026-02-01T00:00:00Z' })] },
    ];
    expect([orderAppGroups(groups, '').map(group => group.projectPath), orderAppGroups(groups, 'o').map(group => group.projectPath)]).toEqual([['/new', '/old'], ['/old', '/new']]);
  });
});

describe('machines', () => {
  const home = 'This Mac';
  it('tags a thread with a coloured machine only when a paired environment is open or the thread names one', () => {
    const plain = session('x', '/p');
    const environment = { id: 'env-1', label: 'Mac mini' };
    expect([
      threadMachine(plain, null, home),
      threadMachine(plain, environment, home),
      threadMachine({ ...plain, environment: { id: 'env-2', label: 'Windows PC' } }, null, home),
    ]).toEqual([{ remote: false, id: 'home', name: 'This Mac' }, { remote: true, id: 'env-1', name: 'Mac mini' }, { remote: true, id: 'env-2', name: 'Windows PC' }]);
  });

  it('colours remote machines stably and leaves this device plain', () => {
    const remote = threadMachine(session('x', '/p'), { id: 'env-1', label: 'Mac mini' }, 'This Mac');
    expect([machineColor(remote), machineColor(remote) === machineColor({ ...remote }), machineColor({ remote: false })]).toEqual([appColorFor('machine:env-1'), true, '']);
  });

  it.each([
    [{ hostname: 'localhost' }, 'MacIntel', 'This Mac'],
    [{ hostname: '127.0.0.1' }, 'Win32', 'This PC'],
    [{ hostname: 'localhost' }, 'Linux x86_64', 'This computer'],
    [{ hostname: 'conors-macbook-pro.tail98a634.ts.net' }, 'iPhone', 'conors-macbook-pro'],
    [{ hostname: '192.168.1.20' }, 'iPhone', 'Home server'],
  ])('names the home device for %o on %s', (location, platform, expected) => {
    expect(homeDeviceName(location, platform)).toBe(expected);
  });
});
