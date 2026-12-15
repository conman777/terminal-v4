import { describe, expect, it, vi } from 'vitest';
import { projectSwipePlan } from './projectSwipe';
import { SWIPE_BUTTON_WIDTH, SWIPE_SINGLE_WIDTH } from './threadSwipe';

const lifecycle = extra => ({ supported: true, snoozed: false, requiresAttention: false, settlementSupported: true, settled: false, canSettle: true, ...extra });
const thread = (id, extra = {}) => ({ id, runtime: 'claude', thread: {}, threadLifecycle: lifecycle(extra) });

describe('projectSwipePlan', () => {
  it('wraps up and snoozes every thread that a swipe could wrap up or snooze on its own', () => {
    const plan = projectSwipePlan([thread('ss-a'), thread('ss-b')], vi.fn());
    expect(plan).toEqual({ settle: ['ss-a', 'ss-b'], later: ['ss-a', 'ss-b'], width: SWIPE_BUTTON_WIDTH * 2 });
  });

  it('leaves out threads that cannot be wrapped up yet, but still snoozes them when they can be', () => {
    const plan = projectSwipePlan([thread('ss-a'), thread('ss-running', { canSettle: false }), thread('ss-asking', { requiresAttention: true })], vi.fn());
    expect(plan).toEqual({ settle: ['ss-a'], later: ['ss-a', 'ss-running'], width: SWIPE_BUTTON_WIDTH * 2 });
  });

  it('offers only Wrap up when nothing in the project can be snoozed', () => {
    const plan = projectSwipePlan([{ ...thread('ss-a'), threadLifecycle: lifecycle({ supported: false }) }], vi.fn());
    expect(plan).toEqual({ settle: ['ss-a'], later: [], width: SWIPE_SINGLE_WIDTH });
  });

  it('offers nothing without a way to change threads or without threads', () => {
    expect([projectSwipePlan([thread('ss-a')], undefined), projectSwipePlan([], vi.fn())]).toEqual([
      { settle: [], later: [], width: SWIPE_SINGLE_WIDTH },
      { settle: [], later: [], width: SWIPE_SINGLE_WIDTH },
    ]);
  });
});
