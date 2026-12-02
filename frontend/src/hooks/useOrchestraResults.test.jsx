import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiGet } from '../utils/api';
import { useOrchestraResults } from './useOrchestraResults';

vi.mock('../utils/api', () => ({ apiGet: vi.fn() }));

const LEAD_PATH = '/work/app';
const turnsFor = (files, from = 'aaa', to = 'bbb') => ({ turns: { t1: { from, to, files, added: files.reduce((s, f) => s + f.added, 0), removed: files.reduce((s, f) => s + f.removed, 0) } } });
const patch = '--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n';
const done = { state: 'done', merge: 'pending' };
const workers = { 0: { sessionId: 'ss-a' }, 1: { sessionId: 'ss-b' } };
const calls = () => vi.mocked(apiGet).mock.calls.map(([url]) => url);
const changesCalls = () => calls().filter(url => url.includes('/turn-changes'));

beforeEach(() => {
  vi.mocked(apiGet).mockReset();
  vi.mocked(apiGet).mockImplementation(async url => {
    if (url.includes('/ss-a/turn-changes')) return turnsFor([{ path: 'a.js', added: 1, removed: 1 }]);
    if (url.includes('/ss-b/turn-changes')) return turnsFor([{ path: 'big.js', added: 300, removed: 20 }], 'ccc', 'ddd');
    if (url.startsWith('/api/workspace/git/diff')) return { patch, binary: false, truncated: false };
    return {};
  });
});

const run = (initial) => renderHook(props => useOrchestraResults(props), { initialProps: { tasks: [done, { state: 'working', merge: 'pending' }], workers, workspacePath: LEAD_PATH, lookOnly: false, ...initial } });

describe('useOrchestraResults', () => {
  it('fetches a finished task once, merges its turns and picks the lines of a small change', async () => {
    const { result } = run();
    await waitFor(() => expect(result.current[0]?.status).toBe('ready'));
    expect([result.current[0].files, result.current[0].range, result.current[0].lines, result.current[1], changesCalls()]).toEqual([
      [{ path: 'a.js', added: 1, removed: 1, binary: false }], { from: 'aaa', to: 'bbb' }, { lines: [{ kind: 'del', text: 'const a = 1;' }, { kind: 'add', text: 'const a = 2;' }], more: 0 }, undefined,
      ['/api/structured/sessions/ss-a/turn-changes'],
    ]);
  });

  it('asks the diff of the biggest file against the lead folder, whose git has the snapshots even after a worktree is gone', async () => {
    const { result } = run();
    await waitFor(() => expect(result.current[0]?.status).toBe('ready'));
    const diff = new URL(calls().find(url => url.startsWith('/api/workspace/git/diff')), 'http://x');
    expect(Object.fromEntries(diff.searchParams)).toEqual({ path: LEAD_PATH, mode: 'turn', from: 'aaa', to: 'bbb', file: 'a.js' });
  });

  it('does not fetch a diff for a big change', async () => {
    const { result } = run({ tasks: [{ state: 'working', merge: 'pending' }, done] });
    await waitFor(() => expect(result.current[1]?.status).toBe('ready'));
    expect([result.current[1].lines, calls().some(url => url.startsWith('/api/workspace/git/diff'))]).toEqual([null, false]);
  });

  it('keeps the map when the diff is unavailable', async () => {
    vi.mocked(apiGet).mockImplementation(async url => {
      if (url.startsWith('/api/workspace/git/diff')) throw new Error('Turn snapshot is no longer available');
      return turnsFor([{ path: 'a.js', added: 1, removed: 1 }]);
    });
    const { result } = run();
    await waitFor(() => expect(result.current[0]?.status).toBe('ready'));
    expect([result.current[0].lines, result.current[0].files.length]).toEqual([null, 1]);
  });

  it('shows loading first, then does not fetch again when the board re-renders with the same state', async () => {
    const { result, rerender } = run();
    expect(result.current[0]).toEqual({ status: 'loading', sessionId: 'ss-a' });
    await waitFor(() => expect(result.current[0]?.status).toBe('ready'));
    rerender({ tasks: [{ ...done }, { state: 'working', merge: 'pending' }], workers: { ...workers }, workspacePath: LEAD_PATH, lookOnly: false });
    await act(async () => {});
    expect(changesCalls().length).toBe(1);
  });

  it('fetches a task when it finishes and refetches only when its merge state changes, keeping the old picture meanwhile', async () => {
    const { result, rerender } = run({ tasks: [{ state: 'working', merge: 'pending' }, { state: 'working', merge: 'pending' }] });
    expect([result.current, changesCalls().length]).toEqual([{}, 0]);
    rerender({ tasks: [done, { state: 'working', merge: 'pending' }], workers, workspacePath: LEAD_PATH, lookOnly: false });
    await waitFor(() => expect(result.current[0]?.status).toBe('ready'));
    let release;
    vi.mocked(apiGet).mockImplementation(url => (url.includes('/turn-changes')
      ? new Promise(resolve => { release = () => resolve(turnsFor([{ path: 'a.js', added: 1, removed: 1 }, { path: 'b.js', added: 2, removed: 0 }])); })
      : Promise.resolve({ patch })));
    rerender({ tasks: [{ state: 'done', merge: 'merged' }, { state: 'working', merge: 'pending' }], workers, workspacePath: LEAD_PATH, lookOnly: false });
    expect([result.current[0].status, result.current[0].files.length]).toEqual(['ready', 1]);
    await act(async () => { release(); });
    await waitFor(() => expect(result.current[0].files.length).toBe(2));
    expect(changesCalls().length).toBe(2);
  });

  it('also fetches a failed task, to say whether its work was kept', async () => {
    const { result } = run({ tasks: [{ state: 'failed', merge: 'pending' }, { state: 'waiting', merge: 'pending' }] });
    await waitFor(() => expect(result.current[0]?.status).toBe('ready'));
    expect(changesCalls()).toEqual(['/api/structured/sessions/ss-a/turn-changes']);
  });

  it('fetches nothing for a look-only run (finished or failed), a task without a worker, or when there is no run', async () => {
    const lookOnly = run({ lookOnly: true, tasks: [done, { state: 'failed', merge: 'pending' }] });
    const noWorker = run({ workers: {} });
    const off = run({ tasks: [] });
    await act(async () => {});
    expect([lookOnly.result.current, noWorker.result.current, off.result.current, calls()]).toEqual([{}, {}, {}, []]);
  });

  it('forgets the picture of a replaced worker so the next attempt never shows the old files', async () => {
    const { result, rerender } = run();
    await waitFor(() => expect(result.current[0]?.status).toBe('ready'));
    rerender({ tasks: [done, { state: 'working', merge: 'pending' }], workers: { 0: { sessionId: 'ss-b' }, 1: workers[1] }, workspacePath: LEAD_PATH, lookOnly: false });
    expect(result.current[0]).toEqual({ status: 'loading', sessionId: 'ss-b' });
    await waitFor(() => expect(result.current[0]?.status).toBe('ready'));
    expect(result.current[0].files.map(file => file.path)).toEqual(['big.js']);
  });

  it('says the changes are unavailable when the route fails and nothing was loaded before', async () => {
    vi.mocked(apiGet).mockRejectedValue(new Error('down'));
    const { result } = run();
    await waitFor(() => expect(result.current[0]?.status).toBe('error'));
  });
});
