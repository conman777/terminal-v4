import { describe, expect, it } from 'vitest';
import { DOCK_MIN_WIDTH, RUN_MODES, canvasDocks, progressSummary, runModeFlags, taskCounts, waveLayout } from './orchestraBoard';

const task = (status, outcome = '') => ({ status, outcome });
const builder = parallel => ({ parallel, role: 'builder' });
const reviewer = parallel => ({ parallel, role: 'reviewer' });

describe('runModeFlags', () => {
  const lead = [builder(true), builder(false), builder(true), reviewer(false)];

  it('runs one task at a time', () => {
    expect(runModeFlags('sequential', lead)).toEqual([false, false, false, false]);
  });

  it('keeps the lead\'s own flags in smart order', () => {
    expect(runModeFlags('smart', lead)).toEqual([true, false, true, false]);
  });

  it('runs every builder together and still leaves a final reviewer to run last on its own', () => {
    expect(runModeFlags('parallel', lead)).toEqual([true, true, true, false]);
  });

  it('runs a trailing reviewer last even when the lead marked it parallel', () => {
    expect(runModeFlags('parallel', [builder(false), builder(false), reviewer(true)])).toEqual([true, true, false]);
  });

  it('runs every task together when no reviewer closes the plan', () => {
    expect(runModeFlags('parallel', [builder(false), builder(false), builder(false)])).toEqual([true, true, true]);
  });

  it('treats a reviewer that is not last like any other task', () => {
    expect(runModeFlags('parallel', [reviewer(false), builder(false), builder(false)])).toEqual([true, true, true]);
  });

  it('marks a lone task parallel, which changes nothing because it has no one to wait for', () => {
    expect(runModeFlags('parallel', [builder(false)])).toEqual([true]);
  });

  it('falls back to smart order for an unknown mode', () => {
    expect(runModeFlags('whatever', lead)).toEqual([true, false, true, false]);
  });

  it('lists the three modes with Smart order first-class', () => {
    expect(RUN_MODES.map(mode => [mode.id, mode.label])).toEqual([['sequential', 'One at a time'], ['smart', 'Smart order'], ['parallel', 'All at once']]);
  });
});

describe('taskCounts and progressSummary', () => {
  const tasks = [task('done'), task('done'), task('done'), task('working'), task('working'), task('working'), task('waiting'), task('waiting'), task('waiting'), task('waiting')];

  it('counts every state', () => {
    expect(taskCounts([...tasks, task('blocked', 'failed'), task('blocked', 'skipped'), task('blocked', 'unmerged'), task('blocked')]))
      .toEqual({ total: 14, done: 3, working: 3, waiting: 4, blocked: 1, unmerged: 1, skipped: 1, failed: 1 });
  });

  it('writes the one-line summary from the counts', () => {
    expect(progressSummary(taskCounts(tasks))).toBe('3 of 10 done · 3 working · 4 waiting');
  });

  it('adds the counts of tasks in trouble only when they are not zero', () => {
    expect(progressSummary({ total: 8, done: 1, working: 1, waiting: 2, blocked: 1, unmerged: 1, skipped: 1, failed: 1 }))
      .toBe('1 of 8 done · 1 working · 2 waiting · 1 blocked · 1 not merged · 1 skipped · 1 failed');
  });

  it('leaves out working and waiting once there are none, and says when everything is done', () => {
    expect(progressSummary({ total: 4, done: 4, working: 0, waiting: 0, blocked: 0, unmerged: 0, skipped: 0, failed: 0 })).toBe('4 of 4 done');
    expect(progressSummary({ total: 4, done: 2, working: 0, waiting: 0, blocked: 0, unmerged: 0, skipped: 0, failed: 2 })).toBe('2 of 4 done · 2 failed');
  });
});

describe('waveLayout', () => {
  it('forks up to three tasks and lays out a bigger wave as a grid', () => {
    expect([1, 2, 3, 4, 10, 12].map(count => waveLayout(count))).toEqual(['fork', 'fork', 'fork', 'grid', 'grid', 'grid']);
  });
});

describe('canvasDocks', () => {
  it('docks the detail pane only on a wide canvas', () => {
    expect([0, 899, DOCK_MIN_WIDTH, 1400].map(canvasDocks)).toEqual([false, false, true, true]);
  });
});
