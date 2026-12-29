#!/usr/bin/env node
// Runs Playwright e2e specs against a throwaway Terminal V4 server:
// a debug API on a free loopback port, a temporary data dir and HOME,
// TERMINAL_V4_LOCAL_TESTING=1, and the frontend built into a temp dir.
//
//   node scripts/e2e-isolated.cjs [playwright args...]
//   npm run test:e2e:isolated -- e2e/local-testing.spec.ts
//
// Env: E2E_SKIP_BUILD=1 reuses an existing debug API binary; E2E_API_BINARY
// runs a given binary without building; E2E_FRONTEND_DIR serves an already
// built frontend; E2E_KEEP_TMP=1 keeps the temp dir (also kept on failure).
//
// DeepSeek is pointed at a scripted model (e2e/fixtures/orchestra-provider.cjs)
// so Orchestra specs run real agents without an account. Set DEEPSEEK_BASE_URL
// to use another endpoint instead.
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const frontendRoot = path.join(repoRoot, 'frontend');
const manifest = path.join(repoRoot, 'rust/Cargo.toml');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
}

function apiBinary() {
  if (process.env.E2E_API_BINARY) return path.resolve(process.env.E2E_API_BINARY);
  const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(repoRoot, 'rust/target');
  return path.join(targetDir, 'debug', process.platform === 'win32' ? 'terminal-v4-api.exe' : 'terminal-v4-api');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(origin, child, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`API exited early with code ${child.exitCode}`);
    try {
      const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`API at ${origin} was not healthy within ${timeoutMs}ms`);
}

async function main() {
  const playwrightArgs = process.argv.slice(2);
  const skipBuild = process.env.E2E_SKIP_BUILD === '1';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v4-e2e-'));
  const dataDir = path.join(tmp, 'data');
  const homeDir = path.join(tmp, 'home');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(homeDir);
  const frontendDir = process.env.E2E_FRONTEND_DIR ? path.resolve(process.env.E2E_FRONTEND_DIR) : path.join(tmp, 'frontend');
  let child;
  let provider;
  const cleanup = () => {
    provider?.close();
    provider?.closeAllConnections();
    if (child && child.exitCode === null) child.kill('SIGTERM');
    if (process.env.E2E_KEEP_TMP === '1') console.log(`[e2e] Kept ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanup(); process.exit(130); });

  try {
    const binary = apiBinary();
    if (process.env.E2E_API_BINARY) {
      if (!fs.existsSync(binary)) throw new Error(`E2E_API_BINARY not found: ${binary}`);
    } else if (!skipBuild || !fs.existsSync(binary)) {
      console.log('[e2e] Building debug API');
      run('cargo', ['build', '-p', 'terminal-v4-api', '--manifest-path', manifest]);
    }
    if (!process.env.E2E_FRONTEND_DIR) {
      console.log(`[e2e] Building frontend into ${frontendDir}`);
      run(process.execPath, [path.join(frontendRoot, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', frontendDir, '--emptyOutDir'], { cwd: frontendRoot });
    }

    let providerOrigin = '';
    if (!process.env.DEEPSEEK_BASE_URL) {
      const { createOrchestraProvider } = require(path.join(frontendRoot, 'e2e/fixtures/orchestra-provider.cjs'));
      provider = createOrchestraProvider();
      await new Promise((resolve, reject) => provider.once('error', reject).listen(0, '127.0.0.1', resolve));
      providerOrigin = `http://127.0.0.1:${provider.address().port}`;
    }

    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const env = {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      HOME: homeDir,
      USERPROFILE: homeDir,
      TERMINAL_DATA_DIR: dataDir,
      TERMINAL_V4_FRONTEND_DIR: frontendDir,
      TERMINAL_V4_LOCAL_TESTING: '1',
      TERMINAL_USE_TMUX: 'false',
      JWT_SECRET: crypto.randomBytes(32).toString('hex'),
      VAULT_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      ...(providerOrigin ? { DEEPSEEK_BASE_URL: `${providerOrigin}/v1` } : {}),
    };
    for (const key of ['JWT_SECRET_FILE', 'DATA_DIR', 'ALLOWED_USERNAME', 'TERMINAL_V4_RUNTIME_ROOT']) delete env[key];

    console.log(`[e2e] Starting API at ${origin} (data ${dataDir})`);
    child = spawn(binary, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const log = fs.createWriteStream(path.join(tmp, 'api.log'));
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    await waitForHealth(origin, child);

    // Asynchronous, because the scripted model answers from this process.
    const status = await new Promise((resolve, reject) => {
      spawn(process.execPath, [path.join(frontendRoot, 'node_modules/@playwright/test/cli.js'), 'test', ...playwrightArgs], {
        cwd: frontendRoot,
        stdio: 'inherit',
        env: { ...process.env, BASE_URL: origin, E2E_LOCAL_TESTING: process.env.E2E_LOCAL_TESTING || '1', ...(providerOrigin ? { E2E_ORCHESTRA_PROVIDER_URL: providerOrigin } : {}) },
      }).on('error', reject).on('exit', resolve);
    });
    if (status !== 0) {
      console.error(`[e2e] Playwright failed; API log: ${path.join(tmp, 'api.log')}`);
      process.env.E2E_KEEP_TMP = process.env.E2E_KEEP_TMP || '1';
    }
    process.exitCode = status ?? 1;
  } finally {
    cleanup();
  }
}

main().catch(error => {
  console.error(`[e2e] ${error.stack || error}`);
  process.exitCode = 1;
});
