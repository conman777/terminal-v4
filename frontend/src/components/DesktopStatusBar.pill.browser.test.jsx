import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchSharedChromium } from '../test/sharedChromium';

let browser, server, origin;
beforeAll(async () => {
  const fixture = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import './src/styles.css';
    import './src/WorkspaceUI.css';
    import './src/ProUI.css';
    import './src/WorkspaceShell.css';
    import './src/components/TerminalPane.css';
    import './src/components/OrchestraIdeasPanel.css';
    import { AutocorrectProvider } from './src/contexts/AutocorrectContext';
    import { DesktopStatusBar } from './src/components/DesktopStatusBar';
    import { ModelSettingsPopover } from './src/components/ModelSettingsPopover';
    const phone = location.search.includes('phone');
    const model = <ModelSettingsPopover composerTrigger modelLabel="GPT-6.2-Sol" value={{ reasoning: 'medium' }} reasoningLevels={['low', 'medium', 'high', 'xhigh']} />;
    createRoot(document.getElementById('root')).render(<AutocorrectProvider>
      <main className={phone ? 'mobile-shell mobile-ui mobile-shell-parity mobile-shell-codex' : 'environment-shell'} style={{ height: '100dvh', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
        {location.search.includes('terminal') ? <div className="terminal-pane-ui" style={{display:'flex', height:'100%'}}>
          <div className="pane-content"><div className="terminal-with-status">
            <div className="desktop-terminal-stack"><div style={{flex:1}} />
              <DesktopStatusBar sessionId="term" composerValue="Hello" onComposerChange={() => {}} onComposerSubmit={() => {}}
                showTopRow={false} showMicButtons={false} showAiSelector={false} composerSubmitLabel="Send to terminal" />
            </div>
            <aside className="orc-ideas-panel">Ideas</aside>
          </div></div>
        </div> : <DesktopStatusBar sessionId="s" compactConversation={!phone} compactInputOptions={phone} composerValue="Hello" onComposerChange={() => {}} onComposerSubmit={() => {}}
          showTopRow={false} showMicButtons={false} showAiSelector={false} composerPrimaryAction={model} />}
      </main></AutocorrectProvider>);
  `;
  const output = execFileSync(process.execPath, ['-e', `require('esbuild').build({stdin:{contents:process.argv[1],resolveDir:process.cwd(),loader:'jsx'},bundle:true,write:false,outdir:'out',format:'iife',jsx:'automatic',loader:{'.css':'css','.svg':'dataurl','.png':'dataurl','.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'},define:{'import.meta.env.VITE_API_URL':'""','import.meta.env.DEV':'false','import.meta.env.MODE':'"test"','import.meta.env.BASE_URL':'"/"','import.meta.env.PROD':'true'},logLevel:'error'}).then(r=>process.stdout.write(JSON.stringify(r.outputFiles.map(f=>({path:f.path,text:f.text})))))`, fixture], { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const bundle = JSON.parse(output);
  server = createServer((req, res) => {
    if (req.url === '/fixture.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.find(f => f.path.endsWith('.js')).text); return; }
    if (req.url === '/fixture.css') { res.setHeader('Content-Type', 'text/css'); res.end(bundle.find(f => f.path.endsWith('.css')).text); return; }
    if (req.url.startsWith('/api/')) { res.statusCode = 404; res.end('{}'); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>');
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

describe('pill and dock composer layout', () => {
  it('keeps the terminal attachment control icon-only with an accessible label', async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 760 } });
    try {
      await page.goto(origin + '?terminal');
      const attach = page.getByRole('button', { name: 'Add image' });
      await attach.waitFor();
      expect(await attach.innerText()).toBe('');
      expect(await attach.locator('svg').isVisible()).toBe(true);
      for (const width of [900, 560]) {
        await page.setViewportSize({ width, height: 760 });
        const panel = await page.locator('.orc-ideas-panel').boundingBox();
        const send = page.getByRole('button', { name: 'Send to terminal' });
        await send.click({ trial: true, timeout: 2000 });
        const box = await send.boundingBox();
        if (width === 900) expect(box.x + box.width).toBeLessThanOrEqual(panel.x);
        else expect(box.y).toBeGreaterThanOrEqual(panel.y + panel.height);
      }
    } finally { await page.close(); }
  });

  it('sits the effort bars on the model name baseline with the tallest bar as tall as a lowercase l', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 700 } });
    try {
      const page = await context.newPage();
      await page.goto(origin);
      const measured = await page.locator('.composer-model-trigger').evaluate(trigger => {
        const bars = trigger.querySelector('.effort-bars');
        const probe = document.createElement('span');
        probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
        trigger.insertBefore(probe, bars);
        const baseline = probe.getBoundingClientRect().top;
        probe.remove();
        const tallest = bars.lastElementChild.getBoundingClientRect();
        const context2d = document.createElement('canvas').getContext('2d');
        context2d.font = getComputedStyle(trigger.querySelector('.composer-model-name')).font;
        return { bottomOffset: Math.abs(tallest.bottom - baseline), heightDifference: Math.abs(baseline - tallest.top - context2d.measureText('l').actualBoundingBoxAscent) };
      });
      expect(measured.bottomOffset).toBeLessThan(0.5);
      expect(measured.heightDifference).toBeLessThan(0.5);
    } finally { await context.close(); }
  });

  it.each([360, 390])('fits the dock and pill at %ipx with 16px gutters and 44px touch targets', async width => {
    const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/?phone`);
      const layout = await page.evaluate(() => {
        const box = selector => document.querySelector(selector).getBoundingClientRect();
        return { left: box('.composer-dock > summary').left, right: innerWidth - box('.status-composer-pill').right, overflow: document.documentElement.scrollWidth > innerWidth,
          targets: ['.composer-dock > summary', '.status-send-btn', '.composer-model-trigger'].map(selector => Math.min(box(selector).width, box(selector).height)) };
      });
      expect(layout).toEqual({ left: 16, right: 16, overflow: false, targets: [44, 44, 44] });
    } finally { await context.close(); }
  });
});

it('keeps pasted credentials out of the phone draft and masks the review input', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(origin + '?phone');
    const input = page.getByLabel('Command composer');
    await input.focus();
    const blocked = await input.evaluate(node => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'sk-proj-' + 'x'.repeat(30));
      return !node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    expect(blocked).toBe(true);
    const dialog = page.getByRole('dialog', { name: 'Review possible secrets' });
    await dialog.waitFor({ timeout: 3000 });
    expect(await dialog.getByLabel('Secret value 1').getAttribute('type')).toBe('password');
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: 3000 });
    expect(await input.inputValue()).toBe('Hello');
  } finally { await page.close(); }
});
