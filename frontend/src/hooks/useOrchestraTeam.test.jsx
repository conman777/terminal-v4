import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEAM_REFRESH_MS, useOrchestraTeam } from './useOrchestraTeam';
import { buildOrchestraGraph } from '../utils/orchestraGraph';
import { withOrchestraInstructions } from '../utils/orchestraMode';
import { withPlanEdits } from '../utils/orchestraGraph';
import { apiFetch } from '../utils/api';
import { TEAM_START_TEXT, normalizeTeam, teamResultsText } from '../utils/orchestraTeam';
import { requestPlanStart, resetPlanStarts } from '../utils/orchestraStart';
import { resetOrchestraRunsCache } from '../utils/orchestraRuns';

const server = vi.hoisted(() => ({ runs: [], started: null, startStatus: 200, retried: [], refuse: '', startError: 'No' }));
vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));

const team = normalizeTeam({ members: [
  { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex' },
  { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Sonnet' },
  { role: 'reviewer', agentId: 'claude', model: 'opus', label: 'Opus' },
] });
const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
const titles = ['Add filters', 'Add editing', 'Check it all'];
const plan = card({ type: 'plan', tasks: [
  { title: titles[0], agent: 'builder-1', parallel: true }, { title: titles[1], agent: 'builder-2', parallel: true }, { title: titles[2], agent: 'reviewer' },
] });
const messages = [
  { role: 'user', content: withOrchestraInstructions('Add filters and editing', { team }), messageId: 'u0' },
  { role: 'assistant', content: plan, messageId: 'p1' },
  { role: 'user', content: withOrchestraInstructions(TEAM_START_TEXT, { team }), messageId: 'u1' },
];
const done = card({ type: 'done', summary: 'All done.' });

function serverRun(states, extra = {}) {
  return {
    id: 'run-1', leadId: 'ss-lead', status: 'running', attention: [],
    tasks: titles.map((title, index) => ({ title, member: team.members[index], state: states[index] || 'waiting', merge: 'pending',
      ...(states[index] && states[index] !== 'waiting' && states[index] !== 'skipped' ? { workerId: `ss-w${index + 1}` } : {}) })),
    ...extra,
  };
}

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });

// The page that sent the start message asks the server for the run, so a started plan is set up as the Start button leaves it.
function setup({ messageList = messages, sessions = [], startedHere = true, leadStreaming = false } = {}) {
  if (startedHere) requestPlanStart('ss-lead');
  const props = () => ({ lead: { id: 'ss-lead' }, messages: messageList, steps: buildOrchestraGraph({ messages: messageList }).steps, sessions, leadStreaming });
  const hook = renderHook(current => useOrchestraTeam(current), { initialProps: props() });
  return { hook, rerender: (changes = {}) => hook.rerender({ ...props(), ...changes }) };
}

const calls = (method, path) => apiFetch.mock.calls.filter(([url, options]) => (options?.method || 'GET') === method && url.startsWith(path));

beforeEach(() => {
  resetPlanStarts();
  resetOrchestraRunsCache();
  Object.assign(server, { runs: [], started: serverRun({}), startStatus: 200, retried: [], refuse: '', startError: 'No', unreachable: false });
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (url, options = {}) => {
    if (options.method === 'POST' && url === '/api/orchestra/runs') {
      if (server.unreachable) throw new TypeError('Failed to fetch');
      if (server.startStatus !== 200) return reply(server.startStatus, { error: server.startError });
      server.runs = [server.started];
      return reply(200, { run: server.started });
    }
    if (options.method === 'POST' && /\/(retry|cancel|merge|resume)$/.test(url)) {
      server.retried.push(url);
      if (server.refuse) return reply(409, { error: server.refuse });
      return reply(200, { run: server.started });
    }
    return reply(200, { runs: server.runs });
  });
});

afterEach(() => { vi.useRealTimers(); });

describe('useOrchestraTeam look only', () => {
  it('passes the run\'s lookOnly flag on to the controls, false when the server does not send it', async () => {
    server.started = serverRun({ 0: 'working' }, { lookOnly: true });
    const first = setup();
    await waitFor(() => expect(first.hook.result.current.run?.id).toBe('run-1'));
    const on = first.hook.result.current.control.lookOnly;
    first.hook.unmount();
    server.runs = [];
    server.started = serverRun({ 0: 'working' });
    const second = setup();
    await waitFor(() => expect(second.hook.result.current.run?.id).toBe('run-1'));
    expect([on, second.hook.result.current.control.lookOnly]).toEqual([true, false]);
  });
});

describe('useOrchestraTeam', () => {
  it('asks the server to run the started plan once and shows its tasks, workers and states', async () => {
    server.started = serverRun({ 0: 'working', 1: 'done', 2: 'waiting' });
    const { hook } = setup({ sessions: [{ id: 'ss-w1', runtime: 'codex', status: 'running', statusSeq: 4 }] });
    await waitFor(() => expect(hook.result.current.run?.id).toBe('run-1'));
    expect(calls('POST', '/api/orchestra/runs').map(([, options]) => JSON.parse(options.body))).toEqual([{ leadId: 'ss-lead' }]);
    expect(hook.result.current.workers).toEqual({
      0: { sessionId: 'ss-w1', runtime: 'codex', status: 'running', statusSeq: 4, taskRunning: true, member: team.members[0] },
      1: { sessionId: 'ss-w2', runtime: undefined, status: undefined, statusSeq: undefined, taskRunning: false, member: team.members[1] },
    });
    expect(hook.result.current.states).toEqual({ 0: 'working', 1: 'done' });
    act(() => hook.result.current.reportWorker('ss-w1', { state: 'needs', activity: 'Wants to run npm test', reply: '' }));
    expect(hook.result.current.states[0]).toBe('needs');
  });

  describe('opening a thread', () => {
    const results = { role: 'user', content: teamResultsText(titles.map((title, index) => ({ title, member: team.members[index], reply: 'Done.' }))), messageId: 'u2' };
    // A plan whose results reached the lead but that has no "done" card yet is still a started, unfinished build.
    const reported = [...messages, results];

    it('shows the reported run of a started plan without posting anything', async () => {
      server.runs = [serverRun({ 0: 'done', 1: 'done', 2: 'done' }, { status: 'reported' })];
      const { hook } = setup({ messageList: reported, startedHere: false });
      await waitFor(() => expect(hook.result.current.run?.id).toBe('run-1'));
      await act(async () => {});
      expect(calls('POST', '/api/orchestra/runs')).toEqual([]);
    });

    it('does not post even with the start message in view when this page did not send it, and offers Try again', async () => {
      const { hook } = setup({ startedHere: false });
      await waitFor(() => expect(hook.result.current.control.startError).not.toBe(''));
      expect(calls('POST', '/api/orchestra/runs')).toEqual([]);
      server.startStatus = 200;
      await act(async () => { await hook.result.current.control.retryStart(); });
      expect([calls('POST', '/api/orchestra/runs').length, hook.result.current.run?.id]).toEqual([1, 'run-1']);
    });

    it('posts once for a start sent from this page, even when the build is rebuilt while the thread loads', async () => {
      const first = setup({ startedHere: false });
      await waitFor(() => expect(calls('GET', '/api/orchestra/runs')).toHaveLength(1));
      const send = first.hook.result.current.markStart(TEAM_START_TEXT);
      expect(typeof send).toBe('function');
      await act(async () => { first.rerender(); });
      first.hook.unmount();
      const second = setup({ startedHere: false });
      await waitFor(() => expect(second.hook.result.current.run?.id).toBe('run-1'));
      expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1);
    });

    it('does not mark a start for any other message, and a failed send takes the mark back', async () => {
      const { hook } = setup({ startedHere: false });
      hook.result.current.markStart('Looks good, thanks')();
      const undo = hook.result.current.markStart(TEAM_START_TEXT);
      undo();
      await act(async () => { await hook.result.current.control.retryStart(); });
      expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1);
      hook.unmount();
      server.runs = [];
      const again = setup({ startedHere: false });
      await waitFor(() => expect(again.hook.result.current.control.startError).not.toBe(''));
      expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1);
    });

    it('keeps the start on its way when the thread rebuilds its canvas meanwhile, and does not report the team as missing', async () => {
      let finish;
      const answered = new Promise(resolve => { finish = resolve; });
      const normal = apiFetch.getMockImplementation();
      apiFetch.mockImplementation(async (url, options = {}) => {
        if (options.method === 'POST' && url === '/api/orchestra/runs') { await answered; server.runs = [server.started]; return reply(200, { run: server.started }); }
        return normal(url, options);
      });
      const first = setup({ messageList: messages.slice(0, 2), startedHere: false });
      first.hook.result.current.markStart(TEAM_START_TEXT);
      const withStart = id => [messages[0], { ...messages[1], messageId: id }, messages[2]];
      const props = id => ({ lead: { id: 'ss-lead' }, messages: withStart(id), steps: buildOrchestraGraph({ messages: withStart(id) }).steps, sessions: [] });
      await act(async () => { first.hook.rerender(props('p1')); });
      await waitFor(() => expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1));
      await act(async () => { first.hook.rerender(props('p1-reloaded')); });
      await act(async () => { finish(); await answered; });
      await waitFor(() => expect(first.hook.result.current.run?.id).toBe('run-1'));
      expect([calls('POST', '/api/orchestra/runs').length, first.hook.result.current.control.startError]).toEqual([1, '']);
    });

    it.each([
      ['an edited plan', withPlanEdits(TEAM_START_TEXT, [{ title: 'Add filters', brief: 'b', parallel: true, agent: 'builder-1' }])],
      ['a look-only plan', withPlanEdits(TEAM_START_TEXT, [{ title: 'Add filters', brief: 'b', parallel: true, agent: 'builder-1' }], { lookOnly: true })],
    ])('marks the start of %s', async (_label, text) => {
      expect(text.startsWith(TEAM_START_TEXT) && text.length > TEAM_START_TEXT.length).toBe(true);
      const hook = setup({ startedHere: false });
      hook.hook.result.current.markStart(text);
      hook.hook.unmount();
      const next = setup({ startedHere: false });
      await waitFor(() => expect(next.hook.result.current.run?.id).toBe('run-1'));
      expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1);
    });

    it('asks for the lead\'s runs once when the same lead is opened twice at the same moment', async () => {
      server.runs = [serverRun({ 0: 'working' })];
      const first = setup({ startedHere: false });
      const second = setup({ startedHere: false });
      await waitFor(() => expect([first, second].map(item => item.hook.result.current.run?.id)).toEqual(['run-1', 'run-1']));
      expect(calls('GET', '/api/orchestra/runs')).toHaveLength(1);
    });

    it('asks again for a fresh read after a control, instead of reusing the earlier read', async () => {
      server.started = serverRun({ 0: 'failed', 1: 'done' });
      server.runs = [server.started];
      const { hook } = setup({ startedHere: false });
      await waitFor(() => expect(hook.result.current.run).not.toBeNull());
      const before = calls('GET', '/api/orchestra/runs').length;
      await act(async () => { await hook.result.current.retryWorker(0); });
      expect(calls('GET', '/api/orchestra/runs').length).toBe(before + 1);
    });
  });

  it('shows start failures, skipped tasks and the run notice', async () => {
    server.started = serverRun({ 0: 'failed', 1: 'done', 2: 'skipped' }, {
      attention: ['Task 2 · Add editing: Branch codex/x conflicts with main in app.js.'],
    });
    server.started.tasks[0].error = 'Could not start: codex is unavailable';
    server.started.tasks[2].error = "Not started: an earlier task's changes need attention first.";
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.run).not.toBeNull());
    expect([hook.result.current.failures, hook.result.current.states, hook.result.current.notice]).toEqual([
      { 0: 'codex is unavailable', 2: "Not started: an earlier task's changes need attention first." },
      { 0: 'failed', 1: 'done', 2: 'failed' },
      'Needs attention: Task 2 · Add editing: Branch codex/x conflicts with main in app.js.',
    ]);
  });

  it('tells a review that found a problem from a worker that broke off', async () => {
    const found = 'The reviewer found a problem. The title says helo.';
    server.runs = [serverRun({ 0: 'done', 1: 'failed', 2: 'failed' }, { status: 'reported', attention: [`Verification: ${found}`] })];
    server.runs[0].tasks[1].error = 'Out of credit';
    server.runs[0].tasks[2].error = found;
    const { hook } = setup({ startedHere: false });
    await waitFor(() => expect(hook.result.current.run).not.toBeNull());
    expect(hook.result.current.control.tasks.map(task => task.foundProblem)).toEqual([false, false, true]);
  });

  describe('a finished task whose work is not merged', () => {
    const unmergedRun = () => {
      const run = serverRun({ 0: 'done', 1: 'done', 2: 'skipped' }, { status: 'reported', attention: ['Task 2 · Add editing: Branch codex/x conflicts with main in app.js. Its work is in /w/2.', 'Something else.'] });
      Object.assign(run.tasks[1], { merge: 'notMerged', mergeNote: 'It clashes with other changes in app.js.', worktree: { path: '/w/2', branch: 'codex/x' } });
      return run;
    };

    it('is reported with its reason and place, and the notice does not repeat it', async () => {
      server.runs = [unmergedRun()];
      const { hook } = setup({ startedHere: false });
      await waitFor(() => expect(hook.result.current.run).not.toBeNull());
      expect([hook.result.current.unmerged, hook.result.current.notice]).toEqual([
        { 1: { note: 'It clashes with other changes in app.js.', path: '/w/2', branch: 'codex/x' } }, 'Needs attention: Something else.',
      ]);
    });

    it('is read again when the lead stops answering, since the lead may have merged it', async () => {
      server.runs = [unmergedRun()];
      const { hook, rerender } = setup({ startedHere: false, leadStreaming: true });
      await waitFor(() => expect(hook.result.current.run).not.toBeNull());
      const fixed = unmergedRun();
      fixed.tasks[1].merge = 'merged';
      server.runs = [fixed];
      await act(async () => { rerender({ leadStreaming: false }); });
      await waitFor(() => expect(hook.result.current.unmerged).toEqual({}));
    });
  });

  it('does not read the run again when the lead stops answering and nothing is unmerged', async () => {
    server.runs = [serverRun({ 0: 'done', 1: 'done', 2: 'done' }, { status: 'reported' })];
    const { hook, rerender } = setup({ startedHere: false, leadStreaming: true });
    await waitFor(() => expect(hook.result.current.run).not.toBeNull());
    const before = calls('GET', '/api/orchestra/runs').length;
    await act(async () => { rerender({ leadStreaming: false }); });
    expect(calls('GET', '/api/orchestra/runs').length).toBe(before);
  });

  it('retries a task on the server', async () => {
    server.started = serverRun({ 0: 'failed', 1: 'done' });
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.run).not.toBeNull());
    await act(async () => { await hook.result.current.retryWorker(0); });
    expect(server.retried).toEqual(['/api/orchestra/runs/run-1/tasks/0/retry']);
  });

  it('does not start a run for a finished build, a plain question or a thread without a team', async () => {
    const finished = [...messages, { role: 'assistant', content: done, messageId: 'd1' }];
    const question = [...messages.slice(0, 2), { role: 'user', content: 'Why these tasks?' }];
    const plain = [{ role: 'user', content: withOrchestraInstructions('Add filters'), messageId: 'u0' }, messages[1], { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' }];
    for (const messageList of [finished, question, plain]) setup({ messageList });
    await waitFor(() => expect(calls('GET', '/api/orchestra/runs')).toHaveLength(1));
    await act(async () => {});
    expect(calls('POST', '/api/orchestra/runs')).toEqual([]);
  });

  it('shows the latest matching run of a finished build without starting another', async () => {
    server.runs = [serverRun({ 0: 'done', 1: 'done', 2: 'done' }, { status: 'reported' })];
    const { hook } = setup({ messageList: [...messages, { role: 'assistant', content: done, messageId: 'd1' }] });
    await waitFor(() => expect(hook.result.current.workers[2]?.sessionId).toBe('ss-w3'));
    expect(calls('POST', '/api/orchestra/runs')).toEqual([]);
  });

  it('stops asking once the server refuses the plan', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.startStatus = 409;
    setup();
    await waitFor(() => expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(TEAM_REFRESH_MS * 2); });
    expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1);
  });

  it('refreshes every few seconds while visible, never while hidden, and on return', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    setup();
    await waitFor(() => expect(calls('GET', '/api/orchestra/runs')).toHaveLength(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(TEAM_REFRESH_MS - 100); });
    expect(calls('GET', '/api/orchestra/runs')).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(calls('GET', '/api/orchestra/runs')).toHaveLength(2);

    visibility.mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(TEAM_REFRESH_MS * 3); });
    expect(calls('GET', '/api/orchestra/runs')).toHaveLength(2);

    visibility.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(calls('GET', '/api/orchestra/runs')).toHaveLength(3));
    visibility.mockRestore();
  });

  it('publishes a worker snapshot again only when its helpers change', async () => {
    const { hook } = setup({ messageList: messages.slice(0, 2) });
    const base = { state: 'working', activity: 'Delegating', reply: '' };
    const working = { key: 'helper:t1:0', title: 'Scan the tests', status: 'working', note: 'Working…', result: '', error: '' };
    act(() => hook.result.current.reportWorker('ss-x', { ...base, helpers: [working] }));
    const first = hook.result.current.snapshots;
    act(() => hook.result.current.reportWorker('ss-x', { ...base, helpers: [{ ...working }] }));
    expect(hook.result.current.snapshots).toBe(first);
    act(() => hook.result.current.reportWorker('ss-x', { ...base, helpers: [{ ...working, status: 'done', note: 'Found 3.', result: 'Found 3.' }] }));
    expect(hook.result.current.snapshots['ss-x'].helpers).toEqual([{ ...working, status: 'done', note: 'Found 3.', result: 'Found 3.' }]);
  });

  it('publishes a worker snapshot again when only its finished step count grows', () => {
    const { hook } = setup({ messageList: messages.slice(0, 2) });
    const base = { state: 'working', activity: 'Editing app.js', reply: '' };
    act(() => hook.result.current.reportWorker('ss-y', { ...base, steps: 1 }));
    act(() => hook.result.current.reportWorker('ss-y', { ...base, steps: 2 }));
    expect(hook.result.current.snapshots['ss-y'].steps).toBe(2);
  });

  it('publishes a worker snapshot again when its list of finished steps changes, and not when it is rebuilt equal', () => {
    const { hook } = setup({ messageList: messages.slice(0, 2) });
    const base = { state: 'working', activity: 'Editing app.js', reply: '', steps: 1 };
    act(() => hook.result.current.reportWorker('ss-z', { ...base, log: ['Read app.js'] }));
    const first = hook.result.current.snapshots;
    act(() => hook.result.current.reportWorker('ss-z', { ...base, log: ['Read app.js'] }));
    expect(hook.result.current.snapshots).toBe(first);
    act(() => hook.result.current.reportWorker('ss-z', { ...base, log: ['Read app.js', 'Edited app.js'] }));
    expect(hook.result.current.snapshots['ss-z'].log).toEqual(['Read app.js', 'Edited app.js']);
  });
  it('keeps the server\'s refusal to start, stops posting, and posts again on Try again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.startStatus = 409;
    server.startError = 'The lead is still working.';
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.control.startError).toBe('The lead is still working.'));
    await act(async () => { await vi.advanceTimersByTimeAsync(TEAM_REFRESH_MS * 2); });
    expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1);
    server.startStatus = 200;
    await act(async () => { await hook.result.current.control.retryStart(); });
    expect(calls('POST', '/api/orchestra/runs')).toHaveLength(2);
    expect([hook.result.current.run?.id, hook.result.current.control.startError]).toEqual(['run-1', '']);
  });

  it('shows a start that could not reach the server the same way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.unreachable = true;
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.control.startError).toBe('The server could not be reached.'));
    await act(async () => { await vi.advanceTimersByTimeAsync(TEAM_REFRESH_MS * 2); });
    expect(calls('POST', '/api/orchestra/runs')).toHaveLength(1);
    server.unreachable = false;
    await act(async () => { await hook.result.current.control.retryStart(); });
    expect(hook.result.current.run?.id).toBe('run-1');
  });

  it('posts stop, stop all, merge again and resume to their routes', async () => {
    server.started = serverRun({ 0: 'working' });
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.run).not.toBeNull());
    await act(async () => { await hook.result.current.control.stopTask(0); });
    await act(async () => { await hook.result.current.control.stopRun(); });
    await act(async () => { await hook.result.current.control.mergeAgain(1); });
    await act(async () => { await hook.result.current.control.resumeRun(); });
    expect(server.retried).toEqual([
      '/api/orchestra/runs/run-1/tasks/0/cancel', '/api/orchestra/runs/run-1/cancel', '/api/orchestra/runs/run-1/tasks/1/merge', '/api/orchestra/runs/run-1/resume',
    ]);
  });

  it('shows why the server refused a control, and clears it on the next one', async () => {
    server.started = serverRun({ 0: 'failed' });
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.run).not.toBeNull());
    server.refuse = 'Retry task 1 first: this task was skipped because it failed.';
    await act(async () => { await hook.result.current.retryWorker(1); });
    expect(hook.result.current.control.actionError).toBe("Couldn't retry the task: Retry task 1 first: this task was skipped because it failed.");
    server.refuse = '';
    await act(async () => { await hook.result.current.retryWorker(0); });
    expect(hook.result.current.control.actionError).toBe('');
  });

  it('reads each task\'s member, reason, merge and approval wait from the server run', async () => {
    server.started = serverRun({ 0: 'working', 1: 'failed', 2: 'skipped' }, { status: 'interrupted', error: 'You stopped the run. Retry a task to carry on.', leftovers: [{ task: 1, id: 'w', path: '/tmp/w', branch: 'b' }] });
    server.started.tasks[0].waitingForApprovalSince = 1700;
    server.started.tasks[1].error = 'Stopped by you';
    server.started.tasks[2].error = 'Skipped because task 2 failed';
    server.started.tasks[2].skippedBecause = 1;
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.run).not.toBeNull());
    const { control, states, notice } = hook.result.current;
    expect([control.members, control.status, control.leftovers, control.tasks.map(task => [task.state, task.error, task.skippedBecause, task.waitingForApprovalSince]), states, notice]).toEqual([
      team.members, 'interrupted', [{ task: 1, id: 'w', path: '/tmp/w', branch: 'b' }],
      [['working', '', null, 1700], ['failed', 'Stopped by you', null, null], ['skipped', 'Skipped because task 2 failed', 1, null]],
      { 0: 'needs', 1: 'failed', 2: 'failed' },
      'You stopped the run. Retry a task to carry on.',
    ]);
  });
});

describe('useOrchestraTeam results wall data', () => {
  it('passes each task\'s start time, stored reply and worktree branch on to the controls, empty when the server has none', async () => {
    const run = serverRun({ 0: 'working', 1: 'done' });
    run.tasks[0].startedAt = 1_700_000_000_000;
    run.tasks[1].reply = '- one finding';
    run.tasks[1].worktree = { id: 'w', path: '/wt', branch: 'codex/task-2-x', cwd: '/wt' };
    server.started = run;
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.run?.id).toBe('run-1'));
    expect(hook.result.current.control.tasks.map(task => [task.startedAt, task.reply, task.branch])).toEqual([[1_700_000_000_000, '', ''], [null, '- one finding', 'codex/task-2-x'], [null, '', '']]);
  });
});

describe('Orchestra refresh ordering', () => {
  it('keeps a confirmed merge when an earlier visibility refresh finishes last', async () => {
    vi.useFakeTimers();
    const old = serverRun(['done', 'done', 'skipped'], { status: 'reported' });
    old.tasks[1].merge = 'notMerged';
    server.runs = [old];
    const { hook, rerender } = setup({ startedHere: false, leadStreaming: true });
    await act(async () => {});
    expect(Object.keys(hook.result.current.unmerged)).toEqual(['1']);

    let release;
    apiFetch.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(reply(200, { runs: [old] }));
    }));
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    const fixed = structuredClone(old);
    fixed.tasks[1].merge = 'merged';
    server.runs = [fixed];
    await act(async () => rerender({ leadStreaming: false }));
    expect(hook.result.current.unmerged).toEqual({});
    await act(async () => release());
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(hook.result.current.unmerged).toEqual({});
  });

  it('confirms a missing run twice on opening and once per subsequent tick', async () => {
    vi.useFakeTimers();
    const { hook } = setup({ startedHere: false });
    await act(async () => {});
    expect(hook.result.current.control.startError).toBeTruthy();
    const reads = () => calls('GET', '/api/orchestra/runs').length;
    const initial = reads();
    const ticks = 6;
    await act(async () => vi.advanceTimersByTimeAsync(TEAM_REFRESH_MS * ticks));
    expect([initial, reads() - initial, calls('POST', '/api/orchestra/runs').length]).toEqual([2, ticks, 0]);
  });

  it('keeps at most one timer read outstanding and resumes after a timeout', async () => {
    vi.useFakeTimers();
    server.runs = [serverRun(['working'])];
    const { hook } = setup({ startedHere: false });
    await act(async () => {});
    expect(hook.result.current.run.status).toBe('running');
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    let pending = 0;
    let peak = 0;
    const normal = apiFetch.getMockImplementation();
    try {
      apiFetch.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
        peak = Math.max(peak, ++pending);
        options.signal?.addEventListener('abort', () => { pending--; reject(new Error('timeout')); });
      }));
      await act(async () => vi.advanceTimersByTimeAsync(60000));
      apiFetch.mockImplementation(normal);
      server.runs = [serverRun(['done', 'done', 'done'], { status: 'reported' })];
      await act(async () => vi.advanceTimersByTimeAsync(40000));
      expect([peak, hook.result.current.run.status]).toEqual([1, 'reported']);
    } finally {
      timeout.mockRestore();
    }
  });

  it('clears the missing-run message when a delayed run arrives', async () => {
    vi.useFakeTimers();
    const { hook } = setup({ startedHere: false });
    await act(async () => {});
    expect(hook.result.current.control.startError).toBeTruthy();
    server.runs = [serverRun(['working'])];
    await act(async () => vi.advanceTimersByTimeAsync(TEAM_REFRESH_MS));
    expect([hook.result.current.run.status, hook.result.current.control.startError]).toEqual(['running', '']);
  });
});

it('addresses revisions to the selected worker attempt and displays the replacement', async () => {
  const run = serverRun(['done','done','done'], { status: 'reported' });
  server.runs = [run];
  const { hook } = setup({ startedHere: false });
  await waitFor(() => expect(hook.result.current.run).toBeTruthy());
  const next = serverRun(['done','working','waiting']);
  next.tasks[1].workerId = 'new-worker';
  server.runs = [next];
  apiFetch.mockResolvedValueOnce(reply(200, { run: next }));
  await act(async () => { await hook.result.current.control.reviseTask(1, 'Larger button'); });
  const [[, options]] = calls('POST', '/api/orchestra/runs/run-1/tasks/1/revise');
  expect([JSON.parse(options.body), hook.result.current.workers[1].sessionId]).toEqual([
    { workerId: 'ss-w2', message: 'Larger button' }, 'new-worker',
  ]);
});
