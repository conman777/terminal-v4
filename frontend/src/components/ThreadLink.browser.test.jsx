import { mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchSharedChromium } from '../test/sharedChromium';

// Real-Chromium check of "Copy link": the thread menu row (desktop sidebar and phone header) and the Orchestra
// canvas button. With V4_ORCHESTRA_SHOTS_DIR set it also writes screenshots.
let browser, server, origin, bundle;
const shotsDir = process.env.V4_ORCHESTRA_SHOTS_DIR || '';
const SESSION = 'ss-0c4e8a1b-77d2-4f3a-9a10-5b6c7d8e9f01';

const FIXTURE = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './src/styles.css';
  import './src/WorkspaceUI.css';
  import './src/ProUI.css';
  import { ThemeProvider } from './src/contexts/ThemeContext';
  import ThreadsSidebar from './src/components/ThreadsSidebar';
  import { MobileHeader } from './src/components/MobileHeader';
  import { OrchestraView } from './src/components/OrchestraView';
  import { buildOrchestraGraph } from './src/utils/orchestraGraph';
  const card = value => '\`\`\`orchestra\\n' + JSON.stringify(value) + '\\n\`\`\`';
  const t = (id, topic) => ({ id, title: topic, runtime: 'v4', cwd: '/repo', updatedAt: '2026-03-05T18:00:00.000Z', thread: { topic, projectPath: '/repo' } });
  const sessions = [t('${SESSION}', 'Alpha conversation about layout'), t('ss-other', 'Bravo fork of alpha')];
  const groups = [{ projectName: 'Repo', projectPath: '/repo', sessions }];
  const noop = () => {};
  const scenario = new URLSearchParams(location.search).get('s');
  const plan = { role: 'assistant', content: 'I will review the interface and fix what I find.\\n' + card({ type: 'plan', tasks: [
    { title: 'Inspect the app and identify UI issues', parallel: true }, { title: 'Review relevant UI code', parallel: true }, { title: 'Fix verified issues' } ] }), messageId: 'p1' };
  const { steps, flow } = buildOrchestraGraph({ messages: [{ role: 'user', content: 'fix the UI issues', messageId: 'u0' }, plan] });
  function App() {
    if (scenario === 'orchestra') return <div style={{ height: '100vh', display: 'flex' }}><OrchestraView steps={steps} flow={flow} sessionId="${SESSION}" model="claude-sonnet-4-6" modelLabel="Claude Code · Sonnet 4.6" onSend={noop} onSelect={noop} /></div>;
    if (scenario === 'phone') return <ThemeProvider><MobileHeader activeSessions={sessions} activeSessionId="${SESSION}" onSelectSession={noop} onCreateSession={noop} onRenameSession={noop} onCloseSession={noop}
      projects={[]} onFolderSelect={noop} mobileView="terminal" onViewChange={noop} sessionActivity={{}} sessionsGroupedByProject={groups} sessionAiTypes={{}} /></ThemeProvider>;
    return <ThemeProvider><div style={{ width: 300, height: '100vh' }}><ThreadsSidebar isCollapsed={false} workspacePath="/repo" onToggle={noop} projects={[]} sessionsGroupedByProject={groups} pinnedSessions={[]} archivedSessions={[]}
      activeSessionId="${SESSION}" sessionActivity={{}} onSelectSession={noop} /></div></ThemeProvider>;
  }
  createRoot(document.getElementById('root')).render(<App />);
`;

beforeAll(async () => {
  const out = execFileSync(process.execPath, ['src/test/bundleFixture.mjs'], { cwd: process.cwd(), input: JSON.stringify({ entry: FIXTURE, root: process.cwd() }), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  bundle = JSON.parse(out);
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type = 'application/json') => { res.statusCode = code; res.setHeader('Content-Type', type); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (url.pathname === '/fixture.js') return send(200, bundle.find(file => file.path.endsWith('.js')).text, 'text/javascript');
    if (url.pathname === '/fixture.css') return send(200, bundle.find(file => file.path.endsWith('.css')).text, 'text/css');
    if (url.pathname.startsWith('/api/')) return send(200, []);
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

async function open(scenario, width, { touch = false, height = 800 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript(() => {
    localStorage.setItem('theme', 'dark');
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__copied.push(text); } } });
  });
  const page = await context.newPage();
  await page.goto(`${origin}/?s=${scenario}`);
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  return { context, page };
}

const copied = page => page.evaluate(() => window.__copied);
const noSideways = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

describe('Copy link in a real browser', () => {
  it('pins a shortcut and opens the selected thread in a separate browser window', async () => {
    const { context, page } = await open('sidebar', 1100);
    try {
      const menu = page.getByRole('button', { name: 'Thread actions for Alpha conversation about layout' });
      await menu.click();
      await page.getByRole('menuitem', { name: 'Pinned groups…' }).click();
      await page.getByLabel('New group name').fill('Launch');
      await page.getByRole('button', { name: 'Create and pin' }).click();
      await page.getByRole('button', { name: 'Launch / Alpha conversation about layout' }).waitFor();
      await menu.click();
      const [popup] = await Promise.all([
        context.waitForEvent('page', { timeout: 5000 }),
        page.getByRole('menuitem', { name: 'Open in new window' }).click(),
      ]);
      await popup.waitForLoadState();
      expect([page.url(), popup.url(), await popup.evaluate(() => window.opener === null)])
        .toEqual([`${origin}/?s=sidebar`, `${origin}/?s=sidebar&thread=${SESSION}`, true]);
    } finally { await context.close(); }
  }, 60000);

  it('desktop 1100: the thread menu copies the link and confirms inside the row', async () => {
    const { context, page } = await open('sidebar', 1100);
    try {
      await page.getByRole('button', { name: 'Thread actions for Alpha conversation about layout' }).click();
      const item = page.getByRole('menuitem', { name: 'Copy link' });
      const box = await item.boundingBox();
      expect(box.x >= 0 && box.x + box.width <= 1100 && box.y >= 0 && box.y + box.height <= 800).toBe(true);
      if (shotsDir) await page.screenshot({ path: `${shotsDir}/link-thread-menu-1100-dark.png` });
      await item.click();
      await page.getByRole('status').filter({ hasText: 'Link copied' }).waitFor();
      expect(await copied(page)).toEqual([`${origin}/?s=sidebar&thread=${SESSION}`]);
      const row = await page.locator(`[data-thread-id="${SESSION}"]`).boundingBox();
      const note = await page.getByText('Link copied').boundingBox();
      expect(note.x + note.width <= row.x + row.width + 1).toBe(true);
      expect(await noSideways(page)).toBe(true);
      if (shotsDir) await page.screenshot({ path: `${shotsDir}/link-thread-menu-copied-1100-dark.png` });
    } finally { await context.close(); }
  }, 60000);

  it('phone 390: More actions copies the open thread link and confirms', async () => {
    const { context, page } = await open('phone', 390, { touch: true, height: 844 });
    try {
      await page.getByRole('button', { name: 'More actions', exact: true }).click();
      const item = page.getByRole('button', { name: 'Copy link', exact: true });
      const box = await item.boundingBox();
      expect(box.height >= 40 && box.x >= 0 && box.x + box.width <= 390).toBe(true);
      if (shotsDir) await page.screenshot({ path: `${shotsDir}/link-thread-menu-390-dark.png` });
      await item.click();
      await page.getByRole('status').filter({ hasText: 'Link copied' }).waitFor();
      expect(await copied(page)).toEqual([`${origin}/?s=phone&thread=${SESSION}`]);
      expect(await noSideways(page)).toBe(true);
    } finally { await context.close(); }
  }, 60000);

  it.each([[1100, false], [390, true]])('Orchestra at %ipx: the icon button sits at the top of the canvas, shifts nothing and copies the link', async (width, touch) => {
    const { context, page } = await open('orchestra', width, { touch, height: touch ? 844 : 800 });
    try {
      const button = page.getByRole('button', { name: 'Copy link to this thread' });
      await button.waitFor();
      const canvas = await page.getByRole('region', { name: 'Orchestra canvas' }).boundingBox();
      const box = await button.boundingBox();
      const firstNode = await page.locator('.orc-inner > *').first().boundingBox();
      expect(box.x >= canvas.x && box.x + box.width <= canvas.x + canvas.width && box.y >= canvas.y && box.y + box.height <= canvas.y + 28).toBe(true);
      expect(firstNode.y >= canvas.y + 28).toBe(true);
      if (touch) {
        const hit = await button.evaluate(node => { const a = getComputedStyle(node, '::after'); return [parseFloat(a.width), parseFloat(a.height)]; });
        expect(hit.every(size => size >= 44)).toBe(true);
      }
      if (shotsDir) await page.screenshot({ path: `${shotsDir}/link-orchestra-button-${width}-dark.png` });
      await button.click();
      await page.getByRole('status').filter({ hasText: 'Link copied' }).waitFor();
      expect(await copied(page)).toEqual([`${origin}/?s=orchestra&thread=${SESSION}`]);
      expect(await noSideways(page)).toBe(true);
      if (shotsDir) await page.screenshot({ path: `${shotsDir}/link-orchestra-button-copied-${width}-dark.png` });
    } finally { await context.close(); }
  }, 60000);
});
