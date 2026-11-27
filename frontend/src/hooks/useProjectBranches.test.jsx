import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectBranches, useProjectGitSummary } from './useProjectBranches';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ apiFetch }));

describe('useProjectBranches', () => {
  beforeEach(() => apiFetch.mockReset());

  it('looks up every distinct project folder in one request', async () => {
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({ branches: { '/work/a': 'main', '/work/b': null } }) });
    const { result } = renderHook(() => useProjectBranches(['/work/b', '/work/a', '/work/a', '', null]));
    await waitFor(() => expect(result.current).toEqual({ '/work/a': 'main', '/work/b': null }));
    expect(apiFetch.mock.calls).toEqual([['/api/workspace/git/branches', { method: 'POST', body: { paths: ['/work/a', '/work/b'] } }]]);
  });

  it('makes no request when no project folders are known', () => {
    renderHook(() => useProjectBranches([]));
    expect(apiFetch).not.toHaveBeenCalled();
  });
  it('asks for row details in the same request when the sidebar needs them, and waits while disabled', async () => {
    const details = { '/work/a': { diff: { files: 1, added: 2, removed: 0 }, pullRequest: null } };
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({ branches: { '/work/a': 'feat' }, details }) });
    const { result, rerender } = renderHook(({ enabled }) => useProjectGitSummary(['/work/a'], { enabled }), { initialProps: { enabled: false } });
    const callsWhileDisabled = apiFetch.mock.calls.length;
    rerender({ enabled: true });
    await waitFor(() => expect(result.current).toEqual({ branches: { '/work/a': 'feat' }, details }));
    expect([callsWhileDisabled, apiFetch.mock.calls]).toEqual([0, [['/api/workspace/git/branches', { method: 'POST', body: { paths: ['/work/a'], details: true } }]]]);
  });
});
