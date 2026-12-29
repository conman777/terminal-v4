import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestraView } from './OrchestraView';
import { useOrchestraThreadTeam } from '../hooks/useOrchestraThreadTeam';
import { PLAN_ACCEPTED_TEXT, RESULT_REVISE_PREFIX, buildOrchestraGraph, parsePlanEdits, withPlanEdits } from '../utils/orchestraGraph';
import { withOrchestraInstructions } from '../utils/orchestraMode';
import { IN_THREAD_BUILDER_LIMIT, TEAM_START_TEXT, normalizeTeam, teamResultsText } from '../utils/orchestraTeam';
import { checkServerInfo, resetServerCapabilitiesForTests } from '../utils/serverCapabilities';

const prompts = ['Find where the attachment tray should go. Report paths.', 'Measure how tall the input can grow'];
const approval = { approvalId: 'ap1', toolName: 'delegate_tasks', toolInput: { prompts }, description: 'Run 2 read-only investigations' };

// A task's model menu the way a person uses it: click the model in its header, then click an item.
const modelButton = number => screen.getByRole('button', { name: new RegExp(`^Model for task ${number}: `) });
const openMenu = number => {
  fireEvent.click(modelButton(number));
  return screen.getByRole('menu', { name: `Models for task ${number}` });
};
const itemsOf = menu => [...menu.querySelectorAll('[role^="menuitem"]')];
const optionFor = (menu, value) => itemsOf(menu).find(item => item.dataset.value === value);
const pickAgent = (number, value) => fireEvent.click(optionFor(openMenu(number), value));
const menuValue = number => modelButton(number).dataset.value;
// The "···" menu of a task: its actions are clicked by their words.
const openMore = number => {
  fireEvent.click(screen.getByRole('button', { name: `Options for task ${number}` }));
  return screen.getByRole('menu', { name: `Options for task ${number}` });
};
const actionFor = (menu, text) => itemsOf(menu).find(item => item.querySelector('.orc-pm-label').textContent === text);
const doAction = (number, text) => fireEvent.click(actionFor(openMore(number), text));
const labelOf = item => item.querySelector('.orc-pm-label').textContent;
const closeMenu = () => fireEvent.keyDown(document.activeElement, { key: 'Escape' });
const parallelOf = number => {
  const on = actionFor(openMore(number), 'Run alongside the task before').getAttribute('aria-checked') === 'true';
  closeMenu();
  return on;
};
const parallelFlags = count => Array.from({ length: count }, (_, index) => parallelOf(index + 1));

function renderView(graphInput, props = {}) {
  const { steps } = buildOrchestraGraph(graphInput);
  return render(<OrchestraView steps={steps} model="claude-sonnet" onApprove={vi.fn()} onSelect={vi.fn()} {...props} />);
}

describe('OrchestraView copy link', () => {
  afterEach(() => { cleanup(); delete document.execCommand; });

  it('copies the lead thread link from an icon button at the top of the canvas and says so', async () => {
    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<OrchestraView steps={[]} sessionId="ss-lead" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy link to this thread' })); });
    expect([writeText.mock.calls, screen.getByRole('status').textContent]).toEqual([[[`${window.location.origin}/?thread=ss-lead`]], 'Link copied']);
  });

  it('says when the link could not be copied', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    document.execCommand = vi.fn(() => false);
    render(<OrchestraView steps={[]} sessionId="ss-lead" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy link to this thread' })); });
    expect(screen.getByRole('alert').textContent).toBe('Could not copy the link');
  });

  it('has no button without a thread to link to', () => {
    render(<OrchestraView steps={[]} />);
    expect(screen.queryByRole('button', { name: 'Copy link to this thread' })).toBe(null);
  });
});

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
        states: within(plan).queryAllByLabelText('Not started').length,
      }).toEqual({ rows: [['Check the composer', 'Check the sidebar'], ['Fix it']], states: 0 });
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
    return [node.textContent, lane.querySelector('.orc-agent')?.textContent, lane.querySelector('.orc-task-state')?.getAttribute('aria-label') ?? '', lane.querySelector('.orc-build-live, .orc-build-note')?.textContent ?? ''];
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
      ['Add editing', 'Claude · Sonnet', 'Blocked', 'Waiting for your approval'],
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

  it('shows the lead\'s error on the canvas', () => {
    renderView({ messages: [proposed[0], { role: 'error', content: 'Not logged in. Run codex login.', messageId: 'e1' }] });
    expect(screen.getByText('Not logged in. Run codex login.')).toHaveClass('orc-start-error-text');
  });

  it('never shows the report V4 writes for the lead as something the user said', () => {
    const { container } = renderView({ messages: [proposed[0], { role: 'user', content: 'The team has finished the plan. Here is what each agent reported:\n\nTask 1 · Add filters\nInternal notes', messageId: 'u9' }] });
    expect([screen.getByText("Sent every agent's results to the lead").className, container.textContent.includes('Internal notes'), [...container.querySelectorAll('.orc-you')].map(item => item.textContent)])
      .toEqual(['orc-results', false, ['Build it']]);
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
    doAction(1, 'Run alongside the task before');
    doAction(1, 'Run alongside the task before');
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
      options: within(openMenu(1)).getAllByRole('menuitemradio').map(option => [option.dataset.value, option.querySelector('.orc-pm-label').textContent]),
      values: [1, 2, 3].map(menuValue),
    }).toEqual({
      options: [['builder-1', 'Codex · gpt-6-astra'], ['builder-2', 'Claude · Sonnet'], ['reviewer', 'Claude · Sonnet']],
      values: ['builder-1', 'builder-2', 'reviewer'],
    });
  });

  it('starts with the edited title, brief, parallel flag and model, and redraws the plan as you edit', async () => {
    const { onSend, container } = mount(teamTasks, { team: { members: team.members } });
    doAction(1, 'Edit task');
    fireEvent.change(screen.getByRole('textbox', { name: 'Task 1 title' }), { target: { value: 'Add filter buttons' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Task 1 brief' }), { target: { value: 'Buttons and render() in app.js' } });
    pickAgent(2, 'builder-1');
    doAction(3, 'Run alongside the task before');
    expect({
      rows: [...container.querySelectorAll('.orc-tree-row')].map(row => [...row.querySelectorAll('.orc-tree-title')].map(title => title.textContent)),
      agents: [...container.querySelectorAll('.orc-tree-agent .orc-agent')].map(agent => agent.textContent),
      pressed: parallelFlags(3),
    }).toEqual({
      rows: [['Add filter buttons', 'Add editing', 'Check it all']],
      agents: ['Codex · gpt-6-astra', 'Codex · gpt-6-astra', 'Claude · Sonnet'],
      pressed: [true, true, true],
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
    doAction(1, 'Remove task');
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(sent(onSend)).toEqual({ text: PLAN_ACCEPTED_TEXT, tasks: [{ title: 'Fix it', parallel: false }, { title: 'Write the docs', parallel: false }] });
  });

  it('keeps at least one task and stops offering new ones at the plan limit', () => {
    mount([{ title: 'Only task' }]);
    const removable = () => { const text = itemsOf(openMore(1)).map(item => item.querySelector('.orc-pm-label').textContent); closeMenu(); return text.includes('Remove task'); };
    expect(removable()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '+ Add task' }));
    expect(removable()).toBe(true);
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
    expect([screen.queryByRole('button', { name: /^Model for task/ }), screen.queryByRole('button', { name: '+ Add task' }), screen.queryByRole('button', { name: 'Options for task 1' })]).toEqual([null, null, null]);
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
      expect(container.querySelector('.orc-progress-text').textContent).toBe('1 of 6 done · 2 waiting · 1 blocked · 1 skipped · 1 failed');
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
    const chips = () => parallelFlags(screen.getAllByRole('button', { name: /^Options for task \d+$/ }).length);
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
      doAction(3, 'Run alongside the task before');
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
      doAction(5, 'Remove task');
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

    describe('look only', () => {
      const serverLevel = apiLevel => checkServerInfo({ fetcher: async () => ({ ok: true, json: async () => ({ status: 'ok', apiLevel }) }), force: true });
      const toggle = () => screen.queryByRole('switch', { name: 'Look only' });
      const lookStart = list => `${TEAM_START_TEXT}\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n{"tasks":${JSON.stringify(list)},"lookOnly":true}\n</orchestra-plan-edits>`;
      afterEach(() => resetServerCapabilitiesForTests());

      it('defaults a UI test batch to look-only at plan review', async () => {
        await serverLevel(4);
        const { steps, flow } = buildOrchestraGraph({ messages: messages(lead, false) });
        const onSend = vi.fn();
        render(<OrchestraView steps={[{ kind: 'user', text: 'UI test journeys 1–5 of 5', key: 'qa' }, ...steps.filter(step => step.kind !== 'user')]} flow={flow} onSend={onSend} team={{ members: team.members }} />);
        expect(toggle()).toHaveAttribute('aria-checked', 'true');
        start();
        await waitFor(() => expect(onSend.mock.calls[0][0]).toContain('"lookOnly":true'));
      });

      it('offers one automatic repair only on a supported writable plan with a final reviewer', async () => {
        const repair = () => screen.queryByRole('switch', { name: 'Auto repair' });
        await serverLevel(3);
        mountPlan();
        expect(repair()).toBeNull();
        cleanup();
        await serverLevel(4);
        mountPlan(lead, { sharedFolder: true });
        expect(repair()).toBeNull();
        cleanup();
        mountPlan(lead.slice(0, -1));
        expect(repair()).toBeNull();
        cleanup();
        const { onSend } = mountPlan();
        expect(repair()?.getAttribute('aria-checked')).toBe('false');
        fireEvent.click(toggle());
        expect(repair()).toBeNull();
        fireEvent.click(toggle());
        fireEvent.click(repair());
        start();
        await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
        expect(onSend.mock.calls[0][0]).toContain('"autoRepair":true');
      });

      it('is hidden until the server reports API level 3, and says what it does once shown', async () => {
        resetServerCapabilitiesForTests();
        const hidden = [];
        mountPlan();
        hidden.push(toggle() === null);
        cleanup();
        await serverLevel(2);
        mountPlan();
        hidden.push(toggle() === null);
        cleanup();
        await serverLevel(3);
        mountPlan();
        expect([hidden, toggle()?.getAttribute('aria-checked'), toggle()?.getAttribute('aria-describedby'), screen.getByText('Agents can read but not change anything').id]).toEqual([[true, true], 'false', 'orc-look-only-hint', 'orc-look-only-hint']);
      });

      it('changes the start message to exactly the edits block with the switch, and back to the bare text when switched off', async () => {
        await serverLevel(3);
        const { onSend } = mountPlan();
        fireEvent.click(toggle());
        start();
        await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
        const sent = onSend.mock.calls[0][0];
        expect([sent, toggle().getAttribute('aria-checked')]).toEqual([lookStart([
          { title: 'Add filters', parallel: true, agent: 'builder-1' }, { title: 'Add editing', parallel: true, agent: 'builder-2' },
          { title: 'Write the docs', parallel: false, agent: 'builder-1' }, { title: 'Check it all', parallel: false, agent: 'reviewer' },
        ]), 'true']);
        fireEvent.click(toggle());
        start();
        await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
        expect(onSend.mock.calls[1][0]).toBe(TEAM_START_TEXT);
      });

      it('works for a team plan with a single task and is absent without a team', async () => {
        await serverLevel(3);
        const { onSend, unmount } = mountPlan([{ title: 'Only', agent: 'builder-1' }]);
        expect(screen.queryByRole('radiogroup', { name: 'Run mode' })).toBeNull();
        fireEvent.click(toggle());
        start();
        await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
        expect(onSend.mock.calls[0][0]).toBe(lookStart([{ title: 'Only', parallel: false, agent: 'builder-1' }]));
        unmount();
        mountPlan(lead, { team: null });
        expect(toggle()).toBeNull();
      });

      it('replaces the merge hint, which no longer applies when nobody writes', async () => {
        await serverLevel(3);
        mountPlan();
        const hint = /separate copies/;
        fireEvent.click(screen.getByRole('radio', { name: 'All at once' }));
        const before = screen.queryByText(hint) !== null;
        fireEvent.click(toggle());
        expect([before, screen.queryByText(hint) !== null]).toEqual([true, false]);
      });

      it('does not hide the other plan controls while switched on', async () => {
        await serverLevel(3);
        mountPlan();
        fireEvent.click(toggle());
        expect(['Start', 'Change plan'].map(name => screen.getByRole('button', { name }).disabled)).toEqual([false, false]);
        expect(screen.getByRole('radiogroup', { name: 'Run mode' })).toBeInTheDocument();
      });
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

    it('shows the report of a review that found a problem, without its verdict JSON', () => {
      const report = 'I opened the page.\n\n{"verdict":"fail","evidence":"The title says helo."}';
      const control = { status: 'reported', tasks: [{ state: 'failed', merge: 'merged', reply: report, error: 'The reviewer found a problem. The title says helo.', foundProblem: true }] };
      const { steps } = buildOrchestraGraph({ messages: [{ role: 'user', content: 'Check it', messageId: 'u0' },
        { role: 'assistant', content: card({ type: 'plan', tasks: [{ title: 'Check it all', agent: 'reviewer' }] }), messageId: 'p1' }, { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' }] });
      render(<OrchestraView steps={steps} selectedKey="p1:task:0" team={{ ...teamView({ 0: 'failed' }), control }} />);
      const detail = screen.getByRole('group', { name: 'Task 1 details' });
      expect([[...detail.querySelectorAll('.orc-detail-label')].map(label => label.textContent).slice(-2), detail.querySelector('.orc-result').textContent, detail.querySelector('.orc-detail-result').textContent.trim()])
        .toEqual([['Problem', 'Report'], 'The reviewer found a problem. The title says helo.', 'I opened the page.']);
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
      doAction(1, 'Edit task');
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
    it('lists every team member, eight builders and the reviewer, in each task\'s agent menu', () => {
      const big = normalizeTeam({ members: [...Array.from({ length: 8 }, (_, index) => ({ role: 'builder', agentId: 'claude', model: `m${index + 1}`, label: `Model ${index + 1}` })), { role: 'reviewer', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex' }] });
      renderView({ messages: messages([{ title: 'One', agent: 'builder-8' }, { title: 'Two', agent: 'reviewer' }], false) }, { team: { members: big.members }, onSend: vi.fn(), flow: { cardKey: 'p1' } });
      expect({ values: within(openMenu(1)).getAllByRole('menuitemradio').map(option => option.dataset.value), selected: menuValue(1) }).toEqual({
        values: ['builder-1', 'builder-2', 'builder-3', 'builder-4', 'builder-5', 'builder-6', 'builder-7', 'builder-8', 'reviewer'], selected: 'builder-8',
      });
    });
  });
});

describe('OrchestraView models set up inside the thread', () => {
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
  const row = () => screen.getByRole('group', { name: 'Models' });
  const chips = () => [...row().querySelectorAll('span.orc-mchip')].map(chip => `${chip.querySelector('.orc-mchip-name').textContent} ${chip.querySelector('.orc-mchip-count').textContent}`);
  const metaOf = item => item.querySelector('.orc-pm-meta')?.textContent ?? '';
  const labels = menu => itemsOf(menu).map(labelOf);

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
  const removeFromTeam = label => fireEvent.click(screen.getByRole('button', { name: `Remove ${label}` }));
  const openAdd = () => { fireEvent.click(screen.getByRole('button', { name: '+ Add model' })); return screen.getByRole('menu', { name: 'Models to add' }); };
  const openChecker = () => { fireEvent.click(screen.getByRole('button', { name: /^Checked by: / })); return screen.getByRole('menu', { name: 'Who checks the work' }); };

  beforeEach(() => localStorage.clear());

  describe('the model in a task header', () => {
    it('is a button named for its task and model that opens the menu, and closes it on Escape and on a click outside', () => {
      mount({ history: [CODEX, SONNET], tasks: named });
      const button = modelButton(2);
      expect({ name: button.getAttribute('aria-label'), expanded: button.getAttribute('aria-expanded'), inHeader: button.closest('.orc-task-head') !== null }).toEqual({ name: 'Model for task 2: Claude · Sonnet', expanded: 'false', inHeader: true });
      fireEvent.click(button);
      expect({ expanded: button.getAttribute('aria-expanded'), menu: screen.queryByRole('menu', { name: 'Models for task 2' }) !== null }).toEqual({ expanded: 'true', menu: true });
      fireEvent.keyDown(document.activeElement, { key: 'Escape' });
      expect({ menu: screen.queryByRole('menu'), focus: document.activeElement === button }).toEqual({ menu: null, focus: true });
      fireEvent.click(button);
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole('menu')).toBeNull();
    });

    it('has no second model dropdown under the task, and no builder-1 or reviewer names in the menu or on the page', () => {
      const { container } = mount({ history: [CODEX, SONNET, REVIEWER], tasks: [...named, { title: 'Check', agent: 'reviewer' }] });
      const menu = openMenu(1);
      expect({ dropdowns: screen.queryAllByRole('combobox').length, bar: container.querySelector('.orc-edit-bar'), menu: /builder-\d|reviewer/i.test(menu.textContent), page: /builder-\d|\breviewer\b/.test(container.textContent) })
        .toEqual({ dropdowns: 0, bar: null, menu: false, page: false });
    });

    it('lists the models in use with their task counts and a tick, then the rest, then "Use … for every task"', () => {
      mount({ history: [CODEX, SONNET], tasks: named });
      const menu = openMenu(2);
      const items = itemsOf(menu);
      expect({
        inUse: items.slice(0, 2).map(item => [labelOf(item), metaOf(item), item.getAttribute('aria-checked')]),
        rest: items.slice(2, 4).map(labelOf),
        action: labelOf(items.at(-1)),
        dividers: menu.querySelectorAll('[role="separator"]').length,
        headings: /Team|Other models/.test(menu.textContent),
      }).toEqual({
        inUse: [['Codex · gpt-6-astra', '2 tasks', 'false'], ['Claude · Sonnet', '1 task', 'true']],
        rest: ['Claude · Opus', 'Use Claude · Sonnet for every task'],
        action: 'Use Claude · Sonnet for every task', dividers: 2, headings: false,
      });
    });

    it('offers a model for every task even with no team: the lead first, then every model on the machine', () => {
      mount();
      const menu = openMenu(1);
      expect({
        labels: labels(menu),
        lead: [metaOf(itemsOf(menu)[0]), itemsOf(menu)[0].getAttribute('aria-checked')],
        dividers: menu.querySelectorAll('[role="separator"]').length,
        current: menuValue(2),
      }).toEqual({ labels: ['Lead does it', 'Claude · Sonnet', 'Claude · Opus', 'Codex · gpt-6-astra'], lead: ['3 tasks', 'true'], dividers: 1, current: '' });
    });

    it('adds a model that is not in use as a builder, gives the task to it and updates the header and the Models row', () => {
      const { container } = mount({ history: [CODEX], tasks: named.map(task => ({ ...task, agent: 'builder-1' })) });
      pickAgent(2, 'model:claude\nopus');
      expect({ headers: headers(container), value: menuValue(2), chips: chips() }).toEqual({
        headers: ['Codex · gpt-6-astra', 'Claude · Opus', 'Codex · gpt-6-astra'], value: 'builder-2', chips: ['Codex · gpt-6-astra · 2 tasks', 'Claude · Opus · 1 task'],
      });
    });

    it('puts the whole plan on a new team when the thread had none, and says so', async () => {
      const { container, onSend } = mount();
      pickAgent(2, 'model:claude\nopus');
      expect({ headers: headers(container), chips: chips(), note: screen.getByRole('status').textContent }).toEqual({
        headers: ['Claude · Opus', 'Claude · Opus', 'Claude · Opus'], chips: ['Claude · Opus · 3 tasks'],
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

    it('moves every builder task to this model with "Use … for every task" and leaves the reviewer task alone', async () => {
      const { container, onSend } = mount({ history: [CODEX, SONNET, REVIEWER], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-2' }, { title: 'C', agent: 'builder-2' }, { title: 'D', agent: 'reviewer' }] });
      fireEvent.click(actionFor(openMenu(2), 'Use Claude · Sonnet for every task'));
      expect({ headers: headers(container), chips: chips(), focus: document.activeElement === modelButton(2) }).toEqual({
        headers: ['Claude · Sonnet', 'Claude · Sonnet', 'Claude · Sonnet', 'Claude · Sonnet'], chips: ['Codex · gpt-6-astra · 0 tasks', 'Claude · Sonnet · 3 tasks'], focus: true,
      });
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(sentPlan(onSend).tasks.map(task => task.agent)).toEqual(['builder-2', 'builder-2', 'builder-2', 'reviewer']);
    });

    it('offers no "Use … for every task" when every builder task already has the model, or on the lead and the reviewer', () => {
      mount({ history: [CODEX, SONNET, REVIEWER], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-1' }, { title: 'C', agent: 'reviewer' }] });
      const every = number => { const result = labels(openMenu(number)).some(label => label.startsWith('Use ')); closeMenu(); return result; };
      expect([every(1), every(3)]).toEqual([false, false]);
    });

    it('shows a short message at the in-thread builder limit and changes nothing', () => {
      const full = Array.from({ length: IN_THREAD_BUILDER_LIMIT }, (_, index) => ({ role: 'builder', agentId: 'codex', model: `m${index + 1}`, label: `Model ${index + 1}` }));
      const { container } = mount({ history: full, tasks: [{ title: 'One', agent: 'builder-1' }] });
      pickAgent(1, 'model:claude\nopus');
      expect({ note: screen.getByRole('status').textContent, header: headers(container), chips: chips().length }).toEqual({
        note: `A team can have up to ${IN_THREAD_BUILDER_LIMIT} builders here. Remove one to add another.`, header: ['Model 1'], chips: IN_THREAD_BUILDER_LIMIT,
      });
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

    it('opens from the keyboard, moves with the arrow keys, and Escape only closes the menu', () => {
      const onSelect = vi.fn();
      const onSend = vi.fn(async () => {});
      const { steps, flow } = buildOrchestraGraph({ messages: [{ role: 'user', content: 'Build it', messageId: 'u0' }, { role: 'assistant', content: card({ type: 'plan', tasks: named.slice(0, 2) }), messageId: 'p1' }] });
      const team = normalizeTeam({ members: [CODEX, SONNET] });
      render(<OrchestraView steps={steps} flow={flow} onSend={onSend} onSelect={onSelect} selectedKey={`${steps.at(-1).key}:task:0`} team={{ members: team.members }}
        teamEdit={{ team, members: team.members, agents: catalog, onChange: vi.fn() }} />);
      const trigger = modelButton(2);
      trigger.focus();
      fireEvent.keyDown(trigger, { key: 'ArrowDown' });
      const focused = document.activeElement;
      fireEvent.keyDown(focused, { key: 'ArrowUp' });
      const afterUp = document.activeElement;
      fireEvent.keyDown(afterUp, { key: 'Escape' });
      expect({ opened: focused.getAttribute('role'), selected: focused.dataset.value, up: afterUp.dataset.value, closed: screen.queryByRole('menu'), back: document.activeElement === trigger, kept: onSelect.mock.calls.length })
        .toEqual({ opened: 'menuitemradio', selected: 'builder-2', up: 'builder-1', closed: null, back: true, kept: 0 });
    });
  });

  describe('the Models row', () => {
    it('shows one chip per builder model with its task count, and the model that checks', () => {
      mount({ history: [CODEX, SONNET, REVIEWER], tasks: named });
      const squares = [...row().querySelectorAll('span.orc-mchip .orc-sq')].map(square => square.textContent);
      expect({
        label: row().querySelector('.orc-models-label').textContent, chips: chips(), squares, add: screen.getByRole('button', { name: '+ Add model' }).textContent,
        checker: screen.getByRole('button', { name: 'Checked by: Claude · Sonnet' }).textContent.replace(/^S/, ''),
        between: row().closest('.orc-plan-actions') !== null && row().compareDocumentPosition(screen.getByRole('button', { name: 'Start' })) === Node.DOCUMENT_POSITION_PRECEDING,
      }).toEqual({
        label: 'Models', chips: ['Codex · gpt-6-astra · 2 tasks', 'Claude · Sonnet · 1 task'], squares: ['G', 'S'], add: '+ Add model', checker: 'Claude · Sonnet', between: true,
      });
      expect(screen.queryByRole('button', { name: /^Team, |^Add a team$/ })).toBeNull();
    });

    it('with no team shows only the label and "+ Add model"', () => {
      mount();
      expect({ label: row().querySelector('.orc-models-label').textContent, chips: chips(), add: screen.getByRole('button', { name: '+ Add model' }).textContent, checker: screen.queryByRole('button', { name: /^Checked by/ }), removes: screen.queryAllByRole('button', { name: /^Remove / }).length })
        .toEqual({ label: 'Models', chips: [], add: '+ Add model', checker: null, removes: 0 });
    });

    it('adds a model from "+ Add model", listing only models not in use, without moving any task', () => {
      const { container } = mount({ history: [CODEX], tasks: named.map(task => ({ ...task, agent: 'builder-1' })) });
      const menu = openAdd();
      expect(labels(menu)).toEqual(['Claude · Sonnet', 'Claude · Opus']);
      fireEvent.click(itemsOf(menu)[1]);
      expect({ chips: chips(), headers: headers(container), add: screen.getByRole('button', { name: '+ Add model' }).getAttribute('aria-expanded') }).toEqual({
        chips: ['Codex · gpt-6-astra · 3 tasks', 'Claude · Opus · 0 tasks'], headers: ['Codex · gpt-6-astra', 'Codex · gpt-6-astra', 'Codex · gpt-6-astra'], add: 'false',
      });
    });

    it('puts the whole plan on the first model added when the thread had no team, and says so', async () => {
      const { container, onSend } = mount();
      fireEvent.click(itemsOf(openAdd())[0]);
      expect({ headers: headers(container), chips: chips(), note: screen.getByRole('status').textContent }).toEqual({
        headers: ['Claude · Sonnet', 'Claude · Sonnet', 'Claude · Sonnet'], chips: ['Claude · Sonnet · 3 tasks'],
        note: 'A team runs the whole plan, so every task goes to Claude · Sonnet until you pick another model for a task.',
      });
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(sentPlan(onSend).tasks.map(task => task.agent)).toEqual(['builder-1', 'builder-1', 'builder-1']);
    });

    it('stops offering "+ Add model" once the team is at the in-thread limit', () => {
      const full = Array.from({ length: IN_THREAD_BUILDER_LIMIT }, (_, index) => ({ role: 'builder', agentId: 'codex', model: `m${index + 1}`, label: `Model ${index + 1}` }));
      mount({ history: full, tasks: [{ title: 'One', agent: 'builder-1' }] });
      expect(screen.queryByRole('button', { name: '+ Add model' })).toBeNull();
    });

    it('moves the removed model\'s tasks to the first builder that is left and says so in one line', () => {
      const { container } = mount({ history: [CODEX, SONNET, OPUS], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-2' }, { title: 'C', agent: 'builder-3' }, { title: 'D', agent: 'builder-2' }] });
      removeFromTeam('Claude · Sonnet');
      expect({ headers: headers(container), note: screen.getByRole('status').textContent, chips: chips() }).toEqual({
        headers: ['Codex · gpt-6-astra', 'Codex · gpt-6-astra', 'Claude · Opus', 'Codex · gpt-6-astra'], note: 'Tasks 2 and 4 moved to Codex · gpt-6-astra: their models left the team.',
        chips: ['Codex · gpt-6-astra · 3 tasks', 'Claude · Opus · 1 task'],
      });
    });

    it('sends the moved tasks on the right members when Start follows a removal', async () => {
      const { onSend } = mount({ history: [CODEX, SONNET, OPUS], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-2' }, { title: 'C', agent: 'builder-3' }] });
      removeFromTeam('Claude · Sonnet');
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(sentPlan(onSend).tasks.map(task => task.agent)).toEqual(['builder-1', 'builder-1', 'builder-2']);
    });

    it('keeps a task with its model when a builder before it leaves, and starts with the new names', async () => {
      const { onSend } = mount({ history: [CODEX, SONNET], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-2' }] });
      removeFromTeam('Codex · gpt-6-astra');
      expect(menuValue(2)).toBe('builder-1');
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(sentPlan(onSend).tasks.map(task => task.agent)).toEqual(['builder-1', 'builder-1']);
    });

    it('has no remove button on the last model, whether the thread had a team before or the model was just added', () => {
      mount({ history: [CODEX], tasks: [{ title: 'A', agent: 'builder-1' }] });
      expect(screen.queryAllByRole('button', { name: /^Remove / }).length).toBe(0);
      cleanup();
      localStorage.clear();
      mount();
      pickAgent(1, 'model:claude\nopus');
      expect(screen.queryAllByRole('button', { name: /^Remove / }).length).toBe(0);
    });

    it('shows the remove buttons only while more than one model is left', () => {
      mount({ history: [CODEX, SONNET], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-2' }] });
      const before = screen.getAllByRole('button', { name: /^Remove / }).map(button => button.getAttribute('aria-label'));
      removeFromTeam('Claude · Sonnet');
      expect([before, screen.queryAllByRole('button', { name: /^Remove / }).length]).toEqual([['Remove Codex · gpt-6-astra', 'Remove Claude · Sonnet'], 0]);
    });

    it('changes who checks from the chip, and "No check" hands the reviewer\'s tasks to the first builder', async () => {
      const { container, onSend } = mount({ history: [CODEX, REVIEWER], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'reviewer' }] });
      const menu = openChecker();
      expect({ labels: labels(menu), checked: itemsOf(menu).filter(item => item.getAttribute('aria-checked') === 'true').map(labelOf) }).toEqual({
        labels: ['No check', 'Claude · Sonnet', 'Claude · Opus', 'Codex · gpt-6-astra'], checked: ['Claude · Sonnet'],
      });
      fireEvent.click(itemsOf(menu)[2]);
      expect(screen.getByRole('button', { name: 'Checked by: Claude · Opus' })).toBeInTheDocument();
      fireEvent.click(actionFor(openChecker(), 'No check'));
      expect({ checker: screen.getByRole('button', { name: 'Checked by: No check' }).textContent, headers: headers(container) }).toEqual({ checker: 'No check', headers: ['Codex · gpt-6-astra', 'Codex · gpt-6-astra'] });
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(sentPlan(onSend).tasks.map(task => task.agent)).toEqual(['builder-1', 'builder-1']);
    });

    it('lets a task go to a reviewer whose model no builder uses, and counts it in the menu', async () => {
      const { onSend } = mount({ history: [CODEX], tasks: [{ title: 'A', agent: 'builder-1' }, { title: 'B', agent: 'builder-1' }] });
      fireEvent.click(itemsOf(openAdd())[1]);
      fireEvent.click(itemsOf(openChecker()).find(item => labelOf(item) === 'Claude · Sonnet'));
      pickAgent(2, 'reviewer');
      expect({ chips: chips(), menu: itemsOf(openMenu(1)).slice(0, 3).map(item => [labelOf(item), metaOf(item)]) }).toEqual({
        chips: ['Codex · gpt-6-astra · 1 task', 'Claude · Opus · 0 tasks'],
        menu: [['Codex · gpt-6-astra', '1 task'], ['Claude · Opus', '0 tasks'], ['Claude · Sonnet', '1 task']],
      });
      closeMenu();
      start();
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(sentPlan(onSend)).toEqual({ text: TEAM_START_TEXT, tasks: [{ title: 'A', parallel: false, agent: 'builder-1' }, { title: 'B', parallel: false, agent: 'reviewer' }] });
    });
  });

  describe('starting', () => {
    it('still starts with the bare start text when neither the team nor the tasks changed', async () => {
      const { onSend } = mount({ history: [CODEX, SONNET], tasks: named.slice(0, 2) });
      fireEvent.click(itemsOf(openAdd())[0]);
      removeFromTeam('Claude · Opus');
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
      expect({ chips: chips(), headers: headers(second.container) }).toEqual({ chips: ['Codex · gpt-6-astra · 2 tasks', 'Claude · Opus · 0 tasks'], headers: ['Codex · gpt-6-astra', 'Codex · gpt-6-astra'] });
    });

    it('offers no model controls once the plan has started', () => {
      mount({ history: [CODEX, SONNET], tasks: named.slice(0, 2), awaiting: false });
      expect({ row: screen.queryByRole('group', { name: 'Models' }), menu: screen.queryByRole('button', { name: /^Model for task/ }), start: screen.queryByRole('button', { name: 'Start' }) }).toEqual({ row: null, menu: null, start: null });
    });
  });
});

describe('OrchestraView task options menu', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const team = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
  ] });
  const tasks = [{ title: 'Add filters', agent: 'builder-1', parallel: true }, { title: 'Add editing', agent: 'builder-2', parallel: true }, { title: 'Write docs', agent: 'builder-1' }];
  function mount(list = tasks) {
    const onSend = vi.fn(async () => {});
    const { steps, flow } = buildOrchestraGraph({ messages: [{ role: 'user', content: 'Build', messageId: 'u0' }, { role: 'assistant', content: card({ type: 'plan', tasks: list }), messageId: 'p1' }] });
    return { onSend, ...render(<OrchestraView steps={steps} flow={flow} onSend={onSend} team={{ members: team.members }} />) };
  }
  const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start' }));

  it('replaces the visible Parallel, Edit and × buttons with one "···" button per task', () => {
    mount();
    expect({
      buttons: screen.getAllByRole('button', { name: /^Options for task/ }).map(button => [button.getAttribute('aria-label'), button.textContent]),
      old: screen.queryAllByRole('button', { name: /^(Run task \d+ in parallel|Edit task \d+|Remove task \d+)$/ }).length,
    }).toEqual({ buttons: [1, 2, 3].map(number => [`Options for task ${number}`, '···']), old: 0 });
  });

  it('lists Edit task, Run alongside the task before with a tick when on, a divider and a destructive Remove task', () => {
    mount();
    const first = openMore(1);
    expect({
      items: itemsOf(first).map(item => [item.querySelector('.orc-pm-label').textContent, item.getAttribute('role'), item.getAttribute('aria-checked')]),
      divider: first.querySelectorAll('[role="separator"]').length,
      danger: actionFor(first, 'Remove task').classList.contains('is-danger'),
      tick: actionFor(first, 'Run alongside the task before').querySelector('.orc-pm-check') !== null,
    }).toEqual({
      items: [['Edit task', 'menuitem', null], ['Run alongside the task before', 'menuitemcheckbox', 'true'], ['Remove task', 'menuitem', null]], divider: 1, danger: true, tick: true,
    });
    closeMenu();
    expect(actionFor(openMore(3), 'Run alongside the task before').querySelector('.orc-pm-check')).toBeNull();
  });

  it('turns "Run alongside the task before" on and off, and sends it with Start', async () => {
    const { onSend } = mount();
    doAction(3, 'Run alongside the task before');
    expect(parallelFlags(3)).toEqual([true, true, true]);
    doAction(3, 'Run alongside the task before');
    doAction(1, 'Run alongside the task before');
    expect(parallelFlags(3)).toEqual([false, true, false]);
    start();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(parsePlanEdits(onSend.mock.calls[0][0]).tasks.map(task => task.parallel)).toEqual([false, true, false]);
  });

  it('opens the title and brief fields from "Edit task" and closes them from "Done editing"', () => {
    mount();
    doAction(2, 'Edit task');
    const fields = [screen.queryByRole('textbox', { name: 'Task 2 title' }) !== null, screen.queryByRole('textbox', { name: 'Task 2 brief' }) !== null];
    const label = labelOf(itemsOf(openMore(2))[0]);
    fireEvent.click(itemsOf(screen.getByRole('menu', { name: 'Options for task 2' }))[0]);
    expect({ fields, label, closed: screen.queryByRole('textbox', { name: 'Task 2 title' }) }).toEqual({ fields: [true, true], label: 'Done editing', closed: null });
  });

  it('removes the task from "Remove task" and never offers it for the only task', () => {
    mount();
    doAction(2, 'Remove task');
    expect(screen.getAllByRole('button', { name: /^Options for task/ }).length).toBe(2);
    doAction(2, 'Remove task');
    expect({ left: screen.getAllByRole('button', { name: /^Options for task/ }).length, items: itemsOf(openMore(1)).map(labelOf) }).toEqual({ left: 1, items: ['Edit task', 'Run alongside the task before'] });
  });

  it('closes on Escape and on a click outside, and keeps the focus on its button', () => {
    mount();
    const button = screen.getByRole('button', { name: 'Options for task 2' });
    openMore(2);
    closeMenu();
    expect({ menu: screen.queryByRole('menu'), focus: document.activeElement === button }).toEqual({ menu: null, focus: true });
    openMore(2);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('OrchestraView run controls', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const team = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
    { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' },
  ] });
  const plan = card({ type: 'plan', tasks: [
    { title: 'Add filters', agent: 'builder-1', parallel: true }, { title: 'Add editing', agent: 'builder-2', parallel: true }, { title: 'Check it all', agent: 'reviewer' },
  ] });
  const started = [{ role: 'user', content: withOrchestraInstructions('Add filters and editing', { team }), messageId: 'u0' }, { role: 'assistant', content: plan, messageId: 'p1' },
    { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' }];
  const idle = { error: '', merge: 'pending', mergeNote: '', skippedBecause: null, waitingForApprovalSince: null, lastActivityAt: null };
  const control = (tasks, extra = {}) => ({
    members: null, tasks: tasks.map(task => ({ ...idle, ...task })), status: 'running', leftovers: [], startError: '', actionError: '', busy: false,
    stopTask: vi.fn(), stopRun: vi.fn(), mergeAgain: vi.fn(), resumeRun: vi.fn(), retryStart: vi.fn(), ...extra,
  });
  const view = (states, tasks, extra = {}, props = {}) => ({
    members: team.members, workers: { 0: { sessionId: 'ss-a' }, 1: { sessionId: 'ss-b' } }, snapshots: {}, states, failures: {}, control: control(tasks, extra),
    onApproveWorker: vi.fn(), onOpenWorker: vi.fn(), onRetryWorker: vi.fn(), ...props,
  });
  const show = (team, selectedKey = null) => renderView({ messages: started }, { team, selectedKey });
  const panelOf = title => screen.getByText(title, { selector: '.orc-tree-title' }).closest('.orc-tree-task');

  it('tags a look-only run in the status line above the tasks, and only that run', () => {
    const states = [{ state: 'working' }, { state: 'working' }, { state: 'waiting' }];
    show(view({ 0: 'working', 1: 'working' }, states, { lookOnly: true }));
    const on = document.querySelector('.orc-run-head .orc-look-tag')?.textContent;
    cleanup();
    show(view({ 0: 'working', 1: 'working' }, states));
    expect([on, document.querySelector('.orc-look-tag')]).toEqual(['Look only', null]);
  });

  it('stops a running task from its menu and from its detail', () => {
    const team = view({ 0: 'working', 1: 'working' }, [{ state: 'working' }, { state: 'working' }, { state: 'waiting' }]);
    show(team);
    fireEvent.click(within(panelOf('Add filters')).getByRole('button', { name: 'Options for task 1' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop' }));
    expect(team.control.stopTask).toHaveBeenCalledWith(0);
    expect(within(panelOf('Check it all')).queryByRole('button', { name: 'Options for task 3' })).toBeNull();
    cleanup();
    show(team, 'p1:task:1');
    fireEvent.click(within(screen.getByRole('group', { name: 'Task 2 details' })).getByRole('button', { name: 'Stop' }));
    expect(team.control.stopTask).toHaveBeenLastCalledWith(1);
  });

  it('keeps the task state next to the menu and offers no Stop on a finished task', () => {
    show(view({ 0: 'done', 1: 'working' }, [{ state: 'done', merge: 'merged' }, { state: 'working' }, { state: 'waiting' }]));
    expect(within(panelOf('Add editing')).getByText('Working')).toBeInTheDocument();
    expect(within(panelOf('Add filters')).queryByRole('button', { name: 'Options for task 1' })).toBeNull();
  });

  it('asks before it stops everything, and not once the run is over', () => {
    const team = view({ 0: 'working' }, [{ state: 'working' }, { state: 'waiting' }, { state: 'waiting' }]);
    const { unmount } = show(team);
    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }));
    expect(team.control.stopRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep going' }));
    expect(screen.getByRole('button', { name: 'Stop all' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, stop all' }));
    expect(team.control.stopRun).toHaveBeenCalledTimes(1);
    unmount();
    show(view({ 0: 'failed' }, [{ state: 'failed', error: 'Stopped by you' }, { state: 'skipped' }, { state: 'skipped' }], { status: 'interrupted' }));
    expect(screen.queryByRole('button', { name: 'Stop all' })).toBeNull();
  });

  it('shows why a task failed or was skipped, and retries only what can be retried', () => {
    const team = view({ 0: 'failed', 1: 'done', 2: 'failed' }, [
      { state: 'failed', error: 'Stopped by you' }, { state: 'done', merge: 'merged' }, { state: 'skipped', error: 'Skipped because task 1 failed', skippedBecause: 0 },
    ], { status: 'reported' }, { failures: { 2: 'Skipped because task 1 failed' } });
    show(team);
    expect(within(panelOf('Add filters')).getByText('Stopped by you')).toBeInTheDocument();
    expect(within(panelOf('Check it all')).getByText('Skipped because task 1 failed')).toBeInTheDocument();
    expect(within(panelOf('Add filters')).getByText('Failed')).toBeInTheDocument();
    expect(within(panelOf('Check it all')).getByText('Skipped')).toBeInTheDocument();
    fireEvent.click(within(panelOf('Add filters')).getByRole('button', { name: 'Retry' }));
    expect(team.onRetryWorker).toHaveBeenCalledWith(0);
    expect(within(panelOf('Check it all')).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('says a task waits for approval and opens its thread', () => {
    const team = view({ 0: 'needs' }, [{ state: 'working', waitingForApprovalSince: 1000 }, { state: 'waiting' }, { state: 'waiting' }]);
    show(team);
    const wait = screen.getByRole('group', { name: 'Task 1 is waiting' });
    expect(within(wait).getByText('Waiting for your approval')).toBeInTheDocument();
    expect(within(panelOf('Add filters')).getByText('Needs you')).toBeInTheDocument();
    fireEvent.click(within(wait).getByRole('button', { name: 'Open thread to approve' }));
    expect(team.onOpenWorker).toHaveBeenCalledWith('ss-a');
  });

  it('merges a refused task again and lists the worktrees an earlier attempt left', () => {
    const team = view({ 0: 'done', 1: 'done' }, [
      { state: 'done', merge: 'notMerged' }, { state: 'done', merge: 'merged' }, { state: 'waiting' },
    ], { leftovers: [{ task: 0, id: 'w1', path: '/tmp/work/task-1', branch: 'codex/task-1-old' }] },
      { unmerged: { 0: { note: 'It clashes with other changes in app.js.', path: '/tmp/work/task-1-new', branch: 'codex/task-1-new' } } });
    show(team);
    const panel = panelOf('Add filters');
    expect([panel.querySelector('.orc-task-state').textContent, panel.querySelector('.orc-task-state').getAttribute('aria-label'), panel.textContent.includes('/tmp/work')]).toEqual(['Not merged', 'Not merged', false]);
    expect(document.querySelector('.orc-progress-text').textContent).toBe('1 of 3 done · 1 waiting · 1 not merged');
    expect(within(panel).getByText('Finished, but not in your project yet. It clashes with other changes in app.js.')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(within(panelOf('Add filters')).getByRole('button', { name: 'Merge again' }));
    expect(team.control.mergeAgain).toHaveBeenCalledWith(0);
    cleanup();
    show(team, 'p1:task:0');
    const detail = screen.getByRole('group', { name: 'Task 1 details' });
    expect(within(detail).getByText('Where its work is kept')).toBeInTheDocument();
    expect(within(detail).getByText('/tmp/work/task-1-new')).toBeInTheDocument();
    expect(within(detail).getByText('Left from an earlier attempt')).toBeInTheDocument();
    expect(within(detail).getByText('/tmp/work/task-1')).toBeInTheDocument();
    expect(within(detail).getByText('codex/task-1-old')).toBeInTheDocument();
  });

  it('says a task is not merged on the phone too, where the run controls are not shown', () => {
    const team = view({ 0: 'done', 1: 'done' }, [], {}, { control: undefined, unmerged: { 0: { note: 'It clashes with other changes in app.js.', path: '/w', branch: 'b' } } });
    show(team);
    const panel = panelOf('Add filters');
    expect([panel.querySelector('.orc-task-state').textContent, within(panel).queryByRole('button', { name: 'Merge again' })]).toEqual(['Not merged', null]);
    expect(within(panel).getByText('Finished, but not in your project yet. It clashes with other changes in app.js.')).toBeInTheDocument();
  });

  it('shows a run that stopped on repeated errors with Resume, and an action refusal', () => {
    const team = view({}, [{ state: 'waiting' }, { state: 'waiting' }, { state: 'waiting' }], { status: 'failed', actionError: "Couldn't retry the task: Retry task 1 first." },
      { notice: 'The team stopped after 5 failed attempts at the same step: disk full' });
    show(team);
    expect(screen.getByText('The team stopped after 5 failed attempts at the same step: disk full')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't retry the task: Retry task 1 first.");
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(team.control.resumeRun).toHaveBeenCalled();
  });

  it('shows why Start was refused, with Try again', () => {
    const team = { members: team_().members, workers: {}, snapshots: {}, states: {}, failures: {}, control: control([], { startError: 'The lead is busy.', tasks: [] }),
      onApproveWorker: vi.fn(), onOpenWorker: vi.fn(), onRetryWorker: vi.fn() };
    show(team);
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t start: The lead is busy.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(team.control.retryStart).toHaveBeenCalled();
  });

  it('names each task\'s model from the server run, not from the chat history', () => {
    const server = [team.members[1], team.members[0], team.members[1]];
    show(view({ 0: 'working', 1: 'working' }, [{ state: 'working' }, { state: 'working' }, { state: 'waiting' }], { members: server }));
    expect([...document.querySelectorAll('.orc-tree-task .orc-agent')].map(node => node.textContent)).toEqual(['Claude · Sonnet', 'Codex · gpt-6-astra', 'Claude · Sonnet']);
  });
  it('uses the server run only for the newest plan of a thread', () => {
    const twice = [...started, { role: 'user', content: teamResultsText([]), messageId: 'u2' },
      { role: 'assistant', content: card({ type: 'done', summary: 'Done.' }), messageId: 'd1' }, { role: 'user', content: 'Now the other half', messageId: 'u3' },
      { role: 'assistant', content: plan.replace('Add filters', 'Add sorting'), messageId: 'p2' }, { role: 'user', content: TEAM_START_TEXT, messageId: 'u4' }];
    const server = [team.members[1], team.members[1], team.members[1]];
    renderView({ messages: twice }, { team: view({ 0: 'working' }, [{ state: 'working' }, { state: 'waiting' }, { state: 'waiting' }], { members: server }) });
    expect([...document.querySelectorAll('.orc-tree-task .orc-agent')].map(node => node.textContent)).toEqual([
      'Codex · gpt-6-astra', 'Claude · Sonnet', 'Claude · Sonnet', 'Claude · Sonnet', 'Claude · Sonnet', 'Claude · Sonnet']);
    expect(screen.getAllByRole('button', { name: 'Stop all' })).toHaveLength(1);
  });
  function team_() { return team; }
});
