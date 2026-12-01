import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadProjectArchive } from './projectArchiveDownload';
import { createTicketedUrl, startDownload } from './downloadTickets';

vi.mock('./downloadTickets', () => ({ createTicketedUrl: vi.fn(), startDownload: vi.fn() }));

describe('downloadProjectArchive', () => {
  beforeEach(() => {
    createTicketedUrl.mockReset();
    startDownload.mockReset();
  });

  it('downloads the folder through a ticketed link without the access token', async () => {
    createTicketedUrl.mockResolvedValue('/api/fs/download?path=%2Frepo&ticket=t');

    const started = await downloadProjectArchive(' /repo ');

    expect({ started, asked: createTicketedUrl.mock.calls, opened: startDownload.mock.calls }).toEqual({
      started: true,
      asked: [['/api/fs/download?path=%2Frepo']],
      opened: [['/api/fs/download?path=%2Frepo&ticket=t']],
    });
  });

  it('does nothing for an empty path', async () => {
    expect(await downloadProjectArchive('  ')).toBe(false);
    expect(createTicketedUrl).not.toHaveBeenCalled();
  });

  it('reports false instead of throwing when no ticket can be made', async () => {
    createTicketedUrl.mockRejectedValue(new Error('offline'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await downloadProjectArchive('/repo')).toBe(false);
    expect(startDownload).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
