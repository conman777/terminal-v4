import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDesktopVisibility } from './desktopVisibility';
import { isWindowActive, subscribeWindowActivity } from './windowActivity';

describe('installDesktopVisibility', () => {
  let uninstall;

  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
  });

  it('makes a window the desktop app hid report hidden through the normal visibility path, then restores it', () => {
    uninstall = installDesktopVisibility();
    const seen = [];
    const stop = subscribeWindowActivity((active) => seen.push(active));
    const changes = vi.fn();
    document.addEventListener('visibilitychange', changes);

    window.__v4DesktopVisibility(false);
    const whileHidden = [document.hidden, document.visibilityState, isWindowActive()];
    window.__v4DesktopVisibility(true);
    const afterShow = [document.hidden, document.visibilityState];

    document.removeEventListener('visibilitychange', changes);
    stop();
    expect({ whileHidden, afterShow, seen, changes: changes.mock.calls.length }).toEqual({
      whileHidden: [true, 'hidden', false],
      afterShow: [false, 'visible'],
      seen: [false, true],
      changes: 2
    });
  });

  it('ignores repeated reports of the same state so listeners are not woken again', () => {
    uninstall = installDesktopVisibility();
    const changes = vi.fn();
    document.addEventListener('visibilitychange', changes);

    window.__v4DesktopVisibility(true);
    window.__v4DesktopVisibility(false);
    window.__v4DesktopVisibility(false);
    document.removeEventListener('visibilitychange', changes);

    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('removes the hook and any override when uninstalled', () => {
    uninstall = installDesktopVisibility();
    window.__v4DesktopVisibility(false);
    uninstall();
    uninstall = undefined;

    expect([typeof window.__v4DesktopVisibility, document.hidden]).toEqual(['undefined', false]);
  });
});
