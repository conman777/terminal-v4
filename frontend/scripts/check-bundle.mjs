import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const distDir = path.resolve(process.argv[2] || 'dist');
const assetsDir = path.join(distDir, 'assets');

const MAX_APP_RAW_BYTES = 650 * 1024;
const MAX_APP_BR_BYTES = 180 * 1024;

function fail(message) {
  console.error(`bundle-check failed: ${message}`);
  process.exit(1);
}

let files;
try {
  files = readdirSync(assetsDir);
} catch {
  fail(`missing assets directory at ${assetsDir}`);
}

const appJs = files.find((name) => /^App-[^.]+\.js$/.test(name));
if (!appJs) fail('missing App-*.js entry chunk');

const appRawBytes = statSync(path.join(assetsDir, appJs)).size;
if (appRawBytes > MAX_APP_RAW_BYTES) {
  fail(`${appJs} is ${(appRawBytes / 1024).toFixed(1)} KiB raw (budget: ${MAX_APP_RAW_BYTES / 1024} KiB)`);
}

for (const ext of ['.br', '.gz']) {
  const compressedName = `${appJs}${ext}`;
  if (!files.includes(compressedName)) {
    fail(`missing precompressed asset ${compressedName} (did precompress.mjs run?)`);
  }
}

const appBrBytes = statSync(path.join(assetsDir, `${appJs}.br`)).size;
if (appBrBytes === 0 || appBrBytes > MAX_APP_BR_BYTES) {
  fail(`${appJs}.br is ${(appBrBytes / 1024).toFixed(1)} KiB (budget: 1 B..${MAX_APP_BR_BYTES / 1024} KiB)`);
}

for (const prefix of ['desktopWorkspaceSurface-', 'mobileWorkspaceSurface-']) {
  const chunk = files.find((name) => name.startsWith(prefix) && name.endsWith('.js'));
  if (!chunk) {
    fail(`missing split chunk ${prefix}*.js (desktop/mobile surface split regressed)`);
  }
}

console.log(
  `bundle-check: ok (${appJs}: ${(appRawBytes / 1024).toFixed(1)} KiB raw / ${(appBrBytes / 1024).toFixed(1)} KiB br)`
);
