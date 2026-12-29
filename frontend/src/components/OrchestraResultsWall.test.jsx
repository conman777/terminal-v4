import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestraView } from './OrchestraView';
import { openDiffPane } from '../utils/diffPane';
import { buildOrchestraGraph } from '../utils/orchestraGraph';
import { withOrchestraInstructions } from '../utils/orchestraMode';
import { TEAM_START_TEXT, normalizeTeam } from '../utils/orchestraTeam';

vi.mock('../utils/diffPane', () => ({ openDiffPane: vi.fn(() => true) }));

const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
const team = normalizeTeam({ members: [
  { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
  { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
] });
const titles = ['Dark mode toggle', 'Cache thread list reads', 'Fix sidebar flicker', 'Measure idle CPU', 'Update docs', 'Audit slow startup'];
const plan = card({ type: 'plan', tasks: titles.map((title, index) => ({ title, agent: `builder-${(index % 2) + 1}`, parallel: index > 0 })) });
const started = [{ role: 'user', content: withOrchestraInstructions('Build it', { team }), messageId: 'u0' }, { role: 'assistant', content: plan, messageId: 'p1' },
  { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' }];
const { steps } = buildOrchestraGraph({ messages: started });

const file = (path, added, removed) => ({ path, added, removed, binary: false });
const ready = (files, extra = {}) => ({
  status: 'ready', sessionId: 'x', files, added: files.reduce((sum, item) => sum + item.added, 0), removed: files.reduce((sum, item) => sum + item.removed, 0),
  turnCount: 1, range: { from: 'aaa', to: 'bbb' }, lines: null, ...extra,
});
const idle = { state: 'waiting', merge: 'pending', mergeNote: '', error: '', skippedBecause: null, waitingForApprovalSince: null, lastActivityAt: null, startedAt: null, reply: '' };
const now = Date.now();

function makeTeam({ infos, states, unmerged = {}, results = {}, snapshots = {}, failures = {}, status = 'running', lookOnly = false, busy = false, onRetryWorker = vi.fn(), onOpenWorker = vi.fn(), mergeAgain = vi.fn() }) {
  return {
    members: team.members, workers: Object.fromEntries(titles.map((_, index) => [index, { sessionId: `ss-${index}` }])), snapshots, states, failures, unmerged, results,
    control: { members: null, tasks: titles.map((_, index) => ({ ...idle, ...infos[index] })), status, lookOnly, leftovers: [], startError: '', actionError: '', busy,
      stopTask: vi.fn(), stopRun: vi.fn(), mergeAgain, resumeRun: vi.fn(), retryStart: vi.fn(), ...(infos.leftovers ? { leftovers: infos.leftovers } : {}) },
    onApproveWorker: vi.fn(), onOpenWorker, onRetryWorker,
  };
}

const view = (teamProp, props = {}) => <OrchestraView steps={steps} model="claude-sonnet" onApprove={vi.fn()} onSelect={vi.fn()} workspacePath="/work/app" team={teamProp} {...props} />;
const wall = () => screen.getByRole('region', { name: 'Task results' });
const tile = title => within(wall()).getByRole('button', { name: new RegExp(`^Results of task \\d: ${title}$`) }).closest('li');
const kinds = () => [...wall().querySelectorAll('li[data-kind]')].map(item => item.dataset.kind);
const merged = { state: 'done', merge: 'merged' };

afterEach(() => cleanup());
beforeEach(() => vi.mocked(openDiffPane).mockClear());

describe('OrchestraResultsWall tiles', () => {
  const mixed = () => makeTeam({
    states: { 0: 'done', 1: 'done', 2: 'done', 3: 'working', 4: 'failed', 5: 'done' },
    infos: [merged, merged, merged, { state: 'working', startedAt: now - 4 * 60_000 }, { state: 'failed', error: 'Stopped: merge conflict in FEATURES.md\nmore detail' }, { state: 'done', reply: 'All fine.' }],
    snapshots: { 'ss-3': { state: 'working', activity: 'Running the app for 60 s', reply: '', steps: 12, log: [] } },
    results: {
      0: ready([file('src/threadStore.rs', 200, 40), file('src/cache.rs', 60, 0), file('src/lib.rs', 10, 0), file('src/tests.rs', 40, 6), file('src/old_scan.rs', 0, 30)]),
      1: ready([file('src/App.jsx', 1, 1)], { lines: { lines: [{ kind: 'del', text: 'useEffect(() => refresh(), [list])' }, { kind: 'add', text: 'useEffect(() => refresh(), [listKey])' }], more: 0 } }),
      2: ready([file('README.md', 3, 1), file('docs/a.md', 1, 0)]),
      5: ready([]),
    },
  });

  it('shows one tile per task, each in the kind of picture its work calls for', () => {
    render(view(mixed()));
    expect(kinds()).toEqual(['changes', 'changes', 'changes', 'running', 'failed', 'report']);
    expect(wall().querySelectorAll('li').length).toBe(titles.length);
  });

  it('draws a big change as a map of blocks and totals it with the merge state', () => {
    render(view(mixed()));
    const map = within(tile('Dark mode toggle')).getByRole('img', { name: /^Where it changed: threadStore\.rs, cache\.rs, tests\.rs, old_scan\.rs, lib\.rs$/ });
    expect([map.querySelectorAll('.orw-block').length, tile('Dark mode toggle').querySelector('.orw-foot').textContent]).toEqual([5, '+310−76· 5 files✓ merged']);
  });

  it('draws a small change as its key lines with the +/− colouring', () => {
    render(view(mixed()));
    const lines = within(tile('Cache thread list reads')).getByRole('img', { name: /^Key lines changed/ });
    expect([...lines.querySelectorAll('span.is-add, span.is-del')].map(item => [item.className, item.textContent])).toEqual([
      ['is-del', '− useEffect(() => refresh(), [list])'], ['is-add', '+ useEffect(() => refresh(), [listKey])'],
    ]);
  });

  it('shows a running task with a dashed tile, its agent and elapsed time and the activity the board has', () => {
    render(view(mixed()));
    const running = tile('Measure idle CPU');
    expect([running.classList.contains('is-running'), running.querySelector('.orw-agent').textContent, running.querySelector('.orw-time').textContent, running.querySelector('.orw-vis').textContent, running.querySelector('.orw-foot').textContent]).toEqual([
      true, 'Codex · gpt-6-astra', '· 4m…', 'Running the app for 60 s12 steps so far', 'Working',
    ]);
  });

  it('shows a failed task with the first line of its error', () => {
    render(view(mixed()));
    expect([tile('Update docs').querySelector('.orw-vis').textContent, tile('Update docs').querySelector('.orw-foot').textContent]).toEqual(['Stopped: merge conflict in FEATURES.md', 'Failed']);
  });

  it('says what a finished task that changed nothing reported', () => {
    render(view(mixed()));
    expect([tile('Audit slow startup').querySelector('.orw-vis').textContent, tile('Audit slow startup').querySelector('.orw-foot').textContent]).toEqual(['All fine.', 'No file changes recorded']);
  });

  it('says so when a finished task\'s changes could not be read, instead of claiming it changed nothing', () => {
    const unreadable = mixed();
    unreadable.results[5] = { status: 'error', sessionId: 'ss-5' };
    render(view(unreadable));
    expect(tile('Audit slow startup').querySelector('.orw-foot').textContent).toBe('Couldn\u2019t read its changes');
  });

  it('says a finished task is reading its changes before they arrive', () => {
    const loading = mixed();
    loading.results[0] = { status: 'loading', sessionId: 'ss-0' };
    render(view(loading));
    expect([tile('Dark mode toggle').querySelector('.orw-vis').textContent, tile('Dark mode toggle').querySelector('.orw-foot').textContent]).toEqual(['Loading changes…', 'Reading the changes…']);
  });
});

describe('OrchestraResultsWall look-only', () => {
  it('shows the first three findings, the count and the look-only label', () => {
    const lookOnly = makeTeam({
      lookOnly: true, states: { 0: 'done' }, infos: [{ state: 'done', merge: 'pending', reply: '- Settings read 4 times at boot\n- Fonts block first paint\n- A third\n- A fourth' }],
    });
    render(view(lookOnly));
    const audit = tile('Dark mode toggle');
    expect([[...audit.querySelectorAll('.orw-lines > span:not(.orw-tag)')].map(item => item.textContent), audit.querySelector('.orw-tag').textContent, audit.querySelector('.orw-foot').textContent]).toEqual([
      ['● Settings read 4 times at boot', '● Fonts block first paint', '● A third'], 'look-only', '4 findings · 0 edits',
    ]);
  });
});

describe('OrchestraResultsWall live updates', () => {
  const running = () => makeTeam({ states: { 0: 'working', 1: 'working' }, infos: [{ state: 'working', startedAt: now - 5000 }, { state: 'working' }], snapshots: { 'ss-0': { state: 'working', activity: 'Editing', reply: '', steps: 2, log: [] } } });

  it('turns a running tile into the picture of its work when the task finishes', () => {
    const { rerender } = render(view(running()));
    const before = [tile('Dark mode toggle').dataset.kind, tile('Dark mode toggle').querySelector('.orw-vis').textContent];
    rerender(view(makeTeam({ states: { 0: 'done', 1: 'working' }, infos: [merged, { state: 'working' }], results: { 0: ready([file('a.rs', 90, 10), file('b.rs', 40, 0), file('c.rs', 30, 0), file('d.rs', 20, 0)]) } })));
    expect([before, tile('Dark mode toggle').dataset.kind, tile('Dark mode toggle').querySelector('.orw-foot').textContent]).toEqual([['running', 'Editing2 steps so far'], 'changes', '+180−10· 4 files✓ merged']);
  });

  it('turns a running tile into a failure with the error and what was kept when the task fails', () => {
    const { rerender } = render(view(running()));
    const failed = makeTeam({ states: { 0: 'failed', 1: 'working' }, infos: [{ state: 'failed', error: 'No activity for 20 minutes, so V4 stopped it.' }, { state: 'working' }] });
    failed.control.leftovers = [{ task: 0, id: 'w0', path: '/wt', branch: 'codex/task-1-dark-0123' }];
    rerender(view(failed));
    expect([tile('Dark mode toggle').dataset.kind, tile('Dark mode toggle').querySelector('.orw-vis').textContent]).toEqual(['failed', 'No activity for 20 minutes, so V4 stopped it.Changes kept on branch codex/task-1-dark-0123']);
  });

  it('says a task is not merged and merges again from the tile', () => {
    const mergeAgain = vi.fn();
    render(view(makeTeam({ mergeAgain, states: { 0: 'done', 1: 'working' }, unmerged: { 0: { note: 'It clashes with other changes in FEATURES.md.' } }, infos: [{ state: 'done', merge: 'notMerged' }, { state: 'working' }], results: { 0: ready([file('FEATURES.md', 3, 0)]) } })));
    expect(tile('Dark mode toggle').querySelector('.orw-merge').textContent).toBe('Not merged');
    fireEvent.click(within(tile('Dark mode toggle')).getByRole('button', { name: 'Merge task 1 again' }));
    expect(mergeAgain).toHaveBeenCalledWith(0);
  });

  it('retries a failed task from its tile, and offers no retry on a task that only waits for an earlier failure', () => {
    const onRetryWorker = vi.fn();
    render(view(makeTeam({ onRetryWorker, states: { 0: 'failed', 1: 'failed' }, infos: [{ state: 'failed', error: 'Timed out' }, { state: 'skipped', skippedBecause: 0, error: 'Skipped because task 1 failed' }] })));
    fireEvent.click(within(tile('Dark mode toggle')).getByRole('button', { name: 'Retry task 1' }));
    expect([onRetryWorker.mock.calls, within(tile('Cache thread list reads')).queryByRole('button', { name: /^Retry/ }), tile('Cache thread list reads').dataset.kind]).toEqual([[[0]], null, 'skipped']);
  });
});

describe('OrchestraResultsWall interaction', () => {
  const base = (extra = {}) => makeTeam({ states: { 0: 'done', 1: 'working' }, infos: [merged, { state: 'working' }], results: { 0: ready([file('a.rs', 5, 1)]) }, ...extra });

  it('selects the task when its tile is clicked, and deselects it on a second click', () => {
    const onSelect = vi.fn();
    const { rerender } = render(view(base(), { onSelect }));
    fireEvent.click(within(tile('Dark mode toggle')).getByRole('button', { name: /^Results of task 1/ }));
    expect(onSelect).toHaveBeenLastCalledWith({ key: expect.stringContaining(':task:'), label: 'Task 1 · Dark mode toggle' });
    const { key } = onSelect.mock.lastCall[0];
    rerender(view(base(), { onSelect, selectedKey: key }));
    expect(within(tile('Dark mode toggle')).getByRole('button', { name: /^Results of task 1/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(tile('Dark mode toggle')).getByRole('button', { name: /^Results of task 1/ }));
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it('opens the worker thread and the turn diff straight from the tile', () => {
    const onOpenWorker = vi.fn();
    render(view(base({ onOpenWorker })));
    fireEvent.click(within(tile('Dark mode toggle')).getByRole('button', { name: 'Open thread for task 1' }));
    fireEvent.click(within(tile('Dark mode toggle')).getByRole('button', { name: 'Open the diff of task 1' }));
    expect([onOpenWorker.mock.calls, vi.mocked(openDiffPane).mock.calls]).toEqual([[['ss-0']], [[{ workspacePath: '/work/app', turnRange: { from: 'aaa', to: 'bbb' } }]]]);
  });

  it('offers no diff link without a snapshot range or a folder, and none on a running tile', () => {
    render(view(base({ results: { 0: ready([file('a.rs', 5, 1)], { range: null }) } })));
    expect([within(tile('Dark mode toggle')).queryByRole('button', { name: /diff/ }), within(tile('Measure idle CPU')).queryByRole('button', { name: /diff/ })]).toEqual([null, null]);
  });

  it('totals only what merged, counting a shared file once', () => {
    render(view(makeTeam({
      states: { 0: 'done', 1: 'done', 2: 'done' }, infos: [merged, merged, { state: 'done', merge: 'notMerged' }], unmerged: { 2: { note: 'It clashes.' } },
      results: { 0: ready([file('a.rs', 10, 2), file('shared.rs', 4, 0)]), 1: ready([file('shared.rs', 1, 1)]), 2: ready([file('z.rs', 99, 99)]) },
    })));
    expect(screen.getByRole('group', { name: 'Merged so far' }).textContent).toBe('All merged so far+15−3· 2 files');
  });

  it('has no summary bar before anything merged and the run is not finished', () => {
    render(view(base({ infos: [{ state: 'working' }, { state: 'working' }], states: { 0: 'working', 1: 'working' }, results: {} })));
    expect(screen.queryByRole('group', { name: 'Merged so far' })).toBeNull();
  });
});

describe('OrchestraResultsWall ask lead to sum up', () => {
  const finished = (extra = {}) => makeTeam({ status: 'reported', states: { 0: 'done', 1: 'done' }, infos: [merged, merged], results: { 0: ready([file('a.rs', 5, 1)]), 1: ready([file('b.rs', 2, 0)]) }, ...extra });

  it('asks the lead once the run is over and the lead is idle', async () => {
    const onSend = vi.fn().mockResolvedValue();
    render(view(finished(), { onSend }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask lead to sum up' })); });
    expect(onSend).toHaveBeenCalledWith('Sum up what the team did, in a few lines.');
  });

  it('says when the lead did not accept it', async () => {
    const onSend = vi.fn().mockRejectedValue(new Error('Orchestra did not get that. Try again.'));
    render(view(finished(), { onSend }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask lead to sum up' })); });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Orchestra did not get that. Try again.'));
  });

  it('is not offered while tasks still run, while the lead is answering, or without a way to send', () => {
    const onSend = vi.fn();
    const { rerender } = render(view(finished({ status: 'running' }), { onSend }));
    const running = screen.queryByRole('button', { name: 'Ask lead to sum up' });
    rerender(view(finished(), { onSend, isStreaming: true }));
    const streaming = screen.queryByRole('button', { name: 'Ask lead to sum up' });
    rerender(view(finished()));
    expect([running, streaming, screen.queryByRole('button', { name: 'Ask lead to sum up' })]).toEqual([null, null, null]);
  });
});

describe('OrchestraResultsWall visibility', () => {
  it('is not drawn without a server run, nor for a single task, nor for an older build', () => {
    const noRun = makeTeam({ states: {}, infos: [] });
    noRun.control.tasks = [];
    const { rerender } = render(view(noRun));
    const without = screen.queryByRole('region', { name: 'Task results' });
    const one = buildOrchestraGraph({ messages: [started[0], { role: 'assistant', content: card({ type: 'plan', tasks: [{ title: 'Only task', agent: 'builder-1' }] }), messageId: 'p1' }, started[2]] }).steps;
    const single = makeTeam({ states: { 0: 'done' }, infos: [merged] });
    single.control.tasks = single.control.tasks.slice(0, 1);
    rerender(<OrchestraView steps={one} model="claude-sonnet" team={single} />);
    expect([without, screen.queryByRole('region', { name: 'Task results' })]).toEqual([null, null]);
  });
});

it('counts only explicit tester verdicts and groups repeated failures by symptom', () => {
  const replies = ['QA ISSUE | Save fails', 'QA PASS | Saved', 'QA ISSUE | save fails', 'QA BLOCKED | No login', 'PASS', 'QA PASS | '];
  const infos = replies.map(reply => ({ state: 'done', reply }));
  render(view(makeTeam({ lookOnly: true, infos, states: Object.fromEntries(infos.map((_, index) => [index, 'done'])) })));
  const summary = within(wall()).getByRole('region', { name: 'Tester reports' });
  expect(summary).toHaveTextContent('1 passed · 2 flagged · 1 blocked · 2 unclassified');
  expect(summary).toHaveTextContent('Save fails · Tasks 1, 3');
});
