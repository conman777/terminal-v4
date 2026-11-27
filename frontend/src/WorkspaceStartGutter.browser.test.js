import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedChromiumPath } from './test/managedChromium';

const STYLESHEETS = ['styles.css', 'ProUI.css', 'WorkspaceShell.css', 'WorkspaceUI.css', 'components/DesktopComposer.css',
  'components/WelcomePanel.css', 'components/WorkspaceStartView.css'];
const MARKUP = `<main class="environment-shell environment-workspace"><section class="workspace-start-view"><div class="workspace-start-shell">
  <div class="workspace-start-composer-shell"></div>
  <button type="button" class="workspace-start-retry">Recheck availability</button>
  <p role="status" class="workspace-start-hint">Codex is unavailable. Complete agent setup on this host, then recheck availability.</p>
  <section class="welcome-panel"><h2>Welcome to Terminal V4</h2><p>Connect an agent, open a project, and start your first thread.</p></section>
</div></section></main>`;

let browser, css;
beforeAll(async () => {
  css = (await Promise.all(STYLESHEETS.map(file => readFile(resolve(process.cwd(), 'src', file), 'utf8')))).join('\n');
  browser = await chromium.launch({ executablePath: await managedChromiumPath(), headless: true });
});
afterAll(async () => { await browser?.close(); });

describe('start screen recheck button and hint', () => {
  it.each([320, 390])('line up with the welcome panel content, not its outer edge, at %i px', async width => {
    const context = await browser.newContext({ viewport: { width, height: 800 } });
    try {
      const page = await context.newPage();
      await page.setContent(`<html data-theme="dark"><head><style>${css}</style></head><body>${MARKUP}</body></html>`);
      const lefts = await page.evaluate(() => {
        const left = selector => document.querySelector(selector).getBoundingClientRect().left;
        const panel = getComputedStyle(document.querySelector('.welcome-panel'));
        const hint = getComputedStyle(document.querySelector('.workspace-start-hint'));
        return {
          panelContent: left('.welcome-panel') + parseFloat(panel.borderLeftWidth) + parseFloat(panel.paddingLeft),
          retry: left('.workspace-start-retry'),
          hintText: left('.workspace-start-hint') + parseFloat(hint.paddingLeft),
        };
      });
      expect([lefts.retry, lefts.hintText]).toEqual([lefts.panelContent, lefts.panelContent]);
    } finally { await context.close(); }
  });

  it('keeps the desktop alignment on a wide screen', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await page.setContent(`<html data-theme="dark"><head><style>${css}</style></head><body>${MARKUP}</body></html>`);
      const lefts = await page.evaluate(() => ['.workspace-start-shell', '.workspace-start-retry', '.workspace-start-hint']
        .map(selector => document.querySelector(selector).getBoundingClientRect().left));
      expect(lefts).toEqual([lefts[0], lefts[0], lefts[0]]);
    } finally { await context.close(); }
  });
});
