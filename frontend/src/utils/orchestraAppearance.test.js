import { describe, expect, it } from 'vitest';
import { MODEL_PALETTE, modelAppearance, taskSegments } from './orchestraAppearance';

const [ORANGE, GREEN] = MODEL_PALETTE;

describe('modelAppearance', () => {
  it('colours Anthropic models orange and OpenAI models green, by agent or by model name', () => {
    expect([
      modelAppearance({ agentId: 'claude', model: 'sonnet' }).color,
      modelAppearance({ model: 'claude-opus-4-1' }).color,
      modelAppearance({ model: 'haiku' }).color,
      modelAppearance({ agentId: 'codex', model: 'gpt-6-astra' }).color,
      modelAppearance({ model: 'gpt-5.2' }).color,
      modelAppearance({ model: 'o3-mini' }).color,
    ]).toEqual([ORANGE, ORANGE, ORANGE, GREEN, GREEN, GREEN]);
  });

  it('gives an unknown model the same palette colour every time, never the two provider colours', () => {
    const first = modelAppearance({ agentId: 'v4', model: 'qwen-3-coder' }).color;
    expect([modelAppearance({ agentId: 'v4', model: 'qwen-3-coder' }).color, MODEL_PALETTE.slice(2).includes(first)]).toEqual([first, true]);
  });

  it('spreads unknown models over the whole spare palette', () => {
    const colors = new Set(['a', 'bb', 'ccc', 'dddd', 'eeeee', 'ffffff', 'ggggggg', 'hhhhhhhh', 'iiiiiiiii', 'jjjjjjjjjj', 'k', 'l', 'm'].map(model => modelAppearance({ agentId: 'x', model }).color));
    expect(colors.size).toBeGreaterThan(1);
    expect([...colors].every(color => MODEL_PALETTE.slice(2).includes(color))).toBe(true);
  });

  it.each([
    [{ model: 'sonnet' }, 'S'],
    [{ model: 'gpt-6-astra' }, 'G'],
    [{ model: 'claude-sonnet-4-6' }, 'S'],
    [{ model: '  opus' }, 'O'],
    [{}, 'O'],
  ])('takes the initial of the model name %j', (input, initial) => {
    expect(modelAppearance(input).initial).toBe(initial);
  });

  it('falls back to a neutral appearance when nothing is known', () => {
    expect(modelAppearance({})).toEqual({ color: 'var(--accent-primary)', initial: 'O' });
  });
});

describe('taskSegments', () => {
  const states = segments => segments.join(',');

  it('leaves a waiting task empty', () => {
    expect(states(taskSegments({ status: 'waiting', completed: 4 }))).toBe(',,,,,');
  });

  it('fills one segment per completed step up to five and blinks the next while it works', () => {
    expect([
      states(taskSegments({ status: 'working', completed: 0, live: true })),
      states(taskSegments({ status: 'working', completed: 2, live: true })),
      states(taskSegments({ status: 'working', completed: 40, live: true })),
    ]).toEqual(['now,,,,,', 'on,on,now,,,', 'on,on,on,on,on,now']);
  });

  it('does not blink a working task that is not live', () => {
    expect(states(taskSegments({ status: 'working', completed: 1, live: false }))).toBe('on,,,,,');
  });

  it('fills every segment when done, whatever was counted', () => {
    expect([states(taskSegments({ status: 'done', completed: 0 })), taskSegments({ status: 'done', completed: 0 }).length]).toEqual(['on,on,on,on,on,on', 6]);
  });

  it('keeps what a blocked or failed task had completed and does not blink', () => {
    expect(states(taskSegments({ status: 'blocked', completed: 3, live: true }))).toBe('on,on,on,,,');
  });

  it('treats a missing or negative count as none', () => {
    expect(states(taskSegments({ status: 'working', live: true }))).toBe('now,,,,,');
    expect(states(taskSegments({ status: 'working', completed: -3, live: true }))).toBe('now,,,,,');
  });
});
