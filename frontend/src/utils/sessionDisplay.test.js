import { describe, expect, it } from 'vitest';
import { getCompactSessionSubtitle, getSessionDisplayInfo, getSessionFallbackLabel } from './sessionDisplay';

describe('sessionDisplay', () => {
  it('falls back to the project folder when the title is a raw path', () => {
    const session = {
      title: 'C:\\Users\\conor\\OneDrive\\Personal\\Documents\\coding projects\\uplifting',
      cwd: 'C:\\Users\\conor\\OneDrive\\Personal\\Documents\\coding projects\\uplifting',
      thread: { topic: '' }
    };

    expect(getSessionFallbackLabel(session)).toBe('uplifting');
    expect(getSessionDisplayInfo(session)).toMatchObject({
      primaryLabel: 'uplifting',
      secondaryLabel: 'C:\\Users\\conor\\OneDrive\\Personal\\Documents\\coding projects\\uplifting',
      projectName: 'uplifting',
    });
  });

  it('prefers the meaningful topic and keeps the project as secondary context', () => {
    const session = {
      title: 'Terminal 5',
      cwd: 'C:\\Users\\conor\\OneDrive\\Personal\\Documents\\coding projects\\terminal v4',
      thread: { topic: 'discard local changes' }
    };

    expect(getSessionDisplayInfo(session)).toMatchObject({
      primaryLabel: 'discard local changes',
      secondaryLabel: 'terminal v4',
      projectName: 'terminal v4',
    });
  });

  it('returns a compact subtitle that prefers the project name over full paths', () => {
    const session = {
      title: 'C:\\Users\\conor\\OneDrive\\Personal\\Documents\\coding projects\\uplifting',
      cwd: 'C:\\Users\\conor\\OneDrive\\Personal\\Documents\\coding projects\\uplifting',
      thread: { topic: 'ship the mobile header' }
    };

    expect(getCompactSessionSubtitle(session)).toBe('uplifting');
  });

  it('never names a thread or its project after a raw id folder', () => {
    const id = '8f6f641a-d852-49ef-909b-7662db8924e9';
    const worker = { title: '', cwd: `/data/workspace-git/ab12/cd34/checkouts/${id}`, thread: { projectPath: `/data/workspace-git/ab12/cd34/checkouts/${id}` } };
    const idFolder = { title: '', cwd: `/somewhere/${id}`, thread: {} };

    expect([
      getSessionFallbackLabel(worker, 'Worker'),
      getSessionDisplayInfo(worker, 'Worker').projectName,
      getSessionFallbackLabel(idFolder, 'Thread'),
      getSessionDisplayInfo(idFolder, 'Thread').secondaryLabel,
    ]).toEqual(['Orchestra worktree', 'Orchestra worktree', 'Thread', '']);
  });
});
