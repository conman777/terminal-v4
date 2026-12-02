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
    import { ThemeProvider } from './src/contexts/ThemeContext';
    import ThreadsSidebar from './src/components/ThreadsSidebar';
    const make = (id, topic, extra = {}) => ({ id, title: topic, cwd: '/repo', updatedAt: '2026-03-05T18:00:00.000Z', thread: { topic, projectPath: '/repo', ...extra } });
    const noop = () => {};
    window.__log = [];
    function App() {
      const [list, setList] = useState([make('a', 'Alpha conversation about layout'), make('b', 'Bravo fork of alpha'), make('c', 'Charlie delegated child task'), make('d', 'Delta running job')]);
      const patch = (id, thread) => setList(items => items.map(item => (item.id === id ? { ...item, thread: { ...item.thread, ...thread } } : item)));
      const live = list.filter(item => !item.thread.archived);
      return <ThemeProvider><div style={{ width: location.hash === '#narrow' ? '100%' : 300, height: '100vh' }}><ThreadsSidebar
        isCollapsed={false} workspacePath="/repo" onToggle={noop} projects={[]}
        sessionsGroupedByProject={[{ projectName: 'Repo', projectPath: '/repo', sessions: live }]}
        pinnedSessions={live.filter(item => item.thread.pinned)} archivedSessions={list.filter(item => item.thread.archived)}
        activeSessionId="" sessionActivity={{ d: { isBusy: true, busySince: Date.now() } }}
        onSelectSession={id => window.__log.push('select:' + id)}
        onPinSession={id => { window.__log.push('pin:' + id); patch(id, { pinned: true }); }}
        onUnpinSession={id => { window.__log.push('unpin:' + id); patch(id, { pinned: false }); }}
        onArchiveSession={id => { window.__log.push('archive:' + id); patch(id, { archived: true }); }}
        onUnarchiveSession={id => { window.__log.push('unarchive:' + id); patch(id, { archived: false }); }}
        onTopicChange={noop} onCloseSession={noop} onCreateSession={noop} onCloseProject={noop} onAddProject={noop} onOpenSettings={noop} onOpenBookmarks={noop} onOpenNotes={noop} onTogglePreview={noop} onToggleFileManager={noop} logout={noop} /></div></ThemeProvider>;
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
  browser = await launchSharedChromium();
}, 60000);

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

const ids = page => page.evaluate(() => [...document.querySelectorAll('.threads-recent [data-thread-id]')].map(node => node.dataset.threadId));
const log = page => page.evaluate(() => window.__log);
const noOverflow = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
const rowBox = (page, id) => page.locator(`[data-thread-id="${id}"]`).boundingBox();
const settle = (page, ms = 450) => page.waitForTimeout(ms);

async function openPage(context, hash = '') {
  const page = await context.newPage();
  await page.goto(`${origin}/${hash}`);
  await page.locator('.threads-recent .threads-session-topic').first().waitFor();
  return page;
}

async function touchDrag(page, from, to, { steps = 12, stepMs = 22, release = true, session } = {}) {
  const cdp = session || await page.context().newCDPSession(page);
  const at = (x, y) => [{ x: Math.round(x), y: Math.round(y) }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(from.x, from.y) });
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps) });
    await page.waitForTimeout(stepMs);
  }
  if (release) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  return cdp;
}

describe('thread row swipe in a real browser', () => {
  it('touch 360px: a long touch swipe slides the row out, closes the gap smoothly, archives once and Undo restores it in place', async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
    try {
      const page = await openPage(context, '#narrow');
      expect(await ids(page)).toEqual(['a', 'b', 'c', 'd']);
      const box = await rowBox(page, 'a');
      const y = box.y + box.height / 2;
      const start = { x: box.x + box.width * 0.8, y };
      const cdp = await touchDrag(page, start, { x: start.x - box.width * 0.7, y }, { release: false });
      const mid = await page.evaluate(() => {
        const row = document.querySelector('[data-thread-id="a"]');
        return { transform: row.style.transform, willChange: row.style.willChange, action: row.querySelector('.threads-swipe-action')?.textContent, overflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, touchAction: getComputedStyle(row.parentElement).touchAction };
      });
      expect(mid.transform).toMatch(/translate3d\(-/);
      expect(mid.willChange).toBe('transform');
      expect(mid.action).toBe('Archive');
      expect(mid.overflow).toBe(true);
      expect(mid.touchAction).toBe('pan-y');
      await page.evaluate(() => {
        window.__heights = [];
        const shell = document.querySelector('[data-thread-id="a"]').parentElement;
        const sample = () => { if (!shell.isConnected) return; window.__heights.push(Math.round(shell.getBoundingClientRect().height)); requestAnimationFrame(sample); };
        sample();
      });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForFunction(() => !document.querySelector('[data-thread-id="a"]'));
      const heights = await page.evaluate(() => window.__heights);
      const full = Math.max(...heights);
      expect(heights.some(h => h > 0 && h < full)).toBe(true);
      expect(await ids(page)).toEqual(['b', 'c', 'd']);
      expect((await log(page)).filter(entry => entry.startsWith('archive'))).toEqual(['archive:a']);
      expect(await log(page)).not.toContain('select:a');
      await page.getByRole('status').filter({ hasText: 'Thread archived' }).waitFor();
      await page.getByRole('button', { name: 'Undo' }).tap();
      await page.waitForFunction(() => document.querySelector('.threads-recent [data-thread-id]')?.dataset.threadId === 'a');
      expect(await ids(page)).toEqual(['a', 'b', 'c', 'd']);
      expect((await log(page)).filter(entry => entry.startsWith('unarchive'))).toEqual(['unarchive:a']);
    } finally { await context.close(); }
  }, 60000);

  it('touch 360px: a short swipe stays open with a tappable action, and tapping elsewhere closes it', async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
    try {
      const page = await openPage(context, '#narrow');
      const box = await rowBox(page, 'b');
      const y = box.y + box.height / 2;
      await touchDrag(page, { x: box.x + box.width * 0.75, y }, { x: box.x + box.width * 0.75 - 70, y });
      const button = page.getByRole('button', { name: 'Archive' });
      await button.waitFor();
      await settle(page, 300);
      const buttonBox = await button.boundingBox();
      expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(360 + 1);
      expect(buttonBox.x).toBeGreaterThanOrEqual(box.x + box.width - 90);
      expect(await log(page)).toEqual([]);
      await page.touchscreen.tap(20, 600);
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));
      await touchDrag(page, { x: box.x + box.width * 0.75, y }, { x: box.x + box.width * 0.75 - 70, y });
      await page.getByRole('button', { name: 'Archive' }).tap();
      await page.waitForFunction(() => !document.querySelector('[data-thread-id="b"]'));
      expect((await log(page)).filter(entry => entry.startsWith('archive'))).toEqual(['archive:b']);
    } finally { await context.close(); }
  }, 60000);

  it('touch 360px: a right swipe pins, a vertical drag does nothing, a running thread springs back with a notice', async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
    try {
      const page = await openPage(context, '#narrow');
      const c = await rowBox(page, 'c');
      await touchDrag(page, { x: c.x + 40, y: c.y + c.height / 2 }, { x: c.x + c.width * 0.85, y: c.y + c.height / 2 });
      await page.waitForFunction(() => window.__log.includes('pin:c'));
      await settle(page);
      expect(await page.locator('[role="status"]').count()).toBe(0);

      const b = await rowBox(page, 'b');
      await touchDrag(page, { x: b.x + 150, y: b.y + 10 }, { x: b.x + 160, y: b.y + 150 });
      expect(await page.evaluate(() => ({ transform: document.querySelector('[data-thread-id="b"]').style.transform, actions: document.querySelectorAll('.threads-swipe-action').length }))).toEqual({ transform: '', actions: 0 });
      expect((await log(page)).filter(entry => entry.startsWith('archive'))).toEqual([]);

      const d = await rowBox(page, 'd');
      await touchDrag(page, { x: d.x + d.width * 0.75, y: d.y + d.height / 2 }, { x: d.x + d.width * 0.2, y: d.y + d.height / 2 });
      await page.getByRole('status').filter({ hasText: 'Stop the thread first' }).waitFor();
      await page.waitForFunction(() => !document.querySelector('.threads-swipe-action'));
      expect((await log(page)).filter(entry => entry.startsWith('archive'))).toEqual([]);
      expect(await page.evaluate(() => document.querySelector('[data-thread-id="d"]').style.transform)).toBe('');
    } finally { await context.close(); }
  }, 60000);

  it('touch 360px: pointercancel leaves no transform, no action and no duplicate row', async () => {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
    try {
      const page = await openPage(context, '#narrow');
      const box = await rowBox(page, 'a');
      const y = box.y + box.height / 2;
      const cdp = await touchDrag(page, { x: box.x + box.width * 0.75, y }, { x: box.x + box.width * 0.4, y }, { release: false });
      expect(await page.evaluate(() => document.querySelector('[data-thread-id="a"]').style.transform)).toMatch(/translate3d/);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      await settle(page, 400);
      expect(await page.evaluate(() => ({
        transform: document.querySelector('[data-thread-id="a"]').style.transform,
        actions: document.querySelectorAll('.threads-swipe-action').length,
        copies: document.querySelectorAll('[data-thread-id="a"]').length,
        phase: document.querySelector('[data-thread-id="a"]').parentElement.dataset.phase,
      }))).toEqual({ transform: '', actions: 0, copies: 1, phase: 'idle' });
      expect(await log(page)).toEqual([]);
    } finally { await context.close(); }
  }, 60000);

  it('desktop 1300: a two-finger sideways wheel gesture archives, blocks browser navigation, and leaves vertical scroll alone', async () => {
    const context = await browser.newContext({ viewport: { width: 1300, height: 800 } });
    try {
      const page = await openPage(context);
      await page.evaluate(() => { window.__wheel = []; window.addEventListener('wheel', event => window.__wheel.push({ dx: event.deltaX, dy: event.deltaY, prevented: event.defaultPrevented }), { passive: true }); });
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('.pro-sidebar-tree')).overscrollBehaviorX)).toBe('contain');
      const box = await rowBox(page, 'c');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 30);
      await settle(page, 200);
      for (let i = 0; i < 18; i += 1) { await page.mouse.wheel(-14, 0); await page.waitForTimeout(14); }
      expect(await page.evaluate(() => document.querySelector('[data-thread-id="c"]').style.transform)).toMatch(/translate3d\(\d/);
      await page.waitForFunction(() => window.__log.includes('pin:c'), null, { timeout: 4000 });
      const wheel = await page.evaluate(() => window.__wheel);
      expect(wheel.filter(entry => entry.dx !== 0).every(entry => entry.prevented)).toBe(true);
      expect(wheel.filter(entry => entry.dy !== 0 && entry.dx === 0).every(entry => !entry.prevented)).toBe(true);
      await settle(page);

      const a = await rowBox(page, 'a');
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      for (let i = 0; i < 24; i += 1) { await page.mouse.wheel(14, 0); await page.waitForTimeout(14); }
      await page.waitForFunction(() => !document.querySelector('[data-thread-id="a"]'), null, { timeout: 4000 });
      expect((await log(page)).filter(entry => entry.startsWith('archive'))).toEqual(['archive:a']);
      expect(await noOverflow(page)).toBe(true);
      expect(page.url()).toBe(`${origin}/`);
      await page.getByRole('button', { name: 'Undo' }).click();
      await page.waitForFunction(() => document.querySelector('[data-thread-id="a"]'));
      expect(await page.evaluate(() => document.querySelectorAll('[data-thread-id="a"]').length)).toBe(1);
    } finally { await context.close(); }
  }, 60000);

  it('desktop 1300: a sideways mouse drag never swipes and leaves no offset or duplicate row, and reorder still works', async () => {
    const context = await browser.newContext({ viewport: { width: 1300, height: 800 } });
    try {
      orderState = { revision: 0, projects: {} };
      const page = await openPage(context);
      const box = await rowBox(page, 'b');
      await page.mouse.move(box.x + 60, box.y + box.height / 2);
      await page.mouse.down();
      for (let i = 1; i <= 10; i += 1) { await page.mouse.move(box.x + 60 - i * 6, box.y + box.height / 2 + 1); await page.waitForTimeout(12); }
      await page.mouse.up();
      await settle(page, 300);
      expect(await page.evaluate(() => ({
        transforms: [...document.querySelectorAll('.threads-session-item')].map(row => row.style.transform).filter(Boolean),
        actions: document.querySelectorAll('.threads-swipe-action').length,
        copies: document.querySelectorAll('[data-thread-id="b"]').length,
        dragging: document.querySelectorAll('.thread-reorder-dragging').length,
      }))).toEqual({ transforms: [], actions: 0, copies: 1, dragging: 0 });
      expect((await log(page)).filter(entry => /archive|pin/.test(entry))).toEqual([]);

      await page.locator('[data-thread-id="c"]').dragTo(page.locator('[data-thread-id="a"]'), { targetPosition: { x: 20, y: 2 } });
      await page.waitForFunction(() => document.querySelector('.threads-recent .threads-session-topic').textContent.startsWith('Charlie'));
      expect(orderState.projects['/repo']).toEqual(['c', 'a', 'b', 'd']);
      expect(await page.evaluate(() => document.querySelectorAll('.thread-reorder-dragging').length)).toBe(0);
    } finally { await context.close(); }
  }, 60000);
});
