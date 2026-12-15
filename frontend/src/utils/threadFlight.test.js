import { describe, expect, it } from 'vitest';
import { MAX_TRAVEL_PX, canFly, expectThreadReturn, flightPath, reversePath, takeThreadReturn } from './threadFlight';

const rect = (left, top, width, height) => ({ left, top, width, height });
const SLOT = rect(8, 200, 280, 40);
const TAB = rect(200, 60, 80, 26);
const BAR = rect(8, 58, 280, 30);
const translate = frame => frame.transform.match(/translate3d\((-?[\d.]+)px, (-?[\d.]+)px, 0\) scale\(([\d.]+)\)/).slice(1).map(Number);

describe('flightPath', () => {
  it('sinks first, then glides up and right into the tab, shrinking and fading on landing', () => {
    const path = flightPath(SLOT, TAB, BAR);
    expect([path.reaches, path.frames.map(frame => frame.offset), path.frames.map(frame => frame.opacity), path.frames.map(translate)]).toEqual([
      true,
      [0, 0.2, 0.6, 0.8, 1],
      [1, 1, 1, 0.85, 0],
      [[0, 0, 1], [0, -8.8, 0.95], [-1, -102.9, 0.632], [-3.2, -142.6, 0.346], [-4, -147, 0.314]],
    ]);
  });

  it('ends with the ghost centred on the tab, scaled from its right edge', () => {
    const [dx, dy, scale] = translate(flightPath(SLOT, TAB, BAR).frames.at(-1));
    const right = SLOT.left + SLOT.width + dx;
    expect([Math.round(right - (SLOT.width * scale) / 2), Math.round(SLOT.top + SLOT.height / 2 + dy)]).toEqual([TAB.left + TAB.width / 2, BAR.top + BAR.height / 2]);
  });

  it('caps a long trip at the travel limit and fades out before it arrives', () => {
    const far = rect(8, 700, 280, 40);
    const path = flightPath(far, TAB, BAR);
    expect([path.reaches, translate(path.frames.at(-1))[1], path.frames[3].opacity]).toEqual([false, -MAX_TRAVEL_PX, 0]);
  });

  it('takes longer for longer trips, within 380 to 520ms', () => {
    expect([flightPath(rect(8, 90, 280, 40), TAB, BAR).ms, flightPath(SLOT, TAB, BAR).ms, flightPath(rect(8, 900, 280, 40), TAB, BAR).ms]).toEqual([380, 391.45, 396]);
  });
});

describe('reversePath', () => {
  it('plays the same keyframes backwards with matching offsets and ends sharp', () => {
    const { frames } = flightPath(SLOT, TAB, BAR);
    const back = reversePath(frames);
    expect([back.map(frame => frame.offset), back.map(frame => frame.transform), back.at(-1).filter, back[0].filter]).toEqual([
      [0, 0.2, 0.4, 0.8, 1], [...frames].reverse().map(frame => frame.transform), 'blur(0px)', 'blur(1.5px)',
    ]);
  });
});

describe('takeThreadReturn', () => {
  it('returns nothing for a thread that never flew', () => {
    expectThreadReturn('ss-never', 'done');
    expect(takeThreadReturn('ss-never')).toBeNull();
  });
});

describe('canFly', () => {
  it('is off without the Web Animations API or when motion is reduced', () => {
    const win = reduced => ({ Element: { prototype: { animate() {} } }, matchMedia: () => ({ matches: reduced }) });
    expect([canFly(win(false)), canFly(win(true)), canFly({ Element: { prototype: {} }, matchMedia: () => ({ matches: false }) }), canFly(undefined)]).toEqual([true, false, false, false]);
  });
});
