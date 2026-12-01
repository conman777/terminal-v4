import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestraView } from './OrchestraView';
import { useOrchestraThreadTeam } from '../hooks/useOrchestraThreadTeam';
import { PLAN_ACCEPTED_TEXT, RESULT_REVISE_PREFIX, buildOrchestraGraph, parsePlanEdits, withPlanEdits } from '../utils/orchestraGraph';
import { withOrchestraInstructions } from '../utils/orchestraMode';
import { IN_THREAD_BUILDER_LIMIT, TEAM_START_TEXT, normalizeTeam, teamResultsText } from '../utils/orchestraTeam';

const prompts = ['Find where the attachment tray should go. Report paths.', 'Measure how tall the input can grow'];
const approval = { approvalId: 'ap1', toolName: 'delegate_tasks', toolInput: { prompts }, description: 'Run 2 read-only investigations' };

// A task's model menu the way a person uses it: open it from its button, then click an option.
const openMenu = number => {
  fireEvent.click(screen.getByRole('combobox', { name: `Agent for task ${number}` }));
  return screen.getByRole('listbox', { name: `Models for task ${number}` });
};
const optionFor = (list, value) => [...list.querySelectorAll('[role="option"]')].find(option => option.dataset.value === value);
const pickAgent = (number, value) => fireEvent.click(optionFor(openMenu(number), value));
const menuValue = number => screen.getByRole('combobox', { name: `Agent for task ${number}` }).dataset.value;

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
    pickAgent(3, 'builder-1');
    expect(menuValue(3)).toBe('builder-1');
    pickAgent(3, 'reviewer');
    expect(menuValue(3)).toBe('reviewer');
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(TEAM_START_TEXT);
  });

  it('lets you pick the team member for each task from every member', () => {
    mount(teamTasks, { team: { members: team.members } });
    expect({
      options: within(openMenu(1)).getAllByRole('option').map(option => option.getAttribute('aria-label')),
      values: screen.getAllByRole('combobox').map(item => item.dataset.value),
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
    pickAgent(2, 'builder-1');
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

describe('OrchestraView big plans', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const team = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
    { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
  ] });
  const tasks = (count, parallel = true) => Array.from({ length: count }, (_, index) => ({ title: `Task title ${index + 1}`, brief: `Brief ${index + 1}`, agent: index % 2 ? 'builder-2' : 'builder-1', parallel }));
  const messages = (list, started = true) => [{ role: 'user', content: 'Fix it all', messageId: 'u0' }, { role: 'assistant', content: `Here is the plan.\n${card({ type: 'plan', tasks: list })}`, messageId: 'p1' },
    ...(started ? [{ role: 'user', content: TEAM_START_TEXT, messageId: 'u1' }] : [])];
  const teamView = (states, snapshots = {}) => ({ members: team.members, workers: Object.fromEntries(Object.keys(snapshots).map((id, index) => [index, { sessionId: id }])), snapshots, states, failures: {},
    onApproveWorker: vi.fn(), onOpenWorker: vi.fn(), onRetryWorker: vi.fn() });
  const rowClasses = container => [...container.querySelectorAll('.orc-tree-row')].map(row => row.className.replace('orc-tree-row ', ''));

  it.each([[1, ['is-cols-1']], [2, ['is-cols-2']], [3, ['is-cols-3']], [4, ['is-grid']], [10, ['is-grid']], [12, ['is-grid']]])('lays a wave of %i parallel tasks out as %j', (count, expected) => {
    const { container } = renderView({ messages: messages(tasks(count)) }, { team: teamView({}) });
    expect(rowClasses(container)).toEqual(expected);
  });

  it('draws one plain line into a grid and one out of it, never a curve per task', () => {
    const list = [{ title: 'Plan it', agent: 'builder-1' }, ...tasks(6), { title: 'Check it all', agent: 'reviewer' }];
    const { container } = renderView({ messages: messages(list) }, { team: teamView({}) });
    const lines = [...container.querySelectorAll('.orc-tree > .orc-fork path')].map(path => path.getAttribute('d'));
    expect({ rows: rowClasses(container), lines: lines.length, curved: lines.filter(line => /[QC]/.test(line)).length }).toEqual({ rows: ['is-cols-1', 'is-grid', 'is-cols-1'], lines: 3, curved: 0 });
  });

  it('numbers every task panel before its title without changing the title', () => {
    const { container } = renderView({ messages: messages(tasks(4)) }, { team: teamView({}) });
    expect([...container.querySelectorAll('.orc-tree-heading')].map(heading => [heading.querySelector('.orc-tree-n').textContent, heading.querySelector('.orc-tree-title').textContent, heading.querySelector('.orc-tree-n').getAttribute('aria-hidden')]))
      .toEqual([['1.', 'Task title 1', 'true'], ['2.', 'Task title 2', 'true'], ['3.', 'Task title 3', 'true'], ['4.', 'Task title 4', 'true']]);
  });

  describe('progress summary', () => {
    const states = { 0: 'done', 1: 'done', 2: 'done', 3: 'working', 4: 'working', 5: 'working' };
    const snapshots = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`w${index}`, { state: states[index], activity: 'Busy', reply: states[index] === 'done' ? 'Done.' : '' }]));
    const summary = () => screen.getByRole('status', { name: '' });

    it('counts done, working and waiting tasks above the first row, with a bar filled to the done fraction', () => {
      const { container } = renderView({ messages: messages(tasks(10)) }, { team: teamView(states, snapshots), isStreaming: true });
      const line = container.querySelector('.orc-progress');
      expect({
        text: line.textContent,
        role: line.getAttribute('role'),
        live: [line.getAttribute('aria-live'), line.getAttribute('aria-atomic')],
        bar: [container.querySelector('.orc-progress-bar').getAttribute('aria-hidden'), container.querySelector('.orc-progress-bar i').style.width],
        above: line.compareDocumentPosition(container.querySelector('.orc-tree')) & Node.DOCUMENT_POSITION_FOLLOWING,
      }).toEqual({ text: '3 of 10 done · 3 working · 4 waiting', role: 'status', live: ['polite', 'true'], bar: ['true', '30%'], above: Node.DOCUMENT_POSITION_FOLLOWING });
      expect(summary()).toBe(line);
    });

    it('adds blocked and failed counts only when there are some', () => {
      const { container } = renderView({ messages: messages(tasks(6)) }, { team: { ...teamView({ 0: 'done', 1: 'needs', 2: 'failed', 3: 'failed' }), failures: { 3: 'Not started: an earlier task needs attention first.' } } });
      expect(container.querySelector('.orc-progress-text').textContent).toBe('1 of 6 done · 2 waiting · 2 blocked · 1 failed');
    });

    it('keeps the same text while only a task\'s note changes, so it is announced only when a count changes', () => {
      const first = renderView({ messages: messages(tasks(4)) }, { team: teamView({ 0: 'working' }, { w0: { state: 'working', activity: 'Reading a.js', reply: '' } }) });
      const before = first.container.querySelector('.orc-progress').textContent;
      const { steps } = buildOrchestraGraph({ messages: messages(tasks(4)) });
      first.rerender(<OrchestraView steps={steps} team={teamView({ 0: 'working' }, { w0: { state: 'working', activity: 'Editing b.js', reply: '' } })} />);
      expect([before, first.container.querySelector('.orc-progress').textContent]).toEqual(['0 of 4 done · 1 working · 3 waiting', '0 of 4 done · 1 working · 3 waiting']);
    });

    it('is not shown while the plan is only proposed, or without a team run', () => {
      const proposed = renderView({ messages: messages(tasks(4), false) }, { team: teamView({}), onSend: vi.fn() });
      const alone = renderView({ messages: messages(tasks(4).map(({ title }) => ({ title })), true).map(message => (message.content === TEAM_START_TEXT ? { ...message, content: 'Looks good. Start the plan.' } : message)) });
      expect([proposed.container.querySelector('.orc-progress'), alone.container.querySelector('.orc-progress')]).toEqual([null, null]);
    });
  });

  describe('run mode', () => {
    const lead = [
      { title: 'Add filters', agent: 'builder-1', parallel: true }, { title: 'Add editing', agent: 'builder-2', parallel: true },
      { title: 'Write the docs', agent: 'builder-1' }, { title: 'Check it all', agent: 'reviewer' },
    ];
    const mountPlan = (list = lead, props = {}) => {
      const onSend = vi.fn(async () => {});
      const { steps, flow } = buildOrchestraGraph({ messages: messages(list, false) });
      const view = render(<OrchestraView steps={steps} flow={flow} onSend={onSend} team={{ members: team.members }} {...props} />);
      return { onSend, ...view };
    };
    const checked = () => screen.getByRole('radio', { checked: true }).textContent;
    const chips = () => screen.getAllByRole('button', { name: /^Run task \d in parallel$/ }).map(button => button.getAttribute('aria-pressed') === 'true');
    const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    const flags = onSend => parsePlanEdits(onSend.mock.calls.at(-1)[0]).tasks?.map(task => task.parallel);

    it('offers three modes beside Start and Change plan, on Smart order by default', () => {
      mountPlan();
      const group = screen.getByRole('radiogroup', { name: 'Run mode' });
      expect([within(group).getAllByRole('radio').map(radio => radio.textContent), checked()]).toEqual([['One at a time', 'Smart order', 'All at once'], 'Smart order']);
    });

    it('starts exactly as before in smart order when nothing was edited', async () => {
      const { onSend } = mountPlan();
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledWith(TEAM_START_TEXT));
    });

    it('makes every task run alone when one at a time is chosen, and shows that on the chips and in the start edits', async () => {
      const { onSend, container } = mountPlan();
      fireEvent.click(screen.getByRole('radio', { name: 'One at a time' }));
      expect({ chips: chips(), rows: rowClasses(container), mode: checked() }).toEqual({ chips: [false, false, false, false], rows: ['is-cols-1', 'is-cols-1', 'is-cols-1', 'is-cols-1'], mode: 'One at a time' });
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(flags(onSend)).toEqual([false, false, false, false]);
    });

    it('runs every builder together under all at once while the final reviewer still runs last on its own', async () => {
      const { onSend, container } = mountPlan();
      fireEvent.click(screen.getByRole('radio', { name: 'All at once' }));
      expect({ chips: chips(), rows: rowClasses(container) }).toEqual({ chips: [true, true, true, false], rows: ['is-cols-3', 'is-cols-1'] });
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(flags(onSend)).toEqual([true, true, true, false]);
    });

    it('explains how all at once works in a muted line, and only then', () => {
      mountPlan();
      const hint = 'Agents work in separate copies; edits to the same file may need your help to merge.';
      const shown = [];
      shown.push(screen.queryByText(hint) !== null);
      fireEvent.click(screen.getByRole('radio', { name: 'All at once' }));
      shown.push(screen.queryByText(hint) !== null);
      fireEvent.click(screen.getByRole('radio', { name: 'One at a time' }));
      shown.push(screen.queryByText(hint) !== null);
      expect(shown).toEqual([false, true, false]);
    });

    it('moves to smart order when a chip is edited by hand and keeps that edit, and smart order restores the lead\'s flags otherwise', async () => {
      const { onSend } = mountPlan();
      fireEvent.click(screen.getByRole('radio', { name: 'One at a time' }));
      fireEvent.click(screen.getByRole('button', { name: 'Run task 3 in parallel' }));
      expect({ mode: checked(), chips: chips() }).toEqual({ mode: 'Smart order', chips: [false, false, true, false] });
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(flags(onSend)).toEqual([false, false, true, false]);
      fireEvent.click(screen.getByRole('radio', { name: 'All at once' }));
      fireEvent.click(screen.getByRole('radio', { name: 'Smart order' }));
      expect(chips()).toEqual([false, false, true, false]);
    });

    it('keeps the final reviewer last when the last task changes member or tasks are added or removed', () => {
      mountPlan();
      fireEvent.click(screen.getByRole('radio', { name: 'All at once' }));
      pickAgent(4, 'builder-1');
      expect(menuValue(4)).toBe('builder-1');
      const afterReassign = chips();
      pickAgent(4, 'reviewer');
      expect(menuValue(4)).toBe('reviewer');
      fireEvent.click(screen.getByRole('button', { name: '+ Add task' }));
      const afterAdd = chips();
      fireEvent.click(screen.getByRole('button', { name: 'Remove task 5' }));
      expect([afterReassign, afterAdd, chips()]).toEqual([[true, true, true, true], [true, true, true, true, true], [true, true, true, false]]);
    });

    it('says the folder runs one task at a time when it is not a Git project, instead of promising separate copies', () => {
      mountPlan(lead, { sharedFolder: true });
      const note = 'This folder is not a Git project, so tasks run one at a time whichever mode you pick.';
      const shown = [screen.queryByText(note) !== null];
      fireEvent.click(screen.getByRole('radio', { name: 'All at once' }));
      shown.push(screen.queryByText(note) !== null, screen.queryByText(/separate copies/) !== null);
      expect(shown).toEqual([true, true, false]);
    });

    it('says nothing about Git when the folder is a Git project or not known', () => {
      mountPlan();
      expect(screen.queryByText(/not a Git project/)).toBeNull();
    });

    it('offers no run mode without a team or with a single task', () => {
      const alone = mountPlan(lead, { team: null });
      expect(screen.queryByRole('radiogroup', { name: 'Run mode' })).toBeNull();
      alone.unmount();
      mountPlan([{ title: 'Only', agent: 'builder-1' }]);
      expect(screen.queryByRole('radiogroup', { name: 'Run mode' })).toBeNull();
    });
  });

  describe('task detail', () => {
    const reply = 'Added the **filter** buttons.\n\nChecked them by hand.';
    const snapshots = {
      w0: { state: 'done', activity: 'Added the filter buttons.', reply, steps: 2, log: ['Read app.js', 'Edited app.js'] },
      w1: { state: 'working', activity: 'Editing index.html', reply: '', steps: 2, log: ['Read index.html', 'Edited style.css'] },
    };
    const open = (selectedKey, props = {}, view = teamView({ 0: 'done', 1: 'working' }, snapshots)) => {
      const onSelect = vi.fn();
      const { steps } = buildOrchestraGraph({ messages: messages(tasks(3)) });
      const utils = render(<OrchestraView steps={steps} team={view} onSelect={onSelect} selectedKey={selectedKey} {...props} />);
      return { onSelect, view, steps, ...utils };
    };

    it('opens the task\'s brief, steps and result instead of expanding inside the panel', () => {
      const { container } = open('p1:task:0');
      const detail = screen.getByRole('group', { name: 'Task 1 details' });
      expect({
        inPanel: container.querySelector('.orc-tree-task .orc-details'),
        head: [detail.querySelector('.orc-detail-agent').textContent, detail.querySelector('.orc-task-role').textContent],
        title: within(detail).getByRole('heading', { level: 3 }).textContent,
        sections: within(detail).getAllByRole('heading', { level: 4 }).map(heading => heading.textContent),
        asked: detail.querySelector('.orc-brief').textContent,
        steps: [...detail.querySelectorAll('.orc-steps li')].map(item => item.textContent),
        result: detail.querySelector('.orc-detail-result').textContent,
      }).toEqual({
        inPanel: null, head: ['Codex · gpt-6-astra', 'Builder'], title: 'Task 1 · Task title 1', sections: ['What it was asked', 'What it’s doing', 'Result'],
        asked: 'Brief 1', steps: ['Read app.js', 'Edited app.js'], result: 'Added the filter buttons.Checked them by hand.',
      });
    });

    it('lists steps newest last and emphasises the one it is on now', () => {
      open('p1:task:1');
      const detail = screen.getByRole('group', { name: 'Task 2 details' });
      expect([...detail.querySelectorAll('.orc-steps li')].map(item => [item.textContent, item.getAttribute('aria-current')])).toEqual([
        ['Read index.html', null], ['Edited style.css', null], ['Editing index.html…', 'step'],
      ]);
    });

    it('shows a lead\'s own notes as the steps when there is no worker', () => {
      const { steps } = buildOrchestraGraph({ messages: [...messages(tasks(2), true).slice(0, 2), { role: 'user', content: 'Looks good. Start the plan.', messageId: 'u1' },
        { role: 'assistant', content: card({ type: 'progress', task: 1, status: 'working', note: 'Looking' }), messageId: 'a1' }, { role: 'tool', toolName: 'run_command', toolCallId: 'c1', toolInput: {}, result: 'x' }] });
      render(<OrchestraView steps={steps} selectedKey="p1:task:0" />);
      const detail = screen.getByRole('group', { name: 'Task 1 details' });
      expect([...detail.querySelectorAll('.orc-steps li')].map(item => [item.textContent, item.className])).toEqual([['Ran 1 command', 'is-now']]);
    });

    it('shows the error of a task that failed', () => {
      const view = { ...teamView({ 0: 'failed' }), failures: { 0: 'The model rejected the request' } };
      open('p1:task:0', {}, view);
      const detail = screen.getByRole('group', { name: 'Task 1 details' });
      expect([[...detail.querySelectorAll('.orc-detail-label')].map(label => label.textContent).at(-1), detail.querySelector('.orc-result').textContent])
        .toEqual(['Error', 'Couldn\'t start: The model rejected the request']);
    });

    it('opens the worker thread from the detail and shows the approval card there once', () => {
      const approval = { toolName: 'Bash', toolInput: { command: 'npm test' }, description: 'Claude wants to use Bash.' };
      const view = teamView({ 0: 'needs' }, { w0: { state: 'needs', activity: 'Wants to run npm test', reply: '', approval } });
      const closed = open(null, {}, view);
      const inPanel = screen.getAllByRole('group', { name: 'Approval for task 1' }).length;
      closed.unmount();
      open('p1:task:0', {}, view);
      const detail = screen.getByRole('group', { name: 'Task 1 details' });
      expect([inPanel, screen.getAllByRole('group', { name: 'Approval for task 1' }).length, within(detail).getAllByRole('group', { name: 'Approval for task 1' }).length, within(detail).getAllByRole('button', { name: 'Open thread' }).length]).toEqual([1, 1, 1, 1]);
      fireEvent.click(within(detail).getByRole('button', { name: 'Approve' }));
      fireEvent.click(within(detail).getByRole('button', { name: 'Open thread' }));
      expect([view.onApproveWorker.mock.calls[0], view.onOpenWorker.mock.calls[0]]).toEqual([['w0', true], ['w0']]);
    });

    it('closes with the close button and puts focus back on the task panel', () => {
      const { onSelect } = open('p1:task:1');
      fireEvent.click(screen.getByRole('button', { name: 'Close task details' }));
      expect([onSelect.mock.calls.at(-1), document.activeElement.getAttribute('aria-label')]).toEqual([[null], 'Select task 2: Task title 2']);
    });

    it('closes with Escape from the panel, but not while typing in a field', () => {
      const { onSelect } = open('p1:task:1');
      fireEvent.keyDown(screen.getByRole('button', { name: 'Select task 2: Task title 2' }), { key: 'Escape' });
      expect([onSelect.mock.calls.length, document.activeElement.getAttribute('aria-label')]).toEqual([1, 'Select task 2: Task title 2']);
    });

    it('does not close when Escape is pressed inside a text field of the canvas', () => {
      const onSelect = vi.fn();
      const { steps, flow } = buildOrchestraGraph({ messages: messages(tasks(2), false) });
      render(<OrchestraView steps={steps} flow={flow} onSend={vi.fn()} onSelect={onSelect} selectedKey="p1:task:0" team={{ members: team.members }} />);
      fireEvent.click(screen.getByRole('button', { name: 'Edit task 1' }));
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Task 1 title' }), { key: 'Escape' });
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('swaps the content when another task is selected', () => {
      const first = open('p1:task:0');
      const { steps } = first;
      first.rerender(<OrchestraView steps={steps} team={first.view} selectedKey="p1:task:2" />);
      expect([screen.queryByRole('group', { name: 'Task 1 details' }), screen.getByRole('group', { name: 'Task 3 details' }).querySelector('.orc-brief').textContent]).toEqual([null, 'Brief 3']);
    });

    it('shows a proposed task\'s brief and nothing it has not done yet', () => {
      const { steps, flow } = buildOrchestraGraph({ messages: messages(tasks(2), false) });
      render(<OrchestraView steps={steps} flow={flow} onSend={vi.fn()} team={{ members: team.members }} selectedKey="p1:task:1" />);
      const detail = screen.getByRole('group', { name: 'Task 2 details' });
      expect([detail.querySelector('.orc-brief').textContent, detail.querySelectorAll('.orc-steps li').length, detail.textContent.includes('Nothing yet')]).toEqual(['Brief 2', 0, true]);
    });

    it('docks the pane beside the canvas on a wide canvas and renders the detail only there', () => {
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1100, height: 600, top: 0, left: 0, right: 1100, bottom: 600, x: 0, y: 0, toJSON() {} });
      try {
        const { container } = open('p1:task:0');
        const pane = container.querySelector('.orc-pane');
        expect({
          pane: Boolean(pane), inside: pane?.querySelectorAll('.orc-detail').length, canvas: container.querySelectorAll('.orchestra-view .orc-detail').length,
          beside: container.querySelector('.orc-shell').lastElementChild === pane,
        }).toEqual({ pane: true, inside: 1, canvas: 0, beside: true });
      } finally { rect.mockRestore(); }
    });

    it('shows no docked pane while nothing is selected', () => {
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1100, height: 600, top: 0, left: 0, right: 1100, bottom: 600, x: 0, y: 0, toJSON() {} });
      try {
        const { container } = open(null);
        expect(container.querySelector('.orc-pane')).toBeNull();
      } finally { rect.mockRestore(); }
    });

    it('keeps sending the next message to the selected task through onSelect', () => {
      const { onSelect } = open(null);
      fireEvent.click(screen.getByRole('button', { name: 'Select task 2: Task title 2' }));
      expect(onSelect).toHaveBeenCalledWith({ key: 'p1:task:1', label: 'Task 2 · Task title 2' });
    });
  });

  describe('lead label', () => {
    it('shows the friendly model label on the lead line and keeps the colour and initial from the raw id', () => {
      const { container } = renderView({ messages: messages(tasks(2)) }, { model: 'claude-sonnet-4-6', modelLabel: 'Claude Code · Sonnet 4.6' });
      expect([container.querySelector('.orc-lead-name').textContent, container.querySelector('.orc-lead .orc-sq').textContent, container.querySelector('.orc-lead .orc-sq').style.getPropertyValue('--orc-model')])
        .toEqual(['Claude Code · Sonnet 4.6', 'S', '#d97757']);
    });

    it('falls back to the raw model id', () => {
      const { container } = renderView({ messages: messages(tasks(2)) }, { model: 'claude-sonnet-4-6' });
      expect(container.querySelector('.orc-lead-name').textContent).toBe('claude-sonnet-4-6');
    });

    it('uses the label for a lead running a task by itself', () => {
      const { container } = renderView({ messages: messages(tasks(2)).map(message => (message.content === TEAM_START_TEXT ? { ...message, content: 'Looks good. Start the plan.' } : message)) }, { model: 'claude-sonnet-4-6', modelLabel: 'Claude Code · Sonnet 4.6' });
      expect([...container.querySelectorAll('.orc-tree-agent .orc-agent')].map(agent => agent.textContent)).toEqual(['Claude Code · Sonnet 4.6', 'Claude Code · Sonnet 4.6']);
    });
  });

  describe('builders', () => {
    it('lists every team member, eight builders and the reviewer, in each task\'s agent select', () => {
      const big = normalizeTeam({ members: [...Array.from({ length: 8 }, (_, index) => ({ role: 'builder', agentId: 'claude', model: `m${index + 1}`, label: `Model ${index + 1}` })), { role: 'reviewer', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex' }] });
      renderView({ messages: messages([{ title: 'One', agent: 'builder-8' }, { title: 'Two', agent: 'reviewer' }], false) }, { team: { members: big.members }, onSend: vi.fn(), flow: { cardKey: 'p1' } });
      expect({ values: within(openMenu(1)).getAllByRole('option').map(option => option.dataset.value), selected: menuValue(1) }).toEqual({
        values: ['builder-1', 'builder-2', 'builder-3', 'builder-4', 'builder-5', 'builder-6', 'builder-7', 'builder-8', 'reviewer'], selected: 'builder-8',
      });
    });
  });
});

describe('OrchestraView team set up inside the thread', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const catalog = [
    { id: 'claude', label: 'Claude', runtime: 'claude', available: true, capabilities: { structured: true }, models: [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }] },
    { id: 'codex', label: 'Codex', runtime: 'codex', available: true, capabilities: { structured: true }, models: [{ id: 'gpt-6-astra', label: 'gpt-6-astra' }] },
  ];
  const CODEX = { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' };
  const SONNET = { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' };
  const OPUS = { role: 'builder', agentId: 'claude', model: 'opus', label: 'Claude · Opus' };
  const REVIEWER = { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' };
  const plain = [{ title: 'Add filters' }, { title: 'Add editing' }, { title: 'Write the README' }];
  const named = [{ title: 'Add filters', agent: 'builder-1' }, { title: 'Add editing', agent: 'builder-2' }, { title: 'Write the README', agent: 'builder-1' }];
  const headers = container => [...container.querySelectorAll('.orc-tree-agent .orc-agent')].map(node => node.textContent);
  const teamText = () => teamButton().lastElementChild.textContent;

  function Thread({ history = null, tasks = plain, onSend, awaiting = true, agents = catalog }) {
    const base = history ? normalizeTeam({ members: history }) : null;
    const thread = useOrchestraThreadTeam('ss-1', base);
    const { steps, flow } = buildOrchestraGraph({ messages: [{ role: 'user', content: 'Build it', messageId: 'u0' }, { role: 'assistant', content: card({ type: 'plan', tasks }), messageId: 'p1' }] });
    return <OrchestraView steps={steps} flow={awaiting ? flow : null} onSend={onSend} team={base ? { members: base.members } : null}
      teamEdit={{ team: thread.team, members: thread.members, agents, onChange: thread.setMembers }} />;
  }
  const mount = (props = {}) => {
    const onSend = vi.fn(async () => {});
    return { onSend, ...render(<Thread onSend={onSend} {...props} />) };
  };
  const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  const sentPlan = onSend => parsePlanEdits(onSend.mock.calls.at(-1)[0]);
  const teamButton = () => screen.getByRole('button', { name: /^(Team, \d+ members?|Add a team)$/ });
  const removeFromTeam = label => fireEvent.click(screen.getByRole('button', { name: `Remove ${label}` }));

  beforeEach(() => localStorage.clear());

  it('offers a model for every task even when the thread has no team: the lead first, then every model on the machine', () => {
    mount();
    const list = openMenu(1);
    expect({
      button: teamText(),
      current: menuValue(2),
      groups: [...list.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label')),
      options: within(list).getAllByRole('option').map(option => option.getAttribute('aria-label')),
      divider: list.querySelectorAll('.orc-model-divider').length,
    }).toEqual({
      button: 'Add a team', current: '',
      groups: ['Lead', 'Other models'],
      options: ['Lead does it', 'Add Claude · Sonnet to the team', 'Add Claude · Opus to the team', 'Add Codex · gpt-6-astra to the team'],
      divider: 1,
    });
  });

  it('lists the team first, then a divider and every other model, without repeating a member', () => {
    mount({ history: [CODEX, SONNET], tasks: named });
    const list = openMenu(1);
    expect({
      groups: [...list.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label')),
      team: within(list.querySelector('[role="group"]')).getAllByRole('option').map(option => option.dataset.value),
      others: [...list.querySelectorAll('[role="group"]')].at(-1).querySelectorAll('[role="option"]').length,
      other: optionFor(list, 'model:claude\nopus').getAttribute('aria-label'),
      lead: within(list).queryByRole('option', { name: 'Lead does it' }),
    }).toEqual({ groups: ['Team', 'Other models'], team: ['builder-1', 'builder-2'], others: 1, other: 'Add Claude · Opus to the team', lead: null });
  });

  it('adds a model that is not on the team as a builder, gives the task to it and updates the panel header', () => {
    const { container } = mount({ history: [CODEX], tasks: named.map(task => ({ ...task, agent: 'builder-1' })) });
    pickAgent(2, 'model:claude\nopus');
    expect({ headers: headers(container), value: menuValue(2), team: teamText() }).toEqual({
      headers: ['Codex · gpt-6-astra', 'Claude · Opus', 'Codex · gpt-6-astra'], value: 'builder-2', team: 'Team · 2',
    });
  });

  it('puts the whole plan on a new team when the thread had none, and says so', async () => {
    const { container, onSend } = mount();
    pickAgent(2, 'model:claude\nopus');
    expect({ headers: headers(container), team: teamText(), note: screen.getByRole('status').textContent }).toEqual({
      headers: ['Claude · Opus', 'Claude · Opus', 'Claude · Opus'], team: 'Team · 1',
      note: 'A team runs the whole plan, so the other tasks go to Claude · Opus too until you pick another model for them.',
    });
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(sentPlan(onSend)).toEqual({ text: TEAM_START_TEXT, tasks: [
      { title: 'Add filters', parallel: false, agent: 'builder-1' }, { title: 'Add editing', parallel: false, agent: 'builder-1' }, { title: 'Write the README', parallel: false, agent: 'builder-1' },
    ] });
  });

  it('lets a task go to the lead while the thread has no team', () => {
    const { container } = mount();
    pickAgent(1, '');
    expect(headers(container)).toEqual(['', '', ''].map(() => 'Orchestra'));
  });

  it('shows a short message at the in-thread builder limit and changes nothing', () => {
    const full = Array.from({ length: IN_THREAD_BUILDER_LIMIT }, (_, index) => ({ role: 'builder', agentId: 'codex', model: `m${index + 1}`, label: `Model ${index + 1}` }));
    const { container } = mount({ history: full, tasks: [{ title: 'One', agent: 'builder-1' }] });
    pickAgent(1, 'model:claude\nopus');
    expect({ note: screen.getByRole('status').textContent, header: headers(container), team: teamText() }).toEqual({
      note: `A team can have up to ${IN_THREAD_BUILDER_LIMIT} builders here. Remove one to add another.`, header: ['Model 1'], team: `Team · ${IN_THREAD_BUILDER_LIMIT}`,
    });
  });

  it('does not offer the picker\'s Add a builder button once the team is at the in-thread limit', () => {
    const full = Array.from({ length: IN_THREAD_BUILDER_LIMIT }, (_, index) => ({ role: 'builder', agentId: 'codex', model: `m${index + 1}`, label: `Model ${index + 1}` }));
    mount({ history: full, tasks: [{ title: 'One', agent: 'builder-1' }] });
    fireEvent.click(teamButton());
    expect(screen.queryByRole('button', { name: 'Add a builder' })).toBeNull();
  });

  it('keeps tasks nobody touched on the model they showed when the team grows', async () => {
    const { container, onSend } = mount();
    pickAgent(1, 'model:claude\nopus');
    pickAgent(3, 'model:codex\ngpt-6-astra');
    expect(headers(container)).toEqual(['Claude · Opus', 'Claude · Opus', 'Codex · gpt-6-astra']);
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(sentPlan(onSend).tasks.map(task => task.agent)).toEqual(['builder-1', 'builder-1', 'builder-2']);
  });

  it('shows the team as model squares with a count and opens the picker', () => {
    mount({ history: [CODEX, SONNET, REVIEWER], tasks: named });
    const button = teamButton();
    const squares = [...button.querySelectorAll('.orc-sq')].map(square => square.textContent);
    expect({ label: button.getAttribute('aria-label'), text: button.lastElementChild.textContent, squares, closed: screen.queryByRole('group', { name: 'Orchestra team' }), expanded: button.getAttribute('aria-expanded') })
      .toEqual({ label: 'Team, 3 members', text: 'Team · 3', squares: ['G', 'S', 'S'], closed: null, expanded: 'false' });
    fireEvent.click(button);
    const panel = screen.getByRole('group', { name: 'Orchestra team' }).closest('.orc-team-panel');
    expect({ expanded: button.getAttribute('aria-expanded'), controls: button.getAttribute('aria-controls') === panel.id, inActions: panel.closest('.orc-plan-actions') !== null }).toEqual({ expanded: 'true', controls: true, inActions: true });
  });

  it('moves the removed member\'s tasks to the builder that took its place and says so in one line', () => {
    const { container } = mount({ history: [CODEX, SONNET, OPUS], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-2' }, { title: 'C', agent: 'builder-3' }] });
    fireEvent.click(teamButton());
    removeFromTeam('Claude · Sonnet');
    expect({ headers: headers(container), note: screen.getByRole('status').textContent, team: teamText() }).toEqual({
      headers: ['Codex · gpt-6-astra', 'Claude · Opus', 'Claude · Opus'], note: 'Task 2 moved to Claude · Opus: its model left the team.', team: 'Team · 2',
    });
  });

  it('keeps a task with its model when a builder before it leaves, and starts with the new names', async () => {
    const { onSend } = mount({ history: [CODEX, SONNET], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-2' }] });
    fireEvent.click(teamButton());
    removeFromTeam('Codex · gpt-6-astra');
    expect(menuValue(2)).toBe('builder-1');
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(sentPlan(onSend).tasks.map(task => task.agent)).toEqual(['builder-1', 'builder-1']);
  });

  it('hands the tasks to the lead when the last builder is removed from a thread that had no team before', () => {
    const { container } = mount();
    pickAgent(1, 'model:claude\nopus');
    fireEvent.click(teamButton());
    removeFromTeam('Claude · Opus');
    expect({ headers: headers(container), team: teamText(), note: screen.getByRole('status').textContent }).toEqual({
      headers: ['Orchestra', 'Orchestra', 'Orchestra'], team: 'Add a team', note: 'No builders are left, so the lead does these tasks itself.',
    });
  });

  it('keeps one builder in a thread whose history already has a team', () => {
    const { container } = mount({ history: [CODEX], tasks: [{ title: 'A', agent: 'builder-1' }] });
    fireEvent.click(teamButton());
    removeFromTeam('Codex · gpt-6-astra');
    expect({ headers: headers(container), team: teamText(), note: screen.getByRole('status').textContent }).toEqual({
      headers: ['Codex · gpt-6-astra'], team: 'Team · 1', note: 'This thread already has a team, so keep at least one builder.',
    });
  });

  it('adds a builder and a reviewer from the team picker and lets a task go to the reviewer', async () => {
    const { onSend } = mount({ history: [CODEX], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-1' }] });
    fireEvent.click(teamButton());
    fireEvent.click(screen.getByRole('button', { name: 'Add a builder' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Claude · Opus/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Reviewer' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Claude · Sonnet/ }));
    pickAgent(2, 'reviewer');
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect({ team: teamText(), sent: sentPlan(onSend) }).toEqual({
      team: 'Team · 3', sent: { text: TEAM_START_TEXT, tasks: [{ title: 'A', parallel: false, agent: 'builder-1' }, { title: 'B', parallel: false, agent: 'reviewer' }] },
    });
  });

  it('still starts with the bare start text when neither the team nor the tasks changed', async () => {
    const { onSend } = mount({ history: [CODEX, SONNET], tasks: named.slice(0, 2) });
    fireEvent.click(teamButton());
    fireEvent.click(teamButton());
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(TEAM_START_TEXT));
  });

  it('sends the plan edits when only the team changed, so the start message names every task\'s member', async () => {
    const { onSend } = mount({ history: [CODEX], tasks: [{ title: 'A', agent: 'builder-1' }] });
    pickAgent(1, 'model:claude\nopus');
    pickAgent(1, 'builder-1');
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(sentPlan(onSend)).toEqual({ text: TEAM_START_TEXT, tasks: [{ title: 'A', parallel: false, agent: 'builder-1' }] });
  });

  it('keeps the team after a reload before Start, and each task goes back to the builder its plan names', () => {
    const first = mount({ history: [CODEX], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-1' }] });
    pickAgent(2, 'model:claude\nopus');
    first.unmount();
    const second = mount({ history: [CODEX], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-1' }] });
    expect({ team: teamText(), headers: headers(second.container) }).toEqual({ team: 'Team · 2', headers: ['Codex · gpt-6-astra', 'Codex · gpt-6-astra'] });
  });

  it('offers no team or model controls once the plan has started', () => {
    mount({ history: [CODEX, SONNET], tasks: named.slice(0, 2), awaiting: false });
    expect({ team: screen.queryByRole('button', { name: /^Team, / }), menu: screen.queryByRole('combobox'), start: screen.queryByRole('button', { name: 'Start' }) }).toEqual({ team: null, menu: null, start: null });
  });

  it('opens and closes the model menu from the keyboard, and Escape only closes the menu', () => {
    const onSelect = vi.fn();
    const onSend = vi.fn(async () => {});
    const { steps, flow } = buildOrchestraGraph({ messages: [{ role: 'user', content: 'Build it', messageId: 'u0' }, { role: 'assistant', content: card({ type: 'plan', tasks: named.slice(0, 2) }), messageId: 'p1' }] });
    const team = normalizeTeam({ members: [CODEX, SONNET] });
    render(<OrchestraView steps={steps} flow={flow} onSend={onSend} onSelect={onSelect} selectedKey={`${steps.at(-1).key}:task:0`} team={{ members: team.members }}
      teamEdit={{ team, members: team.members, agents: catalog, onChange: vi.fn() }} />);
    const trigger = screen.getByRole('combobox', { name: 'Agent for task 2' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const focused = document.activeElement;
    fireEvent.keyDown(focused, { key: 'ArrowUp' });
    const afterUp = document.activeElement;
    fireEvent.keyDown(afterUp, { key: 'Escape' });
    expect({ opened: focused.getAttribute('role'), selected: focused.dataset.value, up: afterUp.dataset.value, closed: screen.queryByRole('listbox'), back: document.activeElement === trigger, kept: onSelect.mock.calls.length })
      .toEqual({ opened: 'option', selected: 'builder-2', up: 'builder-1', closed: null, back: true, kept: 0 });
  });
});
