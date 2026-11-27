const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { relinkSymlinks, bundledBrowserRuntime } = require('./relink-bundled-chromium.cjs');

// What the Tauri bundler does: links to folders are left out, links to files become full copies.
function copyLikeTheBundler(from, to) {
  if (fs.lstatSync(from).isSymbolicLink() && fs.statSync(from).isDirectory()) return;
  if (fs.statSync(from).isDirectory()) {
    fs.mkdirSync(to);
    for (const name of fs.readdirSync(from)) copyLikeTheBundler(path.join(from, name), path.join(to, name));
  } else {
    fs.copyFileSync(from, to);
  }
}

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'v4-relink-'));
}

test('turns copies of symlinked files and folders back into symlinks and reports the bytes saved', () => {
  const root = scratch();
  try {
    const source = path.join(root, 'source');
    const framework = path.join(source, 'App.framework');
    fs.mkdirSync(path.join(framework, 'Versions', '1', 'Resources'), { recursive: true });
    fs.writeFileSync(path.join(framework, 'Versions', '1', 'Resources', 'data.bin'), Buffer.alloc(1000, 1));
    fs.writeFileSync(path.join(framework, 'Versions', '1', 'App'), Buffer.alloc(500, 2));
    fs.symlinkSync('1', path.join(framework, 'Versions', 'Current'));
    fs.symlinkSync('Versions/Current/Resources', path.join(framework, 'Resources'));
    fs.symlinkSync('Versions/Current/App', path.join(framework, 'App'));

    const bundled = path.join(root, 'bundled');
    copyLikeTheBundler(source, bundled);
    const before = [fs.existsSync(path.join(bundled, 'App.framework', 'Resources')), fs.lstatSync(path.join(bundled, 'App.framework', 'App')).isSymbolicLink()];

    const result = relinkSymlinks(source, bundled);

    const links = ['Versions/Current', 'Resources', 'App'].map((name) => fs.readlinkSync(path.join(bundled, 'App.framework', name)));
    assert.deepEqual(
      { before, links, relinked: result.relinked, savedBytes: result.savedBytes, data: fs.readFileSync(path.join(bundled, 'App.framework', 'Resources', 'data.bin')).length },
      { before: [false, false], links: ['1', 'Versions/Current/Resources', 'Versions/Current/App'], relinked: 3, savedBytes: 500, data: 1000 }
    );
    assert.equal(relinkSymlinks(source, bundled).relinked, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('does not create links inside folders the bundle does not contain', () => {
  const root = scratch();
  try {
    const source = path.join(root, 'source');
    fs.mkdirSync(path.join(source, 'only-in-source'), { recursive: true });
    fs.writeFileSync(path.join(source, 'only-in-source', 'real'), 'x');
    fs.symlinkSync('real', path.join(source, 'only-in-source', 'link'));
    fs.symlinkSync('only-in-source', path.join(source, 'top-link'));
    const bundled = path.join(root, 'bundled');
    fs.mkdirSync(bundled);
    assert.deepEqual([relinkSymlinks(source, bundled).relinked, fs.readdirSync(bundled)], [1, ['top-link']]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('finds the browser runtime inside a built app bundle', () => {
  assert.equal(bundledBrowserRuntime('/x/V4.app'), path.join('/x/V4.app', 'Contents', 'Resources', 'browser-runtime'));
});
