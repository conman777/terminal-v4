import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedChromiumPath } from '../test/managedChromium';

// The turn card and its diff pane in real Chromium: beside the chat on desktop, full screen on phones.
const root = process.cwd();
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import './src/styles.css';
import './src/WorkspaceUI.css';
import './src/ProUI.css';
import { TurnChangesCard } from './src/components/TurnChangesCard';
import { DiffPane } from './src/components/DiffPane';
import { WorkspacePanel } from './src/components/WorkspacePanel';
import { closeWorkspaceToolsPanel, registerWorkspaceToolsHost, useWorkspaceToolsRequest } from './src/utils/workspaceToolsPanel';

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get('theme') || 'dark';
const large = params.get('size') === 'large';
const files = large
  ? Array.from({ length: 300 }, (_, i) => ({ path: 'src/file-' + String(i).padStart(3, '0') + '.js', status: 'M', added: 1, removed: 0 }))
  : [
    { path: 'frontend/src/components/DiffPane.jsx', status: 'A', added: 142, removed: 0 },
    { path: 'rust/crates/api/src/workspace_git/history.rs', status: 'M', added: 38, removed: 6 },
    { path: 'frontend/src/components/TurnChangesCard.jsx', status: 'M', added: 21, removed: 64 },
    { path: 'README.md', status: 'M', added: 3, removed: 1 },
    { path: 'docs/diagram.png', status: 'M', added: null, removed: null, binary: true },
  ];
const changes = { from: 'a'.repeat(40), to: 'b'.repeat(40), added: files.reduce((sum, file) => sum + (file.added || 0), 0), removed: files.reduce((sum, file) => sum + (file.removed || 0), 0), files };
if (params.get('host') === 'panel') registerWorkspaceToolsHost();

function Host() {
  const request = useWorkspaceToolsRequest();
  return request && <WorkspacePanel kind="tools" label="Diff" onClose={closeWorkspaceToolsPanel}>
    <DiffPane key={request.key} workspacePath={request.workspacePath} turnRange={request.turnRange} initialFile={request.initialFile} onComment={text => { window.lastComment = text; }} onClose={closeWorkspaceToolsPanel} />
  </WorkspacePanel>;
}

createRoot(document.getElementById('root')).render(<div style={{ display: 'flex', height: '100vh', background: 'var(--bg-base)' }}>
  <main style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: '24px 16px' }}>
    <div className="turn-changes" style={{ padding: '12px 14px', border: 0, background: 'transparent' }}>Add a diff pane beside the chat with a file list, highlighting and a source picker.</div>
    <TurnChangesCard changes={changes} workspacePath="/synthetic/repo" />
  </main>
  <Host />
</div>);`;

const JS_PATCH = `@@ -1,12 +1,16 @@
 import { useEffect, useMemo, useState } from 'react';
-import { apiGet } from '../utils/api';
+import { List } from 'react-window';
+import { apiGet } from '../utils/api';
 import { DiffView } from './DiffView';

-// Shows one file at a time inside the turn card.
-export function TurnDiff({ patch }) {
-  return <pre>{patch}</pre>;
+// The diff pane beside the chat: choose what to compare and step through files.
+export function DiffPane({ workspacePath, turnRange = null }) {
+  const [source, setSource] = useState(turnRange ? 'turn' : 'uncommitted');
+  const files = useMemo(() => status?.files || [], [status]);
+  if (files.length === 0) return <p className="diff-pane-note">No uncommitted changes.</p>;
+  return <DiffView patch={diff.patch} file={file.path} layout="split" fill />;
 }

 const STATUS_WORDS = { M: 'modified', A: 'added', D: 'deleted' };
`;
const RUST_PATCH = `@@ -20,9 +20,14 @@ use std::path::Path;
 /// The first parent and the commit itself.
-pub(super) async fn commit_range(repo: &Path) -> Result<String, ApiError> {
-    resolve_ref(repo, "HEAD").await
+pub(super) async fn commit_range(repo: &Path, commit: &str) -> Result<(String, String), ApiError> {
+    let commit = resolve_ref(repo, commit).await?;
+    let parent = match resolve_ref(repo, &format!("{commit}^1")).await {
+        Ok(parent) => parent,
+        Err(_) => empty_tree(repo).await?, // the root commit
+    };
+    Ok((parent, commit))
 }
`;
const LARGE_PATCH = '@@ -1,2500 +1,2500 @@\n' + Array.from({ length: 2500 }, (_, i) => `-const value${i} = ${i};\n+const value${i} = ${i + 1};`).join('\n') + '\n';

let browser, server, origin;
const shots = process.env.V4_DIFF_PANE_SCREENSHOTS;

beforeAll(async () => {
  const bundle = JSON.parse(execFileSync(process.execPath, ['src/test/bundleFixture.mjs'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, input: JSON.stringify({ entry, root }) }));
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
    if (url.pathname === '/fixture.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.find(f => f.path.endsWith('.js')).text); return; }
    if (url.pathname === '/fixture.css') { res.setHeader('Content-Type', 'text/css'); res.end(bundle.find(f => f.path.endsWith('.css')).text); return; }
    if (url.pathname === '/api/workspace/git/commits') return json({ branch: 'feat/diff-pane', defaultBase: 'origin/main', commits: [{ sha: 'c'.repeat(40), shortSha: 'ccccccc', subject: 'feat(diff): add the diff pane', author: 'Dev', date: '2026-11-25T09:00:00Z' }] });
    if (url.pathname === '/api/workspace/git/status') {
      const large = req.headers.referer?.includes('size=large');
      if (url.searchParams.get('mode') === 'uncommitted') return json({ branch: 'feat/diff-pane', files: [{ path: 'src/big.js', status: 'M', added: 2500, removed: 2500, binary: false }] });
      return json({ branch: 'feat/diff-pane', truncated: false, files: large
        ? Array.from({ length: 300 }, (_, i) => ({ path: 'src/file-' + String(i).padStart(3, '0') + '.js', status: 'M', added: 1, removed: 0, binary: false }))
        : [
          { path: 'frontend/src/components/DiffPane.jsx', status: 'A', added: 142, removed: 0, binary: false },
          { path: 'rust/crates/api/src/workspace_git/history.rs', status: 'M', added: 38, removed: 6, binary: false },
          { path: 'frontend/src/components/TurnChangesCard.jsx', status: 'M', added: 21, removed: 64, binary: false },
          { path: 'README.md', status: 'M', added: 3, removed: 1, binary: false },
          { path: 'docs/diagram.png', status: 'M', added: null, removed: null, binary: true },
        ] });
    }
    if (url.pathname === '/api/workspace/git/diff') {
      const file = url.searchParams.get('file');
      return json({ binary: false, truncated: false, patch: file === 'src/big.js' ? LARGE_PATCH : file.endsWith('.rs') ? RUST_PATCH : file.endsWith('.md') ? '@@ -1 +1 @@\n-# Terminal\n+# Terminal V4\n' : JS_PATCH });
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: await managedChromiumPath(), headless: true });
}, 120000);

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

const noPageScroll = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

describe('turn changes and the diff pane in a browser', () => {
  it.each(['dark', 'light'])('opens beside the chat on desktop with highlighting and file stepping (%s)', async theme => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/?host=panel&theme=${theme}`);
      await page.getByRole('button', { name: 'Open diff' }).click();
      const pane = page.getByRole('region', { name: 'Diff' });
      await page.getByLabel('Diff for frontend/src/components/DiffPane.jsx').waitFor();
      const [paneBox, chatBox] = [await pane.boundingBox(), await page.locator('main').boundingBox()];
      expect([paneBox.x > chatBox.x + 400, await page.getByRole('dialog').count(), await page.locator('.diff-added .syntax-keyword').count() > 3]).toEqual([true, 0, true]);
      if (shots) await page.screenshot({ path: join(shots, `diff-pane-desktop-${theme}.png`) });
      await pane.getByRole('button', { name: /^frontend\/src\/components\/DiffPane\.jsx/ }).click();
      await page.keyboard.press(']');
      await page.getByLabel('Diff for rust/crates/api/src/workspace_git/history.rs').waitFor();
      await page.getByRole('button', { name: 'Split' }).click();
      expect(await page.locator('.diff-view-split').count()).toBe(1);
      if (shots) await page.screenshot({ path: join(shots, `diff-pane-desktop-split-${theme}.png`) });
      expect(await noPageScroll(page)).toBe(true);
    } finally { await context.close(); }
  }, 60000);

  it.each(['dark', 'light'])('opens full screen on a phone (%s)', async theme => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/?theme=${theme}`);
      if (shots && theme === 'dark') await page.screenshot({ path: join(shots, 'turn-card-phone-dark.png') });
      await page.getByRole('button', { name: 'rust/crates/api/src/workspace_git/history.rs' }).tap();
      const dialog = page.getByRole('dialog', { name: 'Diff' });
      await page.getByLabel('Diff for rust/crates/api/src/workspace_git/history.rs').waitFor();
      const box = await dialog.boundingBox();
      const file = dialog.getByRole('button', { name: /^README\.md/ });
      expect([Math.round(box.x), Math.round(box.width), (await file.boundingBox()).height >= 44, await noPageScroll(page)]).toEqual([0, 390, true, true]);
      if (shots) await page.screenshot({ path: join(shots, `diff-pane-phone-${theme}.png`) });
      await dialog.getByRole('button', { name: 'Next file' }).tap();
      await page.getByLabel('Diff for frontend/src/components/TurnChangesCard.jsx').waitFor();
      await dialog.getByRole('button', { name: 'Close diff' }).tap();
      expect(await dialog.count()).toBe(0);
    } finally { await context.close(); }
  }, 60000);

  it('renders only the visible rows of a long file list and a long diff', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/?host=panel&size=large`);
      await page.getByRole('button', { name: 'Open diff' }).click();
      await page.getByLabel('Diff for src/file-000.js').waitFor();
      const renderedFiles = await page.locator('.diff-pane-file').count();
      await page.getByLabel('Diff source').selectOption('uncommitted');
      const diff = page.getByLabel('Diff for src/big.js');
      await diff.waitFor();
      const renderedRows = await page.locator('.diff-virtual-row').count();
      await diff.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.getByText('const value2499 = 2500;', { exact: true }).waitFor();
      const visibleLast = await page.getByText('const value2499 = 2500;', { exact: true }).boundingBox();
      const listBox = await diff.boundingBox();
      expect([renderedFiles < 60, renderedRows < 200, listBox.height > 300, visibleLast.y >= listBox.y && visibleLast.y + visibleLast.height <= listBox.y + listBox.height + 1, await noPageScroll(page)]).toEqual([true, true, true, true, true]);
      if (shots) await page.screenshot({ path: join(shots, 'diff-pane-large.png') });
    } finally { await context.close(); }
  }, 60000);
});
