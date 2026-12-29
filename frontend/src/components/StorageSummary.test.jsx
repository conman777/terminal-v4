import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiGet, apiPost } from '../utils/api';
import { StorageSummary, formatBytes } from './StorageSummary';

vi.mock('../utils/api', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

const category = (id, label, bytes, files, cleanable = false) => ({ id, label, bytes, files, cleanable });
const report = (extra = []) => ({
  totalBytes: 5_700_000 + extra.reduce((sum, row) => sum + row.bytes, 0),
  measuredAt: 1,
  categories: [
    category('conversations', 'Conversations', 5_500_000, 40),
    category('tasks', 'Tasks and schedules', 200_000, 3, true),
    category('terminals', 'Terminal history', 0, 0),
    ...extra,
  ],
});

beforeEach(() => { vi.mocked(apiGet).mockReset(); vi.mocked(apiPost).mockReset(); });

describe('formatBytes', () => {
  it('uses the largest whole unit with one decimal', () => {
    expect([0, 999, 1_000, 1_500, 6_700_000, 157_000_000, 3_200_000_000].map(formatBytes))
      .toEqual(['0 B', '999 B', '1 KB', '1.5 KB', '6.7 MB', '157 MB', '3.2 GB']);
  });
});

describe('StorageSummary', () => {
  it('lists each category that uses space, biggest first, with the total', async () => {
    vi.mocked(apiGet).mockResolvedValue(report());
    render(<StorageSummary />);
    const rows = await screen.findAllByRole('row');
    expect(rows.slice(1).map(row => row.textContent)).toEqual(['Conversations5.5 MB', 'Tasks and schedules200 KB']);
    expect([screen.getByText('Total used').closest('div').textContent, vi.mocked(apiGet).mock.calls[0][0]])
      .toEqual(['Total used5.7 MB', '/api/system/storage']);
  });

  it('shows disk pressure, eligible files and the largest owned team worktrees before cleanup', async () => {
    vi.mocked(apiGet).mockResolvedValue({
      ...report(),
      disk: { totalBytes: 1_000_000_000_000, availableBytes: 40_000_000_000 },
      cleanupPreview: [
        { id: 'screenshots', label: 'Old screenshots', bytes: 15_000, files: 2 },
        { id: 'transfers', label: 'Abandoned file transfers', bytes: 35_000, files: 1 },
      ],
      teamWorktrees: [{ project: 'Shop', task: 4, title: 'Share favourites', bytes: 2_000_000 }],
    });
    render(<StorageSummary />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Low disk space');
    expect(screen.getByText('40 GB of 1 TB available')).toBeVisible();
    expect(screen.getByText('50 KB in 3 files')).toBeVisible();
    expect(screen.getByText('Old screenshots').closest('li')).toHaveTextContent('2 files · 15 KB');
    expect(screen.getByText('Abandoned file transfers').closest('li')).toHaveTextContent('1 file · 35 KB');
    fireEvent.click(screen.getByText('Your largest team worktrees'));
    expect(screen.getByText('Shop · Task 4 · Share favourites').closest('li')).toHaveTextContent('2 MB');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('explains the remaining cleanup rules when no old files are eligible', async () => {
    vi.mocked(apiGet).mockResolvedValue({
      ...report(), cleanupPreview: [], disk: { totalBytes: 100_000_000_000, availableBytes: 50_000_000_000 },
    });
    render(<StorageSummary />);
    expect(await screen.findByText('No old files eligible')).toBeVisible();
    expect(screen.getByText(/task history and merged worktrees/i)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Your largest team worktrees')).toBeNull();
  });

  it('cleans up on request, says what was freed and shows the new sizes', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(report()).mockResolvedValueOnce({ ...report(), totalBytes: 5_500_000, categories: [category('conversations', 'Conversations', 5_500_000, 40)] });
    vi.mocked(apiPost).mockResolvedValue({ freedBytes: 200_000, removedFiles: 3, items: [] });
    render(<StorageSummary />);
    fireEvent.click(await screen.findByRole('button', { name: 'Clean up now' }));
    expect((await screen.findByRole('status')).textContent).toBe('Freed 200 KB (3 files).');
    await waitFor(() => expect(screen.queryByText('Tasks and schedules')).toBeNull());
    expect(vi.mocked(apiPost).mock.calls).toEqual([['/api/system/storage/cleanup']]);
  });

  it('says so when there was nothing to clean up', async () => {
    vi.mocked(apiGet).mockResolvedValue(report());
    vi.mocked(apiPost).mockResolvedValue({ freedBytes: 0, removedFiles: 0, items: [] });
    render(<StorageSummary />);
    fireEvent.click(await screen.findByRole('button', { name: 'Clean up now' }));
    expect((await screen.findByRole('status')).textContent).toBe('Nothing to clean up.');
  });

  it('keeps the button disabled while cleaning and reports a failed cleanup', async () => {
    vi.mocked(apiGet).mockResolvedValue(report());
    let fail;
    vi.mocked(apiPost).mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    render(<StorageSummary />);
    fireEvent.click(await screen.findByRole('button', { name: 'Clean up now' }));
    expect(screen.getByRole('button', { name: 'Cleaning up…' })).toBeDisabled();
    fail(new Error('Cleanup failed'));
    expect((await screen.findByRole('alert')).textContent).toBe('Cleanup failed');
    expect(within(screen.getByRole('button', { name: 'Clean up now' })).queryByText('Cleaning up…')).toBeNull();
  });

  it('reports a sizes request that fails', async () => {
    vi.mocked(apiGet).mockRejectedValue(new Error('Storage sizes could not be measured'));
    render(<StorageSummary />);
    expect((await screen.findByRole('alert')).textContent).toBe('Storage sizes could not be measured');
  });
});
