import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiGet } from '../utils/api';
import { OrchestraProjectMap } from './OrchestraProjectMap';

vi.mock('../utils/api', () => ({ apiGet: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

const run = {
  id: 'r1', leadId: 'lead', title: 'Build a plant shop', status: 'running', updatedAt: 100,
  tasks: [
    { title: 'Show plants', state: 'done', workerId: 'worker1' },
    { title: 'Share favourites', state: 'notMerged', workerId: 'worker2' },
    { title: 'Test checkout', state: 'waiting', workerId: null },
  ],
};
const openMap = () => fireEvent.click(screen.getByRole('button', { name: 'Project map' }));

describe('OrchestraProjectMap', () => {
  it('opens on demand, counts only delivered work and links each plan and worker to its thread', async () => {
    apiGet.mockResolvedValue({ runs: [run], total: 1 });
    const open = vi.fn();
    render(<OrchestraProjectMap workspacePath="/a & b" onOpenThread={open} />);
    expect(apiGet).not.toHaveBeenCalled();
    openMap();
    await screen.findByText(run.title);
    expect(apiGet).toHaveBeenCalledWith('/api/orchestra/project-map?path=%2Fa+%26+b', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByText('1 of 3 done')).toBeVisible();
    fireEvent.click(screen.getByText(run.title));
    expect(screen.getByText('Not merged')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Share favourites/ }));
    fireEvent.click(screen.getByRole('button', { name: /Open plan/ }));
    expect(open.mock.calls).toEqual([['worker2'], ['lead']]);
    expect(screen.queryByRole('button', { name: /Test checkout/ })).toBeNull();
  });

  it('discards a previous project response and allows retry after an error', async () => {
    let resolve;
    apiGet.mockReturnValueOnce(new Promise(finish => { resolve = finish; }))
      .mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ total: 0, runs: [] });
    const { rerender } = render(<OrchestraProjectMap workspacePath="/old" />);
    openMap();
    rerender(<OrchestraProjectMap workspacePath="/new" />);
    await act(async () => resolve({ runs: [run], total: 1 }));
    expect(screen.queryByText(run.title)).toBeNull();
    openMap();
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh plans' }));
    expect(await screen.findByText(/No team plans/)).toBeVisible();
  });

  it('updates an open, settled map when a builder is revised', async () => {
    apiGet.mockResolvedValueOnce({ total: 1, runs: [{ ...run, status: 'reported', tasks: [run.tasks[0]] }] })
      .mockResolvedValueOnce({ total: 1, runs: [{ ...run, tasks: [{ ...run.tasks[0], state: 'working' }] }] });
    const { rerender } = render(<OrchestraProjectMap workspacePath="/shop" currentRunId="r1" runStatus="reported" />);
    openMap();
    await screen.findByText('1 of 1 done');
    rerender(<OrchestraProjectMap workspacePath="/shop" currentRunId="r1" runStatus="running" />);
    expect(await screen.findByText('0 of 1 done')).toBeVisible();
  });

  it('refreshes active plans without overlapping requests and stops after closing', async () => {
    vi.useFakeTimers();
    let finish;
    apiGet.mockResolvedValueOnce({ runs: [run], total: 1 }).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<OrchestraProjectMap workspacePath="/shop" />);
    await act(async () => openMap());
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(apiGet).toHaveBeenCalledTimes(2);
    await act(async () => finish({ runs: [run], total: 1 }));
    openMap();
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(apiGet).toHaveBeenCalledTimes(2);
  });
});

it('filters unresolved work and opens current and previous worker conversations separately from task selection', async () => {
  const task = { ...run.tasks[1], model: 'sonnet', role: 'builder', attempt: 2, previousWorkers: ['old'] };
  apiGet.mockResolvedValue({ total: 1, runs: [{ ...run, tasks: [run.tasks[0], task] }] });
  const open = vi.fn();
  const select = vi.fn();
  render(<OrchestraProjectMap workspacePath="/shop" sessionId="lead" currentRunId="r1" onSelectTask={select} onOpenThread={open} />);
  openMap();
  fireEvent.click(await screen.findByText(run.title));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Needs attention only' }));
  expect(screen.queryByText('Show plants')).toBeNull();
  fireEvent.click(screen.getByText('Share favourites'));
  expect(select).toHaveBeenCalledWith(1);
  fireEvent.click(screen.getByText('Builder · sonnet · Attempt 2'));
  fireEvent.click(screen.getByText('Previous worker 1'));
  expect(open.mock.calls).toEqual([['worker2'], ['old']]);
});
