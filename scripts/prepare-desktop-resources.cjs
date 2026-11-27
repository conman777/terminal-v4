#!/usr/bin/env node
// Stages the node_modules the packaged desktop app needs at runtime.
//
// The only script that imports from node_modules is scripts/provider-rewind-claude.mjs, which
// calls forkSession from @anthropic-ai/claude-agent-sdk. That function only reads and writes
// transcript files, so the SDK package alone is enough. Everything else the root install brings in
// (the SDK's peers and the ~200 MB native `claude` binary for each platform) is not used, and
// shipping the whole folder made the app about 270 MB larger.
const fs = require('node:fs');
const path = require('node:path');

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

function stageDesktopResources({ repoRoot, outDir }) {
  const source = path.join(repoRoot, 'node_modules', SDK_PACKAGE);
  if (!fs.existsSync(path.join(source, 'package.json'))) {
    throw new Error(`${SDK_PACKAGE} is not installed at ${source}. Run \`npm install --omit=dev --ignore-scripts\` in the repository root first.`);
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  const target = path.join(outDir, 'node_modules', SDK_PACKAGE);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(fs.realpathSync(source), target, {
    recursive: true,
    filter: (entry) => !entry.endsWith('.map'),
  });
  return target;
}

module.exports = { stageDesktopResources, SDK_PACKAGE };

if (require.main === module) {
  const repoRoot = path.resolve(__dirname, '..');
  const outDir = path.join(repoRoot, 'desktop', 'tauri', 'src-tauri', 'resources');
  const staged = stageDesktopResources({ repoRoot, outDir });
  console.log(`Staged ${staged}`);
}
