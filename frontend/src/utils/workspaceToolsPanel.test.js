import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { closeWorkspaceToolsPanel, hasWorkspaceToolsHost, openWorkspaceToolsPanel, registerWorkspaceToolsHost, useWorkspaceToolsRequest } from './workspaceToolsPanel';

describe('workspace tools panel', () => {
  it('opens a requested tool while an app shell hosts the panel, and closes when the host goes away', () => {
    const { result } = renderHook(() => useWorkspaceToolsRequest());
    const before = hasWorkspaceToolsHost();
    const unregister = registerWorkspaceToolsHost();
    act(() => openWorkspaceToolsPanel({ workspacePath: '/repo', initialTool: 'git' }));
    const opened = [hasWorkspaceToolsHost(), result.current?.workspacePath, result.current?.initialTool];
    act(() => openWorkspaceToolsPanel({ workspacePath: '/repo', initialTool: 'history' }));
    const switched = result.current?.initialTool;
    act(() => closeWorkspaceToolsPanel());
    const closed = result.current;
    act(() => openWorkspaceToolsPanel({ workspacePath: '/repo', initialTool: 'git' }));
    act(() => unregister());
    expect([before, opened, switched, closed, result.current, hasWorkspaceToolsHost()]).toEqual([false, [true, '/repo', 'git'], 'history', null, null, false]);
  });
});
