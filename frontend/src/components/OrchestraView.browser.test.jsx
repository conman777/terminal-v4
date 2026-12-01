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
  scenarios.noTeam = { messages: [request, plan(noAgent(wide))], history: null, edit: true, interactive: true };
  scenarios.teamEdit = { messages: [request, plan(base)], history: members, edit: true, interactive: true };
  scenarios.tenEdit = { messages: [request, plan(tenTasks(false))], history: members10, edit: true, interactive: true };
  const query = new URLSearchParams(location.search);
  const [name = 'proposed', pane] = location.hash.slice(1).split('@');
  const scenario = scenarios[name];
  const { steps, flow } = buildOrchestraGraph({ messages: scenario.messages });
  function Harness() {
    const history = scenario.edit && scenario.history ? normalizeTeam({ members: scenario.history }) : null;
    const thread = useOrchestraThreadTeam('ss-fixture', history);
    const teamEdit = scenario.edit ? { team: thread.team, members: thread.members, agents: catalog, onChange: thread.setMembers } : undefined;
    const [selected, setSelected] = useState(query.has('sel') ? { key: 'p1:task:' + query.get('sel'), label: 'Task ' + (Number(query.get('sel')) + 1) } : null);
    return <OrchestraView steps={steps} flow={flow} model="claude-sonnet-4-6" modelLabel={query.has('plainlead') ? '' : 'Claude Code · Sonnet 4.6'} isStreaming={Boolean(scenario.isStreaming)} team={scenario.edit ? (history ? { members: history.members } : null) : scenario.team} teamEdit={teamEdit} onSend={scenario.interactive ? async () => {} : undefined}
      selectedKey={selected?.key ?? null} onSelect={value => { (window.__log ||= []).push(['select', value]); setSelected(value); }} />;
  }
  createRoot(document.getElementById('root')).render(
    <div style={{ height: '100vh', width: pane ? pane + 'px' : '100%', display: 'flex' }}>
      <Harness />
    </div>);
`;

beforeAll(async () => {
  const out = execFileSync(process.execPath, ['src/test/bundleFixture.mjs'], { cwd: process.cwd(), input: JSON.stringify({ entry: FIXTURE, root: process.cwd() }), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  bundle = JSON.parse(out);
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type) => { res.statusCode = code; res.setHeader('Content-Type', type); res.end(body); };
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

async function open(scenario, width, { theme = 'dark', touch = false, height = 900, pane = 0, select = null, act = '', task = 2 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript(mode => { localStorage.setItem('theme', mode); }, theme);
  const page = await context.newPage();
  await page.goto(`${origin}/${select === null ? '' : `?sel=${select}`}#${scenario}${pane ? `@${pane}` : ''}`);
  await page.evaluate(mode => document.documentElement.setAttribute('data-theme', mode), theme);
  await page.locator('.orc-tree-task').first().waitFor();
  if (act === 'team' || act === 'picker') await page.getByRole('button', { name: /^(Team, \d+ members?|Add a team)$/ }).click();
  // A team at the in-thread limit has no Add a builder button, so its picker menu is the reviewer's.
  if (act === 'picker') await page.getByRole('button', { name: /^(Add a builder|Reviewer)$/ }).first().click();
  if (act === 'menu') await page.getByRole('combobox', { name: `Agent for task ${task}` }).click();
  return { context, page };
}

// Every panel, and the state at the right of its header, must sit inside the canvas column.
const fits = page => page.evaluate(() => {
  const inner = document.querySelector('.orc-inner').getBoundingClientRect();
  const view = document.querySelector('.orchestra-view');
  const docked = document.querySelector('.orc-pane');
  const outside = [...document.querySelectorAll('.orc-tree-task, .orc-say, .orc-fork, .orc-card, .orc-node, .orc-detail, .orc-progress, .orc-modes, .orc-team-panel, .orc-team-btn, .orc-model-list, .orc-model-trigger, .composer-picker-menu, .orc-hint')].filter(node => !docked?.contains(node)).flatMap(node => {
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
    const state = panel.querySelector('.orc-task-state').getBoundingClientRect();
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

  it('never runs past the canvas with the team control or a task menu open, at any pane width', async () => {
    const overflowing = [];
    for (const [scenario, act, task] of [['noTeam', 'team'], ['noTeam', 'menu', 2], ['teamEdit', 'picker'], ['teamEdit', 'menu', 1], ['tenEdit', 'picker'], ['tenEdit', 'menu', 5], ['tenEdit', 'menu', 10]]) {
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

  it('shows a task menu with the lead, a divider and every model when there is no team, and a team menu with its members first', async () => {
    const bare = await open('noTeam', 880, { act: 'menu', task: 1 });
    const teamed = await open('teamEdit', 880, { act: 'menu', task: 1 });
    try {
      const shape = page => page.locator('.orc-model-list').evaluate(list => ({
        groups: [...list.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label')),
        options: [...list.querySelectorAll('[role="option"]')].map(option => option.getAttribute('aria-label')),
        divider: list.querySelectorAll('.orc-model-divider').length,
      }));
      expect([await shape(bare.page), await shape(teamed.page)]).toEqual([
        { groups: ['Lead', 'Other models'], divider: 1, options: ['Lead does it', 'Add Claude Code · Sonnet 5.5 to the team', 'Add Claude Code · Opus 5.5 to the team', 'Add Claude Code · Haiku 5.5 to the team', 'Add Codex · GPT 6.2 to the team', 'Add Codex · GPT 6 Mini with a long descriptive name to the team', 'Add Kimi · K3 to the team'] },
        { groups: ['Team', 'Other models'], divider: 1, options: ['builder-1 · Codex · gpt-6-astra', 'builder-2 · Claude · Sonnet 5.5', 'reviewer · Claude · Sonnet 5.5', 'Add Claude Code · Opus 5.5 to the team', 'Add Claude Code · Haiku 5.5 to the team', 'Add Codex · GPT 6 Mini with a long descriptive name to the team', 'Add Kimi · K3 to the team'] },
      ]);
    } finally { await bare.context.close(); await teamed.context.close(); }
  }, 60000);

  it('gives a task a model from the menu and changes its header at once, across the team control and the plan', async () => {
    const { context, page } = await open('noTeam', 880, { act: 'menu', task: 2 });
    try {
      await page.locator('[role="option"]').filter({ hasText: 'Opus 5.5' }).click();
      const state = async () => ({
        headers: await page.locator('.orc-tree-agent .orc-agent').allTextContents(),
        team: await page.locator('.orc-team-btn > span:last-child').textContent(),
        squares: await page.locator('.orc-team-btn .orc-sq').count(),
        note: await page.locator('.orc-hint[role="status"]').textContent(),
        focus: await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      });
      expect(await state()).toEqual({
        headers: ['Claude Code · Opus 5.5', 'Claude Code · Opus 5.5', 'Claude Code · Opus 5.5', 'Claude Code · Opus 5.5'], team: 'Team · 1', squares: 1,
        note: 'A team runs the whole plan, so the other tasks go to Claude Code · Opus 5.5 too until you pick another model for them.', focus: 'Agent for task 2',
      });
    } finally { await context.close(); }
  }, 60000);

  it('keeps 44px targets for the team control, the task menu and the team picker on a phone', async () => {
    const team = await open('teamEdit', 390, { touch: true, act: 'picker' });
    const menu = await open('teamEdit', 390, { touch: true, act: 'menu', task: 1 });
    try {
      const small = (page, selector) => page.locator(selector).evaluateAll(nodes => nodes
        .map(node => ({ label: node.getAttribute('aria-label') || node.textContent, height: Math.round(node.getBoundingClientRect().height), width: Math.round(node.getBoundingClientRect().width) }))
        .filter(box => box.height < 43.5 || box.width < 43.5));
      expect([
        await small(team.page, '.orc-team-btn, .orc-team-panel .orchestra-team-chip button, .orc-team-panel .composer-picker-trigger, .orc-team-panel .composer-picker-menu button'),
        await small(menu.page, '.orc-model-trigger, .orc-model-option'),
      ]).toEqual([[], []]);
    } finally { await team.context.close(); await menu.context.close(); }
  }, 60000);

  it('opens the menu and picks a model from the keyboard', async () => {
    const { context, page } = await open('teamEdit', 880);
    try {
      const trigger = page.getByRole('combobox', { name: 'Agent for task 1' });
      await trigger.focus();
      await page.keyboard.press('ArrowDown');
      const first = await page.evaluate(() => document.activeElement?.getAttribute('data-value'));
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      expect({ first, value: await trigger.getAttribute('data-value'), closed: await page.locator('.orc-model-list').count(), focus: await page.evaluate(() => document.activeElement?.getAttribute('aria-label')) })
        .toEqual({ first: 'builder-2', value: 'reviewer', closed: 0, focus: 'Agent for task 1' });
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
      await page.getByRole('button', { name: 'Run task 1 in parallel' }).click();
      await page.getByRole('combobox', { name: 'Agent for task 1' }).click();
      await page.locator('[role="option"][data-value="builder-2"]').click();
      await page.getByRole('button', { name: 'Edit task 1' }).click();
      const title = page.getByRole('textbox', { name: 'Task 1 title' });
      await title.fill('Inspect the app');
      const box = await page.locator('.orc-tree-title').nth(1).boundingBox();
      await page.mouse.click(box.x + 20, box.y + 6);
      expect({
        parallel: await page.getByRole('button', { name: 'Run task 1 in parallel' }).getAttribute('aria-pressed'),
        agent: await page.getByRole('combobox', { name: 'Agent for task 1' }).getAttribute('data-value'),
        title: await title.inputValue(),
        selected: (await page.evaluate(() => window.__log)).at(-1),
      }).toEqual({ parallel: 'false', agent: 'builder-2', title: 'Inspect the app', selected: ['select', { key: expect.stringMatching(/:task:1$/), label: 'Task 2 · Review relevant UI code and conventions' }] });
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
      const small = await page.locator('.orc-tree-task .orc-chip, .orc-tree-task .orc-model-trigger, .orc-tree-task .orc-link-btn, .orc-plan-actions .orc-btn').evaluateAll(nodes => nodes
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
      const state = async () => ({
        mode: await page.getByRole('radio', { checked: true }).textContent(),
        pressed: (await page.getByRole('button', { name: /^Run task \d+ in parallel$/ }).evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-pressed')))).join(''),
        hint: await page.getByText('Agents work in separate copies').count(),
      });
      const smart = await state();
      await page.getByRole('radio', { name: 'One at a time' }).click();
      const sequential = await state();
      await page.getByRole('radio', { name: 'All at once' }).click();
      const parallel = await state();
      await page.getByRole('button', { name: 'Run task 2 in parallel' }).click();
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

  // The canvas scrolls and follows its newest content, so each shot lets it grow to its full height and starts at the top.
  const shoot = async (page, path) => {
    await page.addStyleTag({ content: 'html, body, #root { height: auto !important; overflow: visible !important; } #root > div { height: auto !important; min-height: 100vh; } .orchestra-view { overflow: visible !important; } .orc-pane { overflow: visible !important; }' });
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

  it.each([[1100, 'dark'], [390, 'dark']])('saves team screenshots at %ipx (%s)', async (width, theme) => {
    if (!shotsDir) return;
    const options = { theme, touch: width < 500, height: 900 };
    const bare = await open('noTeam', width, options);
    try { await shoot(bare.page, `${shotsDir}/team-no-team-${width}-${theme}.png`); } finally { await bare.context.close(); }
    const team = await open('teamEdit', width, { ...options, act: 'picker' });
    try { await shoot(team.page, `${shotsDir}/team-control-open-${width}-${theme}.png`); } finally { await team.context.close(); }
    const menu = await open('noTeam', width, { ...options, act: 'menu', task: 2 });
    try { await shoot(menu.page, `${shotsDir}/team-task-menu-${width}-${theme}.png`); } finally { await menu.context.close(); }
    const teamMenu = await open('teamEdit', width, { ...options, act: 'menu', task: 1 });
    try { await shoot(teamMenu.page, `${shotsDir}/team-task-menu-with-team-${width}-${theme}.png`); } finally { await teamMenu.context.close(); }
  }, 120000);

  it.each([[880, 'dark'], [880, 'light'], [390, 'dark']])('screenshots at %ipx (%s)', async (width, theme) => {
    if (!shotsDir) return;
    for (const scenario of ['proposed', 'running', 'finished', 'wide']) {
      const { context, page } = await open(scenario, width, { theme, touch: width < 500, height: width < 500 ? 1500 : 1100 });
      try { await page.screenshot({ path: `${shotsDir}/${scenario}-${width}-${theme}.png`, fullPage: true }); } finally { await context.close(); }
    }
  }, 120000);
});
