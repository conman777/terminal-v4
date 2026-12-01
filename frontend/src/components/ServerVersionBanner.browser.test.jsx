import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchSharedChromium } from '../test/sharedChromium';

// Renders the real banner over a stand-in app in Chromium: it must float without moving anything,
// stay inside a phone screen, and go away when dismissed. V4_VERSION_SHOTS_DIR also writes screenshots.
let browser, server, origin, bundle;
const shotsDir = process.env.V4_VERSION_SHOTS_DIR || '';

beforeAll(async () => {
  const fixture = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import './src/styles.css';
    import './src/WorkspaceShell.css';
    import ServerVersionBanner from './src/components/ServerVersionBanner';
    function App() {
      return <div className="environment-shell"><ServerVersionBanner />
        <header id="bar" style={{ height: 52, display: 'flex', alignItems: 'center', padding: '0 16px', background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-default)', color: 'var(--text-primary)' }}>Terminal V4 · Orchestra</header>
        <main id="content" style={{ padding: 16, color: 'var(--text-secondary)' }}><p>Thread content sits here and must not move when the notice appears.</p></main>
      </div>;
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
    if (url.pathname === '/api/health') return send(200, url.searchParams.get('level') === 'current' ? { status: 'ok', apiLevel: 2 } : { status: 'ok', apiLevel: 1, builtAt: '2026-10-29T08:30:00Z' });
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

async function open(width, height, theme, touch = false) {
  const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(mode => document.documentElement.setAttribute('data-theme', mode), theme);
  return { context, page };
}

describe('server version banner in a real browser', () => {
  it.each([[1100, 800, 'dark', false], [390, 844, 'dark', true], [390, 844, 'light', true]])('%ipx %s: floats under the bar without moving content or overflowing', async (width, height, theme, touch) => {
    const { context, page } = await open(width, height, theme, touch);
    try {
      const before = await page.locator('#content').boundingBox();
      await page.getByRole('status').waitFor();
      const after = await page.locator('#content').boundingBox();
      const box = await page.getByRole('status').boundingBox();
      expect(after).toEqual(before);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y).toBeGreaterThanOrEqual(52);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
      expect(await page.getByRole('status').textContent()).toContain('Restart the server to update.');
      expect(await page.getByRole('status').textContent()).toMatch(/29.*Oct.*2026|Oct.*29.*2026/);
      expect(await page.getByRole('status').evaluate(node => getComputedStyle(node).boxShadow)).toBe('none');
      const button = await page.getByRole('button', { name: 'Dismiss this notice' }).boundingBox();
      expect(button.height).toBeGreaterThanOrEqual(touch ? 44 : 28);
      if (shotsDir) await page.screenshot({ path: `${shotsDir}/version-banner-${width}-${theme}.png` });
      await page.getByRole('button', { name: 'Dismiss this notice' }).click();
      expect(await page.getByRole('status').count()).toBe(0);
      await page.reload();
      await page.waitForTimeout(400);
      expect(await page.getByRole('status').count()).toBe(0);
    } finally { await context.close(); }
  }, 60000);
});
