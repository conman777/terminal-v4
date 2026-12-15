import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchSharedChromium } from '../test/sharedChromium';

// The Shelf and the Later / Wrap up swipe in a real browser. Set V4_BROWSER_ENGINE=webkit and V4_WEBKIT_EXECUTABLE to
// run the mouse and trackpad cases in WebKit (touch needs Chromium's CDP, so those cases are skipped there).
const webkitRun = process.env.V4_BROWSER_ENGINE === 'webkit';
let browser, server, origin, bundle;
let orderState = { revision: 0, projects: {} };

async function launchBrowser() {
  if (!webkitRun) return launchSharedChromium();
  const { webkit } = await import('@playwright/test');
  return webkit.launch({ executablePath: process.env.V4_WEBKIT_EXECUTABLE });
}

beforeAll(async () => {
  const fixture = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import './src/styles.css';
    import './src/WorkspaceUI.css';
    import './src/ProUI.css';
    import { ThemeProvider } from './src/contexts/ThemeContext';
    import ThreadsSidebar from './src/components/ThreadsSidebar';
    import { MobileDrawer } from './src/components/MobileDrawer';
    const quiet = { supported: true, snoozed: false, requiresAttention: false, settlementSupported: true, settled: false, canSettle: true };
    const make = (id, topic, extra = {}) => ({
      id, title: topic, runtime: 'claude', status: 'idle', cwd: '/repo', updatedAt: '2026-03-05T18:00:00.000Z',
      thread: { topic, projectPath: '/repo', lastActivityAt: '2026-03-05T18:00:00.000Z', ...extra.thread }, threadLifecycle: { ...quiet, ...extra.threadLifecycle }, ...extra.session,
    });
    const initial = () => [
      make('ss-a', 'Alpha conversation about layout'),
      make('ss-b', 'Bravo fork of alpha', { session: { runtime: 'codex' } }),
      make('ss-c', 'Charlie delegated child task', { threadLifecycle: { settlementSupported: false, canSettle: false } }),
      make('ss-d', 'Delta running job', { session: { status: 'running', isBusy: true }, threadLifecycle: { canSettle: false } }),
      make('ss-e', 'Echo back later', { threadLifecycle: { snoozed: true, snoozedUntilMs: Date.now() + 30 * 60 * 1000 } }),
      make('ss-f', 'Foxtrot wrapped up', { session: { status: 'completed' }, thread: { lastActivityAt: '2026-03-04T18:00:00.000Z' }, threadLifecycle: { settled: true, canSettle: false } }),
      make('ss-g', 'Golf archived', { thread: { archived: true, lastActivityAt: '2026-03-03T18:00:00.000Z' } }),
    ];
    const apply = (item, update) => {
      const next = { ...item, thread: { ...item.thread }, threadLifecycle: { ...item.threadLifecycle } };
      if (update.snoozeForSeconds) Object.assign(next.threadLifecycle, { snoozed: true, snoozedUntilMs: Date.now() + update.snoozeForSeconds * 1000, settled: false });
      if (update.wakeSnooze) next.threadLifecycle.snoozed = false;
      if (update.settled === true) { next.status = 'completed'; Object.assign(next.threadLifecycle, { settled: true, canSettle: false }); }
      if (update.settled === false) Object.assign(next.threadLifecycle, { settled: false, canSettle: true });
      return next;
    };
    window.__log = [];
    const hash = location.hash;
    function App() {
      const [list, setList] = useState(initial);
      const patch = (id, change) => setList(items => items.map(item => (item.id === id ? { ...item, thread: { ...item.thread, ...change } } : item)));
      const metadata = async (id, update) => {
        window.__log.push('meta:' + id + ':' + JSON.stringify(update));
        if (hash === '#failwrap' && update.settled === true) { await new Promise(resolve => setTimeout(resolve, 50)); throw new Error('Synthetic wrap-up failure'); }
        setList(items => items.map(item => (item.id === id ? apply(item, update) : item))); return {}; };
      const live = list.filter(item => !item.thread.archived);
      const common = {
        activeSessionId: hash === '#open' ? 'ss-e' : '', sessionActivity: { 'ss-d': { isBusy: true, busySince: Date.now() } },
        sessionsGroupedByProject: [{ projectName: 'Repo', projectPath: '/repo', sessions: live }],
        onSelectSession: id => window.__log.push('select:' + id),
        onPinSession: id => { window.__log.push('pin:' + id); patch(id, { pinned: true }); },
        onUnpinSession: id => { window.__log.push('unpin:' + id); patch(id, { pinned: false }); },
        onArchiveSession: id => { window.__log.push('archive:' + id); patch(id, { archived: true }); },
        onUnarchiveSession: id => { window.__log.push('unarchive:' + id); patch(id, { archived: false }); },
        onUpdateThreadMetadata: metadata,
      };
      const noop = () => {};
      if (hash === '#phone') {
        return <MobileDrawer isOpen onClose={() => window.__log.push('close')} onCreateSession={noop} projects={[]} onViewChange={noop}
          activeSessions={live} archivedSessions={list.filter(item => item.thread.archived)} {...common} />;
      }
      return <ThemeProvider><div style={{ width: hash === '#narrow' ? '100%' : hash === '#w250' ? 250 : 300, height: '100vh' }}><ThreadsSidebar
        isCollapsed={false} workspacePath="/repo" onToggle={noop} projects={[]} pinnedSessions={live.filter(item => item.thread.pinned)} archivedSessions={list.filter(item => item.thread.archived)}
        onTopicChange={noop} onCloseSession={noop} onCreateSession={noop} onCloseProject={noop} onAddProject={noop} onOpenSettings={noop} onTogglePreview={noop} onToggleFileManager={noop} logout={noop} {...common} /></div></ThemeProvider>;
    }
    createRoot(document.getElementById('root')).render(<App />);
  `;
  const out = execFileSync(process.execPath, ['-e', `require('esbuild').build({stdin:{contents:process.argv[1],resolveDir:process.cwd(),loader:'jsx'},bundle:true,write:false,outdir:'out',format:'iife',jsx:'automatic',loader:{'.css':'css','.svg':'dataurl','.png':'dataurl','.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'},define:{'import.meta.env.VITE_API_URL':'""','import.meta.env.DEV':'false','import.meta.env.MODE':'"test"','import.meta.env.BASE_URL':'"/"','import.meta.env.PROD':'true'},logLevel:'error'}).then(r=>process.stdout.write(JSON.stringify(r.outputFiles.map(f=>({path:f.path,text:f.text})))))`, fixture], { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  bundle = JSON.parse(out);
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type = 'application/json') => { res.statusCode = code; res.setHeader('Content-Type', type); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (url.pathname === '/fixture.js') return send(200, bundle.find(f => f.path.endsWith('.js')).text, 'text/javascript');
    if (url.pathname === '/fixture.css') return send(200, bundle.find(f => f.path.endsWith('.css')).text, 'text/css');
    if (url.pathname === '/api/thread-order' && req.method === 'GET') return send(200, orderState);
    if (url.pathname === '/api/thread-order' && req.method === 'PUT') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const input = JSON.parse(body);
        if (input.expectedRevision !== orderState.revision) return send(409, { error: 'stale', current: orderState });
        orderState = { revision: orderState.revision + 1, projects: { ...orderState.projects, [input.projectPath]: input.order } };
        send(200, orderState);
      });
      return;
    }
    if (url.pathname === '/api/thread-lineage') return send(200, { links: [] });
    if (url.pathname === '/api/workspace/tasks') return send(200, { tasks: [], schedules: [] });
    if (url.pathname.startsWith('/api/')) return send(200, []);
    send(200, '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>', 'text/html');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
}, 60000);

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

const log = page => page.evaluate(() => window.__log);
const metaLog = async page => (await log(page)).filter(entry => entry.startsWith('meta:'));
const rowBox = (page, id) => page.locator(`[data-thread-id="${id}"]`).first().boundingBox();
const settle = (page, ms = 450) => page.waitForTimeout(ms);
const noOverflow = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
// Two held-open buttons take 160px, but never more than 62% of a narrow row.
const expectedHold = (page, id) => page.evaluate(rowId => Math.min(160, Math.max(88, Math.round(document.querySelector(`.threads-session-item[data-thread-id="${rowId}"]`).parentElement.getBoundingClientRect().width * 0.62))), id);
const rowState = (page, id) => page.evaluate(rowId => {
  const row = document.querySelector(`.threads-session-item[data-thread-id="${rowId}"]`);
  return { transform: (row?.style.transform ?? '').replace(/translate3d\((-?\d+)px.*/, 'x$1'), phase: row?.parentElement.dataset.phase ?? null, buttons: [...(row?.querySelectorAll('.threads-swipe-action button') ?? [])].map(button => button.textContent) };
}, id);

async function openPage(context, hash = '', ready = '.threads-recent .threads-session-topic') {
  const page = await context.newPage();
  await page.goto(`${origin}/${hash}`);
  await page.locator(ready).first().waitFor();
  await page.waitForTimeout(250);
  return page;
}
async function mouseDrag(page, from, to, { stepPx = 2, stepMs = 8, release = true } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / stepPx));
  for (let i = 1; i <= steps; i += 1) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    await page.waitForTimeout(stepMs);
  }
  if (release) await page.mouse.up();
}
async function wheelLeft(page, box, events) {
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < events; i += 1) { await page.mouse.wheel(14, 0); await page.waitForTimeout(14); }
}
async function touchPath(page, points, { stepMs = 22, release = true } = {}) {
  const cdp = page.__cdp || (page.__cdp = await page.context().newCDPSession(page));
  const send = (type, point) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [{ x: Math.round(point.x), y: Math.round(point.y) }] : [] });
  await send('touchStart', points[0]);
  for (const point of points.slice(1)) { await send('touchMove', point); await page.waitForTimeout(stepMs); }
  if (release) await send('touchEnd');
}
const line = (from, to, steps = 12) => Array.from({ length: steps + 1 }, (_, i) => ({ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }));

describe('the swipe left choices with a mouse and a trackpad', () => {
  it('a partial mouse drag holds Later and Wrap up open; tapping elsewhere closes them; a click after the swipe does not open the thread', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      const box = await rowBox(page, 'ss-a');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y: y + 1 });
      await page.getByRole('button', { name: 'Later' }).waitFor();
      await settle(page, 300);
      const hold = await expectedHold(page, 'ss-a');
      expect(await rowState(page, 'ss-a')).toEqual({ transform: `x-${hold}`, phase: 'open', buttons: ['Later', 'Wrap up'] });
      const [later, wrap] = await Promise.all([page.getByRole('button', { name: 'Later' }).boundingBox(), page.getByRole('button', { name: 'Wrap up' }).boundingBox()]);
      expect([Math.round(later.width), wrap.width >= hold / 2 - 1, later.x < wrap.x, later.height >= 36]).toEqual([Math.round(hold / 2), true, true, true]);
      expect(await metaLog(page)).toEqual([]);
      await page.mouse.click(box.x + 30, 550);
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));
      expect(await log(page)).toEqual([]);
      await mouseDrag(page, { x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y });
      await page.mouse.click(box.x + 20, y);
      expect(await log(page)).toEqual([]);
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));
      await settle(page, 450);
      await page.mouse.click(box.x + 40, y);
      expect(await log(page)).toEqual(['select:ss-a']);
    } finally { await context.close(); }
  }, 60000);

  it.each(['', '#w250'])('a full mouse drag that stays inside the window commits Wrap up (sidebar %s)', async hash => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context, hash);
      const box = await rowBox(page, 'ss-b');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width - 4, y }, { x: 1, y: y + 1 }, { stepPx: 3 });
      await page.waitForFunction(() => !document.querySelector('.threads-recent [data-thread-id="ss-b"]'), null, { timeout: 5000 });
      expect(await metaLog(page)).toEqual(['meta:ss-b:{"settled":true}']);
    } finally { await context.close(); }
  }, 60000);

  it('a full mouse drag commits Wrap up, with a 5 second Undo', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      const box = await rowBox(page, 'ss-b');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.9, y }, { x: box.x + box.width * 0.9 - 250, y: y + 1 });
      await page.waitForFunction(() => !document.querySelector('.threads-recent [data-thread-id="ss-b"]'));
      expect(await metaLog(page)).toEqual(['meta:ss-b:{"settled":true}']);
      await page.getByRole('status').filter({ hasText: 'Thread wrapped up' }).waitFor();
      await page.getByRole('button', { name: 'Undo' }).click();
      await page.waitForFunction(() => document.querySelector('.threads-recent [data-thread-id="ss-b"]'));
      expect(await metaLog(page)).toEqual(['meta:ss-b:{"settled":true}', 'meta:ss-b:{"settled":false}']);
    } finally { await context.close(); }
  }, 60000);

  it('a partial trackpad swipe holds the buttons open and a long one commits', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      const box = await rowBox(page, 'ss-a');
      await wheelLeft(page, box, 9);
      await page.getByRole('button', { name: 'Wrap up' }).waitFor();
      await settle(page, 400);
      expect(await rowState(page, 'ss-a')).toEqual({ transform: `x-${await expectedHold(page, 'ss-a')}`, phase: 'open', buttons: ['Later', 'Wrap up'] });
      expect(await noOverflow(page)).toBe(true);
      await page.mouse.click(box.x + 30, 550);
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));
      const next = await rowBox(page, 'ss-b');
      await wheelLeft(page, next, 26);
      await page.waitForFunction(() => !document.querySelector('.threads-recent [data-thread-id="ss-b"]'), null, { timeout: 4000 });
      expect(await metaLog(page)).toEqual(['meta:ss-b:{"settled":true}']);
    } finally { await context.close(); }
  }, 60000);

  it('Later opens a small menu, sends the chosen time, and the thread moves into Later with an Undo', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      expect(await page.getByRole('tab', { name: /^Later,/ }).getAttribute('aria-label')).toMatch(/^Later, 1 thread/);
      const box = await rowBox(page, 'ss-a');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y });
      await page.getByRole('button', { name: 'Later' }).click();
      const menu = page.getByRole('menu', { name: 'Bring it back' });
      await menu.waitFor();
      const labels = await menu.getByRole('menuitem').evaluateAll(items => items.map(item => item.querySelector('span')?.textContent));
      expect(labels.slice(0, 2)).toEqual(['In 1 hour', 'In 3 hours']);
      expect(labels).toContain('Tomorrow morning');
      expect(labels.at(-1)).toBe('Pick a time…');
      expect(await rowState(page, 'ss-a')).toMatchObject({ phase: 'open' });
      await menu.getByRole('menuitem', { name: /In 1 hour/ }).click();
      await page.waitForFunction(() => !document.querySelector('.threads-recent [data-thread-id="ss-a"]'));
      expect(await metaLog(page)).toEqual(['meta:ss-a:{"snoozeForSeconds":3600}']);
      await page.getByRole('status').filter({ hasText: 'Back later' }).waitFor();
      expect(await page.getByRole('tab', { name: /^Later,/ }).getAttribute('aria-label')).toMatch(/^Later, 2 threads/);
      await page.getByRole('button', { name: 'Undo' }).click();
      await page.waitForFunction(() => document.querySelector('.threads-recent [data-thread-id="ss-a"]'));
      expect(await metaLog(page)).toEqual(['meta:ss-a:{"snoozeForSeconds":3600}', 'meta:ss-a:{"wakeSnooze":true}']);
    } finally { await context.close(); }
  }, 60000);

  it('the in-menu picker rejects a time that is too far away, and a running thread can still go Later but not Archive', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      await page.getByRole('button', { name: 'Working (1)' }).click();
      const box = await rowBox(page, 'ss-d');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y });
      await page.getByRole('button', { name: 'Archive' }).click();
      await page.getByRole('status').filter({ hasText: 'Stop the thread first' }).waitFor();
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));
      await mouseDrag(page, { x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y });
      await page.getByRole('button', { name: 'Later' }).click();
      await page.getByRole('menuitem', { name: 'Pick a time…' }).click();
      await page.getByLabel('Bring it back at').fill('2999-01-01T09:00');
      await page.getByRole('button', { name: 'Set', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'between 1 minute and 30 days' }).waitFor();
      expect(await metaLog(page)).toEqual([]);
      const soon = await page.evaluate(() => { const d = new Date(Date.now() + 2 * 3600 * 1000); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; });
      await page.getByLabel('Bring it back at').fill(soon);
      await page.getByRole('button', { name: 'Set', exact: true }).click();
      await page.waitForFunction(() => window.__log.some(entry => entry.startsWith('meta:ss-d:')));
      const [entry] = await metaLog(page);
      const seconds = JSON.parse(entry.slice('meta:ss-d:'.length)).snoozeForSeconds;
      expect(seconds).toBeGreaterThan(2 * 3600 - 120);
      expect(seconds).toBeLessThanOrEqual(2 * 3600);
    } finally { await context.close(); }
  }, 60000);

  it('an honest Archive replaces Wrap up when the server cannot wrap the thread up', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      const box = await rowBox(page, 'ss-c');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y });
      await page.getByRole('button', { name: 'Archive' }).waitFor();
      expect(await rowState(page, 'ss-c')).toMatchObject({ buttons: ['Later', 'Archive'] });
      await mouseDrag(page, { x: box.x + 50, y }, { x: box.x + 50 - 200, y });
      await page.waitForFunction(() => !document.querySelector('.threads-recent [data-thread-id="ss-c"]'));
      expect((await log(page)).filter(entry => /archive|meta/.test(entry))).toEqual(['archive:ss-c']);
    } finally { await context.close(); }
  }, 60000);

  it('a vertical mouse drag still reorders', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      orderState = { revision: 0, projects: {} };
      const page = await openPage(context);
      const c = await rowBox(page, 'ss-c');
      const a = await rowBox(page, 'ss-a');
      await mouseDrag(page, { x: c.x + 60, y: c.y + c.height / 2 }, { x: c.x + 60, y: a.y + 3 });
      await page.waitForFunction(() => document.querySelector('.threads-recent .threads-session-topic').textContent.startsWith('Charlie'));
      expect(orderState.projects['/repo'].slice(0, 4)).toEqual(['ss-c', 'ss-a', 'ss-b', 'ss-d']);
      expect((await log(page)).filter(entry => /archive|pin|select|meta/.test(entry))).toEqual([]);
    } finally { await context.close(); }
  }, 60000);

  it('swipe right still pins', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      const b = await rowBox(page, 'ss-b');
      await mouseDrag(page, { x: b.x + 30, y: b.y + b.height / 2 }, { x: b.x + b.width * 0.85, y: b.y + b.height / 2 });
      await page.waitForFunction(() => window.__log.includes('pin:ss-b'));
    } finally { await context.close(); }
  }, 60000);
});

describe('the Active, Later and Done tabs on desktop', () => {
  it('sit still under the search with a count each; Later is soonest back first with a time; Done holds wrapped up and archived', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      expect(await page.evaluate(() => document.querySelector('.threads-shelf-bar, .threads-shelf-panel'))).toBeNull();
      const tabs = page.getByRole('tablist', { name: 'Thread lists' });
      const [tabsBox, searchBox, treeBox] = await Promise.all([tabs.boundingBox(), page.locator('.pro-sidebar-search').boundingBox(), page.locator('.pro-sidebar-tree').boundingBox()]);
      expect([tabsBox.y >= searchBox.y + searchBox.height - 1, tabsBox.y + tabsBox.height <= treeBox.y + 1, tabsBox.width <= 300]).toEqual([true, true, true]);
      expect(await page.getByRole('tab').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))).toEqual(['Active, 4 threads', 'Later, 1 thread, one is due back within the hour', 'Done, 2 threads']);
      await page.locator('.pro-sidebar-tree').evaluate(node => { node.scrollTop = 400; });
      expect((await tabs.boundingBox()).y).toBe(tabsBox.y);
      await page.getByRole('tab', { name: /^Later,/ }).click();
      expect(await page.getByRole('tabpanel', { name: 'Later threads' }).locator('.shelf-time').first().textContent()).toMatch(/^in (29|30)m$/);
      await page.getByRole('tab', { name: /^Done,/ }).click();
      expect(await page.locator('.shelf-row').evaluateAll(rows => rows.map(row => [row.dataset.threadId, row.dataset.shelfKind]))).toEqual([['ss-f', 'wrapped'], ['ss-g', 'archived']]);
      expect(await noOverflow(page)).toBe(true);
    } finally { await context.close(); }
  }, 60000);

  it('while searching on Active, lists Later and Done matches tagged with their tab', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      await page.getByRole('textbox', { name: 'Search threads' }).fill('golf');
      await page.getByRole('region', { name: 'In Later and Done' }).locator('[data-thread-id="ss-g"]').waitFor();
      expect(await page.locator('[data-thread-id="ss-g"] .threads-shelf-tag').textContent()).toBe('Done');
    } finally { await context.close(); }
  }, 60000);

  it('Wrap up flies the swiped row under the list into Done, and Undo flies it back', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      const box = await rowBox(page, 'ss-b');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y });
      await page.getByRole('button', { name: 'Wrap up' }).waitFor();
      await settle(page, 300);
      const offset = (await rowState(page, 'ss-b')).transform;
      await page.getByRole('button', { name: 'Wrap up' }).click();
      const flying = await page.evaluate(() => {
        const layer = document.querySelector('[data-thread-flight-layer]');
        const ghost = layer.querySelector(':scope > .thread-flight');
        const row = ghost?.querySelector('.thread-flight-row');
        const source = document.querySelector('.threads-session-item[data-thread-id="ss-b"]')?.parentElement;
        return {
          frosted: layer.hasAttribute('data-flying'), ghostUnder: getComputedStyle(ghost).zIndex, rowsOver: getComputedStyle(document.querySelector('.threads-recent .threads-swipe:not([data-phase=leaving])')).zIndex,
          keepsSwipe: row?.style.transform.replace(/translate3d\((-?\d+)px.*/, 'x$1'), green: getComputedStyle(ghost.querySelector('[data-action-id=wrap-up]')).backgroundColor !== 'rgba(0, 0, 0, 0)',
          hidden: source ? getComputedStyle(source).opacity : 'gone', ariaHidden: ghost.getAttribute('aria-hidden'), ids: ghost.querySelectorAll('[id]').length,
        };
      });
      expect(flying).toEqual({ frosted: true, ghostUnder: '1', rowsOver: '2', keepsSwipe: offset, green: true, hidden: '0', ariaHidden: 'true', ids: 0 });
      await page.waitForFunction(() => document.querySelector('[data-thread-tab="done"].is-receiving'), null, { timeout: 2000 });
      await page.waitForFunction(() => !document.querySelector('.thread-flight') && !document.querySelector('[data-flying]'), null, { timeout: 3000 });
      expect(await metaLog(page)).toEqual(['meta:ss-b:{"settled":true}']);
      expect(await page.getByRole('tab', { name: /^Done,/ }).getAttribute('aria-label')).toBe('Done, 3 threads');
      await page.getByRole('button', { name: 'Undo' }).click();
      await page.waitForFunction(() => document.querySelector('.threads-recent [data-thread-id="ss-b"]') && document.querySelector('.thread-flight'), null, { timeout: 3000 });
      await page.waitForFunction(() => !document.querySelector('.thread-flight'), null, { timeout: 3000 });
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('.threads-session-item[data-thread-id="ss-b"]').parentElement).opacity)).toBe('1');
      expect(await page.getByRole('tab', { name: /^Done,/ }).getAttribute('aria-label')).toBe('Done, 2 threads');
    } finally { await context.close(); }
  }, 60000);

  it('a failed wrap-up brings the row back where it was, with no ghost left behind, and says why', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context, '#failwrap');
      const box = await rowBox(page, 'ss-b');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.9, y }, { x: box.x + box.width * 0.9 - 250, y: y + 1 });
      await page.locator('.thread-flight').waitFor({ state: 'attached' });
      await page.getByRole('alert').filter({ hasText: 'Synthetic wrap-up failure' }).waitFor();
      await page.waitForFunction(() => !document.querySelector('.thread-flight') && !document.querySelector('[data-flying]'), null, { timeout: 3000 });
      await settle(page, 300);
      const after = await page.evaluate(() => {
        const shell = document.querySelector('.threads-session-item[data-thread-id="ss-b"]').parentElement;
        return { opacity: getComputedStyle(shell).opacity, height: Math.round(shell.getBoundingClientRect().height) > 30, phase: shell.dataset.phase, transform: shell.firstElementChild.style.transform };
      });
      expect([after, await metaLog(page), await page.getByRole('tab', { name: /^Done,/ }).getAttribute('aria-label')]).toEqual([
        { opacity: '1', height: true, phase: 'idle', transform: '' }, ['meta:ss-b:{"settled":true}'], 'Done, 2 threads',
      ]);
    } finally { await context.close(); }
  }, 60000);

  it('with reduced motion, Wrap up skips the flight', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, reducedMotion: 'reduce' });
    try {
      const page = await openPage(context);
      await page.evaluate(() => { window.__sawFlight = false; new MutationObserver(() => { if (document.querySelector('.thread-flight')) window.__sawFlight = true; }).observe(document.body, { childList: true, subtree: true }); });
      const box = await rowBox(page, 'ss-b');
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.9, y }, { x: box.x + box.width * 0.9 - 250, y: y + 1 });
      await page.waitForFunction(() => !document.querySelector('.threads-recent [data-thread-id="ss-b"]'));
      expect([await metaLog(page), await page.evaluate(() => window.__sawFlight)]).toEqual([['meta:ss-b:{"settled":true}'], false]);
    } finally { await context.close(); }
  }, 60000);
});

describe.skipIf(webkitRun)('touch swipe on a phone-width sidebar', () => {
  it('360px: a short swipe holds both buttons open, tapping elsewhere closes them, and a full swipe commits Wrap up', async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
    try {
      const page = await openPage(context, '#narrow');
      const box = await rowBox(page, 'ss-a');
      const y = box.y + box.height / 2;
      await touchPath(page, line({ x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y }));
      await page.getByRole('button', { name: 'Later' }).waitFor();
      await settle(page, 300);
      expect(await rowState(page, 'ss-a')).toEqual({ transform: `x-${await expectedHold(page, 'ss-a')}`, phase: 'open', buttons: ['Later', 'Wrap up'] });
      const wrap = await page.getByRole('button', { name: 'Wrap up' }).boundingBox();
      // The open row clips its buttons, so the visible edge of Wrap up is the row's edge.
      const slot = await page.locator('.threads-swipe:has([data-thread-id="ss-a"])').first().boundingBox();
      expect(Math.min(wrap.x + wrap.width, slot.x + slot.width)).toBeLessThanOrEqual(361);
      expect(wrap.height).toBeGreaterThanOrEqual(40);
      expect(await noOverflow(page)).toBe(true);
      await page.touchscreen.tap(20, 550);
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));
      expect(await log(page)).toEqual([]);
      const b = await rowBox(page, 'ss-b');
      await touchPath(page, line({ x: b.x + b.width * 0.9, y: b.y + b.height / 2 }, { x: b.x + b.width * 0.9 - 260, y: b.y + b.height / 2 }));
      await page.waitForFunction(() => !document.querySelector('.threads-recent [data-thread-id="ss-b"]'));
      expect(await metaLog(page)).toEqual(['meta:ss-b:{"settled":true}']);
      expect(await log(page)).not.toContain('select:ss-b');
    } finally { await context.close(); }
  }, 60000);

  it('360px: a vertical touch drag does not swipe, and a tap opens the thread', async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
    try {
      const page = await openPage(context, '#narrow');
      const b = await rowBox(page, 'ss-b');
      await touchPath(page, line({ x: b.x + 150, y: b.y + 10 }, { x: b.x + 160, y: b.y + 150 }));
      expect(await rowState(page, 'ss-b')).toMatchObject({ transform: '', phase: 'idle' });
      await page.touchscreen.tap(b.x + 100, b.y + b.height / 2);
      expect(await log(page)).toEqual(['select:ss-b']);
    } finally { await context.close(); }
  }, 60000);
});

describe.skipIf(webkitRun)('the phone drawer', () => {
  const phone = browser => browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  it('390px: the tabs sit under the thread search, stay put while the drawer scrolls, and the Later and Done lists have 40px tap targets', async () => {
    const context = await phone(browser);
    try {
      const page = await openPage(context, '#phone', '.md-thread-row');
      expect(await page.evaluate(() => document.querySelector('.threads-shelf-bar, .md-shelf-section[aria-label*="Snoozed"], .md-shelf-section[aria-label*="Settled"]'))).toBeNull();
      expect(await page.getByRole('tab').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))).toEqual(['Active, 4 threads', 'Later, 1 thread, one is due back within the hour', 'Done, 2 threads']);
      expect(await page.locator('.thread-tabs').evaluate(node => getComputedStyle(node).position)).toBe('sticky');
      await page.getByRole('tab', { name: /^Done,/ }).tap();
      const panel = page.getByRole('tabpanel', { name: 'Done threads' });
      const small = await panel.locator('button').evaluateAll(nodes => nodes.map(node => [node.getAttribute('aria-label') || node.textContent, node.getBoundingClientRect().height]).filter(([, height]) => height > 0 && height < 40));
      expect(small).toEqual([]);
      expect(await noOverflow(page)).toBe(true);
      await page.getByRole('tab', { name: /^Later,/ }).tap();
      await page.getByRole('button', { name: 'Open Echo back later' }).tap();
      expect((await log(page)).filter(entry => /select|close/.test(entry))).toEqual(['select:ss-e', 'close']);
    } finally { await context.close(); }
  }, 60000);

  it('390px: a row swipe holds Later and Wrap up open, and Later flies it into Later', async () => {
    const context = await phone(browser);
    try {
      const page = await openPage(context, '#phone', '.md-thread-row');
      const row = page.locator('[data-reorder-id="ss-a"]');
      const box = await row.boundingBox();
      const y = box.y + box.height / 2;
      await touchPath(page, line({ x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y }));
      await page.getByRole('button', { name: 'Later' }).waitFor();
      await settle(page, 300);
      const [later, wrap] = await Promise.all([page.getByRole('button', { name: 'Later' }).boundingBox(), page.getByRole('button', { name: 'Wrap up' }).boundingBox()]);
      expect([later.height >= 40, wrap.height >= 40]).toEqual([true, true]);
      await page.getByRole('button', { name: 'Later' }).tap();
      const item = page.getByRole('menuitem', { name: /In 3 hours/ });
      expect((await item.boundingBox()).height).toBeGreaterThanOrEqual(40);
      await item.tap();
      await page.locator('[data-thread-flight-layer] > .thread-flight').waitFor({ state: 'attached' });
      await page.waitForFunction(() => !document.querySelector('[data-reorder-id="ss-a"]'));
      expect(await metaLog(page)).toEqual(['meta:ss-a:{"snoozeForSeconds":10800}']);
      expect(await page.getByRole('tab', { name: /^Later,/ }).getAttribute('aria-label')).toMatch(/^Later, 2 threads/);
      expect(await log(page)).not.toContain('close');
    } finally { await context.close(); }
  }, 60000);
});

describe.skipIf(webkitRun)('swiping a whole project card', () => {
  const heading = page => page.locator('.app-card-swipe > .app-card-heading').first().boundingBox();

  it('a full mouse drag wraps up every thread that can be wrapped up, and one Undo brings them all back', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      const box = await heading(page);
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.9, y }, { x: box.x + box.width * 0.9 - 250, y: y + 1 });
      await page.getByRole('status').filter({ hasText: 'Wrapped up 2 threads · 1 still active' }).waitFor();
      expect((await metaLog(page)).sort()).toEqual(['meta:ss-a:{"settled":true}', 'meta:ss-b:{"settled":true}']);
      await page.getByRole('button', { name: 'Undo' }).click();
      await page.waitForFunction(() => document.querySelector('.threads-recent [data-thread-id="ss-a"]') && document.querySelector('.threads-recent [data-thread-id="ss-b"]'));
      expect((await metaLog(page)).sort()).toEqual(['meta:ss-a:{"settled":false}', 'meta:ss-a:{"settled":true}', 'meta:ss-b:{"settled":false}', 'meta:ss-b:{"settled":true}']);
      expect(await log(page)).not.toContain('select:ss-a');
    } finally { await context.close(); }
  }, 60000);

  it('a partial drag holds Later and Wrap up open, and Later snoozes every thread that can be snoozed', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    try {
      const page = await openPage(context);
      const box = await heading(page);
      const y = box.y + box.height / 2;
      await mouseDrag(page, { x: box.x + box.width * 0.85, y }, { x: box.x + box.width * 0.85 - 100, y: y + 1 });
      await settle(page, 300);
      expect(await page.locator('.app-card-swipe .threads-swipe-action button').allTextContents()).toEqual(['Later', 'Wrap up']);
      expect(await page.locator('.app-card-swipe').first().getAttribute('data-phase')).toBe('open');
      await page.locator('.app-card-swipe .threads-swipe-action button', { hasText: 'Later' }).click();
      await page.locator('.threads-later-menu button').first().click();
      await page.getByRole('status').filter({ hasText: /^3 threads back later/ }).waitFor();
      expect((await metaLog(page)).map(entry => entry.split(':{')[0]).sort()).toEqual(['meta:ss-a', 'meta:ss-b', 'meta:ss-c']);
      expect((await metaLog(page)).every(entry => entry.includes('"snoozeForSeconds"'))).toBe(true);
    } finally { await context.close(); }
  }, 60000);

  it('390px phone drawer: a touch swipe on the project wraps it up without closing the drawer', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      const page = await openPage(context, '#phone', '.md-thread-row');
      const box = await heading(page);
      const y = box.y + box.height / 2;
      await touchPath(page, line({ x: box.x + box.width * 0.9, y }, { x: box.x + box.width * 0.9 - 300, y }));
      await page.getByRole('status').filter({ hasText: /^Wrapped up 2 threads/ }).waitFor();
      expect((await metaLog(page)).sort()).toEqual(['meta:ss-a:{"settled":true}', 'meta:ss-b:{"settled":true}']);
      expect(await log(page)).not.toContain('close');
    } finally { await context.close(); }
  }, 60000);
});
