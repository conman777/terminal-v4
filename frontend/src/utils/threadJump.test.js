import { afterEach, describe, expect, it, vi } from 'vitest';
import { jumpToThread, registerThreadJumpTargets, setThreadJumpAvailable } from './threadJump';

afterEach(() => setThreadJumpAvailable(true));

describe('jumpToThread', () => {
  it('selects the registered thread at each position, up to nine, while threads own the shortcut', () => {
    const select = vi.fn();
    const ids = Array.from({ length: 11 }, (_, index) => `t${index + 1}`);
    const unregister = registerThreadJumpTargets(ids, select);
    const results = [0, 8, 9].map(jumpToThread);
    setThreadJumpAvailable(false);
    results.push(jumpToThread(1));
    setThreadJumpAvailable(true);
    unregister();
    results.push(jumpToThread(0));
    expect({ results, selected: select.mock.calls }).toEqual({ results: [true, true, false, false, false], selected: [['t1'], ['t9']] });
  });

  it('keeps the newest registration when an older one unregisters late', () => {
    const first = vi.fn();
    const second = vi.fn();
    const unregisterFirst = registerThreadJumpTargets(['a'], first);
    const unregisterSecond = registerThreadJumpTargets(['b'], second);
    unregisterFirst();
    jumpToThread(0);
    unregisterSecond();
    expect([first.mock.calls, second.mock.calls]).toEqual([[], [['b']]]);
  });
});
