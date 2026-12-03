import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveEnvironment } from '../utils/remoteEnvironments';
vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));
import { apiFetch } from '../utils/api';
import BrowserCheckCard from './BrowserCheckCard';
import { V4ToolImages } from './V4ToolImages';

const before = 'b'.repeat(64), after = 'c'.repeat(64);
const page = 'http://localhost:5173/menu';
const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;

describe('BrowserCheckCard', () => {
  beforeEach(() => {
    setActiveEnvironment(null); apiFetch.mockReset();
    apiFetch.mockImplementation(async url => ({ ok: true, blob: async () => new Blob([url], { type: 'image/png' }) }));
    URL.createObjectURL = vi.fn(blob => `blob:${blob.size}`); URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; });

  it('shows Before and After side by side from the kept screenshots and enlarges one on tap', async () => {
    render(<BrowserCheckCard sessionId="ss-1" shots={[{ id: before, url: page, label: 'Before' }, { id: after, url: page, label: 'After' }]} console={{ errors: 0, details: [] }} />);
    const card = screen.getByRole('region', { name: 'Browser check' });
    expect(await within(card).findByRole('button', { name: 'Enlarge Before · localhost:5173/menu' })).toBeInTheDocument();
    expect(await within(card).findByRole('button', { name: 'Enlarge After · localhost:5173/menu' })).toBeInTheDocument();
    expect(apiFetch.mock.calls.map(call => call[0])).toEqual([`/api/workspace-browser/shots/ss-1/${before}`, `/api/workspace-browser/shots/ss-1/${after}`]);
    expect(within(card).getByText('Page loads · no console errors')).toBeInTheDocument();

    await userEvent.click(within(card).getByRole('button', { name: 'Enlarge After · localhost:5173/menu' }));
    const viewer = screen.getByRole('dialog', { name: 'After · localhost:5173/menu' });
    await userEvent.click(within(viewer).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('counts console errors in one quiet line that expands to the messages', async () => {
    render(<BrowserCheckCard sessionId="ss-1" shots={[]} console={{ errors: 2, details: ['boom', 'again'] }} />);
    const summary = screen.getByText('Page loads · 2 console errors');
    expect(screen.getByText('boom')).not.toBeVisible();
    await userEvent.click(summary);
    expect(screen.getByText('boom')).toBeVisible();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('says a screenshot is unavailable when the server no longer has it', async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 404 });
    render(<BrowserCheckCard sessionId="ss-1" shots={[{ id: before, url: page, label: '' }]} console={null} />);
    expect(await screen.findByText('Screenshot unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('loads browser screenshots inside tool results from the same kept copy', async () => {
    render(<V4ToolImages sessionId="ss-1" browser content={[{ type: 'v4_image', artifactId: before, mimeType: 'image/png' }]} />);
    expect(await screen.findByRole('img', { name: 'Tool image 1' })).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith(`/api/workspace-browser/shots/ss-1/${before}`, { signal: expect.any(AbortSignal) });
  });
});
