import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearThreadTeam, readThreadTeam, subscribeThreadTeams, writeThreadTeam } from './orchestraThreadTeam';
import { normalizeTeam } from './orchestraTeam';

const CODEX = { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' };
const SONNET = { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' };
const HISTORY = normalizeTeam({ members: [CODEX] });

describe('thread team overrides', () => {
  beforeEach(() => localStorage.clear());

  it('has no override until the team is edited in this thread', () => {
    expect(readThreadTeam('ss-1', HISTORY)).toBeNull();
  });

  it('keeps an edited team for the thread, and another thread is untouched', () => {
    writeThreadTeam('ss-1', [CODEX, SONNET], HISTORY);
    expect([readThreadTeam('ss-1', HISTORY)?.members.map(member => member.model), readThreadTeam('ss-2', HISTORY)]).toEqual([['gpt-6-astra', 'sonnet'], null]);
  });

  it('keeps an edit down to no team apart from never having edited', () => {
    writeThreadTeam('ss-1', [], HISTORY);
    expect([readThreadTeam('ss-1', HISTORY), readThreadTeam('ss-2', null)]).toEqual([{ members: [] }, null]);
  });

  it('drops the override once a later message wrote a different team into the thread', () => {
    writeThreadTeam('ss-1', [CODEX, SONNET], HISTORY);
    expect(readThreadTeam('ss-1', normalizeTeam({ members: [CODEX, SONNET] }))).toBeNull();
  });

  it('forgets the override when the edit puts the team back as the thread has it', () => {
    writeThreadTeam('ss-1', [CODEX, SONNET], HISTORY);
    writeThreadTeam('ss-1', [CODEX], HISTORY);
    expect(localStorage.getItem('terminalV4OrchestraThreadTeams')).toBe('{}');
  });

  it('keeps only the latest 50 threads', () => {
    for (let index = 0; index < 55; index += 1) writeThreadTeam(`ss-${index}`, [SONNET], null);
    expect([readThreadTeam('ss-0', null), readThreadTeam('ss-4', null), readThreadTeam('ss-5', null)?.members.length, readThreadTeam('ss-54', null)?.members.length]).toEqual([null, null, 1, 1]);
  });

  it('tells subscribers about a change in this tab, and survives unreadable storage', () => {
    const listener = vi.fn();
    const stop = subscribeThreadTeams(listener);
    writeThreadTeam('ss-1', [SONNET], null);
    clearThreadTeam('ss-1');
    stop();
    writeThreadTeam('ss-1', [SONNET], null);
    localStorage.setItem('terminalV4OrchestraThreadTeams', '{not json');
    expect([listener.mock.calls.length, readThreadTeam('ss-1', null)]).toEqual([2, null]);
  });
});
