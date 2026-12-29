import { mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchSharedChromium } from '../test/sharedChromium';

// Renders the real Orchestra canvas in Chromium (proposed, running, finished, three wide) and checks that no task
// panel runs past the canvas. With V4_ORCHESTRA_SHOTS_DIR set it also writes screenshots.
let browser, server, origin, bundle;
const shotsDir = process.env.V4_ORCHESTRA_SHOTS_DIR || '';

const FIXTURE = `
  import React, { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import './src/styles.css';
  import './src/WorkspaceUI.css';
  import './src/ProUI.css';
  import { OrchestraView } from './src/components/OrchestraView';
  import { buildOrchestraGraph } from './src/utils/orchestraGraph';
  import { TEAM_START_TEXT, normalizeTeam, teamResultsText } from './src/utils/orchestraTeam';
  import { useOrchestraThreadTeam } from './src/hooks/useOrchestraThreadTeam';
  import { checkServerInfo } from './src/utils/serverCapabilities';
  const card = value => '\`\`\`orchestra\\n' + JSON.stringify(value) + '\\n\`\`\`';
  const members = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet 5.5' },
    { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet 5.5' },
  ] }).members;
  const request = { role: 'user', content: 'lets look and fixing any ui issues', messageId: 'u0' };
  const lead = 'I’ll review the app’s interface, fix the issues I find, and verify the changes in the running app.';
  const plan = tasks => ({ role: 'assistant', content: lead + '\\n' + card({ type: 'plan', tasks }), messageId: 'p1' });
  const base = [
    { title: 'Inspect the app and identify UI issues', agent: 'builder-2', parallel: true },
    { title: 'Review relevant UI code and conventions', agent: 'builder-1', parallel: true },
    { title: 'Fix verified issues and check the interface', agent: 'reviewer' },
  ];
  const wide = [
    { title: 'Rework the Orchestra canvas task boxes so every parallel branch fits the pane at any width', agent: 'builder-2', parallel: true },
    { title: 'Audit the sidebar thread list spacing', agent: 'builder-1', parallel: true },
    { title: 'Check the mobile layout of the composer and its attachments tray', agent: 'builder-1', parallel: true },
    { title: 'Verify everything together', agent: 'reviewer' },
  ];
  const start = { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' };
  const view = (states, snapshots, failures = {}) => ({ members, workers: Object.fromEntries(Object.keys(snapshots).map((id, index) => [index, { sessionId: id }])), snapshots, states, failures,
    onApproveWorker: (...args) => { (window.__log ||= []).push(['approve', ...args.slice(0, 3)]); }, onOpenWorker: id => { (window.__log ||= []).push(['open', id]); }, onRetryWorker: index => { (window.__log ||= []).push(['retry', index]); } });
  const longCommand = 'npm --prefix frontend run test -- --reporter=verbose --run src/components/OrchestraView.test.jsx src/utils/orchestraGraph.test.js';
  const scenarios = {
    proposed: { messages: [request, plan(base)], team: view({}, {}), interactive: true },
    running: { messages: [request, plan(base), start], isStreaming: true, team: view({ 0: 'done', 1: 'working' }, {
      a: { state: 'done', activity: 'Found 3 issues', reply: 'Found 3 issues', steps: 7 },
      b: { state: 'working', activity: 'Reading OrchestraView.css…', reply: '', steps: 3 } }) },
    finished: { messages: [request, plan(base), start, { role: 'user', content: teamResultsText([]), messageId: 'u2' },
      { role: 'assistant', content: 'Checking the files.', messageId: 'a2' },
      { role: 'assistant', content: card({ type: 'done', summary: 'Fixed 3 issues and checked them in the running app.', tryIt: 'Open an Orchestra thread.', next: ['Review the diff'] }), messageId: 'd1' }],
      team: view({ 0: 'done', 1: 'done', 2: 'done' }, {}) },
    wide: { messages: [request, plan(wide), start], isStreaming: true, team: view({ 0: 'working', 1: 'needs', 2: 'failed' }, {
      a: { state: 'working', activity: 'Editing OrchestraView.css so the grid cells keep their size when a label is long', reply: '', steps: 9 },
      b: { state: 'needs', activity: 'Wants to run npm', reply: '', steps: 1, approval: { approvalId: 'x', toolName: 'Bash', toolInput: { command: longCommand }, description: 'Claude wants to use Bash.' } } },
      { 2: 'Could not start the worker because the model rejected the request' }) },
    wideProposed: { messages: [request, plan(wide)], team: view({}, {}), interactive: true },
  };
  const note = (name) => (...args) => { (window.__log ||= []).push([name, ...args]); };
  const idle = { error: '', merge: 'pending', mergeNote: '', skippedBecause: null, waitingForApprovalSince: null, lastActivityAt: null };
  const control = (tasks, extra = {}) => ({ members: null, tasks: tasks.map(task => ({ ...idle, ...task })), status: 'running', leftovers: [], startError: '', actionError: '', busy: false,
    stopTask: note('stop'), stopRun: note('stopAll'), mergeAgain: note('merge'), resumeRun: note('resume'), retryStart: note('retryStart'), ...extra });
  const controlled = (states, snapshots, failures, tasks, extra, notice) => ({ ...view(states, snapshots, failures), notice: notice || '', control: control(tasks, extra) });
  scenarios.revisable = { messages: [request, plan(base), start], team: controlled({ 0: 'done', 1: 'done', 2: 'done' }, {
    a: { state: 'working', activity: 'Starting…', reply: '' }, b: { state: 'done', reply: 'Layout updated.' }, c: { state: 'done', reply: 'Checked.' } }, {},
    base.map(() => ({ state: 'done', merge: 'merged', reply: 'Filters added.' })), { status: 'reported', reviseTask: note('revise') }) };
  scenarios.mapped = { ...scenarios.revisable, map: true, team: { ...scenarios.revisable.team,
    control: { ...scenarios.revisable.team.control, runId: 'active', autoRepair: true, repairTask: 1 } } };
  scenarios.queueRevision = { messages: scenarios.finished.messages, team: controlled({ 0: 'working', 1: 'done' }, {
    a: { state: 'working', activity: 'Rechecking filters' }, b: { state: 'done', reply: 'Updated.' } }, {},
    [{ state: 'working', previous: [{ workerId: 'old', reply: 'Initial filters' }] }, { state: 'done', merge: 'merged' }, { state: 'waiting' }], { reviseTask: note('revise') }) };
  scenarios.controlRunning = { messages: [request, plan(base), start], isStreaming: true, team: controlled({ 0: 'working', 1: 'working' }, {
    a: { state: 'working', activity: 'Reading OrchestraView.css…', reply: '', steps: 3 }, b: { state: 'working', activity: 'Editing the menu', reply: '', steps: 2 } }, {},
    [{ state: 'working' }, { state: 'working' }, { state: 'waiting' }]) };
  scenarios.controlStartError = { messages: [request, plan(base), start], team: controlled({}, {}, {}, [], { status: '', startError: 'The lead is still answering. Wait for it to finish, then try again.' }) };
  scenarios.controlFailed = { messages: [request, plan(base), start], team: controlled({ 0: 'failed', 1: 'done', 2: 'failed' }, { a: { state: 'failed', activity: '', reply: '', steps: 4 }, b: { state: 'done', activity: 'Reviewed the code', reply: 'Reviewed the code', steps: 5 } },
    { 2: 'Skipped because task 1 failed' }, [{ state: 'failed', error: 'No activity for 20 minutes, so V4 stopped it.' }, { state: 'done', merge: 'notMerged' },
      { state: 'skipped', error: 'Skipped because task 1 failed', skippedBecause: 0 }], { status: 'reported', leftovers: [{ task: 0, id: 'w0', path: '/Users/me/.t3/worktrees/app/codex-task-1-inspect-0123abcd', branch: 'codex/task-1-inspect-0123abcd' }] },
    '') };
  scenarios.controlFailed.team.unmerged = { 1: { note: 'It clashes with other changes in src/components/OrchestraView.css.', path: '/Users/me/.t3/worktrees/app/codex-task-2-review-0123abcd', branch: 'codex/task-2-review-0123abcd' } };
  scenarios.controlApproval = { messages: [request, plan(base), start], isStreaming: true, team: controlled({ 0: 'needs', 1: 'working' }, { a: { state: 'working', activity: 'Wants to run npm test', reply: '', steps: 1 }, b: { state: 'working', activity: 'Editing the menu', reply: '', steps: 2 } }, {},
    [{ state: 'working', waitingForApprovalSince: 1700000000000 }, { state: 'working' }, { state: 'waiting' }]) };
  scenarios.controlResume = { messages: [request, plan(base), start], team: controlled({}, {}, {}, [{ state: 'done', merge: 'merged' }, { state: 'waiting' }, { state: 'waiting' }], { status: 'failed', actionError: 'Couldn\u2019t resume the run: The server is busy.' },
    'The team stopped after 5 failed attempts at the same step: the lead could not be reached.') };
  scenarios.controlLookOnly = { messages: [request, plan(base), start], isStreaming: true, team: controlled({ 0: 'working', 1: 'working' }, {
    a: { state: 'working', activity: 'Reading OrchestraView.css…', reply: '', steps: 3 }, b: { state: 'working', activity: 'Reading the menu', reply: '', steps: 2 } }, {},
    [{ state: 'working' }, { state: 'working' }, { state: 'waiting' }], { lookOnly: true }) };
  scenarios.onePlan = { messages: [request, plan([{ title: 'Review the whole interface and report what is wrong with it on a phone', agent: 'builder-1' }])], team: view({}, {}), interactive: true };
  const members10 = normalizeTeam({ members: [
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · GPT 6.2' },
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet 5.5' },
    { role: 'builder', agentId: 'claude', model: 'haiku', label: 'Claude · Haiku 5.5' },
    { role: 'builder', agentId: 'kimi', model: 'kimi-k3', label: 'Kimi K3' },
    { role: 'reviewer', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · GPT 6.2' },
  ] }).members;
  const titles10 = ['Sidebar text is cut off on phones', 'Menu opens off-screen when the window is narrow and the sidebar is open', 'Buttons too small to tap', 'Dark mode: unreadable grey text in the thread list',
    'Find bar ignores Escape', 'Scroll jumps during updates', 'Empty state has no message', 'Icons misaligned in toolbar', 'Settings page overflows', 'Check everything together'];
  const agents10 = ['builder-2', 'builder-1', 'builder-2', 'builder-3', 'builder-1', 'builder-4', 'builder-3', 'builder-2', 'builder-4', 'reviewer'];
  const tenTasks = parallelAll => titles10.map((title, index) => ({ title, brief: 'Make it right: ' + title + '.', agent: agents10[index], parallel: parallelAll ? true : index > 0 && index < 9 }));
  const log = (...items) => items;
  const view10 = (states, snapshots) => ({ members: members10, workers: Object.fromEntries(Object.keys(snapshots).map((id, index) => [index, { sessionId: id }])), snapshots, states, failures: {},
    onApproveWorker: () => {}, onOpenWorker: id => { (window.__log ||= []).push(['open', id]); }, onRetryWorker: () => {} });
  const done10 = text => ({ state: 'done', activity: text, reply: text + ' Checked it in the running app.', steps: 6, log: log('Found the cause', 'Edited 2 files', 'Ran the tests') });
  scenarios.tenProposed = { messages: [request, plan(tenTasks(false))], team: view10({}, {}), interactive: true, members: members10 };
  scenarios.tenRunning = { messages: [request, plan(tenTasks(true)), start], isStreaming: true, team: view10({ 0: 'done', 1: 'done', 2: 'working', 3: 'working', 4: 'done', 5: 'working' }, {
    w0: done10('Fixed the sidebar text.'), w1: done10('Fixed the menu.'),
    w2: { state: 'working', activity: 'Editing Composer.css…', reply: '', steps: 3, log: log('Found 6 buttons under 44px', 'Updated the composer buttons', 'Read Composer.css') },
    w3: { state: 'working', activity: 'Checking contrast…', reply: '', steps: 2, log: log('Listed the thread rows', 'Read the colour tokens') },
    w4: done10('Find bar closes on Escape.'),
    w5: { state: 'working', activity: 'Reading OrchestraView.jsx…', reply: '', steps: 1, log: log('Searched the scroll hook') } }) };
  const catalog = [
    { id: 'claude', label: 'Claude Code', runtime: 'claude', available: true, capabilities: { structured: true }, models: [{ id: 'sonnet', label: 'Sonnet 5.5' }, { id: 'opus', label: 'Opus 5.5' }, { id: 'haiku', label: 'Haiku 5.5' }] },
    { id: 'codex', label: 'Codex', runtime: 'codex', available: true, capabilities: { structured: true }, models: [{ id: 'gpt-6-astra', label: 'GPT 6.2' }, { id: 'gpt-6-mini', label: 'GPT 6 Mini with a long descriptive name' }] },
    { id: 'kimi', label: 'Kimi', runtime: 'kimi', available: true, capabilities: { structured: true }, models: [{ id: 'kimi-k3', label: 'K3' }] },
  ];
  const noAgent = list => list.map(({ title, brief, parallel }) => ({ title, brief, parallel }));
  const three = [
    { title: 'Inspect the app and find UI issues', agent: 'builder-1', parallel: true },
    { title: 'Review UI code and conventions', agent: 'builder-2', parallel: true },
    { title: 'Check the phone layout', agent: 'builder-3', parallel: true },
    { title: 'Fix what the others found', agent: 'builder-1' },
  ];
  const members3 = normalizeTeam({ members: [
    { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude Code · Sonnet 5.5' },
    { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · GPT 6.2' },
    { role: 'builder', agentId: 'kimi', model: 'kimi-k3', label: 'Kimi · K3' },
    { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude Code · Sonnet 5.5' },
  ] }).members;
  scenarios.modelsEdit = { messages: [request, plan(three)], history: members3, edit: true, interactive: true };
  scenarios.noTeam = { messages: [request, plan(noAgent(wide))], history: null, edit: true, interactive: true };
  scenarios.teamEdit = { messages: [request, plan(base)], history: members, edit: true, interactive: true };
  scenarios.tenEdit = { messages: [request, plan(tenTasks(false))], history: members10, edit: true, interactive: true };
  const wallTitles = ['Cache thread list reads with a very long title that has to be clipped inside its tile', 'Rework the sidebar width', 'Fix sidebar flicker', 'Measure idle CPU', 'Update docs', 'Check the startup path'];
  const wallPlan = wallTitles.map((title, index) => ({ title, agent: index % 2 ? 'builder-2' : 'builder-1', parallel: index > 0 }));
  const rf = (path, added, removed) => ({ path, added, removed, binary: false });
  const ready = (files, extra = {}) => ({ status: 'ready', sessionId: 'x', files, added: files.reduce((sum, item) => sum + item.added, 0), removed: files.reduce((sum, item) => sum + item.removed, 0), turnCount: 1, range: { from: 'a', to: 'b' }, lines: null, ...extra });
  const wallWorkers = Object.fromEntries(wallTitles.map((_, index) => [index, { sessionId: 'w' + index }]));
  const wallRun = (infos, extra = {}) => control(infos, extra);
  const merged = { state: 'done', merge: 'merged' };
  scenarios.wall = { messages: [request, plan(wallPlan), start], isStreaming: true, interactive: true, team: {
    members, workers: wallWorkers, snapshots: { w3: { state: 'working', activity: 'Running the app for 60 s with a long note that must not widen the tile', reply: '', steps: 12, log: [] } },
    states: { 0: 'done', 1: 'done', 2: 'done', 3: 'working', 4: 'failed', 5: 'done' }, failures: {}, notice: '',
    unmerged: { 1: { note: 'It clashes with other changes in Sidebar.css.', path: '/wt/sidebar', branch: 'codex/task-2-sidebar-0123abcd' } },
    results: {
      0: ready([rf('rust/crates/api/src/threadStore.rs', 200, 40), rf('rust/crates/api/src/cache.rs', 60, 0), rf('rust/crates/api/src/lib.rs', 10, 0), rf('rust/crates/api/src/threadStore_tests.rs', 40, 6), rf('rust/crates/api/src/old_scan.rs', 0, 30)]),
      1: ready([rf('frontend/src/components/Sidebar.css', 120, 20), rf('frontend/src/components/Sidebar.jsx', 30, 12)]),
      2: ready([rf('frontend/src/App.jsx', 2, 1)], { lines: { lines: [{ kind: 'del', text: 'useEffect(() => refresh(), [list])' }, { kind: 'add', text: 'useEffect(() => refresh(), [listKey])' }, { kind: 'add', text: 'const listKey = ids.join("|")' }], more: 0 } }),
      5: ready([]),
    },
    control: wallRun([merged, { state: 'done', merge: 'notMerged' }, merged, { state: 'working', startedAt: Date.now() - 4 * 60000 },
      { state: 'failed', error: 'Stopped: merge conflict in FEATURES.md, so the docs change could not be merged and was left on its own branch' }, { state: 'done', merge: 'merged', reply: 'No edits needed. Nothing on the startup path blocks the first paint, and the settings are read once.' }],
      { leftovers: [{ task: 4, id: 'w4', path: '/wt/docs', branch: 'codex/task-5-update-docs-0123abcd' }] }),
    onApproveWorker: () => {}, onOpenWorker: id => { (window.__log ||= []).push(['open', id]); }, onRetryWorker: index => { (window.__log ||= []).push(['retry', index]); } } };
  scenarios.wallLook = { messages: [request, plan(wallPlan), start], interactive: true, team: {
    members, workers: wallWorkers, snapshots: {}, states: { 0: 'done', 1: 'done', 2: 'done', 3: 'done', 4: 'working', 5: 'done' }, failures: {}, notice: '', results: {},
    control: wallRun([
      { state: 'done', reply: '- Settings are read 4 times at boot\\n- Fonts block the first paint\\n- Two more findings in the sidebar\\n- A fourth' }, { state: 'done', reply: '- One finding that is quite long and has to be clipped inside the tile instead of widening it' },
      { state: 'done', reply: 'Nothing found.\\nChecked everything.' }, { state: 'done', reply: '1. First\\n2. Second\\n3. Third' }, { state: 'working', startedAt: Date.now() - 90000 }, { state: 'done', reply: '' }], { lookOnly: true }),
    onApproveWorker: () => {}, onOpenWorker: () => {}, onRetryWorker: () => {} } };
  const query = new URLSearchParams(location.search);
  const [name = 'proposed', pane] = location.hash.slice(1).split('@');
  const scenario = scenarios[name];
  const { steps, flow } = buildOrchestraGraph({ messages: scenario.messages });
  function Harness() {
    const history = scenario.edit && scenario.history ? normalizeTeam({ members: scenario.history }) : null;
    const thread = useOrchestraThreadTeam('ss-fixture', history);
    const teamEdit = scenario.edit ? { team: thread.team, members: thread.members, agents: catalog, onChange: thread.setMembers } : undefined;
    const [selected, setSelected] = useState(query.has('sel') ? { key: 'p1:task:' + query.get('sel'), label: 'Task ' + (Number(query.get('sel')) + 1) } : null);
    return <OrchestraView sessionId={scenario.map ? 'ss-lead' : undefined} workspacePath={scenario.map ? '/example' : undefined} steps={steps} flow={flow} model="claude-sonnet-4-6" modelLabel={query.has('plainlead') ? '' : 'Claude Code · Sonnet 4.6'} isStreaming={Boolean(scenario.isStreaming)} team={scenario.edit ? (history ? { members: history.members } : null) : scenario.team} teamEdit={teamEdit} onSend={scenario.interactive ? async () => {} : undefined}
      selectedKey={selected?.key ?? null} onSelect={value => { (window.__log ||= []).push(['select', value]); setSelected(value); }} />;
  }
  // ?level=3 plays a server that reports that API level, which is what shows the Look only switch.
  const level = Number(query.get('level') || 0);
  const answer = level ? checkServerInfo({ fetcher: async () => ({ ok: true, json: async () => ({ status: 'ok', apiLevel: level }) }), force: true }) : Promise.resolve();
  answer.then(() => createRoot(document.getElementById('root')).render(
    <div style={{ height: '100vh', width: pane ? pane + 'px' : '100%', display: 'flex' }}>
      <Harness />
    </div>));
`;

beforeAll(async () => {
  const out = execFileSync(process.execPath, ['src/test/bundleFixture.mjs'], { cwd: process.cwd(), input: JSON.stringify({ entry: FIXTURE, root: process.cwd() }), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  bundle = JSON.parse(out);
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type) => { res.statusCode = code; res.setHeader('Content-Type', type); res.end(body); };
    if (url.pathname === '/api/orchestra/project-map') return send(200, JSON.stringify({ total: 1, runs: [
      { id: 'active', leadId: 'ss-lead', title: 'Improve filters', status: 'reported', updatedAt: 2000,
        tasks: [{ title: 'Check the filters', state: 'done', workerId: 'a', model: 'gpt-6-astra', role: 'builder', attempt: 2, previousWorkers: ['prior'] }] },
    ] }), 'application/json');
    if (url.pathname === '/fixture.js') return send(200, bundle.find(file => file.path.endsWith('.js')).text, 'text/javascript');
    if (url.pathname === '/fixture.css') return send(200, bundle.find(file => file.path.endsWith('.css')).text, 'text/css');
    return send(200, '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><body style="margin:0"><div id="root"></div><script src="/fixture.js"></script>', 'text/html');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchSharedChromium();
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
}, 90000);

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function open(scenario, width, { theme = 'dark', touch = false, height = 900, pane = 0, select = null, act = '', task = 2, level = 0 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript(mode => { localStorage.setItem('theme', mode); }, theme);
  const page = await context.newPage();
  const params = new URLSearchParams([...(select === null ? [] : [['sel', select]]), ...(level ? [['level', level]] : [])]).toString();
  await page.goto(`${origin}/${params ? `?${params}` : ''}#${scenario}${pane ? `@${pane}` : ''}`);
  await page.evaluate(mode => document.documentElement.setAttribute('data-theme', mode), theme);
  await page.locator('.orc-tree-task').first().waitFor();
  if (act === 'look') await page.getByRole('switch', { name: 'Look only' }).click();
  if (act === 'add') await page.getByRole('button', { name: '+ Add model' }).click();
  if (act === 'checker') await page.getByRole('button', { name: /^Checked by: / }).click();
  if (act === 'menu') await page.getByRole('button', { name: new RegExp(`^Model for task ${task}: `) }).click();
  if (act === 'more') await page.getByRole('button', { name: `Options for task ${task}`, exact: true }).click();
  return { context, page };
}

// Every panel, and the state at the right of its header, must sit inside the canvas column.
const fits = page => page.evaluate(() => {
  const inner = document.querySelector('.orc-inner').getBoundingClientRect();
  const view = document.querySelector('.orchestra-view');
  const docked = document.querySelector('.orc-pane');
  const outside = [...document.querySelectorAll('.orc-tree-task, .orc-say, .orc-fork, .orc-card, .orc-node, .orc-detail, .orc-progress, .orc-modes, .orc-models, .orc-mchip, .orc-run-head, .orc-start-error, .orc-lane-wait, .orc-lane-merge, .orc-needs, .orc-action-error, .orc-pm-trigger, .orc-pm-menu, .orc-hint, .orc-look-only, .orc-look-tag')].filter(node => !docked?.contains(node)).flatMap(node => {
    const box = node.getBoundingClientRect();
    return box.left < inner.left - 0.5 || box.right > inner.right + 0.5 ? [`${node.className}: ${Math.round(box.left)}–${Math.round(box.right)} outside ${Math.round(inner.left)}–${Math.round(inner.right)}`] : [];
  });
  if (docked) {
    const shell = document.querySelector('.orc-shell').getBoundingClientRect();
    const box = docked.getBoundingClientRect();
    if (box.left < shell.left - 0.5 || box.right > shell.right + 0.5 || docked.scrollWidth > docked.clientWidth + 1) outside.push('orc-pane: ' + Math.round(box.left) + '–' + Math.round(box.right) + ' outside the canvas');
  }
  const clipped = [...document.querySelectorAll('.orc-tree-task')].flatMap(panel => {
    const box = panel.getBoundingClientRect();
    const state = panel.querySelector('.orc-task-state, .orc-more-btn').getBoundingClientRect();
    const head = panel.querySelector('.orc-task-head');
    return state.right > box.right + 0.5 || state.left < box.left || head.scrollWidth > head.clientWidth + 1 ? [panel.querySelector('.orc-tree-title').textContent] : [];
  });
  return { outside, clipped, sideways: view.scrollWidth > view.clientWidth + 1 || document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
});

describe('Orchestra task panels in a real browser', () => {
  it.each([
    ['proposed', 880], ['running', 880], ['finished', 880], ['wide', 880], ['wideProposed', 880],
    ['wide', 1280], ['wideProposed', 640], ['wide', 390], ['proposed', 390], ['running', 360], ['wideProposed', 390],
  ])('%s at %ipx keeps every box inside the canvas', async (scenario, width) => {
    const { context, page } = await open(scenario, width, { touch: width < 500 });
    try {
      expect(await fits(page)).toEqual({ outside: [], clipped: [], sideways: false });
    } finally { await context.close(); }
  }, 60000);

  it('never runs past the canvas at any pane width from a phone to a wide desktop', async () => {
    const overflowing = [];
    for (const [scenario, select] of [['proposed'], ['wideProposed'], ['running'], ['wide'], ['tenProposed'], ['tenRunning'], ['tenRunning', 2], ['tenProposed', 3]]) {
      for (let width = 360; width <= 1300; width += 40) {
        const { context, page } = await open(scenario, width, { touch: width < 500, select: select ?? null });
        try {
          const result = await fits(page);
          if (result.outside.length || result.clipped.length || result.sideways) overflowing.push({ scenario, select, width, ...result });
        } finally { await context.close(); }
      }
    }
    expect(overflowing).toEqual([]);
  }, 420000);

  it('never runs past the canvas with the Models row, a task menu or the ··· menu open, at any pane width', async () => {
    const overflowing = [];
    for (const [scenario, act, task] of [['noTeam', 'add'], ['noTeam', 'menu', 2], ['teamEdit', 'add'], ['teamEdit', 'checker'], ['teamEdit', 'menu', 1], ['teamEdit', 'more', 1],
      ['modelsEdit', 'checker'], ['tenEdit', 'checker'], ['tenEdit', 'menu', 5], ['tenEdit', 'menu', 10], ['tenEdit', 'more', 10]]) {
      for (let width = 360; width <= 1300; width += 40) {
        const { context, page } = await open(scenario, width, { touch: width < 500, act, task });
        try {
          const result = await fits(page);
          if (result.outside.length || result.clipped.length || result.sideways) overflowing.push({ scenario, act, width, ...result });
        } finally { await context.close(); }
      }
    }
    expect(overflowing).toEqual([]);
  }, 600000);

  it('keeps the Look only switch, its hint and the Look only tag inside the canvas from 360 to 1300px', async () => {
    const overflowing = [];
    for (const [scenario, act] of [['proposed', 'look'], ['onePlan', 'look'], ['tenProposed', ''], ['controlLookOnly', '']]) {
      for (let width = 360; width <= 1300; width += 40) {
        const { context, page } = await open(scenario, width, { touch: width < 500, level: 3, act });
        try {
          const result = await fits(page);
          const shown = await page.locator('.orc-look-only, .orc-look-tag').count();
          if (result.outside.length || result.clipped.length || result.sideways || shown !== 1) overflowing.push({ scenario, width, shown, ...result });
        } finally { await context.close(); }
      }
    }
    expect(overflowing).toEqual([]);
  }, 420000);

  it('offers the Look only switch only on a level 3 server, and keeps its target 44px high on a phone', async () => {
    const old = await open('proposed', 390, { touch: true, level: 2 });
    const current = await open('proposed', 390, { touch: true, level: 3 });
    try {
      const box = await current.page.getByRole('switch', { name: 'Look only' }).boundingBox();
      expect([await old.page.getByRole('switch').count(), box.height >= 43.5, await current.page.getByText('Agents can read but not change anything').count()]).toEqual([0, true, 1]);
    } finally { await old.context.close(); await current.context.close(); }
  }, 60000);

  it('shows a plain model menu: the lead when there is no team, or the models in use with counts, then the rest', async () => {
    const bare = await open('noTeam', 880, { act: 'menu', task: 1 });
    const teamed = await open('modelsEdit', 880, { act: 'menu', task: 1 });
    try {
      const shape = page => page.locator('[role="menu"]').evaluate(menu => ({
        items: [...menu.querySelectorAll('[role^="menuitem"]')].map(item => [item.querySelector('.orc-pm-label').textContent, item.querySelector('.orc-pm-meta')?.textContent ?? '', item.getAttribute('aria-checked')]),
        dividers: menu.querySelectorAll('[role="separator"]').length,
        headings: /Team|Other models|builder-|reviewer/.test(menu.textContent),
      }));
      expect([await shape(bare.page), await shape(teamed.page)]).toEqual([
        { dividers: 1, headings: false, items: [['Lead does it', '4 tasks', 'true'], ['Claude Code · Sonnet 5.5', '', 'false'], ['Claude Code · Opus 5.5', '', 'false'], ['Claude Code · Haiku 5.5', '', 'false'], ['Codex · GPT 6.2', '', 'false'], ['Codex · GPT 6 Mini with a long descriptive name', '', 'false'], ['Kimi · K3', '', 'false']] },
        { dividers: 2, headings: false, items: [['Claude Code · Sonnet 5.5', '2 tasks', 'true'], ['Codex · GPT 6.2', '1 task', 'false'], ['Kimi · K3', '1 task', 'false'], ['Claude Code · Sonnet 5.5', '0 tasks · checks', 'false'],
          ['Claude Code · Opus 5.5', '', 'false'], ['Claude Code · Haiku 5.5', '', 'false'], ['Codex · GPT 6 Mini with a long descriptive name', '', 'false'], ['Use Claude Code · Sonnet 5.5 for every task', '', null]] },
      ]);
    } finally { await bare.context.close(); await teamed.context.close(); }
  }, 60000);

  it('gives a task a model from the menu and changes its header, the Models row and the plan at once', async () => {
    const { context, page } = await open('noTeam', 880, { act: 'menu', task: 2 });
    try {
      await page.locator('[role="menuitemradio"]').filter({ hasText: 'Opus 5.5' }).click();
      expect({
        headers: await page.locator('.orc-tree-agent .orc-agent').allTextContents(),
        chips: await page.locator('span.orc-mchip').allTextContents().then(list => list.map(text => text.replace(/^\S\s*/, '').replace('×', ''))),
        note: await page.locator('.orc-hint[role="status"]').textContent(),
        focus: await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      }).toEqual({
        headers: ['Claude Code · Opus 5.5', 'Claude Code · Opus 5.5', 'Claude Code · Opus 5.5', 'Claude Code · Opus 5.5'], chips: ['Claude Code · Opus 5.5· 4 tasks'],
        note: 'A team runs the whole plan, so the other tasks go to Claude Code · Opus 5.5 too until you pick another model for them.', focus: 'Model for task 2: Claude Code · Opus 5.5',
      });
    } finally { await context.close(); }
  }, 60000);

  it('keeps 44px targets for the Models row and the task menus on a phone', async () => {
    const row = await open('modelsEdit', 390, { touch: true });
    const menu = await open('modelsEdit', 390, { touch: true, act: 'menu', task: 1 });
    const more = await open('modelsEdit', 390, { touch: true, act: 'more', task: 1 });
    try {
      const small = (page, selector) => page.locator(selector).evaluateAll(nodes => nodes
        .map(node => ({ label: node.getAttribute('aria-label') || node.textContent, height: Math.round(node.getBoundingClientRect().height), width: Math.round(node.getBoundingClientRect().width) }))
        .filter(box => box.height < 43.5 || box.width < 43.5));
      expect([
        await small(row.page, '.orc-mchip-x, button.orc-mchip, .orc-model-btn, .orc-more-btn'),
        await small(menu.page, '.orc-pm-item'),
        await small(more.page, '.orc-pm-item'),
      ]).toEqual([[], [], []]);
    } finally { await row.context.close(); await menu.context.close(); await more.context.close(); }
  }, 60000);

  it('shows a model name in full whenever the header has room for it', async () => {
    const { context, page } = await open('modelsEdit', 1100);
    try {
      const names = await page.locator('.orc-model-btn .orc-agent').evaluateAll(nodes => nodes.map(node => [node.textContent, node.scrollWidth > node.clientWidth + 1]));
      expect(names.filter(([text]) => text === 'Kimi · K3')).toEqual([['Kimi · K3', false]]);
    } finally { await context.close(); }
  }, 60000);

  it('opens the menu and picks a model from the keyboard', async () => {
    const { context, page } = await open('teamEdit', 880);
    try {
      const trigger = page.getByRole('button', { name: /^Model for task 1: / });
      await trigger.focus();
      await page.keyboard.press('ArrowDown');
      const first = await page.evaluate(() => document.activeElement?.getAttribute('data-value'));
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      expect({ first, value: await trigger.getAttribute('data-value'), closed: await page.locator('[role="menu"]').count(), focus: await page.evaluate(() => document.activeElement?.getAttribute('aria-label')) })
        .toEqual({ first: 'builder-2', value: 'reviewer', closed: 0, focus: 'Model for task 1: Claude · Sonnet 5.5' });
    } finally { await context.close(); }
  }, 60000);

  it('opens the ··· menu from the keyboard, closes it on Escape and on a click outside, and marks Remove task as destructive', async () => {
    const { context, page } = await open('proposed', 880);
    try {
      const button = page.getByRole('button', { name: 'Options for task 1', exact: true });
      await button.focus();
      await page.keyboard.press('ArrowDown');
      const items = await page.locator('[role="menu"] [role^="menuitem"]').allTextContents();
      const danger = await page.getByRole('menuitem', { name: 'Remove task' }).evaluate(node => getComputedStyle(node).color);
      const normal = await page.getByRole('menuitem', { name: 'Edit task' }).evaluate(node => getComputedStyle(node).color);
      await page.keyboard.press('Escape');
      const afterEscape = { menus: await page.locator('[role="menu"]').count(), focus: await page.evaluate(() => document.activeElement?.getAttribute('aria-label')) };
      await button.click();
      await page.mouse.click(5, 5);
      expect({ items, differs: danger !== normal, afterEscape, afterOutside: await page.locator('[role="menu"]').count() })
        .toEqual({ items: ['Edit task', 'Run alongside the task before✓', 'Remove task'], differs: true, afterEscape: { menus: 0, focus: 'Options for task 1' }, afterOutside: 0 });
    } finally { await context.close(); }
  }, 60000);

  it.each([880, 520, 400])('keeps every box inside a %ipx pane in a wide window', async pane => {
    for (const scenario of ['proposed', 'wideProposed', 'running', 'wide', 'tenProposed', 'tenRunning']) {
      const { context, page } = await open(scenario, 1400, { pane });
      try {
        expect({ scenario, ...(await fits(page)) }).toEqual({ scenario, outside: [], clipped: [], sideways: false });
      } finally { await context.close(); }
    }
  }, 60000);

  it('lets the controls inside a panel be clicked, and the rest of the panel select the task', async () => {
    const proposed = await open('proposed', 880);
    const wide = await open('wide', 880);
    try {
      const { page } = proposed;
      const parallelNow = async () => {
        await page.getByRole('button', { name: 'Options for task 1', exact: true }).click();
        const on = await page.getByRole('menuitemcheckbox', { name: 'Run alongside the task before' }).getAttribute('aria-checked');
        await page.keyboard.press('Escape');
        return on;
      };
      const before = await parallelNow();
      await page.getByRole('button', { name: 'Options for task 1', exact: true }).click();
      await page.getByRole('menuitemcheckbox', { name: 'Run alongside the task before' }).click();
      const toggled = await parallelNow();
      await page.getByRole('button', { name: /^Model for task 1: / }).click();
      await page.locator('[role="menuitemradio"][data-value="builder-2"]').click();
      await page.getByRole('button', { name: 'Options for task 1', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Edit task' }).click();
      const title = page.getByRole('textbox', { name: 'Task 1 title' });
      await title.fill('Inspect the app');
      const box = await page.locator('.orc-tree-title').nth(1).boundingBox();
      await page.mouse.click(box.x + 20, box.y + 6);
      expect({
        parallel: [before, toggled],
        agent: await page.getByRole('button', { name: /^Model for task 1: / }).getAttribute('data-value'),
        title: await title.inputValue(),
        selected: (await page.evaluate(() => window.__log)).at(-1),
      }).toEqual({ parallel: ['true', 'false'], agent: 'builder-2', title: 'Inspect the app', selected: ['select', { key: expect.stringMatching(/:task:1$/), label: 'Task 2 · Review relevant UI code and conventions' }] });
      const lane = wide.page;
      await lane.getByRole('button', { name: 'Approve' }).click();
      await lane.getByRole('button', { name: 'Retry' }).click();
      await lane.getByRole('button', { name: 'Open thread' }).first().click();
      expect(await lane.evaluate(() => window.__log)).toEqual([['approve', 'b', true], ['retry', 2], ['open', 'a']]);
    } finally { await proposed.context.close(); await wide.context.close(); }
  }, 60000);

  it('draws a keyboard focus ring around the whole panel', async () => {
    const { context, page } = await open('running', 880);
    try {
      for (let step = 0; step < 12 && !(await page.locator('.orc-tree-task > .orc-hit:focus-visible').count()); step += 1) await page.keyboard.press('Tab');
      const ring = await page.locator('.orc-tree-task:has(> .orc-hit:focus-visible)').evaluate(node => {
        const style = getComputedStyle(node);
        return { width: style.outlineWidth, style: style.outlineStyle, hit: getComputedStyle(node.querySelector(':scope > .orc-hit')).outlineStyle };
      });
      expect(ring).toEqual({ width: '2px', style: 'solid', hit: 'none' });
      if (shotsDir) await page.locator('.orc-tree-row').first().screenshot({ path: `${shotsDir}/focus-ring-880-dark.png`, style: 'padding:6px' });
    } finally { await context.close(); }
  }, 60000);

  it('keeps 44px targets for the task controls on a phone', async () => {
    const { context, page } = await open('wideProposed', 390, { touch: true });
    try {
      const small = await page.locator('.orc-tree-task .orc-model-btn, .orc-tree-task .orc-more-btn, .orc-tree-task .orc-link-btn, .orc-plan-actions .orc-btn').evaluateAll(nodes => nodes
        .map(node => ({ label: node.getAttribute('aria-label') || node.textContent, height: node.getBoundingClientRect().height, width: node.getBoundingClientRect().width }))
        .filter(box => box.height < 43.5 || box.width < 43.5));
      expect(small).toEqual([]);
    } finally { await context.close(); }
  }, 60000);

  it('dims waiting tasks only once the plan runs, never a proposed plan', async () => {
    const proposed = await open('proposed', 880);
    const running = await open('running', 880);
    try {
      const opacity = page => page.locator('.orc-tree-task').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).opacity));
      expect([await opacity(proposed.page), await opacity(running.page)]).toEqual([['1', '1', '1'], ['1', '1', '0.55']]);
    } finally { await proposed.context.close(); await running.context.close(); }
  }, 60000);

  const columns = (page, selector = '.orc-tree-row.is-grid') => page.locator(selector).first().evaluate(row => ({
    tracks: getComputedStyle(row).gridTemplateColumns.split(' ').length,
    rows: new Set([...row.children].map(cell => Math.round(cell.getBoundingClientRect().top))).size,
    cells: row.children.length,
  }));

  it.each([[1100, 3, 4], [640, 2, 5], [390, 1, 10]])('lays a ten-task wave out as a grid at %ipx: %i columns in %i rows', async (width, tracks, rows) => {
    const { context, page } = await open('tenRunning', width, { touch: width < 500 });
    try {
      expect(await columns(page)).toEqual({ tracks, rows, cells: 10 });
      const clamp = await page.locator('.orc-tree-title').evaluateAll(nodes => [...new Set(nodes.map(node => getComputedStyle(node).webkitLineClamp))]);
      const numbers = await page.locator('.orc-tree-n').allTextContents();
      expect({ clamp, numbers }).toEqual({ clamp: ['2'], numbers: ['1.', '2.', '3.', '4.', '5.', '6.', '7.', '8.', '9.', '10.'] });
    } finally { await context.close(); }
  }, 60000);

  it('draws one plain line into a big wave and one out of it instead of a curve per task', async () => {
    const { context, page } = await open('tenProposed', 1100);
    try {
      await page.getByRole('radio', { name: 'All at once' }).click();
      const lines = await page.locator('.orc-tree > .orc-fork path').evaluateAll(paths => paths.map(path => path.getAttribute('d')));
      const rows = await page.locator('.orc-tree-row').evaluateAll(nodes => nodes.map(node => node.className.replace('orc-tree-row ', '')));
      expect({ forks: lines.length, curves: lines.filter(line => /[QC]/.test(line)).length, rows }).toEqual({ forks: 2, curves: 0, rows: ['is-grid', 'is-cols-1'] });
    } finally { await context.close(); }
  }, 60000);

  it('moves the run mode and the parallel chips together, and a hand-edited chip falls back to smart order', async () => {
    const { context, page } = await open('tenProposed', 880);
    try {
      const flags = async () => {
        let result = '';
        for (let task = 1; task <= 10; task += 1) {
          await page.getByRole('button', { name: `Options for task ${task}`, exact: true }).click();
          result += await page.getByRole('menuitemcheckbox', { name: 'Run alongside the task before' }).getAttribute('aria-checked');
          await page.keyboard.press('Escape');
        }
        return result;
      };
      const state = async () => ({
        mode: await page.getByRole('radio', { checked: true }).textContent(),
        pressed: await flags(),
        hint: await page.getByText('Agents work in separate copies').count(),
      });
      const smart = await state();
      await page.getByRole('radio', { name: 'One at a time' }).click();
      const sequential = await state();
      await page.getByRole('radio', { name: 'All at once' }).click();
      const parallel = await state();
      await page.getByRole('button', { name: 'Options for task 2', exact: true }).click();
      await page.getByRole('menuitemcheckbox', { name: 'Run alongside the task before' }).click();
      const edited = await state();
      expect([smart, sequential, parallel, edited]).toEqual([
        { mode: 'Smart order', pressed: 'false' + 'true'.repeat(8) + 'false', hint: 0 },
        { mode: 'One at a time', pressed: 'false'.repeat(10), hint: 0 },
        { mode: 'All at once', pressed: 'true'.repeat(9) + 'false', hint: 1 },
        { mode: 'Smart order', pressed: 'truefalse' + 'true'.repeat(7) + 'false', hint: 0 },
      ]);
    } finally { await context.close(); }
  }, 60000);

  it('docks the detail pane beside a wide canvas, keeps it in place while the tasks scroll, and closes it with Escape', async () => {
    const { context, page } = await open('tenRunning', 1100, { height: 700 });
    try {
      await page.getByRole('button', { name: 'Select task 3: Buttons too small to tap' }).click();
      const pane = page.locator('.orc-pane');
      await pane.waitFor();
      const top = async () => ({ pane: Math.round((await pane.boundingBox()).y), width: Math.round((await pane.boundingBox()).width) });
      const before = await top();
      await page.locator('.orchestra-view').evaluate(node => { node.scrollTop = 400; });
      const after = await top();
      expect({
        before, after,
        scrolled: await page.locator('.orchestra-view').evaluate(node => node.scrollTop > 100),
        inline: await page.locator('.orc-inner .orc-detail').count(),
        sections: await pane.locator('.orc-detail-label').allTextContents(),
        steps: await pane.locator('.orc-steps li').allTextContents(),
        now: await pane.locator('.orc-steps li[aria-current="step"]').textContent(),
        asked: await pane.locator('.orc-brief').first().textContent(),
      }).toEqual({
        before: { pane: 0, width: 340 }, after: { pane: 0, width: 340 }, scrolled: true, inline: 0,
        sections: ['What it was asked', 'What it’s doing'],
        steps: ['Found 6 buttons under 44px', 'Updated the composer buttons', 'Read Composer.css', 'Editing Composer.css…'],
        now: 'Editing Composer.css…',
        asked: 'Make it right: Buttons too small to tap.',
      });
      await page.getByRole('button', { name: 'Select task 1: Sidebar text is cut off on phones' }).click();
      expect(await pane.locator('.orc-detail-title').textContent()).toBe('Task 1 · Sidebar text is cut off on phones');
      await page.keyboard.press('Escape');
      expect({
        open: await page.locator('.orc-pane').count(),
        focus: await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      }).toEqual({ open: 0, focus: 'Select task 1: Sidebar text is cut off on phones' });
    } finally { await context.close(); }
  }, 60000);

  it('opens the detail right under the selected task\'s row on a narrow canvas, and the close button returns focus to the panel', async () => {
    const { context, page } = await open('tenRunning', 700);
    try {
      await page.getByRole('button', { name: 'Select task 5: Find bar ignores Escape' }).click();
      const detail = page.locator('.orc-detail');
      await detail.waitFor();
      expect({
        docked: await page.locator('.orc-pane').count(),
        under: await detail.evaluate(node => node.parentElement.classList.contains('is-grid') && node.previousElementSibling.querySelector('.is-selected') !== null),
        inRow: await detail.evaluate(node => { const panel = node.parentElement.querySelector('.is-selected').getBoundingClientRect(); const box = node.getBoundingClientRect(); const lower = [...node.parentElement.querySelectorAll('.orc-tree-task')].filter(item => item.getBoundingClientRect().top > panel.top + 1 && item.getBoundingClientRect().top < box.top - 1); return { below: box.top >= panel.bottom, between: lower.length }; }),
        result: await detail.locator('.orc-detail-result').textContent(),
        openThread: await detail.getByRole('button', { name: 'Open thread' }).count(),
      }).toEqual({ docked: 0, under: true, inRow: { below: true, between: 0 }, result: 'Find bar closes on Escape. Checked it in the running app.', openThread: 1 });
      await detail.getByRole('button', { name: 'Open thread' }).click();
      await page.getByRole('button', { name: 'Close task details' }).click();
      expect({
        open: await page.locator('.orc-detail').count(),
        focus: await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
        log: (await page.evaluate(() => window.__log)).map(entry => entry[0]),
      }).toEqual({ open: 0, focus: 'Select task 5: Find bar ignores Escape', log: ['select', 'open', 'select'] });
    } finally { await context.close(); }
  }, 60000);

  it('summarises a started plan with a flat success bar, and names the lead by its friendly label', async () => {
    const { context, page } = await open('tenRunning', 880);
    try {
      const summary = page.locator('.orc-progress');
      expect({
        text: await summary.locator('.orc-progress-text').textContent(),
        role: await summary.getAttribute('role'),
        live: await summary.getAttribute('aria-live'),
        fill: await summary.locator('i').evaluate(node => ({ width: node.style.width, image: getComputedStyle(node).backgroundImage, colour: getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)' })),
        height: (await summary.locator('.orc-progress-bar').boundingBox()).height,
        lead: await page.locator('.orc-lead-name').textContent(),
      }).toEqual({ text: '3 of 10 done · 3 working · 4 waiting', role: 'status', live: 'polite', fill: { width: '30%', image: 'none', colour: true }, height: 4, lead: 'Claude Code · Sonnet 4.6' });
    } finally { await context.close(); }
  }, 60000);

  it('keeps 44px targets for the run mode and the detail close button on a phone', async () => {
    const proposed = await open('tenProposed', 390, { touch: true });
    const running = await open('tenRunning', 390, { touch: true, select: 2 });
    try {
      const small = async (page, selector) => page.locator(selector).evaluateAll(nodes => nodes
        .map(node => ({ label: node.getAttribute('aria-label') || node.textContent, height: node.getBoundingClientRect().height, width: node.getBoundingClientRect().width }))
        .filter(box => box.height < 43.5 || box.width < 43.5));
      expect([await small(proposed.page, '.orc-mode'), await small(running.page, '.orc-detail-close, .orc-detail .orc-link-btn')]).toEqual([[], []]);
    } finally { await proposed.context.close(); await running.context.close(); }
  }, 60000);

  it.each([360, 1100])('sends feedback from one task detail at %ipx', async width => {
    const { context, page } = await open('revisable', width, { select: 0, level: 4, touch: width < 500 });
    try {
      expect(await page.locator('.orc-tree-task').allTextContents()).not.toEqual(expect.arrayContaining([expect.stringContaining('Starting…')]));
      await page.getByLabel('Change task 1').fill('Enlarge filters', { timeout: 3000 });
      if (shotsDir) await shoot(page, `${shotsDir}/revision-${width}.png`);
      expect(await fits(page)).toEqual({ outside: [], clipped: [], sideways: false });
      await page.getByRole('button', { name: 'Revise task', exact: true }).click();
      expect(await page.evaluate(() => window.__log)).toEqual([['revise', 0, 'Enlarge filters']]);
    } finally { await context.close(); }
  });

  it('queues a single follow-up during a revised run and links to the previous attempt', async () => {
    const { context, page } = await open('queueRevision', 1100, { select: 0, level: 4 });
    try {
      expect(await page.locator('.orc-tree-task').first().textContent()).toContain('Rechecking filters');
      await page.getByText('Previous attempts (1)').click();
      await page.getByRole('button', { name: 'Open previous thread' }).click();
      await page.getByLabel('Change task 1').fill('Keep labels visible');
      await page.getByRole('button', { name: 'Queue revision' }).click();
      expect(await page.evaluate(() => window.__log)).toEqual([['open', 'old'], ['revise', 0, 'Keep labels visible']]);
    } finally { await context.close(); }
  });

  it.each([390, 1200])('opens the current task from Project map at %ipx without leaving its plan', async width => {
    const { context, page } = await open('mapped', width, { level: 4 });
    try {
      page.setDefaultTimeout(4000);
      await page.getByRole('button', { name: 'Project map' }).click();
      await page.getByText('Improve filters').click();
      await page.getByText('Builder · gpt-6-astra · Attempt 2').waitFor();
      await page.getByText('Previous worker 1').waitFor();
      expect(await fits(page)).toEqual({ outside: [], clipped: [], sideways: false });
      await page.getByRole('button', { name: 'Check the filters' }).click();
      await page.getByLabel('Change task 1').waitFor();
      expect(await page.evaluate(() => window.__log.map(entry => entry[0]))).toEqual(['select']);
      expect(await fits(page)).toEqual({ outside: [], clipped: [], sideways: false });
    } finally { await context.close(); }
  });

  const CONTROL = ['controlRunning', 'controlStartError', 'controlFailed', 'controlApproval', 'controlResume'];

  it.each(CONTROL.flatMap(scenario => [[scenario, 390], [scenario, 640], [scenario, 1100]]))('%s at %ipx keeps every box inside the canvas', async (scenario, width) => {
    const { context, page } = await open(scenario, width, { touch: width < 500 });
    try {
      expect(await fits(page)).toEqual({ outside: [], clipped: [], sideways: false });
    } finally { await context.close(); }
  }, 60000);

  it('keeps the Stop menu and an open detail inside the canvas at any pane width', async () => {
    const overflowing = [];
    for (const [scenario, act, select] of [['controlRunning', 'more', null], ['controlFailed', '', 0], ['controlFailed', '', 1], ['controlApproval', '', 0]]) {
      for (let width = 360; width <= 1300; width += 80) {
        const { context, page } = await open(scenario, width, { touch: width < 500, act, task: 1, select });
        try {
          const result = await fits(page);
          if (result.outside.length || result.clipped.length || result.sideways) overflowing.push({ scenario, act, select, width, ...result });
        } finally { await context.close(); }
      }
    }
    expect(overflowing).toEqual([]);
  }, 300000);

  it('stops a task from its menu, stops everything after a confirm, and tells the app what was pressed', async () => {
    const { context, page } = await open('controlRunning', 1100, { act: 'more', task: 1 });
    try {
      await page.getByRole('menuitem', { name: 'Stop' }).click();
      await page.getByRole('button', { name: 'Stop all' }).click();
      expect(await page.evaluate(() => window.__log.filter(item => item[0] !== 'select'))).toEqual([['stop', 0]]);
      await page.getByRole('button', { name: 'Yes, stop all' }).click();
      expect(await page.evaluate(() => window.__log.filter(item => item[0] !== 'select'))).toEqual([['stop', 0], ['stopAll']]);
    } finally { await context.close(); }
  }, 60000);

  it('keeps 44px targets for every run control on a phone', async () => {
    const pages = [await open('controlRunning', 390, { touch: true, act: 'more', task: 1 }), await open('controlStartError', 390, { touch: true }), await open('controlFailed', 390, { touch: true, select: 1 }),
      await open('controlApproval', 390, { touch: true }), await open('controlResume', 390, { touch: true })];
    try {
      const small = page => page.locator('.orc-run-head .orc-btn, .orc-start-error .orc-btn, .orc-lane .orc-btn, .orc-needs .orc-btn, .orc-more-btn, .orc-pm-item').evaluateAll(nodes => nodes
        .map(node => ({ label: node.getAttribute('aria-label') || node.textContent, height: node.getBoundingClientRect().height, width: node.getBoundingClientRect().width }))
        .filter(box => box.height < 43.5 || box.width < 43.5));
      expect(await Promise.all(pages.map(({ page }) => small(page)))).toEqual([[], [], [], [], []]);
    } finally { await Promise.all(pages.map(({ context }) => context.close())); }
  }, 90000);

  it.each([[1100, 'dark'], [390, 'dark'], [1100, 'light']])('saves run-control screenshots at %ipx (%s)', async (width, theme) => {
    if (!shotsDir) return;
    const options = { theme, touch: width < 500, height: 900 };
    const shots = [['control-running-stop', 'controlRunning', { act: 'more', task: 1 }], ['control-start-error', 'controlStartError', {}], ['control-failed-skipped', 'controlFailed', { select: 0 }],
      ['control-approval-wait', 'controlApproval', {}], ['control-resume', 'controlResume', {}]];
    for (const [name, scenario, extra] of shots) {
      const { context, page } = await open(scenario, width, { ...options, ...extra });
      try { await shoot(page, `${shotsDir}/${name}-${width}-${theme}.png`); } finally { await context.close(); }
    }
  }, 120000);

  // The canvas scrolls and follows its newest content, so each shot lets it grow to its full height and starts at the top.
  const shoot = async (page, path) => {
    await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; } html, body, #root { height: auto !important; overflow: visible !important; } #root > div { height: auto !important; min-height: 100vh; } .orchestra-view { overflow: visible !important; } .orc-pane { overflow: visible !important; }' });
    await page.screenshot({ path, fullPage: true });
  };

  it.each([[1100, 'dark'], [390, 'dark']])('saves board screenshots at %ipx (%s)', async (width, theme) => {
    if (!shotsDir) return;
    const options = { theme, touch: width < 500, height: 900 };
    const proposed = await open('tenProposed', width, options);
    try {
      await shoot(proposed.page, `${shotsDir}/board-proposed-${width}-${theme}.png`);
      await proposed.page.getByRole('radio', { name: 'All at once' }).click();
      await shoot(proposed.page, `${shotsDir}/board-proposed-all-at-once-${width}-${theme}.png`);
    } finally { await proposed.context.close(); }
    const running = await open('tenRunning', width, options);
    try { await shoot(running.page, `${shotsDir}/board-running-${width}-${theme}.png`); } finally { await running.context.close(); }
    const detail = await open('tenRunning', width, { ...options, select: 2 });
    try { await shoot(detail.page, `${shotsDir}/board-detail-${width}-${theme}.png`); } finally { await detail.context.close(); }
  }, 120000);

  it.each([[1100, 'dark'], [390, 'dark'], [1100, 'light']])('saves models screenshots at %ipx (%s)', async (width, theme) => {
    if (!shotsDir) return;
    const options = { theme, touch: width < 500, height: 900 };
    const shots = [['models-row', 'modelsEdit', {}], ['models-task-menu', 'modelsEdit', { act: 'menu', task: 1 }], ['models-more-menu', 'modelsEdit', { act: 'more', task: 2 }], ['models-no-team', 'noTeam', {}],
      ['models-add-menu', 'modelsEdit', { act: 'add' }], ['models-checked-by-menu', 'modelsEdit', { act: 'checker' }]];
    for (const [name, scenario, extra] of shots) {
      const { context, page } = await open(scenario, width, { ...options, ...extra });
      try { await shoot(page, `${shotsDir}/${name}-${width}-${theme}.png`); } finally { await context.close(); }
    }
  }, 120000);

  it.each([[880, 'dark'], [880, 'light'], [390, 'dark']])('screenshots at %ipx (%s)', async (width, theme) => {
    if (!shotsDir) return;
    for (const scenario of ['proposed', 'running', 'finished', 'wide']) {
      const { context, page } = await open(scenario, width, { theme, touch: width < 500, height: width < 500 ? 1500 : 1100 });
      try { await page.screenshot({ path: `${shotsDir}/${scenario}-${width}-${theme}.png`, fullPage: true }); } finally { await context.close(); }
    }
  }, 120000);
});

// Every tile, and everything in it, must stay inside the wall; the wall inside the canvas.
const wallFits = page => page.evaluate(() => {
  const inner = document.querySelector('.orc-inner').getBoundingClientRect();
  const wall = document.querySelector('.orw');
  const wallBox = wall.getBoundingClientRect();
  const tiles = [...wall.querySelectorAll('.orw-tile')];
  const outside = [...wall.querySelectorAll('.orw-tile, .orw-summary, .orw-vis, .orw-head, .orw-title, .orw-who, .orw-agent, .orw-time, .orw-foot, .orw-actions, .orw-block, .orw-lines > span, .orw-diff > span')].flatMap(node => {
    const box = node.getBoundingClientRect();
    const tile = node.closest('.orw-tile')?.getBoundingClientRect();
    const bad = box.left < inner.left - 0.5 || box.right > inner.right + 0.5 || (tile && node !== node.closest('.orw-tile') && (box.right > tile.right + 0.5 || box.left < tile.left - 0.5 || box.bottom > tile.bottom + 0.5));
    return bad ? [`${node.className}: ${Math.round(box.left)}–${Math.round(box.right)}`] : [];
  });
  const view = document.querySelector('.orchestra-view');
  const lefts = [...new Set(tiles.map(tile => Math.round(tile.getBoundingClientRect().left)))];
  const clippedTime = tiles.flatMap(tile => {
    const time = tile.querySelector('.orw-time');
    if (!time) return [];
    const who = tile.querySelector('.orw-who').getBoundingClientRect();
    const box = time.getBoundingClientRect();
    return time.scrollWidth > time.clientWidth + 1 || box.right > who.right + 0.5 || box.width < 8 ? [time.textContent] : [];
  });
  return { outside, clippedTime, columns: lefts.length, tiles: tiles.length, wallInside: wallBox.left >= inner.left - 0.5 && wallBox.right <= inner.right + 0.5,
    sideways: view.scrollWidth > view.clientWidth + 1 || document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
});

describe('Orchestra results wall in a real browser', () => {
  it.each([['wall', 1100, 3], ['wall', 880, 3], ['wall', 640, 2], ['wall', 390, 1], ['wall', 360, 1], ['wallLook', 1100, 3], ['wallLook', 390, 1]])('%s at %ipx lays out %i columns and keeps everything inside', async (scenario, width, columns) => {
    const { context, page } = await open(scenario, width, { touch: width < 500 });
    try {
      expect(await wallFits(page)).toEqual({ outside: [], clippedTime: [], columns, tiles: 6, wallInside: true, sideways: false });
    } finally { await context.close(); }
  }, 60000);

  it('never runs past the canvas at any pane width from a phone to a wide desktop, also beside an open detail', async () => {
    const overflowing = [];
    for (const [scenario, select] of [['wall', null], ['wallLook', null], ['wall', 0], ['wall', 4]]) {
      for (let width = 360; width <= 1300; width += 40) {
        const { context, page } = await open(scenario, width, { touch: width < 500, select });
        try {
          const result = await wallFits(page);
          if (result.outside.length || result.clippedTime.length || !result.wallInside || result.sideways || result.tiles !== 6) overflowing.push({ scenario, select, width, ...result });
        } finally { await context.close(); }
      }
    }
    expect(overflowing).toEqual([]);
  }, 420000);

  it('draws each kind of tile the way the design says, at desktop width', async () => {
    const { context, page } = await open('wall', 1100);
    try {
      const rows = await page.locator('.orw-tile').evaluateAll(tiles => tiles.map(tile => ({
        kind: tile.dataset.kind, border: getComputedStyle(tile).borderTopStyle, glow: getComputedStyle(tile).boxShadow, image: getComputedStyle(tile).backgroundImage,
        blocks: tile.querySelectorAll('.orw-block').length, lines: tile.querySelectorAll('.orw-diff .is-add, .orw-diff .is-del').length, foot: tile.querySelector('.orw-foot').textContent,
      })));
      expect(rows).toEqual([
        { kind: 'changes', border: 'solid', glow: 'none', image: 'none', blocks: 5, lines: 0, foot: '+310−76· 5 files✓ merged' },
        { kind: 'changes', border: 'solid', glow: 'none', image: 'none', blocks: 2, lines: 0, foot: '+150−32· 2 filesNot merged' },
        { kind: 'changes', border: 'solid', glow: 'none', image: 'none', blocks: 0, lines: 3, foot: '+2−1· 1 file✓ merged' },
        { kind: 'running', border: 'dashed', glow: 'none', image: 'none', blocks: 0, lines: 0, foot: 'Working' },
        { kind: 'failed', border: 'solid', glow: 'none', image: 'none', blocks: 0, lines: 0, foot: 'Failed' },
        { kind: 'report', border: 'solid', glow: 'none', image: 'none', blocks: 0, lines: 0, foot: 'No file changes recorded' },
      ]);
    } finally { await context.close(); }
  }, 60000);

  it('shows the full elapsed time of a running task at every width, and the full agent label from 640px', async () => {
    const seen = [];
    const clippedAgents = [];
    for (const width of [1100, 880, 640, 390, 360]) {
      const { context, page } = await open('wall', width, { touch: width < 500 });
      try {
        seen.push(await page.locator('.orw-tile.is-running .orw-time').evaluate(node => [node.textContent, node.scrollWidth <= node.clientWidth + 1]));
        if (width >= 640) clippedAgents.push(...await page.locator('.orw-agent').evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.textContent)));
      } finally { await context.close(); }
    }
    expect([seen, clippedAgents]).toEqual([Array(5).fill(['· 4m…', true]), []]);
  }, 60000);

  it('opens a task from its tile and tells the app which worker or task was chosen', async () => {
    const { context, page } = await open('wall', 1100);
    try {
      await page.getByRole('button', { name: /^Results of task 4:/ }).click();
      await page.getByRole('button', { name: 'Retry task 5' }).click();
      await page.getByRole('button', { name: 'Open thread for task 1' }).click();
      expect(await page.evaluate(() => window.__log)).toEqual([['select', { key: 'p1:task:3', label: 'Task 4 · Measure idle CPU' }], ['retry', 4], ['open', 'w0']]);
      expect(await page.getByRole('group', { name: 'Task 4 details' }).count()).toBe(1);
    } finally { await context.close(); }
  }, 60000);

  it('brings the opened detail into view when a tile far below it is tapped on a phone', async () => {
    const { context, page } = await open('wall', 390, { touch: true, height: 700 });
    try {
      await page.getByRole('button', { name: /^Results of task 6:/ }).scrollIntoViewIfNeeded();
      await page.getByRole('button', { name: /^Results of task 6:/ }).click();
      const detail = page.getByRole('group', { name: 'Task 6 details' });
      await detail.waitFor();
      await page.waitForFunction(() => { const box = document.querySelector('[aria-label="Task 6 details"]').getBoundingClientRect(); return box.bottom > 0 && box.top < innerHeight; });
    } finally { await context.close(); }
  }, 60000);

  it('keeps 44px targets for every tile control on a phone', async () => {
    const { context, page } = await open('wall', 390, { touch: true });
    try {
      const small = await page.locator('.orw-actions button, .orw-summary button').evaluateAll(nodes => nodes
        .map(node => ({ label: node.getAttribute('aria-label') || node.textContent, height: node.getBoundingClientRect().height }))
        .filter(box => box.height < 43.5));
      expect(small).toEqual([]);
    } finally { await context.close(); }
  }, 60000);

  it.each([[1100, 'dark'], [390, 'dark'], [1100, 'light']])('saves wall screenshots at %ipx (%s)', async (width, theme) => {
    if (!shotsDir) return;
    for (const scenario of ['wall', 'wallLook']) {
      const { context, page } = await open(scenario, width, { theme, touch: width < 500, height: 900 });
      try {
        await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; } html, body, #root { height: auto !important; overflow: visible !important; } #root > div { height: auto !important; min-height: 100vh; } .orchestra-view { overflow: visible !important; }' });
        await page.locator('.orw').screenshot({ path: `${shotsDir}/results-${scenario}-${width}-${theme}.png`, style: 'padding:8px' });
      } finally { await context.close(); }
    }
  }, 120000);

  describe('where a thread opens', () => {
    const positions = page => page.evaluate(() => {
      const view = document.querySelector('.orchestra-view');
      const box = selector => { const node = document.querySelector(selector); return node ? node.getBoundingClientRect() : null; };
      const buttons = [...document.querySelectorAll('.orc-plan-actions button')].map(node => ({ label: node.textContent, top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom }));
      const frame = view.getBoundingClientRect();
      return { frameTop: frame.top, frameBottom: frame.bottom, scrollTop: view.scrollTop, maxScroll: view.scrollHeight - view.clientHeight, plan: box('.orc-build'), buttons };
    });

    it.each([[390, true, 480], [1100, false, 300]])('opens a plan that waits for Start with the plan, Start and Change plan in view at %ipx', async (width, touch, height) => {
      const { context, page } = await open('proposed', width, { touch, height });
      try {
        await page.waitForTimeout(400);
        const seen = await positions(page);
        expect(seen.maxScroll).toBeGreaterThan(40);
        expect(seen.buttons.map(button => button.label).slice(0, 2)).toEqual(['Start', 'Change plan']);
        expect(seen.buttons.slice(0, 2).every(button => button.top >= seen.frameTop && button.bottom <= seen.frameBottom)).toBe(true);
        expect(seen.plan.top - seen.frameTop).toBeLessThan(40);
      } finally { await context.close(); }
    }, 60000);

    it('lets the reader scroll away from the plan without pulling them back', async () => {
      const { context, page } = await open('proposed', 390, { touch: true, height: 480 });
      try {
        await page.waitForTimeout(300);
        await page.evaluate(() => { const view = document.querySelector('.orchestra-view'); view.scrollTop = view.scrollHeight; });
        await page.waitForTimeout(600);
        const seen = await positions(page);
        expect(Math.round(seen.scrollTop)).toBe(Math.round(seen.maxScroll));
      } finally { await context.close(); }
    }, 60000);

    it.each(['running', 'finished'])('still opens a %s thread at the bottom', async scenario => {
      const { context, page } = await open(scenario, 390, { touch: true, height: 480 });
      try {
        await page.waitForTimeout(400);
        const seen = await positions(page);
        expect(seen.maxScroll).toBeGreaterThan(40);
        expect(Math.round(seen.scrollTop)).toBe(Math.round(seen.maxScroll));
      } finally { await context.close(); }
    }, 60000);
  });
});
