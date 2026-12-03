import { managedChromiumPath } from '../test/managedChromium';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

function compileFixture() {
  const { build } = require('esbuild');
  build({
    stdin: {
      contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {DevServerBar} from './BrowserAppBar';
        const root=createRoot(document.getElementById('root'));
        window.mount=()=>root.render(<DevServerBar folder="/work/a-project-folder-with-a-long-name"/>);`,
      resolveDir: process.argv[1], loader: 'jsx'
    },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, define: { 'import.meta.env': '{"DEV":false}' },
    plugins: [{ name: 'fixture-api', setup(builder) {
      builder.onResolve({ filter: /^(\.\.\/utils|\.)\/api$/ }, () => ({ path: 'fixture-api', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export async function apiFetch(path){
        const run={status:'running',command:'pnpm run dev',relativeCwd:'apps/web',sessionId:'t',startedAt:1,port:5173,url:'http://localhost:5173/',lastLines:[]};
        const body=path.startsWith('/api/tailnet-shares')?[{id:'s',targetPort:5173,url:'http://100.77.116.11:51234/',expiresAt:Date.now()+1800000}]
          :{folder:'/work',suggestion:{command:'pnpm run dev',relativeCwd:'apps/web',port:5173},blocked:null,remembered:true,run};
        return {ok:true,status:200,json:async()=>body};
      }` }));
    } }]
  }).then(result => process.stdout.write(result.outputFiles[0].text));
}

let browser, script, styles;
beforeAll(async () => {
  script = execFileSync(process.execPath, ['-e', `(${compileFixture.toString()})()`, resolve(process.cwd(), 'src/components')], { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  styles = await readFile(resolve(process.cwd(), 'src/components/BrowserAppBar.css'), 'utf8');
  browser = await chromium.launch({ executablePath: await managedChromiumPath(), headless: true });
});
afterAll(async () => { await browser?.close(); });

describe('BrowserAppBar layout', () => {
  it.each([
    { width: 390, hasTouch: true, minTarget: 44, maxRow: 48 },
    { width: 390, hasTouch: false, minTarget: 44, maxRow: 48 },
    { width: 1024, hasTouch: false, minTarget: 32, maxRow: 40 },
  ])('keeps the running and shared line on one row at $width px with touch=$hasTouch', async ({ width, hasTouch, minTarget, maxRow }) => {
    const context = await browser.newContext({ viewport: { width, height: 400 }, hasTouch, isMobile: hasTouch });
    try {
      const page = await context.newPage();
      await page.setContent(`<meta name="viewport" content="width=device-width"><style>*{box-sizing:border-box}body{margin:0;background:#000;color:#f5f5f5;font:14px -apple-system,system-ui;--border-subtle:rgb(255 255 255/8%);--text-primary:#f5f5f5;--text-secondary:#a3a3a3;--bg-hover:rgb(255 255 255/4%);--accent-primary:#4f6ef7;--error:#f87171}${styles}</style><div id="root"></div>`);
      await page.addScriptTag({ content: script });
      await page.evaluate(() => window.mount());
      await page.getByText(/^until /).waitFor();
      const geometry = await page.evaluate(() => {
        const row = document.querySelector('.browser-app-bar-row').getBoundingClientRect();
        const buttons = [...document.querySelectorAll('.browser-app-bar-actions button')].map(button => button.getBoundingClientRect());
        return {
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          rowHeight: row.height,
          buttonsInside: buttons.every(box => box.left >= row.left && box.right <= row.right && box.top >= row.top && box.bottom <= row.bottom),
          smallestTarget: Math.min(...buttons.map(box => Math.min(box.width, box.height))),
          text: document.querySelector('.browser-app-bar-text').getBoundingClientRect().width,
        };
      });
      expect({ ...geometry, rowHeight: geometry.rowHeight <= maxRow, smallestTarget: geometry.smallestTarget >= minTarget, text: geometry.text > 60 })
        .toEqual({ overflow: 0, rowHeight: true, buttonsInside: true, smallestTarget: true, text: true });
      if (process.env.BROWSER_APP_BAR_SHOT) await page.locator('.browser-app-bar').screenshot({ path: `${process.env.BROWSER_APP_BAR_SHOT}-${width}-${hasTouch}.png` });
    } finally { await context.close(); }
  }, 30000);
});
