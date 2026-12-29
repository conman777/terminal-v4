import { describe, expect, it } from 'vitest';
import { PLAN_ACCEPTED_TEXT, buildOrchestraGraph, parsePlanEdits, summarizeWork, taskTitle, withPlanEdits, workerSnapshot } from './orchestraGraph';
import { withOrchestraInstructions } from './orchestraMode';
import { TEAM_START_TEXT, teamResultsText } from './orchestraTeam';

const user = (content, extra = {}) => ({ role: 'user', content, messageId: `u-${content.length}`, ...extra });
const assistant = (content, extra = {}) => ({ role: 'assistant', content, messageId: `a-${content.length}`, ...extra });
const tool = (toolName, toolInput, result, extra = {}) => ({ role: 'tool', toolName, toolInput, toolCallId: `${toolName}-${JSON.stringify(toolInput).length}`, result, ...extra });

describe('buildOrchestraGraph conversation spine', () => {
  it('turns user and assistant messages into steps and hides the instructions', () => {
    const { steps } = buildOrchestraGraph({
      messages: [user(withOrchestraInstructions('Improve the composer')), assistant('What should change?')],
    });
    expect(steps.map(({ kind, text, orchestra }) => ({ kind, text, orchestra }))).toEqual([
      { kind: 'user', text: 'Improve the composer', orchestra: true },
      { kind: 'assistant', text: 'What should change?', orchestra: undefined },
    ]);
  });

  it('carries a step reference on replies', () => {
    const { steps } = buildOrchestraGraph({ messages: [user(withOrchestraInstructions('One row', { step: 'Task 1 · Tray' }))] });
    expect(steps[0]).toMatchObject({ kind: 'user', text: 'One row', stepRef: 'Task 1 · Tray' });
  });

  it('groups consecutive ordinary tools into one work step', () => {
    const { steps } = buildOrchestraGraph({
      messages: [
        assistant('Looking'),
        tool('read_file', { path: 'a.js' }, 'x'),
        tool('read_file', { path: 'b.js' }, 'y'),
        tool('replace_text', { path: 'a.js' }, 'ok'),
        assistant('Done'),
      ],
    });
    expect(steps.map(step => step.kind)).toEqual(['assistant', 'work', 'assistant']);
    expect(steps[1].summary).toBe('Read 2 files · edited 1 file');
  });

  it('marks work still running from current tool calls', () => {
    const { steps } = buildOrchestraGraph({
      messages: [assistant('Checking')],
      toolCalls: [{ toolName: 'run_command', toolInput: { command: 'npm test' }, toolCallId: 'c1', status: 'running' }],
    });
    expect(steps[1]).toMatchObject({ kind: 'work', running: true, summary: 'Ran 1 command' });
  });
});

describe('buildOrchestraGraph delegation branches', () => {
  const prompts = ['Find where the composer tray should go. Report file paths.', 'Measure textarea growth limits'];

  it('maps finished parallel delegation results onto task branches', () => {
    const result = JSON.stringify({ results: [
      { status: 'completed', result: 'Tray goes in DesktopStatusBar.jsx', truncated: false },
      { status: 'failed', error: 'Timed out' },
    ] });
    const { steps } = buildOrchestraGraph({ messages: [tool('delegate_tasks', { prompts }, result)] });
    expect(steps).toEqual([{
      kind: 'branch', key: steps[0].key, source: 'parallel', needsApproval: false, approval: null,
      tasks: [
        { key: `${steps[0].key}:0`, index: 0, prompt: prompts[0], title: 'Find where the composer tray should go', status: 'done', result: 'Tray goes in DesktopStatusBar.jsx', error: null, taskId: null },
        { key: `${steps[0].key}:1`, index: 1, prompt: prompts[1], title: 'Measure textarea growth limits', status: 'failed', result: null, error: 'Timed out', taskId: null },
      ],
    }]);
  });

  it('accepts tool results wrapped in a toolResult object', () => {
    const { steps } = buildOrchestraGraph({ messages: [tool('delegate_task', { prompt: 'Read the composer' }, { toolResult: JSON.stringify({ status: 'completed', result: 'Read it' }) })] });
    expect(steps[0].tasks[0]).toMatchObject({ status: 'done', result: 'Read it' });
  });

  it('shows a running delegation that waits for approval', () => {
    const approval = { approvalId: 'ap1', toolName: 'delegate_tasks', toolInput: { prompts }, description: 'Run 2 read-only investigations' };
    const { steps } = buildOrchestraGraph({
      toolCalls: [{ toolName: 'delegate_tasks', toolInput: { prompts }, toolCallId: 'd1', status: 'running' }],
      pendingApproval: approval,
    });
    expect([steps.length, steps[0].needsApproval, steps[0].approval, steps[0].tasks.map(task => task.status)]).toEqual([1, true, approval, ['ask', 'ask']]);
  });

  it('shows a pending delegation approval before the tool call arrives', () => {
    const approval = { approvalId: 'ap2', toolName: 'delegate_task', toolInput: { prompt: 'Audit the composer' } };
    const { steps } = buildOrchestraGraph({ pendingApproval: approval });
    expect(steps[0]).toMatchObject({ kind: 'branch', source: 'single', needsApproval: true, tasks: [{ title: 'Audit the composer', status: 'ask' }] });
  });

  it('marks running delegations without approval as running', () => {
    const { steps } = buildOrchestraGraph({ toolCalls: [{ toolName: 'delegate_tasks', toolInput: { prompts }, toolCallId: 'd2', status: 'running' }] });
    expect(steps[0].tasks.map(task => task.status)).toEqual(['running', 'running']);
  });

  it('marks a failed delegation tool as failed tasks', () => {
    const { steps } = buildOrchestraGraph({ messages: [tool('delegate_task', { prompt: 'Audit' }, 'Approval denied', { isError: true })] });
    expect(steps[0].tasks[0]).toMatchObject({ status: 'failed', error: 'Approval denied' });
  });

  it('follows background delegations through workspace tasks and hides the delivery message', () => {
    const started = JSON.stringify({ status: 'running', taskId: 'task-1', childSessionId: 'child-1', delivery: 'Results return when finished' });
    const messages = [tool('delegate_task_background', { prompt: 'Scan for unused CSS' }, started)];
    const running = buildOrchestraGraph({ messages, tasks: [{ id: 'task-1', status: 'running' }] });
    const finished = buildOrchestraGraph({
      messages: [...messages, user('Delegated task task-1 (Scan for unused CSS):\nFound 3 unused rules')],
      tasks: [{ id: 'task-1', status: 'completed' }],
    });
    expect([
      running.steps[0].tasks[0].status,
      finished.steps.length,
      finished.steps[0].tasks[0],
    ]).toEqual(['running', 1, expect.objectContaining({ status: 'done', result: 'Found 3 unused rules', taskId: 'task-1' })]);
  });

  it('uses the workspace task result when no delivery message arrived yet', () => {
    const started = JSON.stringify({ status: 'running', taskId: 'task-2', delivery: 'later' });
    const { steps } = buildOrchestraGraph({
      messages: [tool('delegate_task_background', { prompt: 'Check bundle size' }, started)],
      tasks: [{ id: 'task-2', status: 'failed', error: 'Process exited 1' }],
    });
    expect(steps[0].tasks[0]).toMatchObject({ status: 'failed', error: 'Process exited 1' });
  });
});

describe('buildOrchestraGraph approvals', () => {
  it('shows other pending approvals as their own step', () => {
    const approval = { approvalId: 'ap3', toolName: 'run_command', toolInput: { command: 'npm test' }, description: 'Run npm test' };
    const { steps } = buildOrchestraGraph({ messages: [assistant('I will run the tests')], pendingApproval: approval });
    expect(steps[1]).toEqual({ kind: 'approval', key: 'approval:ap3', approval });
  });
});

describe('buildOrchestraGraph Claude Code sub-agents', () => {
  it('draws parallel Task calls from one turn as one fork', () => {
    const { steps } = buildOrchestraGraph({
      messages: [
        assistant('Splitting this up'),
        tool('Task', { description: 'Audit the composer', prompt: 'Look at DesktopComposer.jsx' }, 'Composer is fine', { toolCallId: 't1' }),
        tool('Agent', { description: 'Check the tray', prompt: 'Look at the tray' }, 'Tray needs work', { toolCallId: 't2' }),
      ],
    });
    expect(steps[1]).toMatchObject({ kind: 'branch', source: 'subagent', needsApproval: false });
    expect(steps[1].tasks.map(({ key, index, title, status, result }) => ({ key, index, title, status, result }))).toEqual([
      { key: 'branch:t1:0', index: 0, title: 'Audit the composer', status: 'done', result: 'Composer is fine' },
      { key: 'branch:t2:0', index: 1, title: 'Check the tray', status: 'done', result: 'Tray needs work' },
    ]);
  });

  it('keeps sub-agents separated by a reply as separate forks', () => {
    const { steps } = buildOrchestraGraph({
      messages: [
        tool('Task', { description: 'First', prompt: 'a' }, 'x', { toolCallId: 't1' }),
        assistant('Next round'),
        tool('Task', { description: 'Second', prompt: 'b' }, 'y', { toolCallId: 't2' }),
      ],
    });
    expect(steps.map(step => step.kind)).toEqual(['branch', 'assistant', 'branch']);
  });

  it('adds running sub-agents to the fork of finished ones', () => {
    const { steps } = buildOrchestraGraph({
      messages: [tool('Task', { description: 'Done one', prompt: 'a' }, 'x', { toolCallId: 't1' })],
      toolCalls: [{ toolCallId: 't2', toolName: 'Task', toolInput: { description: 'Running one', prompt: 'b' }, status: 'running' }],
    });
    expect(steps).toHaveLength(1);
    expect(steps[0].tasks.map(task => task.status)).toEqual(['done', 'running']);
  });
});

describe('orchestraFlow', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const questions = card({ type: 'questions', questions: [{ question: 'Which part?', options: ['Home'] }] });
  const plan = card({ type: 'plan', tasks: [{ title: 'Check home' }] });

  it('has no card waiting before the first card', () => {
    expect(buildOrchestraGraph({ messages: [user('Fix the UI'), assistant('Looking')] }).flow).toEqual({ cardKey: null });
  });

  it('waits on an unanswered card and stops once the user answers', () => {
    const asked = [user('Fix the UI'), assistant(questions, { messageId: 'a1' })];
    expect([
      buildOrchestraGraph({ messages: asked }).flow,
      buildOrchestraGraph({ messages: [...asked, user('Which part? → Home')] }).flow,
      buildOrchestraGraph({ messages: [user('Fix it'), assistant(plan, { messageId: 'a2' })] }).flow,
    ]).toEqual([{ cardKey: 'a1' }, { cardKey: null }, { cardKey: 'a2' }]);
  });
});

describe('focusBuild', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const plan = card({ type: 'plan', tasks: [{ title: 'Review screens', parallel: true }, { title: 'Inspect code' }, { title: 'Fix issues' }] });
  const progress = (task, status, note) => card({ type: 'progress', task, status, note });
  const accepted = [user('Fix the UI', { messageId: 'u0' }), assistant(plan, { messageId: 'p1' }), user('Looks good. Start the plan.', { messageId: 'u1' })];

  it('folds the work after an accepted plan into one build step with task progress', () => {
    const { steps } = buildOrchestraGraph({ messages: [...accepted,
      assistant(`Starting.\n${progress(1, 'done', 'Checked the code instead')}`, { messageId: 'a1' }),
      tool('run_command', { command: 'ls' }, 'x', { toolCallId: 'c1' }),
      assistant(progress(2, 'working', 'Reading the composer'), { messageId: 'a2' }),
      tool('read_file', { path: 'a.js' }, 'x', { toolCallId: 'c2' }),
      tool('read_file', { path: 'b.js' }, 'x', { toolCallId: 'c3' }),
    ] });
    expect(steps.map(step => step.kind)).toEqual(['user', 'build']);
    const build = steps[1];
    expect({
      tasks: build.tasks.map(({ title, status, note }) => ({ title, status, note })),
      current: build.current, done: build.done, tracked: build.tracked, work: build.work, notes: build.notes, toolSteps: build.toolSteps,
    }).toEqual({
      tasks: [
        { title: 'Review screens', status: 'done', note: 'Checked the code instead' },
        { title: 'Inspect code', status: 'working', note: 'Reading the composer' },
        { title: 'Fix issues', status: 'waiting', note: '' },
      ],
      current: 1, done: 1, tracked: true, work: 'Read 2 files', notes: 1, toolSteps: 3,
    });
  });

  it('keeps a team run quiet: no bubble for Start, a short marker for the results', () => {
    const { steps } = buildOrchestraGraph({ messages: [
      user('Fix the UI', { messageId: 'u0' }), assistant(plan, { messageId: 'p1' }), user(TEAM_START_TEXT, { messageId: 'u1' }),
      assistant('Handing these out.', { messageId: 'a1' }),
      user(teamResultsText([{ title: 'Review screens', member: { label: 'Codex' }, reply: 'Done.' }]), { messageId: 'u2' }),
    ] });
    expect(steps[1].events).toEqual([{ kind: 'results', key: 'u2' }]);
  });

  it('keeps what needs the user, their replies and approvals visible', () => {
    const approval = { approvalId: 'ap9', toolName: 'run_command', toolInput: { command: 'npm run dev' }, description: 'Start the dev server' };
    const { steps } = buildOrchestraGraph({ messages: [...accepted,
      assistant(card({ type: 'needs', note: 'Turn on the agent browser' }), { messageId: 'a1' }),
    ], pendingApproval: approval });
    expect({ needs: steps[1].needs, approvals: steps[1].approvals }).toEqual({
      needs: { key: 'a1', note: 'Turn on the agent browser' },
      approvals: [{ kind: 'approval', key: 'approval:ap9', approval }],
    });
    const replied = buildOrchestraGraph({ messages: [...accepted,
      assistant(card({ type: 'needs', note: 'Turn on the agent browser' }), { messageId: 'a1' }), user('Done, it is on', { messageId: 'u2' }),
    ] }).steps[1];
    expect({ needs: replied.needs, events: replied.events }).toEqual({ needs: null, events: [{ kind: 'reply', key: 'u2', text: 'Done, it is on' }] });
  });

  it('falls back to the latest note when the agent posts no progress', () => {
    const build = buildOrchestraGraph({ messages: [...accepted, assistant('I found three issues\nand more', { messageId: 'a1' }),
      tool('run_command', { command: 'ls' }, 'x', { toolCallId: 'c1' })] }).steps[1];
    expect({ tracked: build.tracked, latest: build.latest, work: build.work }).toEqual({ tracked: false, latest: 'I found three issues', work: 'Ran 1 command' });
  });

  it('ends the build at the done card and marks the plan finished', () => {
    const { steps } = buildOrchestraGraph({ messages: [...accepted, assistant(progress(1, 'done', 'ok'), { messageId: 'a1' }),
      assistant(card({ type: 'done', summary: 'Fixed it.', next: [] }), { messageId: 'd1' })] });
    expect(steps.map(step => [step.kind, step.finished ?? null])).toEqual([['user', null], ['build', true], ['assistant', null]]);
  });

  it('closes earlier tasks the agent left open once a later task starts, but not ones running in parallel', () => {
    const parallelPlan = card({ type: 'plan', tasks: [{ title: 'Read code', parallel: true }, { title: 'Check tests', parallel: true }, { title: 'Fix it' }, { title: 'Verify' }] });
    const start = [user('Fix the UI', { messageId: 'u0' }), assistant(parallelPlan, { messageId: 'p1' }), user('Looks good. Start the plan.', { messageId: 'u1' })];
    const statuses = messages => buildOrchestraGraph({ messages: [...start, ...messages] }).steps[1].tasks.map(task => task.status);
    const both = [assistant(progress(1, 'working', 'a'), { messageId: 'a1' }), assistant(progress(2, 'working', 'b'), { messageId: 'a2' })];
    expect([
      statuses(both),
      statuses([...both, assistant(progress(4, 'blocked', 'No browser'), { messageId: 'a3' })]),
    ]).toEqual([
      ['working', 'working', 'waiting', 'waiting'],
      ['done', 'done', 'done', 'blocked'],
    ]);
  });

  it('closes tasks still open when the done card arrives', () => {
    const build = buildOrchestraGraph({ messages: [...accepted, assistant(progress(1, 'working', 'a'), { messageId: 'a1' }),
      assistant(card({ type: 'done', summary: 'Fixed it.', next: [] }), { messageId: 'd1' })] }).steps[1];
    expect(build.tasks.map(task => task.status)).toEqual(['done', 'waiting', 'waiting']);
  });

  it('gives each task the activity that happened while it was the current one', () => {
    const build = buildOrchestraGraph({ messages: [...accepted, assistant(progress(1, 'working', 'Looking'), { messageId: 'a1' }),
      tool('run_command', { command: 'ls' }, 'x', { toolCallId: 'c1' }), assistant(`Found it.\n${progress(2, 'working', 'Reading')}`, { messageId: 'a2' })] }).steps[1];
    expect(build.tasks.map(task => task.activity.map(item => item.text))).toEqual([['Ran 1 command'], ['Found it.'], []]);
  });

  it('keeps the plan proposed when the user asks to change it', () => {
    const { steps } = buildOrchestraGraph({ messages: [...accepted.slice(0, 2), user('Change the plan: skip step 2', { messageId: 'u1' })] });
    expect(steps.map(step => step.kind)).toEqual(['user', 'assistant', 'user']);
  });

  it.each(['Why this approach?', 'Please change step 2', 'Looks good'])('does not start a plan for an ordinary reply: %s', text => {
    const { steps } = buildOrchestraGraph({ messages: [...accepted.slice(0, 2), user(text)] });
    expect(steps.map(step => step.kind)).toEqual(['user', 'assistant', 'user']);
  });

  it('keeps Start available after a question and starts only on explicit acceptance', () => {
    const discussion = [...accepted.slice(0, 2), user('Why this order?', { messageId: 'question' }), assistant('The files depend on it.', { messageId: 'answer' })];
    expect(buildOrchestraGraph({ messages: discussion }).flow).toEqual({ cardKey: 'p1' });
    expect(buildOrchestraGraph({ messages: [...discussion, accepted[2]] }).steps.map(step => step.kind)).toEqual(['user', 'user', 'build']);
  });

  it('leaves an unaccepted plan as an ordinary step', () => {
    expect(buildOrchestraGraph({ messages: accepted.slice(0, 2) }).steps.map(step => step.kind)).toEqual(['user', 'assistant']);
  });
});

describe('summarizeWork', () => {
  it.each([
    [['read_file'], 'Read 1 file'],
    [['write_file', 'apply_patch', 'replace_text'], 'Edited 3 files'],
    [['search_text', 'list_files'], 'Searched 2 times'],
    [['run_command', 'run_command'], 'Ran 2 commands'],
    [['browser_open'], 'Used the browser 1 time'],
    [['Read', 'Edit', 'Bash', 'Grep'], 'Read 1 file · edited 1 file · searched 1 time · ran 1 command'],
    [['run_command', 'edit_files', 'web_search'], 'Edited 1 file · ran 1 command · searched the web 1 time'],
    [['read_file', 'mystery_tool'], 'Read 1 file · 1 other step'],
    [[], 'Worked'],
  ])('summarizes %j as %s', (names, expected) => {
    expect(summarizeWork(names)).toBe(expected);
  });
});

describe('taskTitle', () => {
  it.each([
    ['Find the tray. Then report.', 'Find the tray'],
    ['  **Audit** the `composer`  ', 'Audit the composer'],
    ['First line\nSecond line', 'First line'],
    ['x'.repeat(100), `${'x'.repeat(71)}…`],
    ['', 'Task'],
  ])('derives a short title from %j', (prompt, expected) => {
    expect(taskTitle(prompt)).toBe(expected);
  });
});

describe('workerSnapshot', () => {
  const prompt = user('You are one agent in a team. Your task: 1. Add filters');

  it('waits for the thread to load, then works until the worker replies', () => {
    expect(workerSnapshot({ messages: [] })).toEqual({ state: 'working', activity: 'Starting…', reply: '' });
    expect(workerSnapshot({ messages: [prompt], isStreaming: true })).toEqual({ state: 'working', activity: 'Working…', reply: '' });
  });

  it('shows the running tool as the current activity', () => {
    expect([
      workerSnapshot({ messages: [prompt], toolCalls: [{ toolName: 'Edit', toolInput: { file_path: '/repo/app.js' }, status: 'running' }] }).activity,
      workerSnapshot({ messages: [prompt], toolCalls: [{ toolName: 'Bash', toolInput: { command: 'npm test', description: 'Run the tests' }, status: 'running' }] }).activity,
      workerSnapshot({ messages: [prompt], toolCalls: [{ toolName: 'Grep', toolInput: { pattern: 'x' }, status: 'running' }] }).activity,
    ]).toEqual(['Editing app.js', 'Run the tests', 'Searched 1 time']);
  });

  it('lists the steps a worker finished this turn, oldest first, and leaves the list out when there are none', () => {
    const tool = (toolName, toolInput) => ({ role: 'tool', toolName, toolInput, toolCallId: `${toolName}${JSON.stringify(toolInput)}` });
    const steps = [tool('Read', { file_path: '/repo/app.js' }), tool('Edit', { file_path: '/repo/app.js' }), tool('Bash', { command: 'npm test', description: 'Run the tests' })];
    expect([
      workerSnapshot({ messages: [prompt, ...steps], isStreaming: true }),
      workerSnapshot({ messages: [prompt], isStreaming: true }).log,
      workerSnapshot({ messages: [user('Earlier turn'), ...steps, user('Next'), tool('Grep', { pattern: 'x' })], isStreaming: true }).log,
    ]).toEqual([
      { state: 'working', activity: 'Working…', reply: '', steps: 3, log: ['Read app.js', 'Edited app.js', 'Run the tests'] },
      undefined,
      ['Searched 1 time'],
    ]);
  });

  it('keeps only the newest forty steps in the list while still counting every step', () => {
    const many = Array.from({ length: 45 }, (_, index) => ({ role: 'tool', toolName: 'Bash', toolInput: { command: `step ${index}` }, toolCallId: `t${index}` }));
    const snapshot = workerSnapshot({ messages: [prompt, ...many], isStreaming: true });
    expect([snapshot.steps, snapshot.log.length, snapshot.log[0], snapshot.log.at(-1)]).toEqual([45, 40, 'Ran step 5', 'Ran step 44']);
  });

  it('needs the user while an approval waits, with the command to approve', () => {
    const approval = { toolName: 'Bash', toolInput: { command: 'python3 -m http.server 8123' }, description: 'Claude wants to use Bash.' };
    expect(workerSnapshot({ messages: [prompt], pendingApproval: approval, isStreaming: true })).toEqual({ state: 'needs', activity: 'Wants to run python3 -m http.server 8123', reply: '' });
  });

  it.each(['failed', 'interrupted', 'cancelled', 'idle', 'completed', 'stopped'])('settles a %s turn without a reply as failed', status => {
    expect(workerSnapshot({ messages: [prompt], status })).toEqual({ state: 'failed', activity: 'Worker ended without a reply.', reply: '' });
  });

  it.each(['failed', 'interrupted', 'cancelled'])('does not report partial text from a %s turn', status => {
    expect(workerSnapshot({ messages: [prompt, assistant('Partial work')], status })).toEqual({ state: 'failed', activity: 'Worker ended without a reply.', reply: '' });
  });

  it('is done once the worker answered its latest message', () => {
    const reply = assistant('Added the **filter** buttons.\n\nChecked them by hand.');
    expect(workerSnapshot({ messages: [prompt, reply] })).toEqual({ state: 'done', activity: 'Added the filter buttons.', reply: reply.content });
    expect(workerSnapshot({ messages: [prompt, reply, user('Also add a count')] }).state).toBe('working');
  });
});

describe('plan edits', () => {
  const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
  const proposed = [{ title: 'Add filters', parallel: true, agent: 'builder-1', brief: 'Filter in app.js' }, { title: 'Write the README', agent: 'builder-2' }];
  const planMessages = [user('Add filters'), assistant(card({ type: 'plan', tasks: proposed }), { messageId: 'p1' })];
  const edited = [
    { title: 'Add filter buttons', brief: 'Buttons in index.html', parallel: true, agent: 'builder-2' },
    { title: 'Write the README', parallel: true, agent: 'builder-1' },
    { title: 'Check it all', parallel: false, agent: 'reviewer' },
  ];

  it('round-trips the edited tasks and leaves the visible start text alone', () => {
    expect(parsePlanEdits(withPlanEdits(PLAN_ACCEPTED_TEXT, edited))).toEqual({ text: PLAN_ACCEPTED_TEXT, tasks: edited });
  });

  it('carries the look-only switch in the same block, after the tasks, only when it is on', () => {
    const tasks = [{ title: 'Look', parallel: false, agent: 'builder-1', brief: 'Read it.' }];
    const on = withPlanEdits(TEAM_START_TEXT, tasks, { lookOnly: true });
    expect([
      on,
      withPlanEdits(TEAM_START_TEXT, tasks, { lookOnly: false }) === withPlanEdits(TEAM_START_TEXT, tasks),
      withPlanEdits(TEAM_START_TEXT, tasks).includes('lookOnly'),
      parsePlanEdits(on),
      parsePlanEdits(withPlanEdits(TEAM_START_TEXT, tasks)).lookOnly,
      parsePlanEdits(on.replace('"lookOnly":true', '"lookOnly":"true"')).lookOnly,
    ]).toEqual([
      `${TEAM_START_TEXT}\n\n<orchestra-plan-edits>\nThe user edited the plan. Use exactly these tasks:\n{"tasks":[{"title":"Look","parallel":false,"agent":"builder-1","brief":"Read it."}],"lookOnly":true}\n</orchestra-plan-edits>`,
      true, false, { text: TEAM_START_TEXT, tasks, lookOnly: true }, undefined, undefined,
    ]);
  });

  it('adds nothing when there are no usable tasks and drops blank, oversized or malformed entries', () => {
    expect([
      withPlanEdits(PLAN_ACCEPTED_TEXT, []),
      withPlanEdits(PLAN_ACCEPTED_TEXT, [{ title: '  ' }, null]),
      parsePlanEdits(withPlanEdits(PLAN_ACCEPTED_TEXT, [{ title: 'Keep', parallel: 'yes', agent: 'x'.repeat(60) }, { title: '' }])).tasks,
      parsePlanEdits(withPlanEdits(PLAN_ACCEPTED_TEXT, Array.from({ length: 20 }, (_, index) => ({ title: `Task ${index}` })))).tasks.length,
    ]).toEqual([PLAN_ACCEPTED_TEXT, PLAN_ACCEPTED_TEXT, [{ title: 'Keep', parallel: false, agent: 'x'.repeat(40) }], 12]);
  });

  it('keeps a typed closing tag from ending the payload early', () => {
    const tricky = [{ title: 'Escape', brief: 'Say </orchestra-plan-edits> literally' }];
    expect(parsePlanEdits(withPlanEdits(PLAN_ACCEPTED_TEXT, tricky))).toEqual({ text: PLAN_ACCEPTED_TEXT, tasks: [{ title: 'Escape', parallel: false, brief: 'Say </orchestra-plan-edits> literally' }] });
  });

  it('treats text without a payload, or with a broken one, as unedited', () => {
    const broken = `${PLAN_ACCEPTED_TEXT}\n\n<orchestra-plan-edits>\n{not json}\n</orchestra-plan-edits>`;
    expect([parsePlanEdits(PLAN_ACCEPTED_TEXT), parsePlanEdits(broken), parsePlanEdits(undefined)]).toEqual([
      { text: PLAN_ACCEPTED_TEXT, tasks: null }, { text: PLAN_ACCEPTED_TEXT, tasks: null }, { text: undefined, tasks: null },
    ]);
  });

  it('builds the running plan from the edited tasks and hides the payload from the canvas', () => {
    const start = user(withOrchestraInstructions(withPlanEdits(PLAN_ACCEPTED_TEXT, edited)), { messageId: 'u1' });
    const { steps, flow } = buildOrchestraGraph({ messages: [...planMessages, start] });
    const build = steps.find(step => step.kind === 'build');
    expect({
      kinds: steps.map(step => step.kind),
      tasks: build.tasks.map(task => [task.key, task.title, task.brief, task.parallel, task.agent]),
      events: build.events,
      flow,
    }).toEqual({
      kinds: ['user', 'build'],
      tasks: [['p1:task:0', 'Add filter buttons', 'Buttons in index.html', true, 'builder-2'], ['p1:task:1', 'Write the README', undefined, true, 'builder-1'], ['p1:task:2', 'Check it all', undefined, false, 'reviewer']],
      events: [],
      flow: { cardKey: null },
    });
  });

  it('keeps the proposed tasks when the start message carries no edits', () => {
    const { steps } = buildOrchestraGraph({ messages: [...planMessages, user(PLAN_ACCEPTED_TEXT, { messageId: 'u1' })] });
    expect(steps.find(step => step.kind === 'build').tasks.map(task => [task.title, task.agent])).toEqual([['Add filters', 'builder-1'], ['Write the README', 'builder-2']]);
  });

  it('lets progress cards update the edited tasks by number', () => {
    const start = user(withPlanEdits(PLAN_ACCEPTED_TEXT, edited), { messageId: 'u1' });
    const progress = assistant(card({ type: 'progress', task: 3, status: 'working', note: 'Checking' }), { messageId: 'a2' });
    const build = buildOrchestraGraph({ messages: [...planMessages, start, progress] }).steps.find(step => step.kind === 'build');
    expect(build.tasks.map(task => [task.title, task.status])).toEqual([['Add filter buttons', 'done'], ['Write the README', 'done'], ['Check it all', 'working']]);
  });
});

describe('workerSnapshot while the server still has the task running', () => {
  const prompt = user('You are one agent in a team. Your task: 1. Add filters');

  it.each(['idle', 'completed', 'stopped'])('does not guess a failure from the session status %s', status => {
    expect(workerSnapshot({ messages: [prompt], status, taskRunning: true })).toEqual({ state: 'working', activity: 'Working…', reply: '' });
  });

  it.each(['failed', 'interrupted', 'cleanup_required'])('still shows the explicit failure %s', status => {
    expect(workerSnapshot({ messages: [prompt], status, taskRunning: true }).state).toBe('failed');
  });

  it('still shows a failure the worker itself reported', () => {
    expect(workerSnapshot({ messages: [prompt, { role: 'error', content: 'Out of credit' }], status: 'idle', taskRunning: true }).state).toBe('failed');
  });
});

describe('workerSnapshot steps', () => {
  const prompt = user('You are one agent in a team. Your task: 1. Add filters');

  it('counts the tool steps a worker finished this turn, and leaves the count out when there are none', () => {
    expect([
      workerSnapshot({ messages: [prompt], isStreaming: true }),
      workerSnapshot({ messages: [prompt, tool('Read', { file_path: 'a.js' }, 'x'), tool('Edit', { file_path: 'a.js' }, 'ok')], isStreaming: true }).steps,
    ]).toEqual([{ state: 'working', activity: 'Working…', reply: '' }, 2]);
  });

  it('keeps counting after a background helper delivers its result', () => {
    const delivery = user('Delegated task a1 (Scan the tests):\nFound 3.');
    expect(workerSnapshot({ messages: [prompt, tool('Read', { file_path: 'a.js' }, 'x'), delivery, tool('Edit', { file_path: 'a.js' }, 'ok')], isStreaming: true }).steps).toBe(2);
  });

  it('counts only the current turn', () => {
    const earlier = [prompt, tool('Read', { file_path: 'a.js' }, 'x'), assistant('Done earlier.')];
    expect(workerSnapshot({ messages: [...earlier, user('Also add a count'), tool('Grep', { pattern: 'x' }, 'y')], isStreaming: true }).steps).toBe(1);
  });
});

describe('workerSnapshot helpers', () => {
  const prompt = user('You are one agent in a team. Your task: 1. Add filters');
  const running = (toolName, toolInput, toolCallId) => ({ toolName, toolInput, toolCallId, status: 'running' });

  it('leaves helpers out when the worker delegated nothing', () => {
    expect(workerSnapshot({ messages: [prompt, tool('Read', { file_path: 'a.js' }, 'x')] })).not.toHaveProperty('helpers');
  });

  it('shows a running sub-agent call as a working helper', () => {
    expect(workerSnapshot({ messages: [prompt], isStreaming: true, toolCalls: [running('Task', { description: 'Scan the tests', prompt: 'List the failing tests' }, 't1')] })).toEqual({
      state: 'working', activity: 'Scan the tests', reply: '',
      helpers: [{ key: 'helper:t1:0', title: 'Scan the tests', status: 'working', note: 'Working…', result: '', error: '' }],
    });
  });

  it('keeps the same helper key when a running call finishes and reports its result', () => {
    const finished = tool('Task', { description: 'Scan the tests', prompt: 'List the failing tests' }, 'Found 3 failing tests.\nAll in app.test.js.', { toolCallId: 't1' });
    expect(workerSnapshot({ messages: [prompt, finished], isStreaming: true }).helpers).toEqual([
      { key: 'helper:t1:0', title: 'Scan the tests', status: 'done', note: 'Found 3 failing tests.', result: 'Found 3 failing tests.\nAll in app.test.js.', error: '' },
    ]);
    expect(workerSnapshot({ messages: [prompt, finished], isStreaming: true, toolCalls: [running('Task', { description: 'Scan the tests', prompt: 'x' }, 't1')] }).helpers).toHaveLength(1);
  });

  it('splits a parallel delegation into one helper each, marking the failed one', () => {
    const results = JSON.stringify({ results: [{ status: 'completed', result: 'Docs are fine.' }, { status: 'failed', error: 'No tests found' }] });
    const message = tool('delegate_tasks', { prompts: ['Check the docs.', 'Check the tests.'] }, results, { toolCallId: 'd1' });
    expect(workerSnapshot({ messages: [prompt, message], isStreaming: true }).helpers.map(helper => [helper.key, helper.title, helper.status, helper.note, helper.error]))
      .toEqual([['helper:d1:0', 'Check the docs', 'done', 'Docs are fine.', ''], ['helper:d1:1', 'Check the tests', 'failed', 'No tests found', 'No tests found']]);
  });

  it('marks a delegated call that errored as failed', () => {
    const message = tool('Agent', { description: 'Run lint', prompt: 'Run lint' }, 'Tool crashed', { toolCallId: 'e1', isError: true });
    expect(workerSnapshot({ messages: [prompt, message], isStreaming: true }).helpers[0]).toMatchObject({ title: 'Run lint', status: 'failed', error: 'Tool crashed', note: 'Tool crashed' });
  });

  it('only counts helpers from the worker\'s latest turn', () => {
    const old = tool('Task', { description: 'Old helper', prompt: 'Old' }, 'Done', { toolCallId: 'old' });
    expect(workerSnapshot({ messages: [prompt, old, user('Also add a count')], isStreaming: true })).not.toHaveProperty('helpers');
  });

  it('does not show a delegation that is still waiting for approval as a helper', () => {
    const approval = { toolName: 'Task', toolInput: { description: 'Scan', prompt: 'Scan' }, description: 'Claude wants to use Task.' };
    expect(workerSnapshot({ messages: [prompt], isStreaming: true, pendingApproval: approval, toolCalls: [running('Task', approval.toolInput, 't9')] }))
      .toEqual({ state: 'needs', activity: 'Claude wants to use Task.', reply: '' });
  });

  it('finishes a background helper when its delivery arrives, under the same key', () => {
    const started = tool('delegate_task_background', { prompt: 'Index the docs. Slowly.' }, JSON.stringify({ status: 'running', taskId: 'bg1' }), { toolCallId: 'bgcall' });
    const delivery = user('Delegated task bg1 (Index the docs):\nIndexed 12 files.', { messageId: 'delivery' });
    const pending = workerSnapshot({ messages: [prompt, started], isStreaming: true }).helpers;
    const delivered = workerSnapshot({ messages: [prompt, started, delivery], isStreaming: true }).helpers;
    expect([pending, delivered]).toEqual([
      [{ key: 'helper:bgcall:0', title: 'Index the docs', status: 'working', note: 'Working…', result: '', error: '' }],
      [{ key: 'helper:bgcall:0', title: 'Index the docs', status: 'done', note: 'Indexed 12 files.', result: 'Indexed 12 files.', error: '' }],
    ]);
  });

  it('still starts a new helper window at the next real prompt after a delivery', () => {
    const started = tool('delegate_task_background', { prompt: 'Index the docs.' }, JSON.stringify({ status: 'running', taskId: 'bg1' }), { toolCallId: 'bgcall' });
    const delivery = user('Delegated task bg1 (Index the docs):\nIndexed 12 files.', { messageId: 'delivery' });
    expect(workerSnapshot({ messages: [prompt, started, delivery, user('Now fix the lint errors')], isStreaming: true })).not.toHaveProperty('helpers');
  });

  it('hides only the call that waits for approval when two calls of the tool are running', () => {
    const approval = { toolName: 'Task', toolInput: { description: 'Second', prompt: 'Second' }, description: 'Claude wants to use Task.' };
    const calls = [running('Task', { description: 'First', prompt: 'First' }, 't1'), running('Task', { description: 'Second', prompt: 'Second' }, 't2')];
    expect(workerSnapshot({ messages: [prompt], isStreaming: true, pendingApproval: approval, toolCalls: calls }).helpers.map(helper => [helper.title, helper.status])).toEqual([['Second', 'working']]);
  });

  it('keeps helpers on a settled worker', () => {
    const helper = tool('Task', { description: 'Scan', prompt: 'Scan' }, 'Clean', { toolCallId: 't1' });
    const reply = assistant('All done here.');
    expect(workerSnapshot({ messages: [prompt, helper, reply] })).toMatchObject({ state: 'done', reply: reply.content, helpers: [{ title: 'Scan', status: 'done' }] });
  });
});

describe('errors from the lead', () => {
  const plan = '```orchestra\n{"type":"plan","tasks":[{"title":"Add filters"}]}\n```';
  const request = { role: 'user', content: 'Build it', messageId: 'u0' };
  const failed = { role: 'error', content: ' Not logged in. Run codex login. ', messageId: 'e1' };

  it('shows why the lead could not answer', () => {
    expect(buildOrchestraGraph({ messages: [request, failed, { role: 'error', content: ' ', messageId: 'e2' }] }).steps)
      .toEqual([expect.objectContaining({ kind: 'user', text: 'Build it' }), { kind: 'error', key: expect.any(String), text: 'Not logged in. Run codex login.' }]);
  });

  it('keeps an error during the work inside the build step', () => {
    const { steps } = buildOrchestraGraph({ messages: [request, { role: 'assistant', content: plan, messageId: 'p1' }, { role: 'user', content: 'Looks good. Start the plan.', messageId: 'u1' }, failed] });
    expect(steps.filter(step => step.kind === 'error')).toEqual([]);
    expect(steps.at(-1).events.filter(event => event.kind === 'error').map(event => event.text)).toEqual(['Not logged in. Run codex login.']);
  });
});
