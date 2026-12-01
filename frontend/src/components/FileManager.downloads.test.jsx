import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FileManager } from './FileManager';
import { apiGet } from '../utils/api';
import { createTicketedUrl, startDownload } from '../utils/downloadTickets';

vi.mock('../utils/api', () => ({ apiGet: vi.fn(), apiFetch: vi.fn() }));
vi.mock('../utils/auth', async importOriginal => ({ ...await importOriginal(), getAccessToken: () => 'secret-access-token' }));
vi.mock('../utils/downloadTickets', () => ({ createTicketedUrl: vi.fn(), startDownload: vi.fn() }));

const workspace = '/synthetic/workspace';
const note = { name: 'note.txt', type: 'file', size: 1 };
const picture = { name: 'picture.png', type: 'file', size: 1 };

async function openFiles() {
  render(<FileManager isOpen initialPath={workspace} onClose={() => {}} />);
  await screen.findByText(note.name);
}

describe('FileManager downloads', () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    apiGet.mockReset().mockResolvedValue({ path: workspace, items: [note, picture] });
    createTicketedUrl.mockReset().mockImplementation(async path => `${path}&ticket=t`);
    startDownload.mockReset();
  });

  it('downloads through a ticketed link that carries no access token', async () => {
    await openFiles();

    fireEvent.click(screen.getByRole('button', { name: 'Download ' + note.name }));

    await waitFor(() => expect(startDownload).toHaveBeenCalledTimes(1));
    const [url] = startDownload.mock.calls[0];
    expect(url).toBe(`/api/files/download?path=${encodeURIComponent(`${workspace}/${note.name}`)}&ticket=t`);
    expect(url).not.toContain('secret-access-token');
  });

  it('previews an image through a ticketed link that carries no access token', async () => {
    await openFiles();

    fireEvent.click(screen.getByRole('button', { name: 'Preview ' + picture.name }));

    const image = await screen.findByAltText(picture.name);
    expect(image.getAttribute('src')).toBe(`/api/files/download?path=${encodeURIComponent(`${workspace}/${picture.name}`)}&ticket=t`);
    expect(image.getAttribute('src')).not.toContain('secret-access-token');
  });

  it('shows the reason when no ticket can be made and starts no download', async () => {
    createTicketedUrl.mockRejectedValue(new Error('Could not start the download'));
    await openFiles();

    fireEvent.click(screen.getByRole('button', { name: 'Download ' + note.name }));

    await screen.findByText('Could not start the download');
    expect(startDownload).not.toHaveBeenCalled();
  });
});
