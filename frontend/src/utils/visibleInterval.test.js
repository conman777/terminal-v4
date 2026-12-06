import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setVisibleInterval } from './visibleInterval';

const DELAY_MS = 5000;

function setHidden(hidden) {
  if (hidden) {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  } else {
    delete document.hidden;
    delete document.visibilityState;
  }
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('setVisibleInterval', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { setHidden(false); vi.useRealTimers(); });

  it('ticks on the interval while the page is visible', () => {
    const callback = vi.fn();
    const stop = setVisibleInterval(callback, DELAY_MS);
    vi.advanceTimersByTime(DELAY_MS * 3);
    stop();
    expect(callback).toHaveBeenCalledTimes(3);
  });

  it('makes no calls while hidden, refreshes once on becoming visible, then resumes the interval', () => {
    const callback = vi.fn();
    const stop = setVisibleInterval(callback, DELAY_MS);
    setHidden(true);
    vi.advanceTimersByTime(DELAY_MS * 4);
    expect(callback).toHaveBeenCalledTimes(0);

    setHidden(false);
    expect(callback).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(DELAY_MS - 1);
    expect(callback).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledTimes(2);
    stop();
  });

  it('does not start while the page starts hidden', () => {
    setHidden(true);
    const callback = vi.fn();
    const stop = setVisibleInterval(callback, DELAY_MS);
    vi.advanceTimersByTime(DELAY_MS * 2);
    expect(callback).toHaveBeenCalledTimes(0);
    setHidden(false);
    expect(callback).toHaveBeenCalledTimes(1);
    stop();
  });

  it('ignores repeat visible events and stops listening once stopped', () => {
    const callback = vi.fn();
    const stop = setVisibleInterval(callback, DELAY_MS);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(callback).toHaveBeenCalledTimes(0);
    stop();
    setHidden(true);
    setHidden(false);
    vi.advanceTimersByTime(DELAY_MS * 2);
    expect(callback).toHaveBeenCalledTimes(0);
  });
});
