import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { setActiveEnvironment } from '../utils/remoteEnvironments';
import { apiGet } from '../utils/api';
import { UsageSummary } from './UsageSummary';

vi.mock('../utils/api', () => ({ apiGet: vi.fn() }));

describe('UsageSummary', () => {
  it('totals tokens and cost across threads, and for the last 7 days', async () => {
    const now = Date.parse('2026-10-26T12:00:00Z');
    vi.mocked(apiGet).mockResolvedValue({ threads: [
      { id: 'a', title: 'Recent', provider: 'claude', updatedAt: '2026-10-25T10:00:00Z', inputTokens: 1000, outputTokens: 100, costUsd: 0.5 },
      { id: 'b', title: 'Old', provider: 'codex', updatedAt: '2026-09-01T10:00:00Z', inputTokens: 3000, outputTokens: 300, costUsd: null },
    ] });
    render(<UsageSummary now={now} />);
    expect((await screen.findByText('Last 7 days')).closest('div').textContent).toContain('1,100 tokens · $0.50');
    expect([screen.getByText('All time').closest('div').textContent.includes('4,400 tokens · $0.50'), screen.getAllByRole('row').length]).toEqual([true, 3]);
  });
});

it('groups annual event totals by current model and exports aggregate usage without private metadata', async () => {
  vi.mocked(apiGet).mockResolvedValue({ threads: [
    { id: 'private-a', title: 'Unreleased project', model: 'custom-private', provider: 'claude', annualTokens: { 2025: 2, 2026: 7 }, inputTokens: 8, outputTokens: 1, costUsd: 1.23 },
    { id: 'private-b', title: 'Other thread', model: 'custom-private', provider: 'claude', annualTokens: { 2026: 13 }, inputTokens: 13, outputTokens: 0 },
    { id: 'private-c', provider: 'codex', annualTokens: { 2026: 6 }, inputTokens: 5, outputTokens: 1 },
  ] });
  render(<UsageSummary now={Date.parse('2026-09-01T00:00:00Z')} />);
  const year = await screen.findByRole('combobox', { name: 'Report year (UTC)' });
  expect(screen.getByText('custom-private').closest('li').textContent).toContain('20 tokens');
  expect(screen.getByText('Unknown model').closest('li').textContent).toContain('6 tokens');
  const link = screen.getByRole('link', { name: 'Download summary' });
  const summary = () => decodeURIComponent(link.getAttribute('href').split(',')[1]);
  expect(summary()).toContain('26 tokens across 3 threads');
  expect(summary()).not.toMatch(/private|Unreleased|1\.23|claude|codex/);
  fireEvent.change(year, { target: { value: '2025' } });
  expect([link.download, summary().includes('2 tokens across 1 thread'), screen.queryByText('Unknown model')]).toEqual(['v4-usage-2025.txt', true, null]);
});

it('drops usage from a previously selected machine when switching environments', async () => {
  apiGet.mockResolvedValueOnce({ threads: [{ id: 'a', title: 'Local project', annualTokens: { 2025: 7 } }] })
    .mockResolvedValueOnce({ threads: [] });
  const view = render(<UsageSummary now={Date.parse('2026-09-01T00:00:00Z')} />);
  try {
    await screen.findByText('Local project');
    act(() => setActiveEnvironment({ id: 'other' }));
    expect(screen.queryByText('Local project')).toBeNull();
    expect(await screen.findByText(/No usage reported yet/)).toBeVisible();
  } finally {
    view.unmount();
    setActiveEnvironment(null);
  }
});
