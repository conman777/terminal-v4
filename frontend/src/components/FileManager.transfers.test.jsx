import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FileManager } from './FileManager';
import { apiGet } from '../utils/api';

vi.mock('../utils/api', () => ({ apiGet: vi.fn(), apiFetch: vi.fn() }));
vi.mock('../utils/auth', async importOriginal => ({ ...await importOriginal(), getAccessToken: () => null }));
vi.mock('./FileTransferPanel', () => ({ FileTransferPanel: ({ workspacePath }) => <p>Transfers for {workspacePath}</p> }));

describe('FileManager send and receive', () => {
  beforeEach(() => {
    apiGet.mockReset().mockResolvedValue({ path: '/repo/app', items: [] });
  });

  it('opens file transfers for the project workspace from the Files toolbar', async () => {
    render(<FileManager isOpen embedded initialPath="/repo/app/src" workspacePath="/repo/app" onClose={() => {}} />);
    const toggle = await screen.findByRole('button', { name: 'Send / receive' });
    expect([toggle.getAttribute('aria-pressed'), screen.queryByText(/Transfers for/)]).toEqual(['false', null]);
    fireEvent.click(toggle);
    expect([toggle.getAttribute('aria-pressed'), screen.getByRole('region', { name: 'Send and receive files' }).textContent])
      .toEqual(['true', 'Transfers for /repo/app']);
  });

  it('hides send and receive when no project workspace is known', async () => {
    render(<FileManager isOpen initialPath="~" onClose={() => {}} />);
    await screen.findByRole('button', { name: 'Refresh' });
    expect(screen.queryByRole('button', { name: 'Send / receive' })).toBeNull();
  });
});
