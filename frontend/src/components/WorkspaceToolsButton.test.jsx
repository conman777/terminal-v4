import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { WorkspaceToolsButton } from './WorkspaceToolsButton';
import { useState } from 'react';
import { registerWorkspaceToolsHost } from '../utils/workspaceToolsPanel';

vi.mock('./WorkspaceGitPanel', () => ({ WorkspaceGitPanel: ({ onStartTask }) => <button onClick={() => onStartTask('/worktree')}>Open managed task</button> }));
vi.mock('./SessionHistorySearch', () => ({ SessionHistorySearch: ({ onSelectSession }) => <button onClick={() => onSelectSession('saved-session')}>Open saved conversation</button> }));
vi.mock('./WorkspaceTasksPanel', () => ({ WorkspaceTasksPanel: ({ currentSessionId }) => {
  const [draft, setDraft] = useState('');
  return <><p>Task parent: {currentSessionId}</p><label>Task prompt<textarea value={draft} onChange={event => setDraft(event.target.value)} /></label></>;
} }));
vi.mock('./WorkspaceProposalsPanel', () => ({ WorkspaceProposalsPanel: ({ latestAssistantText, onRequestSuggestions }) => <button onClick={() => onRequestSuggestions('reviewable prompt')}>{latestAssistantText || 'No assistant response'}</button> }));
vi.mock('./WorkspaceSkillsPanel', () => ({ WorkspaceSkillsPanel: () => <p>Installed skills list</p> }));
vi.mock('./WorkspaceProfileButton', () => ({ WorkspaceProfileEditor: () => <p>Project knowledge editor</p> }));

vi.mock('./CollaborationPanel',()=>({CollaborationPanel:({sessionId})=><p>Share session: {sessionId}</p>}));
vi.mock('./SessionReplayPanel',()=>({SessionReplayPanel:({sessionId})=><p>Replay session: {sessionId}</p>}));
vi.mock('./WorkspaceRewindPanel', () => ({ WorkspaceRewindPanel: () => <p>Rewind workspace</p> }));
vi.mock('./FileManager', () => ({
  FileManager: ({ embedded, isOpen, initialPath, sessionId, onNavigateTerminal }) => (
    <div data-testid="embedded-file-manager" data-embedded={String(Boolean(embedded))} data-open={String(Boolean(isOpen))} data-path={initialPath} data-session={sessionId || ''}>
      <button type="button" onClick={() => onNavigateTerminal?.(`${initialPath}/src`)}>Navigate terminal to folder</button>
    </div>
  ),
}));
describe('WorkspaceToolsButton', () => {
  it('reads the latest completed response when navigation opens the tools', async () => {
    let response = 'Earlier answer';
    const readLatestAssistantText = vi.fn(() => response);
    render(<WorkspaceToolsButton workspacePath="/project" initialTool="learning" readLatestAssistantText={readLatestAssistantText} />);
    expect(readLatestAssistantText).not.toHaveBeenCalled();
    response = 'Current completed answer';
    fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
    await screen.findByRole('dialog');
    expect(await screen.findByRole('button', { name: 'Current completed answer' })).toBeInTheDocument();
  });
  it('tells its owner when the shared panel opened, so a dialog in front of it can close', () => {
    const unregister = registerWorkspaceToolsHost();
    try {
      const onPanelOpened = vi.fn();
      render(<WorkspaceToolsButton workspacePath="/project" initialTool="tasks" label="Open tasks" onPanelOpened={onPanelOpened} />);
      fireEvent.click(screen.getByRole('button', { name: 'Open tasks' }));
      expect([onPanelOpened.mock.calls.length, screen.queryByRole('dialog')]).toEqual([1, null]);
    } finally { unregister(); }
  });
  it('uses a named direct tool trigger and selects the requested desktop panel', async () => {
    render(<WorkspaceToolsButton workspacePath="/project" initialTool="history" label="Search history" />);
    const trigger = screen.getByRole('button', { name: 'Search history' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    await screen.findByRole('dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('tabpanel')).toHaveAccessibleName('History');
    fireEvent.click(screen.getByRole('button', { name: 'Close workspace tools' }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('supports an icon-only trigger with a custom accessible name', () => {
    render(<WorkspaceToolsButton workspacePath="/project" initialTool="git" label="Git" ariaLabel="Open project Git" iconOnly />);
    const trigger = screen.getByRole('button', { name: 'Open project Git' });
    expect(trigger).toHaveClass('workspace-tools-button-icon-only');
    expect(trigger.querySelector('svg')).toBeInTheDocument();
    expect(trigger).toHaveAttribute('title', 'Open project Git');
  });

  it('routes Git, history, task and learning actions with current workspace context', async () => {
    const onStartTask = vi.fn();
    const onSelectSession = vi.fn();
    const onInsertPrompt = vi.fn();
    render(<WorkspaceToolsButton workspacePath="/project" currentSessionId="parent-session" latestAssistantText="Actual response"
      onStartTask={onStartTask} onSelectSession={onSelectSession} onInsertPrompt={onInsertPrompt} />);
    fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
    await screen.findByRole('dialog');
    fireEvent.click(await screen.findByText('Open managed task'));
    expect(onStartTask).toHaveBeenCalledWith('/worktree');
    fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    fireEvent.click(screen.getByText('Open saved conversation'));
    expect(onSelectSession).toHaveBeenCalledWith('saved-session');
    fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks & schedules' }));
    expect(await screen.findByText('Task parent: parent-session')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Memory' }));
    fireEvent.click(screen.getByRole('button', { name: 'Suggestions' }));
    fireEvent.click(screen.getByText('Actual response'));
    expect(onInsertPrompt).toHaveBeenCalledWith('reviewable prompt');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('disables unavailable workspaces and restores trigger focus after Escape', async () => {
    const { rerender } = render(<WorkspaceToolsButton />);
    expect(screen.getByRole('button', { name: 'Workspace tools' })).toBeDisabled();
    rerender(<WorkspaceToolsButton workspacePath="/project" />);
    const trigger = screen.getByRole('button', { name: 'Workspace tools' });
    fireEvent.click(trigger);
    await screen.findByRole('dialog');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('retains an unsent task draft while switching tools and exposes only the active panel', async () => {
    render(<WorkspaceToolsButton workspacePath="/project" />);
    fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks & schedules' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Task prompt' }), { target: { value: 'Keep this unsent task' } });
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.queryByRole('textbox', { name: 'Task prompt' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks & schedules' }));
    expect(await screen.findByRole('textbox', { name: 'Task prompt' })).toHaveValue('Keep this unsent task');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Tasks & schedules');
  });

  it('wraps dialog focus around visible controls after another tool has been mounted', async () => {
    render(<WorkspaceToolsButton workspacePath="/project" />);
    fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks & schedules' }));
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    const close = screen.getByRole('button', { name: 'Close workspace tools' });
    const last = screen.getByRole('button', { name: 'Open saved conversation' });
    close.focus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(close).toHaveFocus();
  });
});

describe('WorkspaceToolsButton direct mobile tools', () => {
  const originalWidth = window.innerWidth;
  const originalVisualWidth = window.visualViewport.width;

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    window.visualViewport.width = 390;
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    window.visualViewport.width = originalVisualWidth;
  });

  it('opens Git directly, keeps the full tool index reachable and restores header focus on dismissal', async () => {
    render(<WorkspaceToolsButton workspacePath="/project" initialTool="git" label="Git" />);
    const trigger = screen.getByRole('button', { name: 'Git' });
    fireEvent.click(trigger);
    await screen.findByRole('dialog');
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Git & worktrees');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Git & worktrees');
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    const back = screen.getByRole('button', { name: 'All tools' });
    expect(back).toHaveFocus();
    fireEvent.click(back);
    expect(screen.getByRole('tab', { name: 'Git & worktrees' })).toHaveFocus();
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.getByRole('dialog')).toHaveAccessibleName('History');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('tab', { name: 'History' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    await screen.findByRole('dialog');
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Git & worktrees');
    fireEvent.click(screen.getByRole('dialog').parentElement);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('retains a task draft after navigating back to the index from a direct tool', async () => {
    render(<WorkspaceToolsButton workspacePath="/project" initialTool="tasks" label="Project tasks" currentSessionId="parent-session" />);
    fireEvent.click(screen.getByRole('button', { name: 'Project tasks' }));
    await screen.findByRole('dialog');
    expect(await screen.findByText('Task parent: parent-session')).toBeInTheDocument();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Task prompt' }), { target: { value: 'Keep mobile draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'All tools' }));
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    fireEvent.click(screen.getByRole('button', { name: 'All tools' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks & schedules' }));
    expect(await screen.findByRole('textbox', { name: 'Task prompt' })).toHaveValue('Keep mobile draft');
  });

  it('falls back to the grouped index when the requested initial tool is unavailable', async () => {
    render(<WorkspaceToolsButton workspacePath="/project" initialTool="unknown-tool" />);
    fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
    await screen.findByRole('dialog');
    expect(screen.getByRole('tablist', { name: 'Workspace tools' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Git & worktrees' })).toHaveFocus();
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();
  });
});


it('keeps workspace tools open when restoring a saved conversation fails', async () => {
  render(<WorkspaceToolsButton workspacePath="/project" onSelectSession={() => Promise.reject(new Error('Restore failed'))} />);
  fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
  await screen.findByRole('dialog');
  fireEvent.click(screen.getByRole('tab', { name: 'History' }));
  fireEvent.click(screen.getByText('Open saved conversation'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Restore failed');
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

it('offers five project tools and opens Share and session replay with the current session',async () => {
 render(<WorkspaceToolsButton workspacePath="/project" currentSessionId="current-session" />);
 fireEvent.click(screen.getByRole('button',{name:'Workspace tools'}));
 await screen.findByRole('dialog');
 expect(screen.getAllByRole('tab').map(tab=>tab.getAttribute('aria-label'))).toEqual(['Git & worktrees','History','Tasks & schedules','Memory','Share']);
 fireEvent.click(screen.getByRole('tab',{name:'Share'}));expect(screen.getByText('Share session: current-session')).toBeInTheDocument();
 fireEvent.click(screen.getByRole('tab',{name:'History'}));
 expect(screen.queryByText('Replay session: current-session')).not.toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:'Replays'}));expect(screen.getByText('Replay session: current-session')).toBeInTheDocument();
});

it.each([
 ['learning','Memory','Suggestions','No assistant response'],
 ['knowledge','Memory','Knowledge','Project knowledge editor'],
 ['skills','Memory','Installed skills','Installed skills list'],
 ['rewind','Git & worktrees','Restore','Rewind workspace'],
 ['replays','History','Replays','Replay session: s1'],
 ['collaboration','Share',null,'Share session: s1'],
])('opens the retired %s tool id inside %s',async(initialTool,tab,section,text)=>{
 render(<WorkspaceToolsButton workspacePath="/project" currentSessionId="s1" initialTool={initialTool} onInsertPrompt={()=>{}} />);
 fireEvent.click(screen.getByRole('button',{name:'Workspace tools'}));
 await screen.findByRole('dialog');
 const panel=screen.getAllByRole('tabpanel').find(node=>!node.hidden);
 expect([
  screen.getByRole('tab',{name:tab}).getAttribute('aria-selected'),
  section?within(panel).getByRole('button',{name:section}).getAttribute('aria-pressed'):null,
  Boolean(within(panel).queryByText(text)||within(panel).queryByRole('button',{name:text})),
 ]).toEqual(['true',section?'true':null,true]);
});

it('shows grouped tool navigation and restores focus when returning to the index', async () => {
  const originalWidth = window.innerWidth;
  const originalVisualWidth = window.visualViewport.width;
  window.visualViewport.width = 390;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  render(<WorkspaceToolsButton workspacePath="/project" />);
  fireEvent.click(screen.getByRole('button', { name: 'Workspace tools' }));
  await screen.findByRole('dialog');
  expect(screen.getByRole('tablist', { name: 'Workspace tools' })).toHaveAttribute('aria-orientation', 'vertical');
  expect(screen.getByRole('heading', { name: 'Code & history' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'History' }));
  fireEvent.click(screen.getByRole('button', { name: 'All tools' }));
  expect(screen.getByRole('tab', { name: 'History' })).toHaveFocus();
  window.visualViewport.width = originalVisualWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
});

describe('Project tools beside the conversation', () => {
  it('opens in the app side panel on desktop with segmented Changes/Files/Project navigation instead of a full-screen window', async () => {
    const { registerWorkspaceToolsHost, useWorkspaceToolsRequest } = await import('../utils/workspaceToolsPanel');
    const { WorkspaceToolsPanel } = await import('./WorkspaceToolsPanels');
    function Shell() {
      const request = useWorkspaceToolsRequest();
      return <>
        <WorkspaceToolsButton iconOnly label="Project tools" workspacePath="/repo/app" initialTool="history" />
        {request && <aside aria-label="Side panel"><WorkspaceToolsPanel request={request} /></aside>}
      </>;
    }
    const unregister = registerWorkspaceToolsHost();
    try {
      render(<Shell />);
      fireEvent.click(screen.getByRole('button', { name: 'Project tools' }));
      const panel = screen.getByRole('complementary', { name: 'Side panel' });
      const sectionList = within(panel).getByRole('tablist', { name: 'Inspector sections' });
      const sections = within(sectionList).getAllByRole('tab').map(tab => [tab.textContent, tab.getAttribute('aria-selected')]);
      const projectList = within(panel).getByRole('tablist', { name: 'Project tools' });
      const projectTabs = within(projectList).getAllByRole('tab').map(tab => [tab.textContent, tab.getAttribute('aria-selected')]);
      const modal = screen.queryByRole('dialog');
      expect(within(panel).queryByRole('button', { name: 'Open Browser' })).toBeNull();
      fireEvent.click(within(panel).getByRole('button', { name: 'Close tools' }));
      expect([
        modal,
        sections,
        projectTabs.find(([, selected]) => selected === 'true')?.[0],
        projectTabs.map(([label]) => label),
        screen.queryByRole('complementary', { name: 'Side panel' }),
      ]).toEqual([
        null,
        [['Changes', 'false'], ['Files', 'false'], ['Project', 'true']],
        'History',
        ['Memory', 'Tasks & schedules', 'History', 'Share'],
        null,
      ]);
    } finally { unregister(); }
  });

  it('mounts embedded FileManager for Files, supports initialTool routing, optional Browser action, and keyboard section switching', async () => {
    const { WorkspaceToolsPanel } = await import('./WorkspaceToolsPanels');
    const onNavigateTerminal = vi.fn();
    const onOpenBrowser = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <WorkspaceToolsPanel
        onClose={onClose}
        request={{
          key: 1,
          workspacePath: '/repo/app',
          currentSessionId: 'session-42',
          initialTool: 'files',
          onNavigateTerminal,
          onOpenBrowser,
        }}
      />
    );

    const sections = screen.getByRole('tablist', { name: 'Inspector sections' });
    const filesTab = within(sections).getByRole('tab', { name: 'Files' });
    expect(filesTab).toHaveAttribute('aria-selected', 'true');
    const fm = await screen.findByTestId('embedded-file-manager');
    expect(fm).toHaveAttribute('data-embedded', 'true');
    expect(fm).toHaveAttribute('data-open', 'true');
    expect(fm).toHaveAttribute('data-path', '/repo/app');
    expect(fm).toHaveAttribute('data-session', 'session-42');
    fireEvent.click(screen.getByRole('button', { name: 'Navigate terminal to folder' }));
    expect(onNavigateTerminal).toHaveBeenCalledWith('/repo/app/src');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Open Browser' }));
    expect(onOpenBrowser).toHaveBeenCalledOnce();

    fireEvent.keyDown(filesTab, { key: 'ArrowLeft' });
    const changesTab = within(sections).getByRole('tab', { name: 'Changes' });
    expect(changesTab).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('button', { name: 'Open managed task' })).toBeInTheDocument();

    view.rerender(
      <WorkspaceToolsPanel
        onClose={onClose}
        request={{
          key: 2,
          workspacePath: '/repo/app',
          currentSessionId: 'session-42',
          initialTool: 'rewind',
          onNavigateTerminal,
          onOpenBrowser,
        }}
      />
    );
    expect(within(sections).getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Restore' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Rewind workspace')).toBeVisible();

    view.rerender(
      <WorkspaceToolsPanel
        onClose={onClose}
        request={{ key: 3, workspacePath: '/repo/app', currentSessionId: 'session-42', initialTool: 'transfers', onNavigateTerminal, onOpenBrowser }}
      />
    );
    expect(within(sections).getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');
  });
});
