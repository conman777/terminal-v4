import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchSharedChromium } from '../test/sharedChromium';

let browser, server, origin, bundle;
let orderState = { revision: 0, projects: {} };

beforeAll(async () => {
  const fixture = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import './src/styles.css';
    import './src/WorkspaceUI.css';
    import './src/ProUI.css';
    import { FolderBrowserModal } from './src/components/FolderBrowserModal';
    import { MobileDrawer } from './src/components/MobileDrawer';
    const make = (id, topic, extra = {}) => ({ id, title: topic, cwd: '/repo', updatedAt: '2026-03-05T18:00:00.000Z', thread: { topic, projectPath: '/repo', ...extra } });
    window.__log = [];
    function App() {
      const [list, setList] = useState([make('a', 'Alpha conversation about layout'), make('b', 'Bravo fork of alpha'), make('c', 'Charlie delegated child task'), make('d', 'Delta running job')]);
      const patch = (id, thread) => setList(items => items.map(item => (item.id === id ? { ...item, thread: { ...item.thread, ...thread } } : item)));
      const live = list.filter(item => !item.thread.archived);
      if (location.hash === '#picker') return <FolderBrowserModal isOpen currentPath="/tmp/project-with-a-very-long-folder-name/another-folder/home" recentFolders={[]} />;
      return <MobileDrawer
        isOpen onClose={() => window.__log.push('close')} onCreateSession={() => {}} projects={[{ name: 'Repo', path: '/repo' }]} onViewChange={() => {}}
        activeSessions={live} archivedSessions={list.filter(item => item.thread.archived)} activeSessionId=""
        sessionActivity={{ d: { isBusy: true, busySince: Date.now() } }}
        sessionsGroupedByProject={[{ projectName: 'Repo', projectPath: '/repo', sessions: live }]}
        onSelectSession={id => window.__log.push('select:' + id)}
        onPinSession={id => { window.__log.push('pin:' + id); patch(id, { pinned: true }); }}
        onUnpinSession={id => { window.__log.push('unpin:' + id); patch(id, { pinned: false }); }}
        onArchiveSession={id => { window.__log.push('archive:' + id); patch(id, { archived: true }); }}
        onUnarchiveSession={id => { window.__log.push('unarchive:' + id); patch(id, { archived: false }); }} />;
    }
    createRoot(document.getElementById('root')).render(<App />);
  `;
  const out = execFileSync(process.execPath, ['-e', `require('esbuild').build({stdin:{contents:process.argv[1],resolveDir:process.cwd(),loader:'jsx'},bundle:true,write:false,outdir:'out',format:'iife',jsx:'automatic',loader:{'.css':'css','.svg':'dataurl','.png':'dataurl','.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'},define:{'import.meta.env.VITE_API_URL':'""','import.meta.env.DEV':'false','import.meta.env.MODE':'"test"','import.meta.env.BASE_URL':'"/"','import.meta.env.PROD':'true'},logLevel:'error'}).then(r=>process.stdout.write(JSON.stringify(r.outputFiles.map(f=>({path:f.path,text:f.text})))))`, fixture], { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  bundle = JSON.parse(out);
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type = 'application/json') => { res.statusCode = code; res.setHeader('Content-Type', type); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (url.pathname === '/api/fs/list') {
      const path = url.searchParams.get('path');
      return send(200, { path, folders: path.endsWith('home') ? ['demo57'] : [], parent: '/tmp' });
    }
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
  browser = await launchSharedChromium();
}, 60000);


afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

const ids = page => page.evaluate(() => [...document.querySelectorAll('.md-thread-row')].map(node => node.dataset.reorderId));
const log = page => page.evaluate(() => window.__log);
const noOverflow = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
const rowBox = (page, id) => page.locator(`[data-reorder-id="${id}"]`).boundingBox();
const settle = (page, ms = 450) => page.waitForTimeout(ms);
const main = (page, id) => page.evaluate(target => {
  const shell = document.querySelector(`[data-reorder-id="${target}"]`);
  return { transform: shell?.firstElementChild.style.transform ?? null, actions: document.querySelectorAll('.threads-swipe-action').length, armed: document.querySelectorAll('.thread-reorder-armed').length };
}, id);

async function openPage(context) {
  const page = await context.newPage();
  await page.goto(origin);
  await page.locator('.md-thread-row').first().waitFor();
  await page.waitForTimeout(300);
  return page;
}

async function touch(page, type, x, y) {
  const cdp = page.__cdp || (page.__cdp = await page.context().newCDPSession(page));
  await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x: Math.round(x), y: Math.round(y) }] });
}
async function touchPath(page, points, { stepMs = 22, release = true, holdMs = 0 } = {}) {
  await touch(page, 'touchStart', points[0].x, points[0].y);
  if (holdMs) await page.waitForTimeout(holdMs);
  for (const point of points.slice(1)) { await touch(page, 'touchMove', point.x, point.y); await page.waitForTimeout(stepMs); }
  if (release) await touch(page, 'touchEnd');
}
const line = (from, to, steps = 12) => Array.from({ length: steps + 1 }, (_, i) => ({ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }));

describe.each([360, 390])('phone drawer row swipe in a real browser at %ipx', width => {
  const phone = () => browser.newContext({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true });

  it('a long swipe archives with the gap closing, shows Undo inside the safe area, never closes the drawer, and Undo restores the row in place', async () => {
    const context = await phone();
    try {
      orderState = { revision: 0, projects: {} };
      const page = await openPage(context);
      expect(await ids(page)).toEqual(['a', 'b', 'c', 'd']);
      expect(await noOverflow(page)).toBe(true);
      const box = await rowBox(page, 'a');
      const y = box.y + box.height / 2;
      const start = { x: box.x + box.width * 0.8, y };
      await touchPath(page, line(start, { x: start.x - box.width * 0.7, y }), { release: false });
      const mid = await page.evaluate(() => {
        const shell = document.querySelector('[data-reorder-id="a"]');
        return { transform: shell.firstElementChild.style.transform, action: shell.querySelector('.threads-swipe-action')?.textContent, touchAction: getComputedStyle(shell).touchAction, overflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 };
      });
      expect(mid.transform).toMatch(/translate3d\(-/);
      expect(mid.action).toBe('Archive');
      expect(mid.touchAction).toBe('pan-y');
      expect(mid.overflow).toBe(true);
      await page.evaluate(() => {
        window.__heights = [];
        const shell = document.querySelector('[data-reorder-id="a"]');
        const sample = () => { if (!shell.isConnected) return; window.__heights.push(Math.round(shell.getBoundingClientRect().height)); requestAnimationFrame(sample); };
        sample();
      });
      await touch(page, 'touchEnd');
      await page.waitForFunction(() => !document.querySelector('[data-reorder-id="a"]') && !document.querySelector('.thread-flight'));
      const heights = await page.evaluate(() => window.__heights);
      const full = Math.max(...heights);
      expect(heights.some(h => h > 0 && h < full)).toBe(true);
      expect(await ids(page)).toEqual(['b', 'c', 'd']);
      expect((await log(page)).filter(entry => /^(archive|select|close)/.test(entry))).toEqual(['archive:a']);

      const toast = page.getByRole('status').filter({ hasText: 'Thread archived' });
      await toast.waitFor();
      const placement = await page.evaluate(() => {
        const drawerBox = document.querySelector('.mobile-drawer-modern').getBoundingClientRect();
        const toastBox = document.querySelector('.threads-undo').getBoundingClientRect();
        const footerBox = document.querySelector('.md-footer-bar').getBoundingClientRect();
        const undo = document.querySelector('.threads-undo button').getBoundingClientRect();
        const rule = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules]).find(item => item.selectorText === '.mobile-drawer-modern.mobile-ui .threads-undo');
        return {
          inside: toastBox.left >= drawerBox.left && toastBox.right <= drawerBox.right && toastBox.bottom <= innerHeight,
          aboveFooter: toastBox.bottom <= footerBox.top,
          undoSize: [Math.round(undo.width), Math.round(undo.height)],
          usesSafeArea: /safe-area-inset-bottom/.test(rule?.style.bottom || rule?.cssText || ''),
        };
      });
      expect(placement.inside).toBe(true);
      expect(placement.aboveFooter).toBe(true);
      expect(placement.usesSafeArea).toBe(true);
      expect(placement.undoSize[0]).toBeGreaterThanOrEqual(44);
      expect(placement.undoSize[1]).toBeGreaterThanOrEqual(44);
      await page.getByRole('button', { name: 'Undo' }).tap();
      await page.waitForFunction(() => document.querySelector('.md-thread-row')?.dataset.reorderId === 'a' && !document.querySelector('.thread-flight'));
      expect(await ids(page)).toEqual(['a', 'b', 'c', 'd']);
      expect((await log(page)).filter(entry => /^(unarchive|close)/.test(entry))).toEqual(['unarchive:a']);
    } finally { await context.close(); }
  }, 60000);

  it('a short swipe stays open to tap; a right swipe pins; a running thread springs back with a notice; vertical drags do nothing', async () => {
    const context = await phone();
    try {
      const page = await openPage(context);
      const b = await rowBox(page, 'b');
      const by = b.y + b.height / 2;
      await touchPath(page, line({ x: b.x + b.width * 0.75, y: by }, { x: b.x + b.width * 0.75 - 70, y: by }));
      const button = page.getByRole('button', { name: 'Archive' });
      await button.waitFor();
      await settle(page, 300);
      const buttonBox = await button.boundingBox();
      expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(width + 1);
      expect(buttonBox.height).toBeGreaterThanOrEqual(44);
      expect(await log(page)).toEqual([]);
      await page.locator('.mobile-drawer-header-copy').tap();
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));

      const c = await rowBox(page, 'c');
      await touchPath(page, line({ x: c.x + 40, y: c.y + c.height / 2 }, { x: c.x + c.width * 0.85, y: c.y + c.height / 2 }));
      await page.waitForFunction(() => window.__log.includes('pin:c'));
      await settle(page);
      expect((await log(page)).filter(entry => /archive|close/.test(entry))).toEqual([]);

      const quiet = await rowBox(page, 'b');
      await touchPath(page, line({ x: quiet.x + 150, y: quiet.y + 10 }, { x: quiet.x + 160, y: quiet.y + 120 }));
      expect(await main(page, 'b')).toEqual({ transform: '', actions: 0, armed: 0 });

      const d = await rowBox(page, 'd');
      await touchPath(page, line({ x: d.x + d.width * 0.75, y: d.y + d.height / 2 }, { x: d.x + d.width * 0.2, y: d.y + d.height / 2 }));
      await page.getByRole('status').filter({ hasText: 'Stop the thread first' }).waitFor();
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));
      expect((await log(page)).filter(entry => /archive/.test(entry))).toEqual([]);
      expect((await main(page, 'd')).transform).toBe('');
    } finally { await context.close(); }
  }, 60000);

  it('pointercancel leaves no transform, no action and no duplicate row', async () => {
    const context = await phone();
    try {
      const page = await openPage(context);
      const box = await rowBox(page, 'a');
      const y = box.y + box.height / 2;
      await touchPath(page, line({ x: box.x + box.width * 0.75, y }, { x: box.x + box.width * 0.4, y }), { release: false });
      expect((await main(page, 'a')).transform).toMatch(/translate3d/);
      await touch(page, 'touchCancel');
      await settle(page, 400);
      expect(await page.evaluate(() => ({ ...{ copies: document.querySelectorAll('[data-reorder-id="a"]').length }, phase: document.querySelector('[data-reorder-id="a"]').dataset.phase }))).toEqual({ copies: 1, phase: 'idle' });
      expect(await main(page, 'a')).toEqual({ transform: '', actions: 0, armed: 0 });
      expect(await log(page)).toEqual([]);
    } finally { await context.close(); }
  }, 60000);

  it('a long press without movement still reorders by dragging; sideways movement before the hold swipes and never arms; sideways movement after arming never swipes', async () => {
    const context = await phone();
    try {
      orderState = { revision: 0, projects: {} };
      const page = await openPage(context);
      const a = await rowBox(page, 'a');
      const ax = a.x + a.width * 0.5;
      const ay = a.y + a.height / 2;
      await touch(page, 'touchStart', ax, ay);
      await page.waitForTimeout(650);
      expect(await main(page, 'a')).toEqual({ transform: '', actions: 0, armed: 1 });
      const c = await rowBox(page, 'c');
      const cy = c.y + c.height * 0.8;
      for (const point of line({ x: ax, y: ay }, { x: ax, y: cy }, 8).slice(1)) { await touch(page, 'touchMove', point.x, point.y); await page.waitForTimeout(22); }
      await touch(page, 'touchMove', ax - 90, cy);
      await touch(page, 'touchMove', ax - 130, cy);
      await page.waitForTimeout(100);
      expect(await main(page, 'a')).toEqual({ transform: '', actions: 0, armed: 1 });
      await touch(page, 'touchMove', ax, cy);
      await touch(page, 'touchEnd');
      await page.waitForFunction(() => document.querySelector('.md-thread-row')?.dataset.reorderId === 'b');
      expect(orderState.projects['/repo']).toEqual(['b', 'c', 'a', 'd']);
      expect((await log(page)).filter(entry => /archive|pin|select|close/.test(entry))).toEqual([]);

      const b = await rowBox(page, 'b');
      const bx = b.x + b.width * 0.8;
      const by = b.y + b.height / 2;
      await touchPath(page, line({ x: bx, y: by }, { x: bx - 45, y: by }, 3), { release: false });
      await page.waitForTimeout(700);
      expect(await page.evaluate(() => ({ armed: document.querySelectorAll('.thread-reorder-armed').length, phase: document.querySelector('[data-reorder-id="b"]').dataset.phase }))).toEqual({ armed: 0, phase: 'swiping' });
      await touch(page, 'touchCancel');
      await settle(page, 400);
      expect(await main(page, 'b')).toEqual({ transform: '', actions: 0, armed: 0 });
    } finally { await context.close(); }
  }, 60000);

  it('a left flick that starts on a row does not close the drawer, and the same flick on the header does', async () => {
    const context = await phone();
    try {
      const page = await openPage(context);
      const box = await rowBox(page, 'a');
      await touchPath(page, line({ x: box.x + box.width * 0.9, y: box.y + box.height / 2 }, { x: box.x + box.width * 0.3, y: box.y + box.height / 2 }, 4), { stepMs: 8 });
      await settle(page, 400);
      expect((await log(page)).filter(entry => entry === 'close')).toEqual([]);
      const header = await page.locator('.mobile-drawer-header-modern').boundingBox();
      const headerY = header.y + header.height / 2;
      await touchPath(page, line({ x: header.x + 200, y: headerY }, { x: header.x + 40, y: headerY }, 4), { stepMs: 8 });
      await page.waitForFunction(() => window.__log.includes('close'));
    } finally { await context.close(); }
  }, 60000);
});

it('keeps the current folder visible after navigating a deep path on a phone', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  try {
    await page.goto(origin + '/#picker');
    await page.getByRole('button', { name: 'demo57', exact: true }).click();
    const active = page.locator('.pro-fb-breadcrumb-btn.active');
    await page.locator('.pro-fb-breadcrumb-btn.active', { hasText: 'demo57' }).waitFor();
    const rect = await active.boundingBox();
    expect(rect.x + rect.width).toBeLessThanOrEqual(390);
  } finally { await page.close(); }
});

it('leaves room for the search icon in the phone Projects field', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  try {
    await page.goto(origin);
    await page.getByRole('button', { name: 'Projects', exact: true }).click({ timeout: 4000 });
    const field = page.getByLabel('Search projects');
    const icon = await page.locator('.md-project-toolbar .md-search-icon').boundingBox();
    const textStart = await field.evaluate(el => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft));
    expect(textStart).toBeGreaterThanOrEqual(icon.x + icon.width + 4);
  } finally { await page.close(); }
});

it('shows the repository and destination before a phone user confirms a clone', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  try {
    const submissions = [];
    await page.route('**/api/workspace/git/clone', route => {
      const body = route.request().postDataJSON();
      submissions.push(body);
      return route.fulfill({ json: { path: body.path + '/demo57' } });
    });
    await page.goto(origin + '/#picker');
    await page.getByRole('button', { name: 'demo57' }).waitFor();
    await page.getByLabel('Search folders').fill('git clone https://github.com/example/demo57.git');
    const clone = page.getByRole('button', { name: 'Clone example/demo57' });
    const box = await clone.boundingBox();
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(submissions).toEqual([]);
    await clone.click();
    await page.locator('.pro-fb-breadcrumb-btn.active', { hasText: 'demo57' }).waitFor();
    expect(submissions).toEqual([{ path: '/tmp/project-with-a-very-long-folder-name/another-folder/home', repository: 'example/demo57' }]);
  } finally { await page.close(); }
});
