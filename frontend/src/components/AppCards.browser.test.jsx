import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchSharedChromium } from '../test/sharedChromium';

// Renders the real sidebar and phone drawer in Chromium with several apps, then checks layout and (when
// V4_CARD_SHOTS_DIR is set) writes screenshots.
let browser, server, origin, bundle;
const shotsDir = process.env.V4_CARD_SHOTS_DIR || '';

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
    const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
    const root = '/Users/demo/dev/';
    const WIN = { id: 'win', label: 'Windows PC' };
    const MINI = { id: 'mini', label: 'Mac mini' };
    const t = (id, topic, project, minutes, extra = {}) => ({
      id, title: topic, cwd: project ? root + project : '', updatedAt: ago(minutes), shell: 'claude', status: 'idle',
      ...extra, thread: { topic, projectPath: project ? root + project : '', lastActivityAt: ago(minutes), ...(extra.thread || {}) },
    });
    const sessions = [
      t('a', 'Full-App T3-Style UI Redesign', 'terminal-v4', 1, { isBusy: true, status: 'running' }),
      t('b', 'Fix thread menu', 'terminal-v4', 180),
      t('c', 'Windows tray icon test', 'terminal-v4', 5, { environment: WIN, threadLifecycle: { supported: true, requiresAttention: true } }),
      t('d', 'Pinned: ship the release checklist', 'terminal-v4', 400, { thread: { pinned: true } }),
      t('e', 'AI Portal Puzzle Room Design', 'portal3', 12, { environment: MINI, threadLifecycle: { supported: true, requiresAttention: true } }),
      t('f', '3D Factorio Gameplay Feedback', 'factorio-3d', 18, { environment: MINI, isBusy: true, status: 'running' }),
      t('g', 'Create a UI Design Skill', 'ui-design-skill', 30),
      t('h', 'Assess App Capability for Linking', 'cctv-face-detector', 2880),
      t('i', 'Scratch notes with no folder', '', 60),
    ];
    const names = { 'terminal-v4': 'terminal-v4', portal3: 'portal3', 'factorio-3d': '3d factorio', 'ui-design-skill': 'ui-design-skill', 'cctv-face-detector': 'cctv-face-detector', '': '' };
    const groups = Object.keys(names).map(key => ({ projectName: names[key], projectPath: key ? root + key : '', sessions: sessions.filter(s => s.thread.projectPath === (key ? root + key : '')) })).filter(g => g.sessions.length);
    const pinned = sessions.filter(s => s.thread.pinned);
    const activity = { a: { isBusy: true, busySince: Date.now() - 60000 }, f: { isBusy: true, busySince: Date.now() - 18 * 60000 }, g: { needsAttention: true } };
    const noop = () => {};
    const mobile = location.hash.startsWith('#mobile');
    function App() {
      const [selected, setSelected] = useState('a');
      return mobile
        ? <MobileDrawer isOpen onClose={noop} onCreateSession={noop} projects={[]} activeSessions={sessions} archivedSessions={[]} activeSessionId={selected} sessionActivity={activity} onSelectSession={setSelected} onViewChange={noop} sessionsGroupedByProject={groups} />
        : <ThemeProvider><div style={{ width: 250, height: '100vh' }}><ThreadsSidebar isCollapsed={false} workspacePath={root + 'terminal-v4'} onToggle={noop} projects={[]} sessionsGroupedByProject={groups} pinnedSessions={pinned} archivedSessions={[]} activeSessionId={selected} sessionActivity={activity} onSelectSession={setSelected} onPinSession={noop} onUnpinSession={noop} onArchiveSession={noop} onUnarchiveSession={noop} onTopicChange={noop} onCloseSession={noop} onCreateSession={noop} onCloseProject={noop} onAddProject={noop} onOpenSettings={noop} onTogglePreview={noop} onToggleFileManager={noop} logout={noop} /></div></ThemeProvider>;
    }
    createRoot(document.getElementById('root')).render(<App />);
  `;
  const out = execFileSync(process.execPath, ['-e', `require('esbuild').build({stdin:{contents:process.argv[1],resolveDir:process.cwd(),loader:'jsx'},bundle:true,write:false,outdir:'out',format:'iife',jsx:'automatic',loader:{'.css':'css','.svg':'dataurl','.png':'dataurl','.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'},define:{'import.meta.env.VITE_API_URL':'""','import.meta.env.DEV':'false','import.meta.env.MODE':'"test"','import.meta.env.BASE_URL':'"/"','import.meta.env.PROD':'true'},logLevel:'error'}).then(r=>process.stdout.write(JSON.stringify(r.outputFiles.map(f=>({path:f.path,text:f.text})))))`, fixture], { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  bundle = JSON.parse(out);
  const root = '/Users/demo/dev/';
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type = 'application/json') => { res.statusCode = code; res.setHeader('Content-Type', type); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (url.pathname === '/fixture.js') return send(200, bundle.find(f => f.path.endsWith('.js')).text, 'text/javascript');
    if (url.pathname === '/fixture.css') return send(200, bundle.find(f => f.path.endsWith('.css')).text, 'text/css');
    if (url.pathname === '/api/thread-order') return send(200, { revision: 0, projects: {} });
    if (url.pathname === '/api/workspace/git/branches') {
      return send(200, {
        branches: { [root + 'terminal-v4']: 'feat/orchestra-mode', [root + 'portal3']: 'main', [root + 'factorio-3d']: 'master', [root + 'ui-design-skill']: 'main', [root + 'cctv-face-detector']: 'main' },
        details: { [root + 'terminal-v4']: { diff: { files: 14, added: 2214, removed: 38120 }, pullRequest: { number: 412, state: 'OPEN', title: 'Orchestra mode', checks: {} } } },
      });
    }
    if (url.pathname === '/api/workspace/project-appearance') {
      const kinds = { 'terminal-v4': 'terminal', portal3: 'web', 'factorio-3d': 'game', 'ui-design-skill': 'library' };
      const name = url.searchParams.get('path').split('/').pop();
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#3b82f6"/><path d="M8 22 16 8l8 14z" fill="#fff"/></svg>';
      return send(200, { kind: kinds[name] || 'generic', icon: name === 'portal3' ? { mime: 'image/svg+xml', data: Buffer.from(svg).toString('base64') } : null });
    }
    if (url.pathname === '/api/settings') return send(200, { projectAppearance: { [(root + 'ui-design-skill').toLowerCase()]: { color: '#f472b6', glyph: 'brush' } } });
    if (url.pathname.startsWith('/api/')) return send(200, []);
    send(200, '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>', 'text/html');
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

const noOverflow = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

async function open(width, height, { theme, hash = '', touch = false, collapse = true }) {
  const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript(({ theme: mode, collapse: fold }) => {
    if (fold) localStorage.setItem('appCardsCollapsed', JSON.stringify(['/users/demo/dev/cctv-face-detector']));
    localStorage.setItem('theme', mode);
  }, { theme, collapse });
  const page = await context.newPage();
  await page.goto(origin + hash);
  await page.evaluate(mode => document.documentElement.setAttribute('data-theme', mode), theme);
  await page.locator('.app-card').first().waitFor();
  return { context, page };
}

describe('app cards in a real browser', () => {
  it.each(['dark', 'light'])('desktop sidebar (%s): groups apps, folds one card, shows machines and branch facts', async theme => {
    const { context, page } = await open(1280, 900, { theme });
    try {
      await page.waitForFunction(() => document.querySelector('.thread-diff-counts'));
      const cards = await page.locator('.app-card').evaluateAll(nodes => nodes.map(node => ({
        name: node.getAttribute('aria-label'),
        rows: [...node.querySelectorAll('.threads-session-topic')].map(row => row.textContent),
        counters: [...node.querySelectorAll('.app-counter')].map(counter => counter.getAttribute('aria-label')),
      })));
      expect(cards.map(card => card.name)).toEqual(['terminal-v4', 'portal3', '3d factorio', 'ui-design-skill', 'No project', 'cctv-face-detector']);
      expect(cards[0]).toEqual({
        name: 'terminal-v4',
        rows: ['Pinned: ship the release checklist', 'Full-App T3-Style UI Redesign', 'Windows tray icon test', 'Fix thread menu'],
        counters: ['1 waiting on you', '1 working'],
      });
      expect(cards[5].rows).toEqual([]);
      const facts = await page.locator('.app-card').first().locator('.threads-card-foot').evaluateAll(nodes => nodes.map(node => node.textContent));
      expect(facts.join('|')).toContain('feat/orchestra-mode');
      expect(facts.join('|')).toContain('+2.2k');
      expect(facts.join('|')).toContain('−38k');
      expect(await page.locator('.app-card .threads-card-foot').evaluateAll(nodes => nodes.filter(node => /\b(main|master)\b/.test(node.textContent)).length)).toBe(0);
      expect(await page.locator('.app-card').nth(1).locator('.app-tile img').count()).toBe(1);
      expect(await page.locator('.app-card').first().locator('.app-tile img').count()).toBe(0);
      expect(await page.locator('.app-machine-remote').allTextContents()).toEqual(['Windows PC', 'Mac mini', 'Mac mini']);
      expect(await noOverflow(page)).toBe(true);
      const tree = page.locator('.threads-card-list');
      const clipped = await tree.evaluate(node => [...node.querySelectorAll('.app-card')].filter(card => card.scrollWidth > card.clientWidth + 1).length);
      expect(clipped).toBe(0);
      if (shotsDir) {
        await page.screenshot({ path: `${shotsDir}/sidebar-${theme}.png`, clip: { x: 0, y: 0, width: 250, height: 900 } });
        await page.getByRole('button', { name: 'Thread actions for Fix thread menu' }).hover();
        await page.getByRole('button', { name: 'Thread actions for Fix thread menu' }).click();
        await page.getByRole('menu', { name: 'Actions for Fix thread menu' }).waitFor();
        await page.screenshot({ path: `${shotsDir}/sidebar-${theme}-thread-menu.png`, clip: { x: 0, y: 0, width: 520, height: 900 } });
        await page.keyboard.press('Escape');
        await page.locator('.app-card').nth(2).locator('.app-card-heading').hover();
        await page.getByRole('button', { name: 'Customize portal3' }).click();
        await page.getByRole('dialog', { name: 'Customize portal3' }).waitFor();
        await page.screenshot({ path: `${shotsDir}/sidebar-${theme}-customize.png`, clip: { x: 0, y: 0, width: 520, height: 900 } });
      }
    } finally { await context.close(); }
  }, 60000);

  it('folding a card is remembered after a reload', async () => {
    const { context, page } = await open(1280, 900, { theme: 'dark', collapse: false });
    try {
      const toggle = page.getByRole('button', { name: 'portal3', exact: true });
      await toggle.click();
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');
      await page.reload();
      await page.locator('.app-card').first().waitFor();
      expect(await page.getByRole('button', { name: 'portal3', exact: true }).getAttribute('aria-expanded')).toBe('false');
    } finally { await context.close(); }
  }, 60000);

  it.each([[360, 'dark'], [390, 'dark'], [390, 'light']])('phone drawer at %ipx (%s): same cards, 44px targets, no sideways scroll', async (width, theme) => {
    const { context, page } = await open(width, 844, { theme, hash: '#mobile', touch: true });
    try {
      await page.waitForFunction(() => document.querySelector('.thread-diff-counts'));
      expect(await noOverflow(page)).toBe(true);
      expect(await page.locator('.app-card').count()).toBe(6);
      const small = await page.locator('.mobile-drawer-modern .app-card-toggle, .mobile-drawer-modern .mobile-drawer-thread-item-modern, .mobile-drawer-modern .md-thread-related, .mobile-drawer-modern .app-card-action').evaluateAll(nodes => nodes
        .map(node => ({ label: node.getAttribute('aria-label') || node.textContent.slice(0, 20), height: node.getBoundingClientRect().height, width: node.getBoundingClientRect().width }))
        .filter(box => box.height < 43.5 || box.width < 43.5));
      expect(small).toEqual([]);
      const spill = await page.locator('.mobile-drawer-modern .mobile-drawer-thread-item-modern').evaluateAll(buttons => buttons.flatMap(button => {
        const right = button.getBoundingClientRect().right;
        return [...button.querySelectorAll('.app-state-label, .thread-item-time-modern, .md-thread-facts > *')]
          .filter(node => node.getBoundingClientRect().right > right + 0.5).map(node => node.textContent.trim());
      }));
      expect(spill).toEqual([]);
      const overflow = await page.locator('.mobile-drawer-modern .app-card').evaluateAll(cards => cards.filter(card => card.scrollWidth > card.clientWidth + 1).map(card => card.getAttribute('aria-label')));
      expect(overflow).toEqual([]);
      if (shotsDir) await page.screenshot({ path: `${shotsDir}/drawer-${width}-${theme}.png`, fullPage: false });
    } finally { await context.close(); }
  }, 60000);
});
