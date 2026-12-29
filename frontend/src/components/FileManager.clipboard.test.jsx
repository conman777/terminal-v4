import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FileManager } from './FileManager';
import { apiFetch, apiGet } from '../utils/api';

vi.mock('../utils/api', () => ({ apiGet: vi.fn(), apiFetch: vi.fn() }));

const invoke = vi.fn();

async function openActions(desktop = true) {
  if (desktop) vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  apiGet.mockResolvedValue({ path: '/project', items: [{ name: 'café a.bin', type: 'file', size: 3 }] });
  render(<FileManager isOpen initialPath="/project" />);
  fireEvent.click(await screen.findByRole('button', { name: 'More actions for café a.bin' }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Copy file to desktop clipboard', () => {
  it('passes only the file name and authenticated bytes to the desktop', async () => {
    await openActions();
    const bytes = Uint8Array.of(0, 224, 255);
    apiFetch.mockResolvedValue(new Response(bytes));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy file' }));
    expect(await screen.findByText('Copied café a.bin. Paste before quitting V4.')).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith('/api/files/download?path=%2Fproject%2Fcaf%C3%A9%20a.bin', expect.objectContaining({ cache: 'no-store' }));
    expect(invoke).toHaveBeenCalledWith('copy_file', bytes, { headers: { 'x-file-name': 'caf%C3%A9%20a.bin' } });
  });

  it('rejects files that grow past the limit while streaming', async () => {
    await openActions();
    apiFetch.mockResolvedValue(new Response(new Uint8Array(16 * 1024 * 1024 + 1)));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy file' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('16 MiB');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('opens the copy menu on right-click and restores focus on Escape', async () => {
    await openActions();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    const file = screen.getByRole('button', { name: 'Select file café a.bin' });
    fireEvent.contextMenu(file, { clientX: 12, clientY: 15 });
    expect(screen.getByRole('menuitem', { name: 'Copy file' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(file).toHaveFocus();
  });

  it('omits native actions in the browser', async () => {
    await openActions(false);
    expect(screen.queryByRole('menuitem', { name: 'Copy file' })).not.toBeInTheDocument();
  });
});
