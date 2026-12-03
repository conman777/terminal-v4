import { describe, expect, it } from 'vitest';
import { laterChoices, laterSeconds, nextSnoozeExpiryDelay, parsePickedTime, pickedTimeBounds, settlementUnavailableReason } from './snoozeChoices';

const local = (...parts) => new Date(...parts);
const summary = now => laterChoices(now).map(choice => [choice.id, choice.detail]);

describe('laterChoices', () => {
  it('offers 1 hour, 3 hours, this evening, tomorrow morning and next Monday from a Wednesday morning', () => {
    expect(summary(local(2026, 0, 7, 10, 42))).toEqual([
      ['1h', '11:42'], ['3h', '13:42'], ['evening', '18:00'], ['tomorrow', 'Thu 09:00'], ['next-week', 'Mon 09:00'],
    ]);
  });

  it.each([
    ['16:59 still offers this evening', local(2026, 0, 7, 16, 59), true],
    ['17:00 hides this evening', local(2026, 0, 7, 17, 0), false],
    ['late at night hides this evening', local(2026, 0, 7, 22, 30), false],
  ])('%s', (_name, now, expected) => {
    expect(laterChoices(now).some(choice => choice.id === 'evening')).toBe(expected);
  });

  it('on a Monday, next week means seven days ahead', () => {
    const next = laterChoices(local(2026, 0, 5, 9, 0)).find(choice => choice.id === 'next-week');
    expect([next.at.getDate(), next.at.getDay(), next.at.getHours()]).toEqual([12, 1, 9]);
  });

  it('on a Sunday, tomorrow morning is already Monday so next week is not repeated', () => {
    expect(laterChoices(local(2026, 0, 4, 12, 0)).map(choice => choice.id)).toEqual(['1h', '3h', 'evening', 'tomorrow']);
  });

  it('measures tomorrow morning to 9:00 the next calendar day even early in the morning', () => {
    const tomorrow = laterChoices(local(2026, 0, 5, 7, 0)).find(choice => choice.id === 'tomorrow');
    expect(laterSeconds(tomorrow, local(2026, 0, 5, 7, 0).getTime())).toBe(26 * 3600);
  });

  it('sends a whole hour or three hours however long the menu was open', () => {
    const choices = laterChoices(local(2026, 0, 7, 10, 0));
    const clickedLater = local(2026, 0, 7, 10, 0, 5).getTime();
    expect(['1h', '3h'].map(id => laterSeconds(choices.find(choice => choice.id === id), clickedLater))).toEqual([3600, 10800]);
  });

  it('measures the seconds again when a choice is clicked', () => {
    const choice = laterChoices(local(2026, 0, 7, 10, 0)).find(item => item.id === 'evening');
    expect(laterSeconds(choice, local(2026, 0, 7, 12, 0).getTime())).toBe(6 * 3600);
  });

  it('never goes below the server minimum', () => {
    const choice = laterChoices(local(2026, 0, 7, 10, 0)).find(item => item.id === 'evening');
    expect(laterSeconds(choice, local(2026, 0, 7, 17, 59, 50).getTime())).toBe(60);
  });
});

describe('parsePickedTime', () => {
  const now = local(2026, 0, 7, 10, 0).getTime();

  it('reads a local date and time as seconds from now', () => {
    expect(parsePickedTime('2026-01-07T12:30', now)).toBe(2.5 * 3600);
  });

  it.each([
    ['', 'empty'],
    ['soon', 'not a time'],
    ['2026-01-07T10:00', 'now'],
    ['2026-01-07T10:00:30', 'a bad shape'],
    ['2026-01-06T10:00', 'the past'],
    ['2026-02-07T10:00', 'more than 30 days away'],
  ])('rejects %j (%s)', value => {
    expect(() => parsePickedTime(value, now)).toThrow(/between 1 minute and 30 days/);
  });

  it('accepts exactly 30 days', () => {
    expect(parsePickedTime('2026-02-06T10:00', now)).toBe(30 * 86400);
  });
});

describe('pickedTimeBounds', () => {
  it('gives the picker a local minimum and maximum', () => {
    expect(pickedTimeBounds(local(2026, 0, 7, 10, 0))).toEqual({ min: '2026-01-07T10:01', max: '2026-02-06T10:00' });
  });
});

describe('settlementUnavailableReason', () => {
  it('only explains terminal sessions and servers that cannot verify a thread', () => {
    expect([
      settlementUnavailableReason({ id: 'term-1' }),
      settlementUnavailableReason({ id: 'ss-native', runtime: 'claude', threadLifecycle: { supported: true, settlementSupported: true } }),
      settlementUnavailableReason({ id: 'ss-v4', runtime: 'v4', threadLifecycle: { settlementSupported: false, settlementUnavailableReason: 'Cannot verify.' } }),
      settlementUnavailableReason({ id: 'ss-codex', runtime: 'codex', threadLifecycle: { settlementSupported: false } }),
    ]).toEqual([
      expect.stringMatching(/Terminal sessions cannot be wrapped up/),
      null,
      'Cannot verify.',
      expect.stringMatching(/cannot be verified/),
    ]);
  });
});

describe('nextSnoozeExpiryDelay', () => {
  it('returns the smallest positive delay among snoozed threads and clamps to a safe timer', () => {
    const sessions = [
      { threadLifecycle: { snoozed: true, snoozedUntilMs: 5000 } },
      { threadLifecycle: { snoozed: true, snoozedUntilMs: 2000 } },
      { threadLifecycle: { snoozed: false, snoozedUntilMs: 1100 } },
      { threadLifecycle: { snoozed: true, snoozedUntilMs: 900 } },
    ];
    expect(nextSnoozeExpiryDelay(sessions, 1000)).toBe(1000);
    expect(nextSnoozeExpiryDelay([{ threadLifecycle: { snoozed: true, snoozedUntilMs: 1e15 } }], 0)).toBe(2147483647);
    expect(nextSnoozeExpiryDelay([], 0)).toBeNull();
  });
});
