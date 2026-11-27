#!/usr/bin/env node
// Undoes the copy the Tauri bundler makes of the app-owned Chromium on macOS.
//
// Chromium's .app uses symlinks inside its framework (Versions/Current, Resources, Helpers,
// Libraries and the framework binary). Tauri's resource copy drops the folder links and turns
// the file link into a full second copy of the 240 MB framework binary, so the bundle holds
// about 606 MB of Chromium instead of 366 MB. This puts every symlink back and signs the app
// again (ad hoc, like the bundler does), because changing Resources invalidates the signature.
//
//   node scripts/relink-bundled-chromium.cjs [path/to/V4.app]
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function treeBytes(entry) {
  const stat = fs.lstatSync(entry);
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(entry).reduce((total, name) => total + treeBytes(path.join(entry, name)), 0);
}

function relinkSymlinks(sourceDir, bundledDir) {
  let relinked = 0;
  let savedBytes = 0;
  for (const name of fs.readdirSync(sourceDir)) {
    const source = path.join(sourceDir, name);
    const bundled = path.join(bundledDir, name);
    const sourceStat = fs.lstatSync(source);
    let bundledStat = null;
    try {
      bundledStat = fs.lstatSync(bundled);
    } catch {
      // The bundler left this entry out.
    }
    if (sourceStat.isSymbolicLink()) {
      if (bundledStat?.isSymbolicLink()) continue;
      if (bundledStat) {
        savedBytes += treeBytes(bundled);
        fs.rmSync(bundled, { recursive: true, force: true });
      }
      fs.symlinkSync(fs.readlinkSync(source), bundled);
      relinked += 1;
    } else if (sourceStat.isDirectory() && bundledStat?.isDirectory()) {
      const inner = relinkSymlinks(source, bundled);
      relinked += inner.relinked;
      savedBytes += inner.savedBytes;
    }
  }
  return { relinked, savedBytes };
}

function bundledBrowserRuntime(app) {
  return path.join(app, 'Contents', 'Resources', 'browser-runtime');
}

module.exports = { relinkSymlinks, bundledBrowserRuntime };

if (require.main === module) {
  const repoRoot = path.resolve(__dirname, '..');
  const targetDir = process.env.CARGO_TARGET_DIR || path.join(repoRoot, 'desktop', 'tauri', 'src-tauri', 'target');
  const app = path.resolve(process.argv[2] || path.join(targetDir, 'release', 'bundle', 'macos', 'V4.app'));
  const source = path.join(repoRoot, '.runtime', 'browser');
  const bundled = bundledBrowserRuntime(app);
  if (process.platform !== 'darwin' || !fs.existsSync(bundled)) {
    console.log(`Nothing to relink at ${bundled}`);
    process.exit(0);
  }
  const { relinked, savedBytes } = relinkSymlinks(source, bundled);
  if (relinked > 0) {
    // `runtime` keeps the hardened-runtime flag the bundler sets on its ad-hoc signature.
    execFileSync('codesign', ['--force', '--sign', '-', '--options', 'runtime', app], { stdio: 'inherit' });
  }
  console.log(`Restored ${relinked} Chromium symlinks in ${app}, saving ${(savedBytes / 1048576).toFixed(0)} MB`);
}
