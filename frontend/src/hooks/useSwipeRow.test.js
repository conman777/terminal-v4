import { describe, expect, it } from 'vitest';
import { ACTION_WIDTH, WHEEL_IDLE_MS, commitThreshold, holdWidth, isSidewaysDrag, lockAxis, prefersReducedMotion, resolveRelease, rubberBand, wheelGestureEnded, wheelStep } from './useSwipeRow';

describe('lockAxis', () => {
  it.each([
    ['stays undecided under the lock distance', 6, 2, null, null],
    ['locks sideways once clearly horizontal', 14, 4, null, 'x'],
    ['locks sideways to the left too', -30, 10, null, 'x'],
    ['treats a diagonal as a scroll', 20, 16, null, 'y'],
    ['treats a mostly vertical move as a scroll', 3, 18, null, 'y'],
    ['needs more than 1.5x sideways', 15, 10, null, null],
    ['keeps a sideways lock even if the finger drifts down', 40, 60, 'x', 'x'],
    ['keeps a scroll lock even if the finger drifts sideways', 60, 12, 'y', 'y'],
  ])('%s', (_name, dx, dy, current, expected) => {
    expect(lockAxis(dx, dy, current)).toBe(expected);
  });
});

describe('isSidewaysDrag', () => {
  it.each([
    ['a small clearly horizontal start', 4, 0, true],
    ['a small horizontal start to the left', -5, 1, true],
    ['a horizontal start with a little wobble', 6, 3, true],
    ['a start with no movement', 0, 0, false],
    ['a vertical start', 1, 5, false],
    ['a diagonal start', 4, 4, false],
    ['a start just under 1.5x sideways', 6, 4, false],
    ['a straight vertical start', 0, -6, false],
  ])('%s', (_name, dx, dy, expected) => {
    expect(isSidewaysDrag(dx, dy)).toBe(expected);
  });
});

describe('rubberBand', () => {
  it('follows the finger 1:1 up to the threshold', () => {
    expect(rubberBand(-60, 300)).toBe(-60);
    expect(rubberBand(-150, 300)).toBe(-150);
  });

  it('slows down past the threshold and never passes the row width', () => {
    const past = rubberBand(-250, 300);
    expect(past).toBeLessThan(-150);
    expect(past).toBeGreaterThan(-250);
    expect(rubberBand(-5000, 300)).toBeGreaterThanOrEqual(-300);
  });

  it('is symmetric for swipes to the right', () => {
    expect(rubberBand(250, 300)).toBe(-rubberBand(-250, 300));
  });
});

describe('resolveRelease', () => {
  const width = 300;
  it.each([
    ['commits past half the row to the left', -151, 0, { outcome: 'commit', side: 'end' }],
    ['commits past half the row to the right', 160, 0, { outcome: 'commit', side: 'start' }],
    ['opens a short left swipe', -60, 0, { outcome: 'open', side: 'end' }],
    ['opens a short right swipe', 50, 0, { outcome: 'open', side: 'start' }],
    ['closes a tiny swipe', -20, 0, { outcome: 'close', side: null }],
    ['closes when the finger is flicking back', -60, 0.7, { outcome: 'close', side: null }],
    ['commits a fast flick past the action width', -ACTION_WIDTH, -1.2, { outcome: 'commit', side: 'end' }],
    ['does not commit a fast flick that stops short of the action width', -50, -1.2, { outcome: 'open', side: 'end' }],
    ['closes when released at rest', 0, 0, { outcome: 'close', side: null }],
  ])('%s', (_name, offset, velocity, expected) => {
    expect(resolveRelease({ offset, width, velocity })).toEqual(expected);
  });
});

describe('wheelStep', () => {
  const event = (deltaX, deltaY, timeStamp) => ({ deltaX, deltaY, timeStamp });

  it('accumulates sideways travel in the direction of the fingers', () => {
    let state = null;
    for (let i = 0; i < 5; i += 1) state = wheelStep(state, event(6, 0, 1000 + i * 16));
    expect(state).toMatchObject({ x: -30, axis: 'x' });
  });

  it('moves right when the fingers move right', () => {
    let state = null;
    for (let i = 0; i < 5; i += 1) state = wheelStep(state, event(-6, 1, 1000 + i * 16));
    expect(state.x).toBe(30);
    expect(state.axis).toBe('x');
  });

  it('locks to scrolling when the movement is vertical and never swipes', () => {
    let state = null;
    for (let i = 0; i < 5; i += 1) state = wheelStep(state, event(1, 12, 1000 + i * 16));
    expect(state.axis).toBe('y');
    state = wheelStep(state, event(40, 2, 1100));
    expect(state).toMatchObject({ axis: 'y', x: 0 });
  });

  it('ignores events where vertical wins before the lock', () => {
    const state = wheelStep(null, event(3, 9, 1000));
    expect(state.x).toBe(0);
  });

  it('keeps following sideways even if single events tilt vertical once locked', () => {
    let state = null;
    for (let i = 0; i < 4; i += 1) state = wheelStep(state, event(8, 0, 1000 + i * 16));
    state = wheelStep(state, event(2, 5, 1100));
    expect(state).toMatchObject({ axis: 'x', x: -34 });
  });

  it('starts a fresh gesture after the idle gap', () => {
    let state = null;
    for (let i = 0; i < 5; i += 1) state = wheelStep(state, event(6, 0, 1000 + i * 16));
    const next = wheelStep(state, event(2, 0, 1064 + WHEEL_IDLE_MS + 1));
    expect(next).toMatchObject({ x: -2, axis: null, fresh: true });
    expect(state.fresh).toBe(false);
  });
});

describe('wheelGestureEnded', () => {
  const state = { lastAt: 1000 };
  it.each([
    [1000 + WHEEL_IDLE_MS - 1, false],
    [1000 + WHEEL_IDLE_MS, true],
    [5000, true],
  ])('at %i the gesture ended: %s', (now, expected) => {
    expect(wheelGestureEnded(state, now)).toBe(expected);
  });
});

describe('prefersReducedMotion', () => {
  it('reads the media query', () => {
    expect(prefersReducedMotion({ matchMedia: query => ({ matches: query.includes('reduce') }) })).toBe(true);
    expect(prefersReducedMotion({ matchMedia: () => ({ matches: false }) })).toBe(false);
  });

  it('defaults to full motion without matchMedia', () => {
    expect(prefersReducedMotion({})).toBe(false);
    expect(prefersReducedMotion(undefined)).toBe(false);
  });
});

describe('two buttons held open', () => {
  const pair = 160;
  const width = 300;

  it('needs a swipe clearly past the held-open buttons to commit, even on a narrow row', () => {
    expect([commitThreshold(300, pair), commitThreshold(390, pair), commitThreshold(300), commitThreshold(500), commitThreshold(222)]).toEqual([188, 195, 150, 250, 111]);
  });

  it('rubber-bands from the commit threshold, not from half the row', () => {
    expect(rubberBand(-180, width, 188)).toBe(-180);
    expect(rubberBand(-290, width, 188)).toBeGreaterThan(-300);
  });

  it.each([
    ['holds open a partial swipe that reaches the buttons', -pair, 0, { outcome: 'open', side: 'end' }],
    ['holds open a small partial swipe', -70, 0, { outcome: 'open', side: 'end' }],
    ['closes a swipe shorter than the open distance', -50, 0, { outcome: 'close', side: null }],
    ['does not commit a fast flick that only reaches the buttons', -pair, -1.2, { outcome: 'open', side: 'end' }],
    ['commits a fast flick well past the buttons', -pair - 40, -1.2, { outcome: 'commit', side: 'end' }],
    ['commits a full swipe', -190, 0, { outcome: 'commit', side: 'end' }],
    ['closes when swiping back from the held position', -pair, 0.7, { outcome: 'close', side: null }],
  ])('%s', (_name, offset, velocity, expected) => {
    expect(resolveRelease({ offset, width, velocity, actionWidth: pair })).toEqual(expected);
  });
});

describe('holdWidth', () => {
  it('holds two buttons at most 62% of a narrow row, and one button at its own width', () => {
    expect([holdWidth(340, 160), holdWidth(300, 160), holdWidth(222, 160), holdWidth(172, 160), holdWidth(120, 160), holdWidth(222, 88)]).toEqual([160, 160, 138, 107, 88, 88]);
  });

  it('still commits a full swipe on a narrow row, which a fixed pair width would not allow', () => {
    const rowWidth = 172;
    const hold = holdWidth(rowWidth, 160);
    expect(commitThreshold(rowWidth, hold)).toBeLessThan(rowWidth);
    expect(resolveRelease({ offset: -(commitThreshold(rowWidth, hold) + 1), width: rowWidth, velocity: 0, actionWidth: hold })).toEqual({ outcome: 'commit', side: 'end' });
  });
});
