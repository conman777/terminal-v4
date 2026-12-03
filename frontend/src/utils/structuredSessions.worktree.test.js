import { describe, expect, it } from 'vitest';
import { buildStructuredSession } from './structuredSessions';

describe('buildStructuredSession for Orchestra workers', () => {
  const worktree = '/data/workspace-git/ab12/cd34/checkouts/8f6f641a-d852-49ef-909b-7662db8924e9';

  it('lists a worker under its lead project while keeping its worktree as the working folder', () => {
    const worker = buildStructuredSession({ id: 'ss-w1', provider: 'claude', cwd: worktree, thread: { projectPath: '/projects/terminal-v4' } });
    const ordinary = buildStructuredSession({ id: 'ss-1', provider: 'claude', cwd: '/projects/terminal-v4', thread: { projectPath: '/projects/other' } });

    expect([worker, ordinary].map(({ cwd, groupPath, worktreeCwd }) => ({ cwd, groupPath, worktreeCwd }))).toEqual([
      { cwd: worktree, groupPath: '/projects/terminal-v4', worktreeCwd: worktree },
      { cwd: '/projects/terminal-v4', groupPath: '/projects/other', worktreeCwd: undefined },
    ]);
  });
});
