import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { browserAppFolder, publishBrowserAppFolder, useBrowserAppFolder } from './browserAppFolder';

describe('browserAppFolder', () => {
  it('uses the folder the thread really works in', () => {
    const worker = { id: 'ss-00000000-0000-0000-0000-000000000001', cwd: '/w/orchestra/worker-1', worktreeCwd: '/w/orchestra/worker-1', thread: { projectPath: '/w/lead' } };
    const structured = { id: 'ss-00000000-0000-0000-0000-000000000002', cwd: '/w/app', thread: { projectPath: '/w/group' } };
    const terminal = { id: 'terminal-1', cwd: '/w/started-here' };
    expect([
      browserAppFolder(worker, { cwd: '/w/lead' }),
      browserAppFolder(structured, null),
      browserAppFolder(terminal, { cwd: '/w/now-here' }),
      browserAppFolder(terminal, null),
      browserAppFolder(undefined, null),
    ]).toEqual(['/w/orchestra/worker-1', '/w/app', '/w/now-here', '/w/started-here', '']);
  });
});

describe('useBrowserAppFolder', () => {
  it('re-renders with each published folder and ignores non-strings', () => {
    const { result } = renderHook(() => useBrowserAppFolder());
    act(() => publishBrowserAppFolder('/w/one'));
    expect(result.current).toBe('/w/one');
    act(() => publishBrowserAppFolder(null));
    expect(result.current).toBe('');
  });
});
