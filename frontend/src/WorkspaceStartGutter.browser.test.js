import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedChromiumPath } from './test/managedChromium';

const STYLESHEETS = ['styles.css', 'ProUI.css', 'WorkspaceShell.css', 'WorkspaceUI.css', 'components/DesktopComposer.css', 'components/WorkspaceStartView.css'];
const MARKUP = `<main class="environment-shell environment-workspace"><section class="workspace-start-view"><div class="workspace-start-shell">
  <div class="workspace-start-composer-shell">
    <div class="desktop-status-bar desktop-status-bar-shell workspace-composer"><form class="status-composer-shell"><textarea class="status-composer-input" aria-label="Command composer"></textarea></form></div>
    <button type="button" class="workspace-start-retry">Recheck availability</button>
    <p role="status" class="workspace-start-hint">Codex is unavailable. Complete agent setup on this host, then recheck availability.</p>
  </div>
</div></section></main>`;

let browser, css;
beforeAll(async () => {
  css = (await Promise.all(STYLESHEETS.map(file => readFile(resolve(process.cwd(), 'src', file), 'utf8')))).join('\n');
  browser = await chromium.launch({ executablePath: await managedChromiumPath(), headless: true });
});
afterAll(async () => { await browser?.close(); });

async function lefts(width) {
  const context = await browser.newContext({ viewport: { width, height: 800 } });
  try {
    const page = await context.newPage();
    await page.setContent(`<html data-theme="dark"><head><style>${css}</style></head><body>${MARKUP}</body></html>`);
    return await page.evaluate(() => {
      const left = selector => document.querySelector(selector).getBoundingClientRect().left;
      const hint = getComputedStyle(document.querySelector('.workspace-start-hint'));
      return {
        card: left('.status-composer-shell'),
        shell: left('.workspace-start-composer-shell'),
        retry: left('.workspace-start-retry'),
        hintText: left('.workspace-start-hint') + parseFloat(hint.paddingLeft),
      };
    });
  } finally { await context.close(); }
}

describe('start screen recheck button and hint', () => {
  it.each([320, 390])('line up with the composer card above them at %i px', async width => {
    const { card, retry, hintText } = await lefts(width);
    expect([retry, hintText]).toEqual([card, card]);
  });

  it('keeps the desktop alignment on a wide screen', async () => {
    const { shell, retry, hintText } = await lefts(1280);
    expect([retry, hintText]).toEqual([shell, shell]);
  });
});
