import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiGet } from '../utils/api';
import { DiffPane } from './DiffPane';

vi.mock('../utils/api', () => ({ apiGet: vi.fn() }));

const REPO = '/work/repo';
const TURN = { from: 'a'.repeat(40), to: 'b'.repeat(40) };
const FILES = [
  { path: 'src/app.js', status: 'M', added: 1, removed: 1, binary: false },
  { path: 'src/util.rs', status: 'A', added: 2, removed: 0, binary: false },
  { path: 'logo.png', status: 'M', added: null, removed: null, binary: true },
];
const COMMITS = { branch: 'feature', defaultBase: 'origin/main', commits: [
  { sha: 'c'.repeat(40), shortSha: 'ccccccc', subject: 'feat: add pane', author: 'A', date: '2026-11-20T10:00:00Z' },
  { sha: 'd'.repeat(40), shortSha: 'ddddddd', subject: 'fix: tidy', author: 'B', date: '2026-11-19T10:00:00Z' },
] };

const params = url => Object.fromEntries(new URL(url, 'http://x').searchParams);
const patchFor = file => `@@ -1 +1 @@\n-const old = 1;\n+const ${file.replace(/\W/g, '_')} = 2;\n`;

function serve({ files = FILES, delay = {} } = {}) {
  vi.mocked(apiGet).mockImplementation(async (url, options) => {
    const query = params(url);
    if (url.startsWith('/api/workspace/git/commits')) return COMMITS;
    if (url.startsWith('/api/workspace/git/status')) return { branch: 'feature', files, truncated: false };
    if (delay[query.file]) await new Promise((resolve, reject) => { delay[query.file].resolve = resolve; options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); });
    if (query.file === 'logo.png') return { patch: '', binary: true, truncated: false };
    return { patch: patchFor(query.file), binary: false, truncated: false };
  });
}

const calls = prefix => vi.mocked(apiGet).mock.calls.map(([url]) => url).filter(url => url.startsWith(prefix)).map(params);

beforeEach(() => { vi.mocked(apiGet).mockReset(); localStorage.clear(); });

describe('DiffPane', () => {
  it('lists the turn files and shows the first file with syntax colours', async () => {
    serve();
    const view = render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
    await screen.findByLabelText('Diff for src/app.js');
    expect([
      calls('/api/workspace/git/status'),
      calls('/api/workspace/git/diff'),
      within(screen.getByRole('list', { name: 'Changed files' })).getAllByRole('button').map(button => button.getAttribute('aria-label')),
      view.container.querySelector('.diff-added .syntax-keyword')?.textContent,
    ]).toEqual([
      [{ path: REPO, mode: 'turn', ...TURN }],
      [{ path: REPO, mode: 'turn', ...TURN, file: 'src/app.js' }],
      ['src/app.js, modified, 1 added, 1 removed', 'src/util.rs, added, 2 added, 0 removed', 'logo.png, modified, binary'],
      'const',
    ]);
  });

  it('shows each file\'s added and removed counts on screen, not only in its label', async () => {
    serve();
    const view = render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
    await screen.findByLabelText('Diff for src/app.js');
    expect([...view.container.querySelectorAll('.diff-pane-delta')].map(node => node.textContent)).toEqual(['+1−1', '+2−0', 'bin']);
  });

  it('only offers this turn when a turn range was given and defaults to uncommitted changes', async () => {
    serve();
    render(<DiffPane workspacePath={REPO} />);
    await screen.findByLabelText('Diff for src/app.js');
    expect([
      [...screen.getByLabelText('Diff source').options].map(option => option.textContent),
      calls('/api/workspace/git/status')[0].mode,
    ]).toEqual([['Uncommitted changes', 'Branch vs origin/main', 'A commit'], 'uncommitted']);
  });

  it('switches between uncommitted changes, branch vs base and a chosen commit', async () => {
    serve();
    render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
    await screen.findByLabelText('Diff for src/app.js');
    fireEvent.change(screen.getByLabelText('Diff source'), { target: { value: 'uncommitted' } });
    await waitFor(() => expect(calls('/api/workspace/git/status').length).toBe(2));
    fireEvent.change(screen.getByLabelText('Diff source'), { target: { value: 'base' } });
    await waitFor(() => expect(calls('/api/workspace/git/status').length).toBe(3));
    fireEvent.change(screen.getByLabelText('Diff source'), { target: { value: 'commit' } });
    const commit = await screen.findByLabelText('Commit');
    fireEvent.change(commit, { target: { value: 'd'.repeat(40) } });
    await waitFor(() => expect(calls('/api/workspace/git/status').length).toBe(5));
    expect([
      calls('/api/workspace/git/status').slice(1).map(({ path, ...rest }) => rest),
      [...commit.options].map(option => option.textContent),
      calls('/api/workspace/git/diff').at(-1),
    ]).toEqual([
      [{ mode: 'uncommitted' }, { mode: 'base', base: 'origin/main' }, { mode: 'commit', commit: 'c'.repeat(40) }, { mode: 'commit', commit: 'd'.repeat(40) }],
      ['ccccccc feat: add pane', 'ddddddd fix: tidy'],
      { path: REPO, mode: 'commit', commit: 'd'.repeat(40), file: 'src/app.js' },
    ]);
  });

  it('steps through files with ] and [ but not while typing, reusing diffs it already loaded', async () => {
    serve();
    render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
    const pane = await screen.findByRole('region', { name: 'Diff' });
    await screen.findByLabelText('Diff for src/app.js');
    fireEvent.keyDown(pane, { key: ']' });
    await screen.findByLabelText('Diff for src/util.rs');
    fireEvent.keyDown(screen.getByLabelText('Diff source'), { key: ']' });
    fireEvent.keyDown(pane, { key: 'j' });
    await screen.findByText('Binary file: text diff unavailable.');
    fireEvent.keyDown(pane, { key: ']' });
    fireEvent.keyDown(pane, { key: '[' });
    await screen.findByLabelText('Diff for src/util.rs');
    fireEvent.click(screen.getByRole('button', { name: 'Previous file' }));
    await screen.findByLabelText('Diff for src/app.js');
    expect([
      calls('/api/workspace/git/diff').map(query => query.file),
      screen.getByRole('button', { name: 'Previous file' }).disabled,
    ]).toEqual([['src/app.js', 'src/util.rs'], true]);
  });

  it('ignores a slow diff for a file the user already moved away from', async () => {
    const delay = { 'src/app.js': {} };
    serve({ delay });
    render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
    await waitFor(() => expect(delay['src/app.js'].resolve).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: /^src\/util\.rs/ }));
    await screen.findByLabelText('Diff for src/util.rs');
    await act(async () => { delay['src/app.js'].resolve(); });
    expect([screen.queryByLabelText('Diff for src/app.js'), screen.getByRole('button', { name: /^src\/util\.rs/ }).getAttribute('aria-current')]).toEqual([null, 'true']);
  });

  it('opens on the requested file, toggles unified and split, and passes comments on', async () => {
    serve();
    const onComment = vi.fn();
    const view = render(<DiffPane workspacePath={REPO} turnRange={TURN} initialFile="src/util.rs" onComment={onComment} />);
    await screen.findByLabelText('Diff for src/util.rs');
    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    const split = view.container.querySelector('.diff-view-split') !== null;
    fireEvent.click(screen.getByRole('button', { name: 'Comment on line 1 of src/util.rs' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Comment' }), { target: { value: 'Rename' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to message' }));
    expect([split, screen.getByRole('button', { name: 'Split' }).getAttribute('aria-pressed'), onComment.mock.calls]).toEqual([
      true, 'true', [['In src/util.rs line 1 (`const src_util_rs = 2;`): Rename']],
    ]);
  });

  describe('layout by pane width', () => {
    let observers;
    const pressed = name => screen.getByRole('button', { name }).getAttribute('aria-pressed');
    const layouts = () => [pressed('Unified'), pressed('Split')];

    beforeEach(() => {
      observers = [];
      vi.stubGlobal('ResizeObserver', class { constructor(callback) { this.callback = callback; observers.push(this); } observe() {} disconnect() {} });
    });
    afterEach(() => vi.unstubAllGlobals());

    const measuring = width => vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
      return { width: this.classList.contains('diff-pane') ? width : 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} };
    });

    it('shows Unified in a pane narrower than 760px even after Split was chosen in a wide pane', async () => {
      serve();
      localStorage.setItem('tv4DiffLayout', 'split');
      const measure = measuring(500);
      render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
      await screen.findByLabelText('Diff for src/app.js');
      expect(layouts()).toEqual(['true', 'false']);
      measure.mockRestore();
    });

    it('keeps a wide pane on the saved wide choice', async () => {
      serve();
      localStorage.setItem('tv4DiffLayout', 'split');
      const measure = measuring(900);
      render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
      await screen.findByLabelText('Diff for src/app.js');
      expect(layouts()).toEqual(['false', 'true']);
      measure.mockRestore();
    });

    it('remembers an explicit Split choice made in a narrow pane without changing the wide choice', async () => {
      serve();
      const measure = measuring(500);
      const first = render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
      await screen.findByLabelText('Diff for src/app.js');
      fireEvent.click(screen.getByRole('button', { name: 'Split' }));
      const stored = [localStorage.getItem('tv4DiffLayoutNarrow'), localStorage.getItem('tv4DiffLayout')];
      first.unmount();
      render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
      await screen.findByLabelText('Diff for src/app.js');
      expect([stored, layouts()]).toEqual([['split', null], ['false', 'true']]);
      measure.mockRestore();
    });

    it('switches layout when the pane is resized across 760px', async () => {
      serve();
      localStorage.setItem('tv4DiffLayout', 'split');
      const measure = measuring(900);
      render(<DiffPane workspacePath={REPO} turnRange={TURN} />);
      await screen.findByLabelText('Diff for src/app.js');
      const wide = layouts();
      act(() => observers[0].callback([{ contentRect: { width: 520 } }]));
      const narrow = layouts();
      act(() => observers[0].callback([{ contentRect: { width: 800 } }]));
      expect([wide, narrow, layouts()]).toEqual([['false', 'true'], ['true', 'false'], ['false', 'true']]);
      measure.mockRestore();
    });
  });

  it('explains an empty source and a failed load', async () => {
    serve({ files: [] });
    render(<DiffPane workspacePath={REPO} />);
    await screen.findByText('No uncommitted changes.');
    vi.mocked(apiGet).mockImplementation(async url => { if (url.startsWith('/api/workspace/git/commits')) return COMMITS; throw new Error('Turn snapshot is no longer available'); });
    fireEvent.change(screen.getByLabelText('Diff source'), { target: { value: 'base' } });
    expect((await screen.findByRole('alert')).textContent).toBe('Turn snapshot is no longer available');
  });
});
