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
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './src/styles.css';
  import './src/WorkspaceUI.css';
  import './src/ProUI.css';
  import { OrchestraView } from './src/components/OrchestraView';
  import { buildOrchestraGraph } from './src/utils/orchestraGraph';
  import { TEAM_START_TEXT, normalizeTeam, teamResultsText } from './src/utils/orchestraTeam';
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
  const [name = 'proposed', pane] = location.hash.slice(1).split('@');
  const scenario = scenarios[name];
  const { steps, flow } = buildOrchestraGraph({ messages: scenario.messages });
  createRoot(document.getElementById('root')).render(
    <div style={{ height: '100vh', width: pane ? pane + 'px' : '100%', display: 'flex' }}>
      <OrchestraView steps={steps} flow={flow} model="claude-sonnet-4-6" isStreaming={Boolean(scenario.isStreaming)} team={scenario.team} onSend={scenario.interactive ? async () => {} : undefined}
        onSelect={value => { (window.__log ||= []).push(['select', value]); }} />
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

async function open(scenario, width, { theme = 'dark', touch = false, height = 900, pane = 0 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript(mode => { localStorage.setItem('theme', mode); }, theme);
  const page = await context.newPage();
  await page.goto(`${origin}/#${scenario}${pane ? `@${pane}` : ''}`);
  await page.evaluate(mode => document.documentElement.setAttribute('data-theme', mode), theme);
  await page.locator('.orc-tree-task').first().waitFor();
  return { context, page };
}

// Every panel, and the state at the right of its header, must sit inside the canvas column.
const fits = page => page.evaluate(() => {
  const inner = document.querySelector('.orc-inner').getBoundingClientRect();
  const view = document.querySelector('.orchestra-view');
  const outside = [...document.querySelectorAll('.orc-tree-task, .orc-say, .orc-fork, .orc-card, .orc-node')].flatMap(node => {
    const box = node.getBoundingClientRect();
    return box.left < inner.left - 0.5 || box.right > inner.right + 0.5 ? [`${node.className}: ${Math.round(box.left)}–${Math.round(box.right)} outside ${Math.round(inner.left)}–${Math.round(inner.right)}`] : [];
  });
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
    for (const scenario of ['proposed', 'wideProposed', 'running', 'wide']) {
      for (let width = 360; width <= 1300; width += 40) {
        const { context, page } = await open(scenario, width, { touch: width < 500 });
        try {
          const result = await fits(page);
          if (result.outside.length || result.clipped.length || result.sideways) overflowing.push({ scenario, width, ...result });
        } finally { await context.close(); }
      }
    }
    expect(overflowing).toEqual([]);
  }, 180000);

  it.each([880, 520, 400])('keeps every box inside a %ipx pane in a wide window', async pane => {
    for (const scenario of ['proposed', 'wideProposed', 'running', 'wide']) {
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
      await page.getByRole('combobox', { name: 'Agent for task 1' }).selectOption('builder-2');
      await page.getByRole('button', { name: 'Edit task 1' }).click();
      const title = page.getByRole('textbox', { name: 'Task 1 title' });
      await title.fill('Inspect the app');
      const box = await page.locator('.orc-tree-title').nth(1).boundingBox();
      await page.mouse.click(box.x + 20, box.y + 6);
      expect({
        parallel: await page.getByRole('button', { name: 'Run task 1 in parallel' }).getAttribute('aria-pressed'),
        agent: await page.getByRole('combobox', { name: 'Agent for task 1' }).inputValue(),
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
      const small = await page.locator('.orc-tree-task .orc-chip, .orc-tree-task .orc-select, .orc-tree-task .orc-link-btn, .orc-plan-actions .orc-btn').evaluateAll(nodes => nodes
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

  it.each([[880, 'dark'], [880, 'light'], [390, 'dark']])('screenshots at %ipx (%s)', async (width, theme) => {
    if (!shotsDir) return;
    for (const scenario of ['proposed', 'running', 'finished', 'wide']) {
      const { context, page } = await open(scenario, width, { theme, touch: width < 500, height: width < 500 ? 1500 : 1100 });
      try { await page.screenshot({ path: `${shotsDir}/${scenario}-${width}-${theme}.png`, fullPage: true }); } finally { await context.close(); }
    }
  }, 120000);
});
