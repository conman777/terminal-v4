import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { groupShelf, shelfDueSoon, shelfNextWake, shelfTimeBadge, shelfWakeAt } from './threadShelf';

const HOUR = 3600 * 1000;
const NOW = new Date(2026, 0, 7, 10, 0, 0).getTime();

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());

const live = (id, extra = {}) => ({ id: `ss-${id}`, status: 'idle', thread: { lastActivityAt: '2026-01-01T00:00:00.000Z' }, threadLifecycle: { supported: true, snoozed: false, requiresAttention: false }, ...extra });
const later = (id, untilMs, extra = {}) => live(id, { threadLifecycle: { supported: true, snoozed: true, requiresAttention: false, snoozedUntilMs: untilMs }, ...extra });
const wrapped = (id, activity) => live(id, {
  status: 'completed', thread: { lastActivityAt: activity },
  threadLifecycle: { supported: true, snoozed: false, requiresAttention: false, settlementSupported: true, settled: true },
});
const archived = (id, activity) => ({ id: `ss-${id}`, thread: { archived: true, lastActivityAt: activity } });

describe('groupShelf', () => {
  it('puts Back later soonest first and Wrapped up and Archived newest first', () => {
    const groups = groupShelf({
      sessions: [
        live('plain'),
        later('b', NOW + 3 * HOUR), later('a', NOW + HOUR), later('c', NOW + 2 * HOUR),
        wrapped('w-old', '2026-01-02T00:00:00.000Z'), wrapped('w-new', '2026-01-05T00:00:00.000Z'),
      ],
      archived: [archived('x-old', '2026-01-02T00:00:00.000Z'), archived('x-new', '2026-01-06T00:00:00.000Z')],
      now: NOW,
    });
    expect({
      later: groups.later.map(s => s.id.slice(3)), wrapped: groups.wrapped.map(s => s.id.slice(3)), archived: groups.archived.map(s => s.id.slice(3)), count: groups.count,
    }).toEqual({ later: ['a', 'c', 'b'], wrapped: ['w-new', 'w-old'], archived: ['x-new', 'x-old'], count: 7 });
  });

  it('maps every shelved thread to its kind and leaves live threads out', () => {
    const groups = groupShelf({
      sessions: [live('plain'), later('l', NOW + HOUR), wrapped('w', '2026-01-02T00:00:00.000Z')],
      archived: [archived('x', '2026-01-02T00:00:00.000Z')], now: NOW,
    });
    expect([...groups.kindById]).toEqual([['ss-l', 'later'], ['ss-w', 'wrapped'], ['ss-x', 'archived']]);
  });

  it('treats an expired snooze and a busy wrapped-up thread as live', () => {
    const groups = groupShelf({
      sessions: [later('expired', NOW - 1), { ...wrapped('busy', '2026-01-02T00:00:00.000Z'), isBusy: true }],
      archived: [], now: NOW,
    });
    expect(groups.count).toBe(0);
  });

  it('lists a thread once even when it is both pinned and in a project group', () => {
    const one = later('dup', NOW + HOUR);
    expect(groupShelf({ sessions: [one, one], archived: [], now: NOW }).later).toEqual([one]);
  });

  it('leaves Wrapped up empty while the thread list may be incomplete', () => {
    const groups = groupShelf({ sessions: [wrapped('w', '2026-01-02T00:00:00.000Z')], archived: [], sessionLoadError: true, now: NOW });
    expect(groups.wrapped).toEqual([]);
  });
});

describe('a Back later thread whose return time is unknown', () => {
  it('still counts as Back later, after the ones with a time, and has no badge', () => {
    const unknown = live('unknown', { threadLifecycle: { supported: true, snoozed: true, requiresAttention: false } });
    const groups = groupShelf({ sessions: [unknown, later('timed', NOW + HOUR)], archived: [], now: NOW });
    expect([groups.later.map(s => s.id.slice(3)), shelfTimeBadge(undefined, NOW)]).toEqual([['timed', 'unknown'], '']);
  });
});

describe('shelfTimeBadge', () => {
  it.each([
    ['under an hour', NOW + 42 * 60 * 1000, 'in 42m'],
    ['rounds a partial minute up', NOW + 41 * 60 * 1000 + 5000, 'in 42m'],
    ['the last second', NOW + 1000, 'in 1m'],
    ['later today', new Date(2026, 0, 7, 18, 0).getTime(), '18:00'],
    ['tomorrow', new Date(2026, 0, 8, 9, 0).getTime(), 'Thu'],
    ['next Monday', new Date(2026, 0, 12, 9, 0).getTime(), 'Mon'],
    ['a week out or more', new Date(2026, 0, 14, 9, 0).getTime(), 'Jan 14'],
    ['already due', NOW - 5, 'now'],
  ])('%s', (_name, until, expected) => {
    expect(shelfTimeBadge(until, NOW)).toBe(expected);
  });
});

describe('shelfDueSoon', () => {
  it('is true only when a Back later thread returns within the hour', () => {
    expect([
      shelfDueSoon([later('a', NOW + 59 * 60 * 1000)], NOW),
      shelfDueSoon([later('a', NOW + HOUR)], NOW),
      shelfDueSoon([later('a', NOW + HOUR + 1)], NOW),
      shelfDueSoon([later('a', NOW - 1)], NOW),
      shelfDueSoon([], NOW),
    ]).toEqual([true, true, false, false, false]);
  });
});

describe('shelfWakeAt', () => {
  it('gives the same absolute time at any moment before it, so a timer is not reset by renders', () => {
    const sessions = [later('a', NOW + 3 * HOUR)];
    expect([shelfWakeAt(sessions, NOW), shelfWakeAt(sessions, NOW + 10 * 60 * 1000), shelfWakeAt(sessions, NOW + 2 * HOUR - 1)]).toEqual([NOW + 2 * HOUR + 25, NOW + 2 * HOUR + 25, NOW + 2 * HOUR + 25]);
  });
});

describe('shelfNextWake', () => {
  it('waits for the soonest thread to enter the one-hour window, then for its return', () => {
    expect([
      shelfNextWake([later('a', NOW + 3 * HOUR), later('b', NOW + 5 * HOUR)], NOW),
      shelfNextWake([later('a', NOW + 30 * 60 * 1000)], NOW),
      shelfNextWake([], NOW),
    ]).toEqual([2 * HOUR + 25, 30 * 60 * 1000 + 25, null]);
  });
});
