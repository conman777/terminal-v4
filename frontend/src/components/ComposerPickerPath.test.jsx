import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerPicker } from './ComposerPicker';

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetchMock(...args) }));

const HOME = '/Users/ada';
const TREE = {
  '/Users/ada': ['Developer', 'Documents'],
  '/Users/ada/Developer': ['roomscanner', 'rune-beast', 'rune-lab', 'terminal-v4'],
  '/Users/ada/Developer/rune-beast': ['src', 'docs'],
  '/Users/ada/Developer/terminal-v4': ['frontend'],
  '/Users/ada/Developer/notes.txt': 'file',
};

function listResponse(url) {
  const query = String(url).split('?path=')[1];
  const path = query === undefined ? HOME : decodeURIComponent(query).replace(/(.)\/+$/, '$1');
  const entry = TREE[path];
  if (Array.isArray(entry)) return { ok: true, status: 200, json: async () => ({ path, folders: entry, parent: null }) };
  const error = entry === 'file' ? 'Path is not a directory' : 'Cannot access directory: No such file or directory (os error 2)';
  return { ok: false, status: 400, json: async () => ({ error }) };
}

const projects = [
  { value: '/Users/ada/Developer/terminal-v4', label: 'terminal-v4', description: '/Users/ada/Developer/terminal-v4' },
  { value: '/Users/ada/Documents/blog', label: 'blog', description: '/Users/ada/Documents/blog' },
];

function setup(props = {}) {
  const handlers = { onChange: vi.fn(), onAddPath: vi.fn(), onBrowse: vi.fn() };
  const view = render(<ComposerPicker label="Project" value="/Users/ada/Developer/terminal-v4" options={projects}
    onChange={handlers.onChange} action={{ label: 'Add workspace', text: 'Browse for a folder…', onClick: handlers.onBrowse }}
    pathEntry={{ onAddPath: handlers.onAddPath }} {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  const box = screen.getByRole('combobox', { name: 'Project path or name' });
  return { ...handlers, box, view };
}

function type(box, value) {
  fireEvent.change(box, { target: { value } });
}

beforeEach(() => {
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async url => listResponse(url));
});

describe('ComposerPicker path entry', () => {
  it('focuses the box on open and shows the placeholder, the projects and the browse action', () => {
    const { box } = setup();
    expect(box).toHaveFocus();
    expect(box).toHaveAttribute('placeholder', 'Paste a path, or type ~/ to browse…');
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent)).toEqual([
      'terminal-v4/Users/ada/Developer/terminal-v4✓',
      'blog/Users/ada/Documents/blog',
    ]);
    expect(screen.getByRole('menuitem', { name: 'Add workspace' })).toHaveTextContent('Browse for a folder…');
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('leaves the box unfocused on touch screens so the keyboard does not cover the list', () => {
    const original = window.matchMedia;
    window.matchMedia = query => ({ matches: query === '(pointer: coarse)', media: query, addEventListener() {}, removeEventListener() {} });
    try {
      const { box } = setup();
      expect(box).not.toHaveFocus();
    } finally {
      window.matchMedia = original;
    }
  });

  it('filters the project rows by name or path for plain text', () => {
    const { box } = setup();
    type(box, 'docu');
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent)).toEqual(['blog/Users/ada/Documents/blog']);
    type(box, 'zzz');
    expect(screen.queryAllByRole('menuitemradio')).toEqual([]);
    expect(screen.getByRole('status')).toHaveTextContent('No matching project');
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('offers Add for a real folder and adds it on click', async () => {
    const { box, onAddPath } = setup();
    type(box, '/Users/ada/Developer/rune-beast');
    const add = await screen.findByRole('menuitem', { name: /^Add rune-beast/ });
    expect(add).toHaveTextContent('/Users/ada/Developer/rune-beast');
    expect(add).toHaveTextContent('Enter');
    fireEvent.click(add);
    expect(onAddPath).toHaveBeenCalledWith('/Users/ada/Developer/rune-beast');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('adds the top row on Enter even before the debounced lookup has landed', async () => {
    const { box, onAddPath } = setup();
    type(box, '/Users/ada/Developer/rune-beast/');
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(onAddPath).toHaveBeenCalledWith('/Users/ada/Developer/rune-beast'));
    expect(onAddPath).toHaveBeenCalledTimes(1);
  });

  it('does not drop an Enter pressed inside the debounce window when the server is slow', async () => {
    apiFetchMock.mockImplementation(async url => { await new Promise(resolve => setTimeout(resolve, 300)); return listResponse(url); });
    const { box, onAddPath } = setup();
    type(box, '/Users/ada/Developer/rune-beast');
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(onAddPath).toHaveBeenCalledWith('/Users/ada/Developer/rune-beast'), { timeout: 2000 });
    expect(onAddPath).toHaveBeenCalledTimes(1);
  });

  it('offers Switch to for a folder that is already a project and selects it without adding', async () => {
    const { box, onAddPath, onChange } = setup();
    type(box, '~/Developer/terminal-v4/');
    const row = await screen.findByRole('menuitem', { name: /^Switch to terminal-v4/ });
    fireEvent.click(row);
    expect(onChange).toHaveBeenCalledWith('/Users/ada/Developer/terminal-v4');
    expect(onAddPath).not.toHaveBeenCalled();
  });

  it('lists the folder’s subfolders and moves into one when clicked', async () => {
    const { box } = setup();
    type(box, '~/Developer/rune-beast');
    expect(await screen.findByText('Inside ~/Developer/rune-beast')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'src' }));
    expect(box).toHaveValue('~/Developer/rune-beast/src/');
    expect(box).toHaveFocus();
    expect(await screen.findByRole('status')).toHaveTextContent('No folder here');
  });

  it('says No folder here inline for a path that does not exist', async () => {
    const { box, onAddPath } = setup();
    type(box, '/Users/ada/nope');
    expect(await screen.findByText('No folder here')).toBeInTheDocument();
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());
    expect(onAddPath).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('offers the folder of a file path', async () => {
    const { box, onAddPath } = setup();
    type(box, '/Users/ada/Developer/notes.txt');
    const row = await screen.findByRole('menuitem', { name: /^Add Developer \(the file’s folder\)/ });
    fireEvent.click(row);
    expect(onAddPath).toHaveBeenCalledWith('/Users/ada/Developer');
  });

  it('shows ghost text for a partly typed folder and Tab accepts it', async () => {
    const { box, onAddPath } = setup();
    type(box, '~/Developer/rune-b');
    await screen.findByRole('menuitem', { name: /^Add rune-beast/ });
    expect(document.querySelector('.composer-picker-path-ghost')).toHaveTextContent('~/Developer/rune-beast');
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(box).toHaveValue('~/Developer/rune-beast/');
    expect(onAddPath).not.toHaveBeenCalled();
  });

  it('expands ~ using the server’s home folder', async () => {
    const { box } = setup();
    type(box, '~/');
    await screen.findByRole('menuitem', { name: /^Add ada/ });
    expect(apiFetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/fs/list', '/api/fs/list?path=%2FUsers%2Fada']);
  });

  it('moves the highlight with the arrow keys and Enter picks it', async () => {
    const { box } = setup();
    type(box, '~/Developer/');
    await screen.findByRole('menuitem', { name: 'roomscanner' });
    expect(box).toHaveAttribute('aria-activedescendant', screen.getByRole('menuitem', { name: /^Add Developer/ }).id);
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(box).toHaveAttribute('aria-activedescendant', screen.getByRole('menuitem', { name: 'rune-beast' }).id);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box).toHaveValue('~/Developer/rune-beast/');
  });

  it('replaces the box when a quoted full path is pasted over ~/', async () => {
    const { box, onAddPath } = setup();
    type(box, '~/');
    fireEvent.paste(box, { clipboardData: { getData: () => "'/Users/ada/Developer/rune-beast'" } });
    expect(box).toHaveValue('/Users/ada/Developer/rune-beast');
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Add rune-beast/ }));
    expect(onAddPath).toHaveBeenCalledWith('/Users/ada/Developer/rune-beast');
  });

  it('leaves a plain-text paste to the browser', () => {
    const { box } = setup();
    const notPrevented = fireEvent.paste(box, { clipboardData: { getData: () => 'blog' } });
    expect(notPrevented).toBe(true);
  });

  it('ignores a stale lookup that lands after a newer one', async () => {
    let releaseFirst;
    apiFetchMock.mockImplementation(async url => {
      if (String(url).includes('rune-beast')) await new Promise(resolve => { releaseFirst = resolve; });
      return listResponse(url);
    });
    const { box } = setup();
    type(box, '/Users/ada/Developer/rune-beast');
    await waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    type(box, '/Users/ada/Developer/terminal-v4');
    await screen.findByRole('menuitem', { name: /^Switch to terminal-v4/ });
    releaseFirst();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.queryByRole('menuitem', { name: /^Add rune-beast/ })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /^Switch to terminal-v4/ })).toBeInTheDocument();
  });

  it('closes on Escape and returns focus to the trigger', () => {
    const { box } = setup();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Project' })).toHaveFocus();
  });

  it('opens the folder browser from the bottom action', () => {
    const { onBrowse } = setup();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add workspace' }));
    expect(onBrowse).toHaveBeenCalledTimes(1);
  });

  it('opens the menu even with no projects so a path can be pasted', () => {
    const { onBrowse } = setup({ options: [], value: '' });
    expect(screen.getByRole('combobox', { name: 'Project path or name' })).toBeInTheDocument();
    expect(onBrowse).not.toHaveBeenCalled();
  });

  it('keeps Enter on an empty box from opening the folder browser', () => {
    const { box, onBrowse } = setup({ options: [], value: '' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onBrowse).not.toHaveBeenCalled();
  });
});

describe('ComposerPicker without path entry', () => {
  it('renders no text box and keeps the focus-first-item behaviour', () => {
    render(<ComposerPicker label="Project" value="/Users/ada/Developer/terminal-v4" options={projects} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Project' }));
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('menuitemradio', { name: /terminal-v4/ })).toHaveFocus();
    expect(screen.getByRole('menu')).not.toHaveClass('has-path-entry');
  });

  it('still runs the action straight away when there are no options', () => {
    const onClick = vi.fn();
    render(<ComposerPicker label="Project" options={[]} action={{ label: 'Add project', onClick }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Project' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});
