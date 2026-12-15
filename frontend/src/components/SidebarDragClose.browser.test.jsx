import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchSharedChromium } from '../test/sharedChromium';

// The threads panel beside the fixed icon rail: dragging its edge (or the rail toggle) narrows it in stages beside the
// rail, dropping lesser details first and fading over the last stretch, instead of sliding under the rail.
let browser, server, origin, bundle;

const NARROWEST = 264;
const PANEL = NARROWEST - 40;
const OPEN = 304;
const RAIL = 40;

beforeAll(async () => {
  const fixture = `
    import React, { useRef, useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import './src/styles.css';
    import './src/WorkspaceUI.css';
    import './src/ProUI.css';
    import './src/WorkspaceShell.css';
    import { ThemeProvider } from './src/contexts/ThemeContext';
    import { WorkspacePanel } from './src/components/WorkspacePanel';
    import ThreadsSidebar from './src/components/ThreadsSidebar';
    const quiet = { supported: true, snoozed: false, requiresAttention: false, settlementSupported: true, settled: false, canSettle: true };
    const make = (id, topic, extra = {}) => ({
      id, title: topic, runtime: 'claude', status: 'idle', cwd: '/repo', updatedAt: '2026-03-05T18:00:00.000Z',
      thread: { topic, projectPath: '/repo', lastActivityAt: '2026-03-05T18:00:00.000Z' }, threadLifecycle: { ...quiet, ...extra.threadLifecycle },
    });
    const live = [
      make('ss-a', 'Alpha conversation about layout'),
      make('ss-b', 'Bravo fork of alpha'),
      make('ss-e', 'Echo back later', { threadLifecycle: { snoozed: true, snoozedUntilMs: Date.now() + 30 * 60 * 1000 } }),
      ...Array.from({ length: 26 }, (_, index) => make('ss-done-' + index, 'Done thread ' + index, { threadLifecycle: { settled: true, canSettle: false } })),
    ];
    window.__toggles = 0;
    function App() {
      const [collapsed, setCollapsed] = useState(false);
      const [morph, setMorph] = useState(false);
      const toggle = () => { window.__toggles += 1; setCollapsed(value => !value); };
      const panel = useRef(null);
      const request = () => { if (!panel.current?.toggleCollapsed()) toggle(); };
      const noop = () => {};
      return <ThemeProvider><div className="environment-workspace"><div style={{ display: 'flex', height: '100vh' }}>
        <WorkspacePanel ref={panel} kind="navigation" collapsed={collapsed} onToggleCollapsed={toggle} onMorphChange={setMorph}>
          <ThreadsSidebar isCollapsed={collapsed && !morph} workspacePath="/repo" onToggle={request} onCreateTerminal={noop} projects={[]} pinnedSessions={[]} archivedSessions={[]}
            activeSessionId="" sessionActivity={{}} sessionsGroupedByProject={[{ projectName: 'Repo', projectPath: '/repo', sessions: live }]}
            onSelectSession={noop} onPinSession={noop} onUnpinSession={noop} onArchiveSession={noop} onUnarchiveSession={noop} onUpdateThreadMetadata={async () => ({})}
            onTopicChange={noop} onCloseSession={noop} onCreateSession={noop} onCloseProject={noop} onAddProject={noop} onOpenSettings={noop} onTogglePreview={noop} onToggleFileManager={noop} logout={noop} />
        </WorkspacePanel>
        <main data-testid="main" style={{ flex: 1, minWidth: 0 }} />
      </div></div></ThemeProvider>;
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
    if (url.pathname === '/api/thread-order') return send(200, { revision: 0, projects: {} });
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

async function openPage({ reducedMotion = 'no-preference' } = {}) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 760 }, reducedMotion });
  const page = await context.newPage();
  await page.goto(origin);
  await page.locator('.thread-tabs').waitFor();
  await page.waitForTimeout(200);
  return { page, close: () => context.close() };
}

// Where the panel's edge is, where the threads panel inside it is drawn (one pixel in from the edge line) and how wide it is
// laid out, whether its text is faded, whether the rail is closed, and whether the page scrolls sideways.
const layout = page => page.evaluate(() => {
  const panel = document.querySelector('.workspace-panel-navigation').getBoundingClientRect();
  const inner = document.querySelector('.threads-fold-inner')?.getBoundingClientRect();
  // Opacity as drawn, through every ancestor up to the panel, for the title, search, tabs and first thread.
  const drawnOpacity = node => { let value = 1; for (let up = node; up && !up.classList.contains('threads-fold'); up = up.parentElement) value *= Number(getComputedStyle(up).opacity); return value; };
  const faded = ['.pro-sidebar-title', '.pro-sidebar-search', '.threads-session-topic'].some(selector => {
    const node = document.querySelector(`.threads-fold ${selector}`);
    return node && drawnOpacity(node) < 1;
  });
  return {
    panel: Math.round(panel.width),
    innerLeft: inner ? Math.round(inner.left) : null,
    innerWidth: inner ? Math.round(inner.width) : null,
    faded,
    collapsed: document.querySelector('aside.pro-sidebar').classList.contains('collapsed'),
    pageScrolls: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  };
});
// Every rail control's box: these must never move.
const railBoxes = page => page.evaluate(() => [...document.querySelectorAll('.pro-sidebar-rail > *')].map(node => {
  const box = node.getBoundingClientRect();
  return [node.getAttribute('aria-label') || node.className, Math.round(box.left), Math.round(box.top), Math.round(box.width)];
}).filter(([, , , width]) => width > 0).map(([name, left, top]) => [name.replace(/^(Hide|Show) threads$/, 'Toggle threads'), left, top]));

async function grabEdge(page) {
  const edge = await page.getByRole('separator', { name: 'Resize navigation' }).boundingBox();
  const start = { x: edge.x + edge.width / 2, y: edge.y + 300 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  return start;
}
async function moveTo(page, from, x) {
  const steps = Math.max(1, Math.ceil(Math.abs(x - from.x) / 4));
  for (let i = 1; i <= steps; i += 1) await page.mouse.move(from.x + ((x - from.x) * i) / steps, from.y);
  return { x, y: from.y };
}
const settled = page => page.waitForTimeout(450);

describe('the threads panel beside the fixed rail', () => {
  it('narrows beside the rail with the edge, never sliding under it, while the rail stays put', async () => {
    const { page, close } = await openPage();
    const railOpen = await railBoxes(page);
    const start = await grabEdge(page);
    const mid = await moveTo(page, start, 160);
    const during = { ...(await layout(page)), rail: await railBoxes(page) };
    await moveTo(page, mid, 90);
    await page.mouse.up();
    await settled(page);
    const closed = { ...(await layout(page)), rail: await railBoxes(page) };
    expect({ during, closed, toggles: await page.evaluate(() => window.__toggles) }).toEqual({
      during: { panel: 160, innerLeft: RAIL, innerWidth: 160 - RAIL - 1, faded: false, collapsed: false, pageScrolls: false, rail: railOpen },
      closed: { panel: RAIL, innerLeft: null, innerWidth: null, faded: false, collapsed: true, pageScrolls: false, rail: railOpen },
      toggles: 1,
    });
    await close();
  });

  it('springs back open when let go before halfway', async () => {
    const { page, close } = await openPage();
    const start = await grabEdge(page);
    await moveTo(page, start, 200);
    await page.mouse.up();
    await settled(page);
    expect(await layout(page)).toEqual({ panel: NARROWEST, innerLeft: RAIL, innerWidth: PANEL - 1, faded: false, collapsed: false, pageScrolls: false });
    expect(await page.evaluate(() => window.__toggles)).toBe(0);
    await close();
  });

  it('widens beside the rail when the rail edge is dragged open', async () => {
    const { page, close } = await openPage();
    await page.getByRole('button', { name: 'Hide threads' }).click();
    await page.locator('aside.pro-sidebar.collapsed').waitFor();
    const start = await grabEdge(page);
    const mid = await moveTo(page, start, 180);
    expect(await layout(page)).toEqual({ panel: 180, innerLeft: RAIL, innerWidth: 180 - RAIL - 1, faded: false, collapsed: false, pageScrolls: false });
    await moveTo(page, mid, 320);
    await page.mouse.up();
    await settled(page);
    expect(await layout(page)).toEqual({ panel: 320, innerLeft: RAIL, innerWidth: 320 - RAIL - 1, faded: false, collapsed: false, pageScrolls: false });
    await close();
  });

  it('returns to the rail when an opening drag is let go early', async () => {
    const { page, close } = await openPage();
    await page.getByRole('button', { name: 'Hide threads' }).click();
    await page.locator('aside.pro-sidebar.collapsed').waitFor();
    const start = await grabEdge(page);
    await moveTo(page, start, 110);
    await page.mouse.up();
    await settled(page);
    expect(await layout(page)).toEqual({ panel: RAIL, innerLeft: null, innerWidth: null, faded: false, collapsed: true, pageScrolls: false });
    await close();
  });

  it('glides shut and open from the rail toggle, through every width in between', async () => {
    const { page, close } = await openPage();
    const sample = () => page.evaluate(() => new Promise(resolve => {
      const widths = [];
      const tick = () => {
        widths.push(Math.round(document.querySelector('.workspace-panel-navigation').getBoundingClientRect().width));
        if (widths.length < 40) requestAnimationFrame(tick); else resolve(widths);
      };
      requestAnimationFrame(tick);
    }));
    const closing = sample();
    await page.getByRole('button', { name: 'Hide threads' }).click();
    const shutWidths = await closing;
    await page.locator('aside.pro-sidebar.collapsed').waitFor();
    const opening = sample();
    await page.getByRole('button', { name: 'Show threads' }).click();
    const openWidths = await opening;
    await settled(page);
    const inBetween = widths => widths.filter(width => width > RAIL + 4 && width < OPEN - 4).length;
    expect({ shut: inBetween(shutWidths) >= 4, opened: inBetween(openWidths) >= 4, end: await layout(page) })
      .toEqual({ shut: true, opened: true, end: { panel: OPEN, innerLeft: RAIL, innerWidth: OPEN - RAIL - 1, faded: false, collapsed: false, pageScrolls: false } });
    await close();
  });

  it('closes straight away with reduced motion', async () => {
    const { page, close } = await openPage({ reducedMotion: 'reduce' });
    const start = await grabEdge(page);
    await moveTo(page, start, 90);
    await page.mouse.up();
    await page.waitForTimeout(80);
    expect(await layout(page)).toEqual({ panel: RAIL, innerLeft: null, innerWidth: null, faded: false, collapsed: true, pageScrolls: false });
    await close();
  });

  it('fits every tab label and count at the narrowest width', async () => {
    const { page, close } = await openPage();
    const start = await grabEdge(page);
    await moveTo(page, start, NARROWEST);
    await page.mouse.up();
    const clipped = await page.evaluate(() => [...document.querySelectorAll('.thread-tab-label, .rolling-count')]
      .filter(node => node.scrollWidth > node.clientWidth + 0.5).map(node => node.closest('.thread-tab').textContent));
    const labels = await page.locator('.thread-tab').allTextContents();
    expect([clipped, labels]).toEqual([[], ['Active2', 'Later1', 'Done26']]);
    await close();
  });

  it('drops lesser details in stages while narrowing, keeps tab words whole, and fades only near the rail', async () => {
    const { page, close } = await openPage();
    const shown = selector => page.evaluate(sel => [...document.querySelectorAll(`.threads-fold ${sel}`)].some(node => node.getClientRects().length > 0), selector);
    const stage = async () => ({
      tabs: await shown('.thread-tabs'),
      tabCounts: await shown('.thread-tab .rolling-count'),
      clippedTabs: await page.evaluate(() => [...document.querySelectorAll('.thread-tab-label')].filter(node => node.getClientRects().length && node.scrollWidth > node.clientWidth + 0.5).length),
      searchField: await page.evaluate(() => Math.round(document.querySelector('.pro-sidebar-search').getBoundingClientRect().width) > 30),
      projectName: await shown('.app-card-name'),
      opacity: Number(await page.evaluate(() => getComputedStyle(document.querySelector('.threads-fold-inner')).opacity)),
    });
    let at = await grabEdge(page);
    const stages = {};
    for (const width of [240, 190, 150, RAIL + 24]) {
      at = await moveTo(page, at, width);
      stages[width] = await stage();
    }
    await page.mouse.up();
    expect(stages).toEqual({
      240: { tabs: true, tabCounts: false, clippedTabs: 0, searchField: true, projectName: true, opacity: 1 },
      190: { tabs: true, tabCounts: false, clippedTabs: 0, searchField: false, projectName: true, opacity: 1 },
      150: { tabs: false, tabCounts: false, clippedTabs: 0, searchField: false, projectName: false, opacity: 1 },
      [RAIL + 24]: { tabs: false, tabCounts: false, clippedTabs: 0, searchField: false, projectName: false, opacity: 0.5 },
    });
    await close();
  });
});
