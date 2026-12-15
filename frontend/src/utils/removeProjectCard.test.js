import { describe, expect, it, vi } from 'vitest';
import { removeProjectCard } from './removeProjectCard';

const card = { projectName: 'terminal-v4', projectPath: '/work/terminal-v4' };
const live = { id: 'ss-live', thread: {} };
const done = { id: 'ss-done', thread: { archived: true } };

describe('removeProjectCard', () => {
  it('asks, moves the unarchived threads to Done, then removes the card', async () => {
    const confirm = vi.fn(() => true);
    const archiveSession = vi.fn(async () => true);
    const removeProject = vi.fn();
    const result = await removeProjectCard({ card, sessions: [live, done, live], archiveSession, removeProject, confirm });
    expect({ result, asked: confirm.mock.calls, archived: archiveSession.mock.calls, removed: removeProject.mock.calls }).toEqual({
      result: { removed: true, error: '' },
      asked: [['Remove terminal-v4? Its 1 thread moves to Done.']],
      archived: [['ss-live']],
      removed: [['/work/terminal-v4']],
    });
  });

  it('removes a card with no unarchived threads without asking', async () => {
    const confirm = vi.fn();
    const removeProject = vi.fn();
    const result = await removeProjectCard({ card, sessions: [done], archiveSession: vi.fn(), removeProject, confirm });
    expect({ result, asked: confirm.mock.calls.length, removed: removeProject.mock.calls }).toEqual({
      result: { removed: true, error: '' }, asked: 0, removed: [['/work/terminal-v4']],
    });
  });

  it('keeps everything when the person declines', async () => {
    const archiveSession = vi.fn();
    const removeProject = vi.fn();
    const result = await removeProjectCard({ card, sessions: [live], archiveSession, removeProject, confirm: () => false });
    expect({ result, archived: archiveSession.mock.calls.length, removed: removeProject.mock.calls.length }).toEqual({
      result: { removed: false, error: '' }, archived: 0, removed: 0,
    });
  });

  it('keeps the card and explains when a thread cannot be moved', async () => {
    const removeProject = vi.fn();
    const archiveSession = vi.fn(async () => { throw new Error('Server offline'); });
    const result = await removeProjectCard({ card, sessions: [live], archiveSession, removeProject, confirm: () => true });
    expect({ result, removed: removeProject.mock.calls.length }).toEqual({
      result: { removed: false, error: "Couldn't move 1 of 1 threads to Done, so terminal-v4 stays. Server offline" }, removed: 0,
    });
  });
});
