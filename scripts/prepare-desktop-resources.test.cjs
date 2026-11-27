const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { stageDesktopResources, SDK_PACKAGE } = require('./prepare-desktop-resources.cjs');

const repoRoot = path.resolve(__dirname, '..');
const hasSdk = fs.existsSync(path.join(repoRoot, 'node_modules', SDK_PACKAGE, 'package.json'));

function scratch() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v4-desktop-resources-')));
}

test('stages only the Claude Agent SDK package, not its native binaries or other dependencies', { skip: !hasSdk }, () => {
  const out = scratch();
  try {
    stageDesktopResources({ repoRoot, outDir: out });
    const staged = fs.readdirSync(path.join(out, 'node_modules', '@anthropic-ai'));
    assert.deepEqual(staged, ['claude-agent-sdk']);
    assert.deepEqual(fs.readdirSync(path.join(out, 'node_modules')), ['@anthropic-ai']);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('the staged tree is enough for the native Claude fork script', { skip: !hasSdk }, () => {
  const out = scratch();
  try {
    stageDesktopResources({ repoRoot, outDir: out });
    fs.mkdirSync(path.join(out, 'scripts'));
    fs.copyFileSync(path.join(repoRoot, 'scripts', 'provider-rewind-claude.mjs'), path.join(out, 'scripts', 'provider-rewind-claude.mjs'));
    const workspace = path.join(out, 'workspace');
    fs.mkdirSync(workspace);
    const claudeHome = path.join(out, 'claude');
    const project = path.join(claudeHome, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(project, { recursive: true });
    const session = '00000000-0000-4000-8000-000000000001';
    const first = '00000000-0000-4000-8000-000000000002';
    const second = '00000000-0000-4000-8000-000000000003';
    const records = [
      { type: 'user', uuid: first, parentUuid: null, sessionId: session, cwd: workspace, message: { role: 'user', content: 'first' } },
      { type: 'assistant', uuid: second, parentUuid: first, sessionId: session, cwd: workspace, message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } },
    ];
    fs.writeFileSync(path.join(project, `${session}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const stdout = execFileSync(process.execPath, [path.join(out, 'scripts', 'provider-rewind-claude.mjs'), JSON.stringify({ sessionId: session, workspace, cursor: first })], {
      env: { PATH: process.env.PATH, HOME: path.join(out, 'home'), USERPROFILE: path.join(out, 'home'), CLAUDE_CONFIG_DIR: claudeHome },
      encoding: 'utf8',
    });
    const { sessionId } = JSON.parse(stdout);
    assert.match(sessionId, /^[0-9a-f-]{36}$/);
    assert.notEqual(sessionId, session);
    assert.equal(fs.existsSync(path.join(project, `${sessionId}.jsonl`)), true);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('says how to install the SDK when it is missing', () => {
  const empty = scratch();
  try {
    assert.throws(() => stageDesktopResources({ repoRoot: empty, outDir: path.join(empty, 'out') }), /npm install/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});
