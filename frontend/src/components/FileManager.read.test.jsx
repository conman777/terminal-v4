import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FileManager } from './FileManager';
import { apiFetch, apiGet } from '../utils/api';
import { setUser } from '../utils/auth';

vi.mock('../utils/api', () => ({ apiGet: vi.fn(), apiFetch: vi.fn() }));

async function openFolder() {
  apiGet.mockResolvedValue({ path: '/project/notes', items: [
    { name: 'README.md', type: 'file', size: 30 },
    { name: 'todo.txt', type: 'file', size: 12 }
  ] });
  render(<FileManager isOpen initialPath="/project/notes" />);
  return screen.findByRole('button', { name: 'Select file README.md' });
}

describe('Files without a thread', () => {
  it('moves between rows with arrows and opens escaped text with Enter', async () => {
    const first = await openFolder();
    const next = screen.getByRole('button', { name: 'Select file todo.txt' });
    apiFetch.mockResolvedValue(new Response('<b>mint</b>'));
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(next).toHaveFocus();
    fireEvent.keyDown(next, { key: 'ArrowUp' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Enter' });
    expect(await screen.findByText('<b>mint</b>')).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith('/api/files/download?path=%2Fproject%2Fnotes%2FREADME.md', expect.objectContaining({ cache: 'no-store' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(first).toHaveFocus();
  });

  it('opens an explicit read action and declines binary data', async () => {
    await openFolder();
    apiFetch.mockResolvedValue(new Response('data\0secret'));
    fireEvent.click(screen.getByRole('button', { name: 'Open todo.txt' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('UTF-8');
    expect(screen.queryByText(/secret/)).not.toBeInTheDocument();
  });

  it('cancels an unfinished read when the preview closes', async () => {
    await openFolder();
    apiFetch.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Open todo.txt' }));
    const { signal } = apiFetch.mock.lastCall[1];
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(signal.aborted).toBe(true);
  });

  it('limits a double-click preview even if the file grew since listing', async () => {
    const first = await openFolder();
    apiFetch.mockResolvedValue(new Response('x'.repeat(1024 * 1024 + 1)));
    fireEvent.doubleClick(first);
    expect(await screen.findByRole('alert')).toHaveTextContent('1 MiB');
  });
});

describe('editing a file from the Files panel', () => {
  const list = items => apiGet.mockResolvedValue({ path: '/project/notes', items });
  const open = async (name, props = {}) => {
    render(<FileManager isOpen initialPath="/project/notes" workspacePath="/project" sessionId="ss-1" {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: `Open ${name}` }));
  };
  beforeEach(() => { localStorage.clear(); setUser({ id: 'file-editor' }); apiFetch.mockReset(); });

  it('opens the editor in one step and saves inside the thread project', async () => {
    list([{ name: 'todo.txt', type: 'file', size: 4 }]);
    apiFetch.mockImplementation(async (url, options) => {
      if (url.startsWith('/api/files/download')) return new Response('milk');
      if (url.startsWith('/api/workspace/files/read-content')) return { ok: true, json: async () => ({ root: '/project', path: 'notes/todo.txt', line: 1, totalLines: 1, lines: [{ line: 1, text: 'milk', truncated: false }] }) };
      return { ok: true, json: async () => (JSON.parse(options.body).change ? { saved: true } : { text: 'milk', revision: 'r1' }) };
    });
    await open('todo.txt');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit file' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Edit notes/todo.txt' }), { target: { value: 'bread' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(apiFetch.mock.calls.filter(([url]) => url === '/api/workspace/files/edit-content').map(([, options]) => JSON.parse(options.body))).toEqual([
      { sessionId: 'ss-1', root: '/project', path: 'notes/todo.txt', change: null },
      { sessionId: 'ss-1', root: '/project', path: 'notes/todo.txt', change: { revision: 'r1', text: 'bread' } },
    ]));
  });

  it.each([
    ['without a thread', 'todo.txt', 4, { sessionId: null }],
    ['outside the thread project', 'todo.txt', 4, { workspacePath: '/elsewhere' }],
    ['for a file over the editor limit', 'big.txt', 256 * 1024 + 1, {}],
    ['for an Office document', 'plan.docx', 4, {}],
  ])('offers no editor %s', async (_name, name, size, props) => {
    list([{ name, type: 'file', size }]);
    apiFetch.mockResolvedValue(new Response('text'));
    await open(name, props);
    expect(await screen.findByRole('button', { name: 'Download' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit file' })).toBeNull();
  });
});
