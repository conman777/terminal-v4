import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useOrchestraThreadTeam } from './useOrchestraThreadTeam';
import { normalizeTeam } from '../utils/orchestraTeam';

const CODEX = { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' };
const SONNET = { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' };
const models = hook => hook.result.current.team?.members.map(member => member.model) ?? null;

describe('useOrchestraThreadTeam', () => {
  beforeEach(() => localStorage.clear());

  it('is the thread\'s own team until the user edits it', () => {
    const history = normalizeTeam({ members: [CODEX] });
    const hook = renderHook(() => useOrchestraThreadTeam('ss-1', history));
    expect([models(hook), hook.result.current.members.length]).toEqual([['gpt-6-astra'], 1]);
  });

  it('shows an edit at once, in the same thread opened in another pane, and after a reload', () => {
    const history = normalizeTeam({ members: [CODEX] });
    const first = renderHook(() => useOrchestraThreadTeam('ss-1', history));
    const second = renderHook(() => useOrchestraThreadTeam('ss-1', history));
    act(() => first.result.current.setMembers([CODEX, SONNET]));
    const reloaded = renderHook(() => useOrchestraThreadTeam('ss-1', history));
    expect([models(first), models(second), models(reloaded)]).toEqual([['gpt-6-astra', 'sonnet'], ['gpt-6-astra', 'sonnet'], ['gpt-6-astra', 'sonnet']]);
  });

  it('starts a team in a thread that has none, and can take it away again', () => {
    const hook = renderHook(() => useOrchestraThreadTeam('ss-1', null));
    act(() => hook.result.current.setMembers([SONNET]));
    const added = models(hook);
    act(() => hook.result.current.setMembers([]));
    expect([added, models(hook)]).toEqual([['sonnet'], null]);
  });

  it('goes back to the thread once a message wrote the edited team into its history', () => {
    let history = normalizeTeam({ members: [CODEX] });
    const hook = renderHook(() => useOrchestraThreadTeam('ss-1', history));
    act(() => hook.result.current.setMembers([CODEX, SONNET]));
    history = normalizeTeam({ members: [CODEX, SONNET] });
    hook.rerender();
    expect(models(hook)).toEqual(['gpt-6-astra', 'sonnet']);
    history = normalizeTeam({ members: [SONNET] });
    hook.rerender();
    expect(models(hook)).toEqual(['sonnet']);
  });
});
