import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedChromiumPath } from '../test/managedChromium';

let browser, server, origin;
beforeAll(async () => {
  const fixture = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import './src/styles.css';
    import './src/WorkspaceUI.css';
    import './src/ProUI.css';
    import { DesktopConversationView } from './src/components/DesktopConversationView';
    const long = location.hash === '#long';
    const path = long ? '~/Developer/terminal-v4-with-a-very-long-project-name/exports/codex/sessions/2026/12/02' : '~/.codex/sessions';
    const approval = { approvalId: 'outside', toolName: 'Read', toolInput: { file_path: '/Users/x/a.jsonl' }, description: 'Claude wants to use Read.', outsideFolder: { path, grantable: true } };
    function App() {
      const [decision, setDecision] = useState('');
      return <main style={{height: '100dvh', display: 'flex', flexDirection: 'column'}}><DesktopConversationView turns={[]} mode="structured" aiType="claude" connectionState="online" isSendReady showHeader={false} isStreaming pendingApproval={approval} allowApprovalForSession exactSessionAllow onApprove={(approved, _approval, _answers, options) => setDecision(approved ? (options?.forSession ? 'folder' : 'once') : 'denied')} /><output>{decision}</output></main>;
    }
    createRoot(document.getElementById('root')).render(<App />);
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
  browser = await chromium.launch({ executablePath: await managedChromiumPath(), headless: true });
}, 60000);
afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function open(width, hash = '') {
  const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: width < 500 });
  const page = await context.newPage();
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(`${origin}/${hash}`);
  await page.getByRole('group', { name: 'Approval required' }).waitFor();
  return { context, page };
}

describe('outside-folder approval in a browser', () => {
  it('shortens a long folder in the middle inside the button at 360px', async () => {
    const { context, page } = await open(360, '#long');
    try {
      const button = page.getByRole('button', { name: /^Allow .* for this chat$/ });
      const box = await button.boundingBox();
      const parts = await page.evaluate(() => {
        const head = document.querySelector('.outside-approval-path-head');
        const tail = document.querySelector('.outside-approval-path-tail');
        const button = document.querySelector('.outside-approval-folder-button');
        const rect = element => element.getBoundingClientRect();
        return { clipped: head.scrollWidth > head.clientWidth, tail: tail.textContent, tailRight: rect(tail).right, buttonRight: rect(button).right, buttonScroll: button.scrollWidth <= button.clientWidth, page: document.documentElement.scrollWidth <= document.documentElement.clientWidth };
      });
      if (process.env.V4_OUTSIDE_APPROVAL_SCREENSHOT) await page.screenshot({ path: process.env.V4_OUTSIDE_APPROVAL_SCREENSHOT });
      expect(parts.clipped).toBe(true);
      expect(parts.tail.endsWith('2026/12/02')).toBe(true);
      expect(parts.tailRight).toBeLessThanOrEqual(parts.buttonRight);
      expect([parts.buttonScroll, parts.page, box.x + box.width <= 360]).toEqual([true, true, true]);
    } finally { await context.close(); }
  }, 60000);

  it.each([360, 1280])('keeps three usable buttons at %ipx and sends the decision', async width => {
    const { context, page } = await open(width);
    try {
      const names = ['Allow once', 'Allow ~/.codex/sessions for this chat', 'Deny'];
      for (const name of names) {
        const target = page.getByRole('button', { name, exact: true });
        await target.scrollIntoViewIfNeeded();
        if (width < 500) expect((await target.boundingBox()).height).toBeGreaterThanOrEqual(44);
      }
      await page.getByRole('button', { name: names[1], exact: true }).click();
      expect(await page.locator('output').textContent()).toBe('folder');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    } finally { await context.close(); }
  }, 60000);

  it('answers Enter and Escape only while the card has focus', async () => {
    const { context, page } = await open(1280);
    try {
      await page.keyboard.press('Escape');
      expect(await page.locator('output').textContent()).toBe('');
      await page.getByRole('group', { name: 'Approval required' }).focus();
      await page.keyboard.press('Enter');
      expect(await page.locator('output').textContent()).toBe('once');
      await page.getByRole('group', { name: 'Approval required' }).focus();
      await page.keyboard.press('Escape');
      expect(await page.locator('output').textContent()).toBe('denied');
    } finally { await context.close(); }
  }, 60000);
});
