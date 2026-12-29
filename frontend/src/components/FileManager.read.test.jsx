import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FileManager } from './FileManager';
import { apiFetch, apiGet } from '../utils/api';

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
