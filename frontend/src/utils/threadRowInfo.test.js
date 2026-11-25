import { describe, expect, it } from 'vitest';
import { describeDiffCounts, describePullRequest, formatWorkingDuration, gitFactOwners, threadProvider } from './threadRowInfo';

describe('threadProvider', () => {
  it('names the agent behind each kind of thread', () => {
    expect([
      threadProvider({ id: 'ss-1', runtime: 'codex', aiType: 'codex' }),
      threadProvider({ id: 'ss-2', runtime: 'claude', aiType: 'claude' }),
      threadProvider({ id: 'ss-3', runtime: 'v4', aiType: 'openrouter' }),
      threadProvider({ id: 't-1', aiType: 'gemini' }),
      threadProvider({ id: 't-2', aiType: 'cli' }),
      threadProvider({ id: 't-3' }),
    ]).toEqual([
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude Code' },
      { id: 'v4', label: 'V4' },
      { id: 'other', label: 'Gemini' },
      { id: 'terminal', label: 'Terminal' },
      { id: 'terminal', label: 'Terminal' },
    ]);
  });
});

describe('formatWorkingDuration', () => {
  const MINUTE = 60000;
  it('stays quiet under a minute, then counts minutes and hours', () => {
    expect([0, 59999, MINUTE, 3 * MINUTE + 5000, 60 * MINUTE, 125 * MINUTE, -5, Number.NaN].map(formatWorkingDuration))
      .toEqual(['', '', '1m', '3m', '1h', '2h 5m', '', '']);
  });
});

describe('describePullRequest', () => {
  const pr = (overrides = {}) => ({ number: 12, url: 'https://github.com/acme/app/pull/12', title: 'Fix login', state: 'OPEN', isDraft: false, checks: { passed: 2, failed: 0, pending: 0 }, ...overrides });
  it('picks one tone per state with failing checks taking priority on open pull requests', () => {
    expect([
      pr(),
      pr({ isDraft: true }),
      pr({ checks: { passed: 1, failed: 2, pending: 0 } }),
      pr({ checks: { passed: 1, failed: 0, pending: 3 } }),
      pr({ state: 'MERGED' }),
      pr({ state: 'CLOSED' }),
    ].map(describePullRequest)).toEqual([
      { tone: 'open', label: '#12', title: 'Pull request #12 is open: Fix login' },
      { tone: 'draft', label: '#12', title: 'Pull request #12 is a draft: Fix login' },
      { tone: 'failing', label: '#12', title: 'Pull request #12 is open, 2 checks failing: Fix login' },
      { tone: 'pending', label: '#12', title: 'Pull request #12 is open, 3 checks running: Fix login' },
      { tone: 'merged', label: '#12', title: 'Pull request #12 is merged: Fix login' },
      { tone: 'closed', label: '#12', title: 'Pull request #12 is closed: Fix login' },
    ]);
  });

  it('ignores missing or malformed pull requests', () => {
    expect([null, undefined, {}, { number: 'x' }].map(describePullRequest)).toEqual([null, null, null, null]);
  });
});

describe('describeDiffCounts', () => {
  it('summarizes uncommitted lines and ignores empty or malformed counts', () => {
    expect([
      { files: 3, added: 12, removed: 4 },
      { files: 1, added: 0, removed: 0 },
      { files: 1, added: 1, removed: 0 },
      null,
      { files: 0, added: 0, removed: 0 },
      { files: 2, added: 'x', removed: 1 },
    ].map(describeDiffCounts)).toEqual([
      { added: 12, removed: 4, title: '3 files with uncommitted changes: 12 lines added, 4 removed' },
      { added: 0, removed: 0, title: '1 file with uncommitted changes: 0 lines added, 0 removed' },
      { added: 1, removed: 0, title: '1 file with uncommitted changes: 1 line added, 0 removed' },
      null,
      null,
      null,
    ]);
  });
});

describe('gitFactOwners', () => {
  it('gives each folder to its most recently active thread and skips threads without a folder', () => {
    const at = (id, cwd, updatedAt, thread = {}) => ({ id, cwd, updatedAt, thread });
    const owners = gitFactOwners([
      at('a', '/repo', '2026-01-01T00:00:00Z'),
      at('b', '/repo', '2026-01-03T00:00:00Z'),
      at('c', '/repo', '2026-01-02T00:00:00Z', { lastActivityAt: '2026-01-04T00:00:00Z' }),
      at('d', '/worktree', '2026-01-01T00:00:00Z'),
      at('e', '', '2026-01-05T00:00:00Z'),
    ]);
    expect([...owners]).toEqual([['c', '/repo'], ['d', '/worktree']]);
  });
});
