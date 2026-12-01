import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OrchestraView } from './OrchestraView';
import { PLAN_ACCEPTED_TEXT, RESULT_REVISE_PREFIX, buildOrchestraGraph, parsePlanEdits, withPlanEdits } from '../utils/orchestraGraph';
import { withOrchestraInstructions } from '../utils/orchestraMode';
import { TEAM_START_TEXT, normalizeTeam, teamResultsText } from '../utils/orchestraTeam';

const prompts = ['Find where the attachment tray should go. Report paths.', 'Measure how tall the input can grow'];
const approval = { approvalId: 'ap1', toolName: 'delegate_tasks', toolInput: { prompts }, description: 'Run 2 read-only investigations' };

function renderView(graphInput, props = {}) {
  const { steps } = buildOrchestraGraph(graphInput);
  return render(<OrchestraView steps={steps} model="claude-sonnet" onApprove={vi.fn()} onSelect={vi.fn()} {...props} />);
}

describe('OrchestraView', () => {
  it('follows new content only while the reader is at the bottom', () => {
    const steps = [{ key: 'a1', kind: 'assistant', text: 'First' }];
    const view = render(<OrchestraView steps={steps} />);
    const canvas = screen.getByRole('region', { name: 'Orchestra canvas' });
    Object.defineProperties(canvas, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: { configurable: true, writable: true, value: 800 },
    });
    canvas.scrollTo = vi.fn();
    fireEvent.scroll(canvas);
    view.rerender(<OrchestraView steps={[{ ...steps[0], text: 'First and more' }]} />);
    expect(canvas.scrollTo).toHaveBeenCalledWith({ top: 800, behavior: 'auto' });
    canvas.scrollTo.mockClear();
    canvas.scrollTop = 100;
    fireEvent.scroll(canvas);
    view.rerender(<OrchestraView steps={[{ ...steps[0], text: 'First and more again' }, { key: 'w1', kind: 'work', names: ['read'], summary: 'Read a file' }]} />);
    expect(canvas.scrollTo).not.toHaveBeenCalled();
  });

  it('shows the start prompt for an empty thread', () => {
    renderView({});
    expect(screen.getByRole('heading', { name: 'What should we build?' })).toBeInTheDocument();
  });

  it('draws the conversation without the orchestrator instructions', () => {
    renderView({ messages: [
      { role: 'user', content: withOrchestraInstructions('Improve the composer'), messageId: 'u1' },
      { role: 'assistant', content: 'What should change?', messageId: 'a1' },
    ] });
    const canvas = screen.getByRole('region', { name: 'Orchestra canvas' });
    expect([
      within(canvas).getByText('Improve the composer').textContent,
      within(canvas).queryByText(/Orchestra mode is on/),
      within(canvas).getByText('claude-sonnet').textContent,
    ]).toEqual(['Improve the composer', null, 'claude-sonnet']);
  });

  it('folds earlier replies to their first line and keeps the latest open', () => {
    renderView({ messages: [
      { role: 'assistant', content: 'First reply\nwith detail', messageId: 'a1' },
      { role: 'user', content: 'ok', messageId: 'u1' },
      { role: 'assistant', content: 'Latest reply\nfully shown', messageId: 'a2' },
    ] });
    expect([screen.queryByText('with detail'), screen.getByText(/fully shown/).textContent.includes('fully shown')]).toEqual([null, true]);
  });

  it('summarizes ordinary tool work on one line', () => {
    renderView({ messages: [
      { role: 'tool', toolName: 'read_file', toolInput: { path: 'a' }, toolCallId: 't1', result: 'x' },
      { role: 'tool', toolName: 'replace_text', toolInput: { path: 'a' }, toolCallId: 't2', result: 'ok' },
    ] });
    expect(screen.getByText('Read 1 file · edited 1 file')).toBeInTheDocument();
  });

  it('asks for approval on the branch and reports the decision', () => {
    const onApprove = vi.fn();
    renderView({
      toolCalls: [{ toolName: 'delegate_tasks', toolInput: { prompts }, toolCallId: 'd1', status: 'running' }],
      pendingApproval: approval,
    }, { onApprove });
    const ask = screen.getByRole('group', { name: 'Approval needed' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Run 2 tasks' }));
    fireEvent.click(within(ask).getByRole('button', { name: 'Not now' }));
    expect([
      screen.getByText('Find where the attachment tray should go').textContent,
      onApprove.mock.calls,
    ]).toEqual(['Find where the attachment tray should go', [[true, approval], [false, approval]]]);
  });

  it('disables approval buttons while a decision is being sent', () => {
    renderView({ pendingApproval: approval }, { isApproving: true });
    const ask = screen.getByRole('group', { name: 'Approval needed' });
    expect(within(ask).getAllByRole('button').map(button => button.disabled)).toEqual([true, true]);
  });

  it('selects a task with its label and shows its brief and result', () => {
    const onSelect = vi.fn();
    const result = JSON.stringify({ results: [{ status: 'completed', result: 'In DesktopStatusBar.jsx' }, { status: 'completed', result: 'Up to 8 lines' }] });
    const graph = { messages: [{ role: 'tool', toolName: 'delegate_tasks', toolInput: { prompts }, toolCallId: 'd1', result }] };
    const { steps } = buildOrchestraGraph(graph);
    const { rerender } = render(<OrchestraView steps={steps} model="m" onApprove={vi.fn()} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select task 1: Find where the attachment tray should go' }));
    const taskKey = steps[0].tasks[0].key;
    rerender(<OrchestraView steps={steps} model="m" onApprove={vi.fn()} onSelect={onSelect} selectedKey={taskKey} />);
    expect([onSelect.mock.calls[0][0], screen.getByText(prompts[0]).textContent, screen.getAllByText('In DesktopStatusBar.jsx').length > 0])
      .toEqual([{ key: taskKey, label: 'Task 1 · Find where the attachment tray should go' }, prompts[0], true]);
  });

  it('shows other approvals as their own step', () => {
    const onApprove = vi.fn();
    const commandApproval = { approvalId: 'ap9', toolName: 'run_command', toolInput: { command: 'npm test' }, description: 'Run npm test' };
    renderView({ pendingApproval: commandApproval }, { onApprove });
    const ask = screen.getByRole('group', { name: 'Approval needed' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Approve' }));
    expect([within(ask).getByText('Run npm test').textContent, onApprove.mock.calls[0]]).toEqual(['Run npm test', [true, commandApproval]]);
  });

  describe('guided cards', () => {
    const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
    const questions = card({ type: 'questions', questions: [
      { question: 'Which part should I review?', options: ['Most visible screens', 'Whole app'] },
      { question: 'How should I check it?', options: ['Running app', 'Code first'] },
    ] });
    const renderCards = (messages, props = {}) => {
      const { steps, flow } = buildOrchestraGraph({ messages });
      return render(<OrchestraView steps={steps} flow={flow} {...props} />);
    };

    it('shows a your-turn questions card with tappable options and no steps bar', async () => {
      const onSend = vi.fn().mockResolvedValue();
      renderCards([{ role: 'user', content: 'Fix the UI', messageId: 'u1' }, { role: 'assistant', content: `Two quick questions.\n\n${questions}`, messageId: 'a1' }], { onSend });
      expect([screen.queryByRole('list', { name: 'Orchestra progress' }), screen.getByText('Your turn').textContent]).toEqual([null, 'Your turn']);
      fireEvent.click(screen.getByRole('button', { name: 'Most visible screens' }));
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(screen.getByRole('alert')).toHaveTextContent('Pick an answer for each question.');
      expect(onSend).not.toHaveBeenCalled();
    });

    it('sends the chosen answers, including a typed one', async () => {
      const onSend = vi.fn().mockResolvedValue();
      renderCards([{ role: 'assistant', content: questions, messageId: 'a1' }], { onSend });
      fireEvent.click(screen.getByRole('button', { name: 'Most visible screens' }));
      fireEvent.click(screen.getAllByRole('button', { name: 'Other…' })[1]);
      fireEvent.change(screen.getByRole('textbox', { name: 'Your answer: How should I check it?' }), { target: { value: 'Use Storybook' } });
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(onSend).toHaveBeenCalledWith('Which part should I review? → Most visible screens\nHow should I check it? → Use Storybook');
    });

    it('keeps the card usable and shows the error when sending fails', async () => {
      const onSend = vi.fn().mockRejectedValue(new Error('Orchestra did not get that. Try again.'));
      renderCards([{ role: 'assistant', content: questions, messageId: 'a1' }], { onSend });
      fireEvent.click(screen.getByRole('button', { name: 'Most visible screens' }));
      fireEvent.click(screen.getByRole('button', { name: 'Running app' }));
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Orchestra did not get that. Try again.');
      expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    });

    it('draws a proposed plan as not-started tasks, side by side when they run in parallel, and can change it', async () => {
      const onSend = vi.fn().mockResolvedValue();
      const tasks = [{ title: 'Check the composer', parallel: true }, { title: 'Check the sidebar', parallel: true }, { title: 'Fix it' }];
      const { container } = renderCards([{ role: 'user', content: 'Fix the composer', messageId: 'u1' },
        { role: 'assistant', content: `I'll check two places at once, then fix.\n${card({ type: 'plan', tasks })}`, messageId: 'a1' }], { onSend });
      const plan = screen.getByRole('group', { name: 'Proposed plan' });
      expect({
        rows: [...container.querySelectorAll('.orc-tree-row')].map(row => [...row.querySelectorAll('.orc-tree-title')].map(title => title.textContent)),
        states: within(plan).getAllByLabelText('Not started').length,
      }).toEqual({ rows: [['Check the composer', 'Check the sidebar'], ['Fix it']], states: 3 });
      fireEvent.click(screen.getByRole('button', { name: 'Change plan' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'What should change in the plan?' }), { target: { value: 'Skip step 2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send change' }));
      expect(onSend).toHaveBeenCalledWith('Change the plan: Skip step 2');
    });

    it('offers next steps when the work is done', () => {
      const onSend = vi.fn().mockResolvedValue();
      renderCards([{ role: 'assistant', content: card({ type: 'done', summary: 'Fixed 2 issues.', tryIt: 'Open a thread.', next: ['Commit the fixes'] }), messageId: 'a1' }], { onSend });
      fireEvent.click(screen.getByRole('button', { name: 'Commit the fixes' }));
      expect(onSend).toHaveBeenCalledWith('Commit the fixes');
    });

    it('locks an answered card and lets you open folded replies', () => {
      renderCards([
        { role: 'assistant', content: questions, messageId: 'a1' },
        { role: 'user', content: 'Which part should I review? → Whole app', messageId: 'u1' },
        { role: 'assistant', content: 'Planning now', messageId: 'a2' },
      ], { onSend: vi.fn() });
      expect(screen.queryByText('Your turn')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Open this Orchestra reply' }));
      expect(screen.getByRole('button', { name: 'Whole app' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
    });
  });

  describe('build view', () => {
    const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
    const plan = card({ type: 'plan', tasks: [{ title: 'Review screens' }, { title: 'Inspect code' }, { title: 'Fix issues' }] });
    const accepted = [
      { role: 'user', content: 'Fix the UI', messageId: 'u0' },
      { role: 'assistant', content: plan, messageId: 'p1' },
      { role: 'user', content: 'Looks good. Start the plan.', messageId: 'u1' },
    ];
    const renderBuild = (messages, props = {}, extra = {}) => {
      const { steps, flow } = buildOrchestraGraph({ messages, ...extra });
      return render(<OrchestraView steps={steps} flow={flow} {...props} />);
    };

    it('shows each task on the canvas with its result and one live line', () => {
      renderBuild([...accepted,
        { role: 'assistant', content: `Looking around first.\n${card({ type: 'progress', task: 1, status: 'done', note: 'Checked the code instead' })}`, messageId: 'a1' },
        { role: 'tool', toolName: 'run_command', toolCallId: 'c1', toolInput: {}, result: 'x' },
        { role: 'assistant', content: card({ type: 'progress', task: 2, status: 'working', note: 'Reading the composer' }), messageId: 'a2', streaming: true },
      ], { isStreaming: true });
      const build = screen.getByRole('group', { name: 'Plan progress' });
      expect({
        states: within(build).getAllByLabelText(/^(Done|Working|Not started)$/).map(icon => icon.getAttribute('aria-label')),
        notes: [within(build).getByText('Checked the code instead').textContent, within(build).getByText('Reading the composer…').textContent],
        hidden: [screen.queryByText('Looking around first.'), screen.queryByText('Looks good. Start the plan.'), screen.queryByText(/Show all activity/)],
      }).toEqual({ states: ['Done', 'Working', 'Not started'], notes: ['Checked the code instead', 'Reading the composer…'], hidden: [null, null, null] });
    });

    it('selects a task to reply to it and shows what happened in it', () => {
      const onSelect = vi.fn();
      const messages = [...accepted,
        { role: 'assistant', content: card({ type: 'progress', task: 1, status: 'working', note: 'Looking' }), messageId: 'a1' },
        { role: 'tool', toolName: 'run_command', toolCallId: 'c1', toolInput: {}, result: 'x' }];
      const { rerender } = renderBuild(messages, { onSelect });
      fireEvent.click(screen.getByRole('button', { name: 'Select task 1: Review screens' }));
      expect(onSelect).toHaveBeenCalledWith({ key: 'p1:task:0', label: 'Task 1 · Review screens' });
      const { steps, flow } = buildOrchestraGraph({ messages });
      rerender(<OrchestraView steps={steps} flow={flow} onSelect={onSelect} selectedKey="p1:task:0" />);
      expect(screen.getByText('Ran 1 command')).toBeInTheDocument();
    });

    it('shows what needs the user and lets them allow a command for the session', () => {
      const onApprove = vi.fn();
      const approval = { approvalId: 'ap9', toolName: 'run_command', toolInput: { command: 'npm run dev' }, description: 'Start the dev server' };
      renderBuild([...accepted, { role: 'assistant', content: card({ type: 'needs', note: 'Turn on the agent browser' }), messageId: 'a1' }],
        { onApprove, allowApprovalForSession: true }, { pendingApproval: approval });
      expect(screen.getByRole('status')).toHaveTextContent('Needs youTurn on the agent browser');
      fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' }));
      expect(onApprove).toHaveBeenCalledWith(true, approval, undefined, { forSession: true });
    });

    it('hands the turn to the user when the agent stops on a needs card', async () => {
      const onSend = vi.fn().mockResolvedValue(undefined);
      const messages = [...accepted, { role: 'assistant', content: card({ type: 'needs', note: 'Turn on the agent browser' }), messageId: 'a1' }];
      const { rerender } = renderBuild(messages, { onSend, isStreaming: true });
      expect([screen.queryByText('Your turn'), screen.queryByRole('button', { name: 'Done, carry on' })]).toEqual([null, null]);
      const { steps, flow } = buildOrchestraGraph({ messages });
      rerender(<OrchestraView steps={steps} flow={flow} onSend={onSend} />);
      expect(screen.getByRole('status')).toHaveTextContent('Needs youYour turnTurn on the agent browser');
      fireEvent.click(screen.getByRole('button', { name: 'Skip this, finish up' }));
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('Skip that and finish the plan without it.'));
      fireEvent.click(screen.getByRole('button', { name: 'Done, carry on' }));
      await waitFor(() => expect(onSend).toHaveBeenLastCalledWith('Done. Carry on with the plan.'));
    });

    it('keeps the finished plan as ticked tasks above the done card', () => {
      renderBuild([...accepted,
        { role: 'assistant', content: card({ type: 'progress', task: 3, status: 'done', note: 'Fixed the overflow' }), messageId: 'a1' },
        { role: 'assistant', content: card({ type: 'done', summary: 'Fixed 3 issues.', next: [] }), messageId: 'd1' },
      ]);
      const build = screen.getByRole('group', { name: 'Plan progress' });
      expect({
        states: within(build).getAllByLabelText('Done').length,
        note: screen.queryByText('Fixed the overflow'),
        summary: screen.getByText('Fixed 3 issues.').textContent,
      }).toEqual({ states: 3, note: null, summary: 'Fixed 3 issues.' });
    });
  });
});

describe('OrchestraView team runs', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const team = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
    { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
  ] });
  const plan = card({ type: 'plan', tasks: [
    { title: 'Add filters', agent: 'builder-1', parallel: true }, { title: 'Add editing', agent: 'builder-2', parallel: true }, { title: 'Check it all', agent: 'reviewer' },
  ] });
  const request = { role: 'user', content: withOrchestraInstructions('Add filters and editing', { team }), messageId: 'u0' };
  const proposed = [request, { role: 'assistant', content: plan, messageId: 'p1' }];
  const started = [...proposed, { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' }];
  const taskNames = view => within(view).getAllByText(/^(Add filters|Add editing|Check it all)$/).map(node => {
    const lane = node.closest('.orc-tree-task');
    return [node.textContent, lane.querySelector('.orc-agent')?.textContent, lane.querySelector('.orc-task-state').getAttribute('aria-label'), lane.querySelector('.orc-build-live, .orc-build-note')?.textContent ?? ''];
  });

  it('shows who gets each task and starts the plan for the team', async () => {
    const onSend = vi.fn(async () => {});
    const { flow } = buildOrchestraGraph({ messages: proposed });
    renderView({ messages: proposed }, { team: { members: team.members }, onSend, flow });
    expect(taskNames(screen.getByRole('group', { name: 'Proposed plan' })).map(row => row.slice(0, 2))).toEqual([
      ['Add filters', 'Codex · gpt-6-astra'], ['Add editing', 'Claude · Sonnet'], ['Check it all', 'Claude · Sonnet'],
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(TEAM_START_TEXT));
  });

  it('shows the server run notice and a skipped task in the build', () => {
    renderView({ messages: started }, { team: {
      members: team.members, workers: {}, snapshots: {}, states: { 0: 'done', 1: 'failed', 2: 'failed' },
      failures: { 2: "Not started: an earlier task's changes need attention first." },
      notice: 'Needs attention: Task 2 · Add editing: Branch codex/x conflicts with main in app.js.',
      onApproveWorker: vi.fn(), onOpenWorker: vi.fn(), onRetryWorker: vi.fn(),
    } });
    const canvas = screen.getByRole('group', { name: 'Plan progress' });
    expect(taskNames(canvas)[2]).toEqual(['Check it all', 'Claude · Sonnet', 'Blocked', "Not started: an earlier task's changes need attention first."]);
    expect(within(canvas).getByText('Needs attention: Task 2 · Add editing: Branch codex/x conflicts with main in app.js.')).toBeInTheDocument();
  });

  it('draws each worker as a live lane with its approval, thread and result', () => {
    const onApproveWorker = vi.fn();
    const onOpenWorker = vi.fn();
    const approval = { toolName: 'Bash', toolInput: { command: 'npm test' }, description: 'Claude wants to use Bash.' };
    renderView({ messages: [...started, { role: 'user', content: teamResultsText([]), messageId: 'u2' }] }, { team: {
      members: team.members,
      workers: { 0: { sessionId: 'ss-a' }, 1: { sessionId: 'ss-b' } },
      snapshots: { 'ss-a': { state: 'done', activity: 'Added the filter buttons.', reply: 'Added the filter buttons.' },
        'ss-b': { state: 'needs', activity: 'Wants to run npm test', approval } },
      states: { 0: 'done', 1: 'needs' }, failures: {},
      onApproveWorker, onOpenWorker, onRetryWorker: vi.fn(),
    } });
    const canvas = screen.getByRole('group', { name: 'Plan progress' });
    expect(taskNames(canvas)).toEqual([
      ['Add filters', 'Codex · gpt-6-astra', 'Done', 'Added the filter buttons.'],
      ['Add editing', 'Claude · Sonnet', 'Blocked', 'Waiting for your OK'],
      ['Check it all', 'Claude · Sonnet', 'Not started', ''],
    ]);
    const ask = screen.getByRole('group', { name: 'Approval for task 2' });
    expect(within(ask).getByText('npm test')).toBeInTheDocument();
    fireEvent.click(within(ask).getByRole('button', { name: 'Approve' }));
    expect(onApproveWorker).toHaveBeenCalledWith('ss-b', true);
    fireEvent.click(within(ask).getByRole('button', { name: 'Allow for this session' }));
    expect(onApproveWorker).toHaveBeenLastCalledWith('ss-b', true, undefined, { forSession: true });
    fireEvent.click(screen.getAllByRole('button', { name: 'Open thread' })[0]);
    expect(onOpenWorker).toHaveBeenCalledWith('ss-a');
    expect(screen.getByText("Sent every agent's results to the lead")).toBeInTheDocument();
  });
});

describe('OrchestraView task panels', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const team = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
    { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
  ] });
  const plan = card({ type: 'plan', tasks: [{ title: 'Add filters', agent: 'builder-1' }, { title: 'Add editing', agent: 'builder-2' }, { title: 'Check it all', agent: 'reviewer' }] });
  const proposed = [{ role: 'user', content: 'Build it', messageId: 'u0' }, { role: 'assistant', content: plan, messageId: 'p1' }];
  const started = [...proposed, { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' }];
  const panels = root => [...root.querySelectorAll('.orc-tree-task')].map(panel => ({
    role: panel.querySelector('.orc-task-role').textContent,
    state: panel.querySelector('.orc-task-state').textContent,
    segments: [...panel.querySelectorAll('.orc-seg i')].map(item => item.className.replace('is-', '')).join(','),
    segmentsHidden: panel.querySelector('.orc-seg').getAttribute('aria-hidden'),
  }));
  const teamView = (states, snapshots = {}, failures = {}) => ({ members: team.members, workers: { 0: { sessionId: 'ss-a' }, 1: { sessionId: 'ss-b' } }, snapshots, states, failures,
    onApproveWorker: vi.fn(), onOpenWorker: vi.fn(), onRetryWorker: vi.fn() });

  it('shows each agent\'s role and state, and fills segments only for steps it finished', () => {
    const { container } = renderView({ messages: started }, { team: teamView({ 0: 'done', 1: 'working' }, {
      'ss-a': { state: 'done', activity: 'Added the filter buttons.', reply: 'Added the filter buttons.' },
      'ss-b': { state: 'working', activity: 'Reading app.js', reply: '', steps: 2 },
    }), isStreaming: true });
    expect(panels(container)).toEqual([
      { role: 'Builder', state: '✓ Done', segments: 'on,on,on,on,on,on', segmentsHidden: 'true' },
      { role: 'Builder', state: 'Working', segments: 'on,on,now,,,', segmentsHidden: 'true' },
      { role: 'Reviewer', state: 'Up next', segments: ',,,,,', segmentsHidden: 'true' },
    ]);
  });

  it('tells apart a task that needs you, one that failed and one that was skipped', () => {
    const { container } = renderView({ messages: started }, { team: teamView({ 0: 'needs', 1: 'failed', 2: 'failed' }, {}, { 2: 'Not started: an earlier task needs attention first.' }) });
    expect(panels(container).map(panel => panel.state)).toEqual(['Needs you', 'Failed', 'Skipped']);
  });

  it('colours a task by its model and shows the initial in the square', () => {
    const { container } = renderView({ messages: proposed }, { team: { members: team.members } });
    expect([...container.querySelectorAll('.orc-tree-task')].map(panel => [panel.querySelector('.orc-sq').textContent, panel.style.getPropertyValue('--orc-model')]))
      .toEqual([['G', '#3fb97a'], ['S', '#d97757'], ['S', '#d97757']]);
  });

  it('keeps proposed tasks dashed and leaves them dashed-free once the plan runs', () => {
    const { container, rerender } = renderView({ messages: proposed });
    const before = [...container.querySelectorAll('.orc-tree-task')].map(panel => panel.classList.contains('is-proposed'));
    const { steps } = buildOrchestraGraph({ messages: started });
    rerender(<OrchestraView steps={steps} />);
    expect([before, [...container.querySelectorAll('.orc-tree-task')].map(panel => panel.classList.contains('is-proposed'))]).toEqual([[true, true, true], [false, false, false]]);
  });

  it('names the lead above its line and falls back to the Orchestra mark without a model', () => {
    const withModel = renderView({ messages: proposed }, { model: 'claude-sonnet' });
    const named = withModel.container.querySelector('.orc-lead').textContent;
    const role = withModel.container.querySelector('.orc-tree-task .orc-task-role').textContent;
    withModel.unmount();
    const bare = renderView({ messages: proposed }, { model: '' });
    expect([named, role, bare.container.querySelector('.orc-lead').textContent, Boolean(bare.container.querySelector('.orc-lead .orc-mark'))]).toEqual(['Sclaude-sonnetLead', 'Lead', 'Orchestra', true]);
  });
});

describe('OrchestraView approvals', () => {
  function renderApproval(value, worker, handlers = {}) {
    if (!worker) return renderView({ pendingApproval: value }, { sessionId: 'lead', ...handlers });
    const steps = [{ kind: 'build', key: 'build:p', tasks: [{ index: 0, title: 'Build', key: 'task', status: 'waiting', branches: [], activity: [] }], events: [], approvals: [], activity: [] }];
    return render(<OrchestraView steps={steps} team={{ members: [{ name: 'builder-1', role: 'builder', label: 'Builder' }], workers: { 0: { sessionId: 'worker' } },
      states: { 0: 'needs' }, snapshots: { worker: { approval: value, approvalError: 'Decision failed' } }, failures: {}, onApproveWorker: handlers.onApproveWorker }} />);
  }

  it.each([false, true])('sends question answers from the canvas (worker=%s)', worker => {
    const value = { approvalId: 'question', toolName: 'ask_user', toolInput: { questions: [{ id: 'choice', question: 'Which one?', options: [{ label: 'First' }, { label: 'Second' }] }] } };
    const onApprove = vi.fn(), onApproveWorker = vi.fn();
    renderApproval(value, worker, { onApprove, onApproveWorker });
    fireEvent.click(screen.getByRole('radio', { name: 'Second' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send answers' }));
    if (worker) {
      expect(onApproveWorker).toHaveBeenCalledWith('worker', true, { choice: ['Second'] }, undefined);
      expect(screen.getByRole('alert')).toHaveTextContent('Decision failed');
    } else expect(onApprove).toHaveBeenCalledWith(true, value, { choice: ['Second'] });
  });

  it.each([false, true])('requires private-output review instead of plain approval (worker=%s)', worker => {
    renderApproval({ approvalId: 'private', toolName: 'background_read_output', toolInput: { actionId: 'a'.repeat(64) } }, worker, { onApprove: vi.fn(), onApproveWorker: vi.fn() });
    expect(screen.getByRole('button', { name: 'Review output' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it.each([false, true])('acknowledges an uncertain decision without resubmitting it (worker=%s)', worker => {
    const value = { approvalId: 'uncertain', toolName: 'Bash', decisionUncertain: true };
    const onReviewApproval = vi.fn(), onApproveWorker = vi.fn();
    renderApproval(value, worker, { onReviewApproval, onApproveWorker });
    const acknowledge = screen.getByRole('button', { name: 'Acknowledge review' });
    expect(acknowledge).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(acknowledge);
    if (worker) expect(onApproveWorker).toHaveBeenCalledWith('worker', 'review');
    else expect(onReviewApproval).toHaveBeenCalledWith(value);
  });

  it('names the file a file tool wants to change', () => {
    const steps = [{ kind: 'approval', key: 'ap', approval: { approvalId: 'e1', toolName: 'Edit', description: 'Claude wants to use Edit.', toolInput: { file_path: '/repo/style.css' } } }];
    render(<OrchestraView steps={steps} onApprove={vi.fn()} />);
    expect(within(screen.getByRole('group', { name: 'Approval needed' })).getByText('/repo/style.css')).toBeInTheDocument();
  });
});

const liveTeam = team => ({ members: team.members, workers: {}, snapshots: {}, states: {}, failures: {} });

describe('OrchestraView plan editing', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const team = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
    { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
  ] });
  const teamTasks = [
    { title: 'Add filters', brief: 'Buttons in index.html', agent: 'builder-1', parallel: true }, { title: 'Add editing', agent: 'builder-2', parallel: true }, { title: 'Check it all', agent: 'reviewer' },
  ];
  const plain = [{ title: 'Check the composer' }, { title: 'Fix it' }];
  const proposal = tasks => [{ role: 'user', content: 'Build it', messageId: 'u0' }, { role: 'assistant', content: card({ type: 'plan', tasks }), messageId: 'p1' }];
  function mount(tasks, props = {}) {
    const onSend = vi.fn(async () => {});
    const { steps, flow } = buildOrchestraGraph({ messages: proposal(tasks) });
    const view = render(<OrchestraView steps={steps} flow={flow} onSend={onSend} {...props} />);
    return { onSend, ...view };
  }
  const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  const sent = onSend => parsePlanEdits(onSend.mock.calls.at(-1)[0]);

  it('sends the exact start text when nothing changed, even after a change was undone', async () => {
    const { onSend } = mount(teamTasks, { team: { members: team.members } });
    fireEvent.click(screen.getByRole('button', { name: 'Run task 1 in parallel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run task 1 in parallel' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Agent for task 3' }), { target: { value: 'builder-1' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Agent for task 3' }), { target: { value: 'reviewer' } });
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(TEAM_START_TEXT);
  });

  it('lets you pick the team member for each task from every member', () => {
    mount(teamTasks, { team: { members: team.members } });
    const select = screen.getByRole('combobox', { name: 'Agent for task 1' });
    expect({
      options: within(select).getAllByRole('option').map(option => option.textContent),
      values: screen.getAllByRole('combobox').map(item => item.value),
    }).toEqual({
      options: ['builder-1 · Codex · gpt-6-astra', 'builder-2 · Claude · Sonnet', 'reviewer · Claude · Sonnet'],
      values: ['builder-1', 'builder-2', 'reviewer'],
    });
  });

  it('starts with the edited title, brief, parallel flag and model, and redraws the plan as you edit', async () => {
    const { onSend, container } = mount(teamTasks, { team: { members: team.members } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit task 1' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Task 1 title' }), { target: { value: 'Add filter buttons' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Task 1 brief' }), { target: { value: 'Buttons and render() in app.js' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Agent for task 2' }), { target: { value: 'builder-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run task 3 in parallel' }));
    expect({
      rows: [...container.querySelectorAll('.orc-tree-row')].map(row => [...row.querySelectorAll('.orc-tree-title')].map(title => title.textContent)),
      agents: [...container.querySelectorAll('.orc-tree-agent .orc-agent')].map(agent => agent.textContent),
      pressed: screen.getAllByRole('button', { name: /^Run task \d in parallel$/ }).map(button => button.getAttribute('aria-pressed')),
    }).toEqual({
      rows: [['Add filter buttons', 'Add editing', 'Check it all']],
      agents: ['Codex · gpt-6-astra', 'Codex · gpt-6-astra', 'Claude · Sonnet'],
      pressed: ['true', 'true', 'true'],
    });
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(sent(onSend)).toEqual({ text: TEAM_START_TEXT, tasks: [
      { title: 'Add filter buttons', brief: 'Buttons and render() in app.js', parallel: true, agent: 'builder-1' },
      { title: 'Add editing', parallel: true, agent: 'builder-1' },
      { title: 'Check it all', parallel: true, agent: 'reviewer' },
    ] });
  });

  it('adds a task and removes another before starting', async () => {
    const { onSend } = mount(plain);
    fireEvent.click(screen.getByRole('button', { name: '+ Add task' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Task 3 title' }), { target: { value: 'Write the docs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove task 1' }));
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(sent(onSend)).toEqual({ text: PLAN_ACCEPTED_TEXT, tasks: [{ title: 'Fix it', parallel: false }, { title: 'Write the docs', parallel: false }] });
  });

  it('keeps at least one task and stops offering new ones at the plan limit', () => {
    mount([{ title: 'Only task' }]);
    expect(screen.queryByRole('button', { name: 'Remove task 1' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '+ Add task' }));
    expect(screen.getByRole('button', { name: 'Remove task 1' })).toBeInTheDocument();
    for (let count = 2; count < 12; count += 1) fireEvent.click(screen.getByRole('button', { name: '+ Add task' }));
    expect(screen.queryByRole('button', { name: '+ Add task' })).not.toBeInTheDocument();
  });

  it('will not start while a task has no title', async () => {
    const { onSend } = mount(plain);
    fireEvent.click(screen.getByRole('button', { name: '+ Add task' }));
    start();
    expect(await screen.findByRole('alert')).toHaveTextContent('Give every task a title.');
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Task 3 title' }), { target: { value: 'Ship it' } });
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(sent(onSend).tasks.at(-1)).toEqual({ title: 'Ship it', parallel: false });
  });

  it('offers no editing when the plan is not waiting for you', () => {
    mount(teamTasks, { team: { members: team.members }, onSend: undefined });
    expect([screen.queryByRole('combobox'), screen.queryByRole('button', { name: '+ Add task' }), screen.queryByRole('button', { name: 'Edit task 1' })]).toEqual([null, null, null]);
  });

  it('shows the edited plan on the canvas without the hidden payload once it starts', () => {
    const edited = [{ title: 'Add filter buttons', parallel: false, agent: 'builder-2' }, { title: 'Check it all', parallel: false, agent: 'reviewer' }];
    const messages = [...proposal(teamTasks), { role: 'user', content: withOrchestraInstructions(withPlanEdits(TEAM_START_TEXT, edited), { team }), messageId: 'u1' }];
    const { steps } = buildOrchestraGraph({ messages });
    render(<OrchestraView steps={steps} team={liveTeam(team)} />);
    const build = screen.getByRole('group', { name: 'Plan progress' });
    expect({
      titles: [...build.querySelectorAll('.orc-tree-title')].map(title => title.textContent),
      agents: [...build.querySelectorAll('.orc-agent')].map(agent => agent.textContent),
      payload: screen.queryByText(/orchestra-plan-edits|Use exactly these tasks/),
    }).toEqual({ titles: ['Add filter buttons', 'Check it all'], agents: ['Claude · Sonnet', 'Claude · Sonnet'], payload: null });
  });
});

describe('OrchestraView helpers', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const team = normalizeTeam({ members: [{ role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' }] });
  const messages = [
    { role: 'user', content: 'Build it', messageId: 'u0' },
    { role: 'assistant', content: card({ type: 'plan', tasks: [{ title: 'Add filters' }, { title: 'Write docs' }] }), messageId: 'p1' },
    { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' },
  ];
  const helpers = [
    { key: 'helper:t1:0', title: 'Scan the tests', status: 'working', note: 'Working…', result: '', error: '' },
    { key: 'helper:t2:0', title: 'Check the docs', status: 'done', note: 'Docs are fine.', result: 'Docs are fine.', error: '' },
    { key: 'helper:t3:0', title: 'Run lint', status: 'failed', note: 'Lint crashed', result: '', error: 'Lint crashed' },
  ];
  const kindOf = node => (node.classList.contains('orc-link') ? 'link' : node.classList.contains('orc-helper') ? 'helper' : 'worker');
  const renderTeam = snapshots => {
    const { steps } = buildOrchestraGraph({ messages });
    return render(<OrchestraView steps={steps} team={{ members: team.members, workers: { 0: { sessionId: 'ss-a' }, 1: { sessionId: 'ss-b' } }, snapshots, states: { 0: 'working', 1: 'working' }, failures: {},
      onApproveWorker: vi.fn(), onOpenWorker: vi.fn(), onRetryWorker: vi.fn() }} />);
  };

  it('draws each helper as a connected child card under its worker with its status', () => {
    renderTeam({ 'ss-a': { state: 'working', activity: 'Delegating', reply: '', helpers }, 'ss-b': { state: 'working', activity: 'Writing', reply: '' } });
    const cell = screen.getByText('Add filters').closest('.orc-tree-cell');
    const cards = screen.getAllByRole('group', { name: /^Helper: / });
    expect({
      order: [...cell.children].map(kindOf),
      names: cards.map(item => item.getAttribute('aria-label')),
      tags: cards.map(item => item.querySelector('.orc-helper-tag').textContent),
      status: cards.map(item => [item.querySelector('.orc-status-label').textContent, item.querySelector('.orc-dot').className, item.querySelector('.orc-status-text')?.textContent ?? null]),
      other: screen.getByText('Write docs').closest('.orc-tree-cell').querySelector('.orc-helper'),
    }).toEqual({
      order: ['worker', 'link', 'helper', 'link', 'helper', 'link', 'helper'],
      names: ['Helper: Scan the tests', 'Helper: Check the docs', 'Helper: Run lint'],
      tags: ['↳ Helper', '↳ Helper', '↳ Helper'],
      status: [['Working', 'orc-dot is-running', null], ['Done', 'orc-dot is-done', 'Docs are fine.'], ['Failed', 'orc-dot is-failed', 'Lint crashed']],
      other: null,
    });
  });

  it('draws no helper cards for a worker that delegated nothing', () => {
    renderTeam({ 'ss-a': { state: 'working', activity: 'Editing', reply: '' } });
    expect(screen.queryByRole('group', { name: /^Helper: / })).not.toBeInTheDocument();
  });
});

describe('OrchestraView review outcome', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const team = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
  ] });
  const done = card({ type: 'done', summary: 'Added filters and editing.', tryIt: 'Open index.html.', next: ['Review the diff'] });
  // The lead gets every agent's results, checks the work, then ends with the done card.
  const finished = (tasks, extra = []) => [
    { role: 'user', content: 'Build it', messageId: 'u0' },
    { role: 'assistant', content: card({ type: 'plan', tasks }), messageId: 'p1' },
    { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' },
    { role: 'user', content: teamResultsText([]), messageId: 'u2' },
    { role: 'assistant', content: 'Checking the files.', messageId: 'a2' },
    { role: 'tool', toolName: 'read_file', toolCallId: 'r1', toolInput: { path: 'app.js' }, result: 'x' },
    ...extra,
    { role: 'assistant', content: done, messageId: 'd1' },
  ];
  const parallelTasks = [{ title: 'Plan it', agent: 'builder-1' }, { title: 'Add filters', agent: 'builder-1', parallel: true }, { title: 'Add editing', agent: 'builder-2', parallel: true }];
  const mount = (tasks, props = {}, extra = []) => {
    const { steps, flow } = buildOrchestraGraph({ messages: finished(tasks, extra) });
    return render(<OrchestraView steps={steps} flow={flow} {...props} />);
  };

  it('merges the last row of parallel tasks straight into the result card', () => {
    const { container } = mount(parallelTasks, { team: liveTeam(team) });
    const merge = container.querySelector('.orc-merge');
    const build = merge.closest('.orc-build');
    const lastRow = [...build.querySelectorAll('.orc-tree-row')].at(-1);
    expect({
      paths: merge.querySelector('path').getAttribute('d').match(/M/g).length,
      done: merge.querySelector('.orc-fork').classList.contains('is-done'),
      afterTree: merge.previousElementSibling.className,
      lastBuildChild: build.lastElementChild === merge,
      lastRowTasks: [...lastRow.querySelectorAll('.orc-tree-title')].map(title => title.textContent),
      resultNext: Boolean(build.nextElementSibling.querySelector('[aria-label="Orchestra result"]')),
      handoffPill: screen.queryByText("Sent every agent's results to the lead"),
    }).toEqual({ paths: 2, done: true, afterTree: 'orc-tree', lastBuildChild: true, lastRowTasks: ['Add filters', 'Add editing'], resultNext: true, handoffPill: null });
  });

  it('moves the lead\'s activity into the result card instead of between the tasks and the result', () => {
    const { container } = mount(parallelTasks, { team: liveTeam(team) });
    const result = screen.getByRole('group', { name: 'Orchestra result' });
    expect([container.querySelector('.orc-build .orc-build-activity'), within(result).getByRole('button', { name: /Show all activity/ }).textContent]).toEqual([null, 'Show all activity (1 note · 1 tool step)']);
  });

  it('draws one clean connector into the result when the build ends on a single task', () => {
    const { container } = mount([{ title: 'Add filters', parallel: true, agent: 'builder-1' }, { title: 'Add editing', parallel: true, agent: 'builder-2' }, { title: 'Check it all', agent: 'builder-1' }], { team: liveTeam(team) });
    const build = screen.getByRole('group', { name: 'Plan progress' });
    expect({
      merge: container.querySelector('.orc-merge'),
      lastBuildChild: build.lastElementChild.className,
      afterTree: build.lastElementChild.previousElementSibling.className,
      resultNext: Boolean(build.nextElementSibling.querySelector('[aria-label="Orchestra result"]')),
    }).toEqual({ merge: null, lastBuildChild: 'orc-link is-done', afterTree: 'orc-tree', resultNext: true });
  });

  it('falls back to a plain connector and keeps the hand-off when you replied during the build', () => {
    const { container } = mount(parallelTasks, { team: liveTeam(team) }, [{ role: 'user', content: 'Also add a README', messageId: 'u3' }]);
    const build = screen.getByRole('group', { name: 'Plan progress' });
    expect({
      merge: container.querySelector('.orc-merge'),
      pill: within(build).getByText("Sent every agent's results to the lead").textContent,
      linkBeforeResult: build.nextElementSibling.className,
    }).toEqual({ merge: null, pill: "Sent every agent's results to the lead", linkBeforeResult: 'orc-link is-done' });
  });

  it('does not merge anything into a result that did not follow a build', () => {
    const { steps } = buildOrchestraGraph({ messages: [{ role: 'assistant', content: done, messageId: 'd1' }] });
    const { container } = render(<OrchestraView steps={steps} />);
    expect(container.querySelector('.orc-merge, .orc-link.is-done')).toBeNull();
  });

  it('lists what each agent contributed with its model and task', () => {
    mount(parallelTasks, { team: liveTeam(team) });
    const list = screen.getByRole('list', { name: 'Agent contributions' });
    expect(within(list).getAllByRole('listitem').map(item => [item.querySelector('.orc-agent').textContent, item.querySelector('.orc-contrib-title').textContent])).toEqual([
      ['Codex · gpt-6-astra', 'Plan it'], ['Codex · gpt-6-astra', 'Add filters'], ['Claude · Sonnet', 'Add editing'],
    ]);
  });

  it('shows no contributions without a team', () => {
    mount(parallelTasks);
    expect(screen.queryByRole('list', { name: 'Agent contributions' })).not.toBeInTheDocument();
  });

  it('sends a revision from the review card, next to the next-step chips', async () => {
    const onSend = vi.fn(async () => {});
    mount(parallelTasks, { team: liveTeam(team), onSend });
    expect(screen.getByRole('button', { name: 'Review the diff' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Revise…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send revision' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Say what to revise.');
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'What should be revised?' }), { target: { value: 'Make the buttons bigger' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send revision' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(`${RESULT_REVISE_PREFIX}Make the buttons bigger`));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'What should be revised?' })).not.toBeInTheDocument());
  });

  it('keeps the revision you typed when sending fails', async () => {
    const onSend = vi.fn().mockRejectedValue(new Error('Orchestra did not get that. Try again.'));
    mount(parallelTasks, { onSend });
    fireEvent.click(screen.getByRole('button', { name: 'Revise…' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'What should be revised?' }), { target: { value: 'Tighten the spacing' } });
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'What should be revised?' }), { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Orchestra did not get that. Try again.');
    expect(screen.getByRole('textbox', { name: 'What should be revised?' })).toHaveValue('Tighten the spacing');
  });

  it('offers no revising when the result is not waiting for you', () => {
    mount(parallelTasks, { team: liveTeam(team) });
    expect(screen.queryByRole('button', { name: 'Revise…' })).not.toBeInTheDocument();
  });
});
