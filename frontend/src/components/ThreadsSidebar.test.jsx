import { beforeEach, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import ThreadsSidebar from './ThreadsSidebar';
import userEvent from '@testing-library/user-event';
import { clearTokens, setUser } from '../utils/auth';
import { setActiveEnvironment } from '../utils/remoteEnvironments';
import { jumpToThread } from '../utils/threadJump';
import { resetAppCardPreferences } from '../utils/appCardPreferences';
import { homeDeviceName } from '../utils/appCards';

const downloadProjectArchiveMock = vi.fn();
const apiFetch = vi.fn();
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetch(...args) }));

vi.mock('../utils/projectArchiveDownload', () => ({
  downloadProjectArchive: (...args) => downloadProjectArchiveMock(...args)
}));

vi.mock('./WorkspaceGitPanel', () => ({
  WorkspaceGitPanel: ({ workspacePath, onStartTask }) => <button onClick={() => onStartTask(workspacePath + '/worktree')}>Start worktree task</button>,
}));
vi.mock('./WorkspaceTasksPanel', () => ({
  WorkspaceTasksPanel: ({ currentSessionId, latestAssistantText, onInsertPrompt }) => <>
    <p>Task parent: {currentSessionId}</p>
    <p>Task response: {latestAssistantText}</p>
    <button disabled={!onInsertPrompt} onClick={() => onInsertPrompt('Task context')}>Add task context</button>
  </>,
}));
vi.mock('./WorkspaceProposalsPanel', () => ({
  WorkspaceProposalsPanel: ({ latestAssistantText, onRequestSuggestions }) => <button disabled={!onRequestSuggestions} onClick={() => onRequestSuggestions('Review project suggestions')}>{latestAssistantText}</button>,
}));
vi.mock('./SessionHistorySearch', () => ({
  SessionHistorySearch: ({ onSelectSession }) => <button onClick={() => onSelectSession('saved-conversation')}>Restore saved thread</button>,
}));
vi.mock('../utils/workspaceProfile', async importOriginal => ({
  ...await importOriginal(),
  loadWorkspaceProfile: vi.fn(async () => ({ memory: 'Keep project conventions.', skills: [], defaultAgent: '', selection: {} })),
}));

function buildSession(id, title, overrides = {}) {
  return {
    id,
    title,
    shell: 'claude',
    updatedAt: '2026-03-05T18:00:00.000Z',
    cwd: 'C:\\repo',
    thread: {
      topic: title,
      projectPath: 'C:\\repo',
      ...overrides.thread
    },
    ...overrides
  };
}

const historyCalls = () => apiFetch.mock.calls.filter(([url]) => String(url).startsWith('/api/workspace/history'));

const railLabels = rail => [...rail.querySelectorAll('button[aria-label]')].map(node => node.getAttribute('aria-label'));

function openProjects() {
  fireEvent.click(screen.getByRole('button', { name: 'Filter threads by project' }));
  return screen.getByRole('dialog', { name: 'Projects' });
}

function buildProps(overrides = {}) {
  return {
    isCollapsed: false,
    workspacePath: 'C:/repo',
    onToggle: vi.fn(),
    sessionsGroupedByProject: [
      {
        projectName: 'terminal v4',
        projectPath: 'C:\\repo',
        sessions: [buildSession('session-1', 'Implement feature'), buildSession('session-2', 'Fix layout')]
      }
    ],
    pinnedSessions: [buildSession('session-3', 'Pinned work', { thread: { pinned: true, topic: 'Pinned work', projectPath: 'C:\\repo' } })],
    archivedSessions: [buildSession('session-4', 'Archived work', { thread: { archived: true, topic: 'Archived work', projectPath: 'C:\\repo' } })],
    activeSessionId: 'session-1',
    sessionActivity: {},
    onSelectSession: vi.fn(),
    onPinSession: vi.fn(),
    onUnpinSession: vi.fn(),
    onArchiveSession: vi.fn(),
    onUnarchiveSession: vi.fn(),
    onTopicChange: vi.fn(),
    onCloseSession: vi.fn(),
    onCreateSession: vi.fn(),
    onCloseProject: vi.fn(),
    projects: [{ path: 'C:\\repo', name: 'terminal v4' }],
    onAddProject: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenIdeas: vi.fn(),
    showPreview: false,
    onTogglePreview: vi.fn(),
    showFileManager: false,
    onToggleFileManager: vi.fn(),
    logout: vi.fn(),
    ...overrides
  };
}

describe('ThreadsSidebar', () => {
  it('expands a collapsed project when one of its threads becomes active', () => {
    const props = buildProps({ activeSessionId: null, projectFolders: true });
    const view = render(<ThreadsSidebar {...props} />);
    const toggle = screen.getByRole('button', { name: 'terminal v4', exact: true });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    view.rerender(<ThreadsSidebar {...props} activeSessionId="session-2" />);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Select Fix layout' })).toBeVisible();
  });

  it('moves focus to the project toggle when a focused thread card is collapsed', () => {
    render(<ThreadsSidebar {...buildProps({ activeSessionId: null, projectFolders: true })} />);
    const toggle = screen.getByRole('button', { name: 'terminal v4', exact: true });
    screen.getByRole('button', { name: 'Select Fix layout' }).focus();
    fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: 'Select Fix layout' })).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();
  });

  it('keeps background work in a collapsed Working shelf until expanded or searched', () => {
    const ready = { supported: true, snoozed: false, requiresAttention: false };
    const selected = buildSession('ss-selected', 'Selected work', { status: 'running', isBusy: true, threadLifecycle: ready });
    const pinned = buildSession('ss-pinned', 'Pinned work', { status: 'running', isBusy: true, threadLifecycle: ready, thread: { pinned: true } });
    const working = buildSession('ss-working', 'Background work', { status: 'running', isBusy: true, threadLifecycle: ready });
    const attention = buildSession('ss-attention', 'Needs a response', { status: 'running', isBusy: true, threadLifecycle: { ...ready, requiresAttention: true } });
    const unknown = buildSession('ss-unknown', 'Unknown work', { isBusy: true });
    render(<ThreadsSidebar {...buildProps({ activeSessionId: selected.id, sessionsGroupedByProject: [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [selected, pinned, working, attention, unknown] }], pinnedSessions: [pinned], archivedSessions: [] })} />);
    const workingRegion = screen.getByRole('region', { name: 'Working threads' });
    const workingToggle = screen.getByRole('button', { name: 'Working (1)' });
    expect(workingToggle).toHaveAttribute('aria-expanded', 'false');
    expect(workingRegion).toHaveTextContent('Background work');
    for (const title of ['Selected work', 'Pinned work', 'Needs a response', 'Unknown work']) expect(screen.getByRole('button', { name: `Select ${title}` })).toBeVisible();
    fireEvent.click(workingToggle);
    expect(workingToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Select Background work' })).toBeVisible();
    fireEvent.click(workingToggle);
    expect(screen.queryByRole('button', { name: 'Select Background work' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'Background' } });
    expect(screen.getByRole('button', { name: 'Select Background work' })).toBeVisible();
  });
  it('updates the Working shelf count when a selected thread becomes background work', () => {
    const lifecycle = { supported: true, snoozed: false, requiresAttention: false };
    const current = buildSession('ss-current', 'Current work', { status: 'running', isBusy: true, threadLifecycle: lifecycle });
    const other = buildSession('ss-other', 'Other work', { status: 'running', isBusy: true, threadLifecycle: lifecycle });
    const props = buildProps({ activeSessionId: current.id, sessionsGroupedByProject: [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [current, other] }], pinnedSessions: [], archivedSessions: [] });
    const view = render(<ThreadsSidebar {...props} />);
    expect(screen.getByRole('button', { name: 'Working (1)' })).toHaveAttribute('aria-expanded', 'false');
    view.rerender(<ThreadsSidebar {...props} activeSessionId="ss-elsewhere" />);
    expect(screen.getByRole('button', { name: 'Working (2)' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Working (2)' }));
    expect(screen.getByRole('button', { name: 'Select Current work' })).toBeVisible();
  });
  it('moves wrapped-up threads into Done and keeps everything else in Active', () => {
    const lifecycle = { supported: true, settlementSupported: true, settled: true, requiresAttention: false, snoozed: false };
    const done = buildSession('ss-done', 'Finished work', { runtime: 'claude', status: 'completed', threadLifecycle: lifecycle });
    const pending = buildSession('ss-pending', 'Needs a response', { runtime: 'claude', status: 'completed', threadLifecycle: { ...lifecycle, requiresAttention: true } });
    const props = buildProps({ activeSessionId: null, sessionsGroupedByProject: [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [done, pending] }], pinnedSessions: [], archivedSessions: [] });
    const view = render(<ThreadsSidebar {...props} />);
    expect(screen.queryByRole('button', { name: 'Select Finished work' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Settled threads' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select Needs a response' })).toBeVisible();
    expect(screen.getByRole('tab', { name: /^Done,/ }).getAttribute('aria-label')).toBe('Done, 1 thread');
    const awakened = { ...done, threadLifecycle: { ...lifecycle, settled: false } };
    view.rerender(<ThreadsSidebar {...props} sessionsGroupedByProject={[{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [awakened, pending] }]} />);
    expect(screen.getByRole('tab', { name: /^Done,/ }).getAttribute('aria-label')).toBe('Done, 0 threads');
    expect(screen.getByRole('button', { name: 'Select Finished work' })).toBeVisible();
  });
  it('removes an app card whose only thread is wrapped up, moving that thread to Done first', async () => {
    const lifecycle = { supported: true, settlementSupported: true, settled: true, requiresAttention: false, snoozed: false };
    const done = buildSession('ss-done', 'Finished work', { runtime: 'claude', status: 'completed', threadLifecycle: lifecycle });
    const props = buildProps({
      activeSessionId: null, sessionsGroupedByProject: [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [done] }],
      pinnedSessions: [], archivedSessions: [], onArchiveSession: vi.fn().mockResolvedValue(true),
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ThreadsSidebar {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /^Customize / }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Remove .* from sidebar$/ })); });
    expect([confirm.mock.calls.length, props.onArchiveSession.mock.calls, props.onCloseProject.mock.calls]).toEqual([1, [['ss-done']], [['C:\\repo', []]]]);
    confirm.mockRestore();
  });

  it('keeps keyboard focus in the list when the open thread is wrapped up and leaves Active', () => {
    const lifecycle = { supported: true, settlementSupported: true, settled: false, canSettle: true, requiresAttention: false, snoozed: false };
    const session = buildSession('ss-focus', 'Focused work', { runtime: 'v4', status: 'completed', threadLifecycle: lifecycle });
    const group = current => [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [current] }];
    const props = buildProps({ activeSessionId: session.id, sessionsGroupedByProject: group(session), pinnedSessions: [], archivedSessions: [] });
    const view = render(<ThreadsSidebar {...props} />);
    screen.getByRole('button', { name: 'Select Focused work' }).focus();
    view.rerender(<ThreadsSidebar {...props} sessionsGroupedByProject={group({ ...session, threadLifecycle: { ...lifecycle, settled: true } })} />);
    expect([screen.queryByRole('button', { name: 'Select Focused work' }), document.activeElement]).toEqual([null, screen.getByRole('button', { name: 'Project', exact: true })]);
  });
  it('returns cached settled threads to the main list when inventory is unavailable', () => {
    const lifecycle = { supported: true, settlementSupported: true, settled: true, requiresAttention: false, snoozed: false };
    const session = buildSession('ss-stale', 'Stale work', { runtime: 'v4', status: 'idle', threadLifecycle: lifecycle });
    render(<ThreadsSidebar {...buildProps({ sessionLoadError: true, sessionsGroupedByProject: [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [session] }], pinnedSessions: [], archivedSessions: [] })} />);
    expect(screen.queryByRole('region', { name: 'Settled threads' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select Stale work' })).toBeVisible();
  });
  it('moves Back later threads into Later and returns attention threads to Active', () => {
    const snoozed = buildSession('ss-a', 'Snoozed work', { threadLifecycle: { supported: true, snoozed: true, requiresAttention: false, snoozedUntilMs: Date.now() + 7200000 } });
    const props = buildProps({ activeSessionId: null, sessionsGroupedByProject: [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [snoozed] }], pinnedSessions: [], archivedSessions: [] });
    const view = render(<ThreadsSidebar {...props} />);
    expect(screen.queryByRole('button', { name: 'Select Snoozed work' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Snoozed threads' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Later,/ }).getAttribute('aria-label')).toBe('Later, 1 thread');
    view.rerender(<ThreadsSidebar {...props} sessionsGroupedByProject={[{ ...props.sessionsGroupedByProject[0], sessions: [{ ...snoozed, threadLifecycle: { supported: true, snoozed: false, requiresAttention: true } }] }]} />);
    expect(screen.getByRole('button', { name: 'Select Snoozed work' })).toBeVisible();
    expect(screen.getByRole('tab', { name: /^Later,/ }).getAttribute('aria-label')).toBe('Later, 0 threads');
  });
  it('names the app on rows shown outside a card, and leaves that to the card heading inside one', async () => {
    const snoozed = buildSession('ss-a', 'Snoozed work', { threadLifecycle: { supported: true, snoozed: true, requiresAttention: false, snoozedUntilMs: Date.now() + 7200000 } });
    const props = buildProps({ activeSessionId: null, sessionsGroupedByProject: [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [snoozed, buildSession('plain', 'Plain work')] }], pinnedSessions: [], archivedSessions: [] });
    render(<ThreadsSidebar {...props} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Search threads' }), 'work');
    const shelfRow = screen.getByRole('region', { name: 'In Later and Done' }).querySelector('.threads-card-foot');
    const cardRow = document.querySelector('.app-card .threads-card-foot');
    expect([shelfRow.querySelector('.threads-card-project').textContent, shelfRow.querySelector('.app-machine'), cardRow.querySelector('.threads-card-project'), cardRow.querySelector('.app-machine').textContent]).toEqual(['Project', null, null, homeDeviceName()]);
  });
  it('does not wake a snoozed running thread merely because it has unread output', () => {
    const session = buildSession('ss-a', 'Snoozed work', { threadLifecycle: { supported: true, snoozed: true, requiresAttention: false, snoozedUntilMs: Date.now() + 7200000 } });
    render(<ThreadsSidebar {...buildProps({ activeSessionId: null, sessionsGroupedByProject: [{ projectName: 'Project', projectPath: 'C:\\repo', sessions: [session] }], pinnedSessions: [], archivedSessions: [], sessionActivity: { 'ss-a': { isBusy: true, needsAttention: true } } })} />);
    expect(screen.queryByRole('button', { name: 'Select Snoozed work' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Later,/ }).getAttribute('aria-label')).toBe('Later, 1 thread');
  });
  it('does not present a failed session inventory as an empty thread list', () => {
    const props = buildProps({ sessionsGroupedByProject: [], pinnedSessions: [], archivedSessions: [], sessionLoadError: true });
    const { rerender } = render(<ThreadsSidebar {...props} />);
    expect(screen.getByText('Thread list may be incomplete')).toBeVisible();
    expect(screen.queryByText('No threads yet')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('0 threads')).not.toBeInTheDocument();
    rerender(<ThreadsSidebar {...buildProps({ sessionLoadError: true })} />);
    expect(screen.getByText('Thread list may be incomplete')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Select Implement feature' })).toBeVisible();
  });
  it('keeps configured custom agents available in project knowledge defaults', async () => {
    render(<ThreadsSidebar {...buildProps({ aiOptions: [{ id: 'custom-provider', label: 'Configured custom agent' }] })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Project tools' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Memory' }));
    const defaults = await screen.findByRole('combobox', { name: 'Default agent for new tasks' });
    expect(defaults).toContainElement(screen.getByRole('option', { name: 'Configured custom agent' }));
  });
  beforeEach(() => {
    localStorage.clear();
    resetAppCardPreferences();
    downloadProjectArchiveMock.mockReset();
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ ok: true, json: async () => [] });
  });

  it('pins a custom group spanning two projects and removes membership without closing the thread', async () => {
    const props = buildProps();
    props.sessionsGroupedByProject.push({
      projectName: 'Docs', projectPath: '/docs',
      sessions: [buildSession('ss-other', 'Write guide', { cwd: '/docs', thread: { topic: 'Write guide', projectPath: '/docs' } })],
    });
    const edit = async title => {
      fireEvent.click(screen.getByRole('button', { name: 'Thread actions for ' + title }));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Pinned groups…' }));
    };
    const view = render(<ThreadsSidebar {...props} />);
    await edit('Fix layout');
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'Release' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and pin' }));
    await edit('Write guide');
    fireEvent.click(screen.getByRole('button', { name: 'Add to Release' }));
    view.unmount();
    render(<ThreadsSidebar {...props} />);
    expect(screen.getByRole('button', { name: 'Release / Fix layout' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Release / Write guide' }));
    expect(props.onSelectSession).toHaveBeenCalledWith('ss-other');
    await edit('Write guide');
    fireEvent.click(screen.getByRole('button', { name: 'Remove from Release' }));
    expect(screen.queryByRole('button', { name: 'Release / Write guide' })).toBeNull();
    expect(props.onCloseSession).not.toHaveBeenCalled();
    act(() => setActiveEnvironment({ id: 'another-host' }));
    expect(screen.queryByRole('button', { name: 'Release / Fix layout' })).toBeNull();
    act(() => setActiveEnvironment(null));
  });

  it('opens a structured thread in an isolated popup using its launch link', async () => {
    const popup = vi.spyOn(window, 'open').mockImplementation(() => null);
    const props = buildProps();
    props.sessionsGroupedByProject[0].sessions[0].id = 'ss-example';
    render(<ThreadsSidebar {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thread actions for Implement feature' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Open in new window' }));
    expect(popup).toHaveBeenCalledWith(expect.stringContaining('?thread=ss-example'), '_blank', expect.stringContaining('noopener'));
    expect(props.onSelectSession).not.toHaveBeenCalled();
    popup.mockRestore();
  });

  it('offers to undo archiving a thread', async () => {
    const props = buildProps({ onArchiveSession: vi.fn().mockResolvedValue(true), onUnarchiveSession: vi.fn().mockResolvedValue(true) });
    render(<ThreadsSidebar {...props} />);
    const first = document.querySelector('.threads-recent .threads-card .threads-session-topic').textContent;
    fireEvent.click(screen.getByRole('button', { name: `Thread actions for ${first}` }));
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' })); });
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect([props.onArchiveSession.mock.calls.length, props.onUnarchiveSession.mock.calls.length, screen.queryByRole('button', { name: 'Undo' })]).toEqual([1, 1, null]);
  });

  it('keeps one toolbar row and lists threads flat, newest first, when app cards are switched off', () => {
    const view = render(<ThreadsSidebar {...buildProps({ onCreateTerminal: vi.fn(), projectFolders: false })} />);
    const toolbar = document.querySelector('.pro-sidebar-toolbar');
    const flat = {
      rows: toolbar.querySelectorAll('.pro-sidebar-toolbar-row').length,
      toolbar: [screen.getByRole('textbox', { name: 'Search threads' }), screen.getByRole('button', { name: 'Filter threads by project' })].map(node => toolbar.contains(node)),
      newThreadInRail: document.querySelector('.pro-sidebar-rail').contains(screen.getByRole('button', { name: 'New thread', exact: true })),
      folders: document.querySelectorAll('.threads-project-group').length,
      titles: [...document.querySelectorAll('.threads-recent .threads-session-topic')].map(node => node.textContent),
    };
    view.unmount();
    expect(flat).toEqual({ rows: 1, toolbar: [true, true], newThreadInRail: true, folders: 0, titles: ['Implement feature', 'Fix layout'] });
  });

  it('renders one collapsible card per app with pinned threads on top', () => {
    const onCreateSession = vi.fn();
    render(<ThreadsSidebar {...buildProps({ onCreateSession })} />);
    const cards = [...document.querySelectorAll('.threads-card-list .threads-recent .app-card')];
    expect(cards.map(card => [card.getAttribute('aria-label'), [...card.querySelectorAll('.threads-session-topic')].map(node => node.textContent)])).toEqual([['terminal v4', ['Pinned work', 'Implement feature', 'Fix layout']]]);
    expect(document.querySelector('.threads-pinned')).toBeNull();
    const groupToggle = screen.getByRole('button', { name: 'terminal v4', exact: true });
    expect(groupToggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(groupToggle);
    expect(groupToggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelectorAll('.threads-card-list .threads-recent .threads-card')).toHaveLength(0);
    expect(screen.getByRole('img', { name: '3 threads' })).toBeInTheDocument();
    fireEvent.click(groupToggle);
    expect(document.querySelectorAll('.threads-card-list .threads-recent .threads-card')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Start thread in terminal v4' }));
    expect(onCreateSession).toHaveBeenCalledWith('C:\\repo');
  });

  it('keeps every app, project tools and account action in the rail, with knowledge inside project tools', () => {
    render(<ThreadsSidebar {...buildProps({ onToggleBrowser: vi.fn(), onCreateTerminal: vi.fn() })} />);
    const rail = document.querySelector('.pro-sidebar-rail');
    expect(railLabels(rail)).toEqual(['Terminal v4 home', 'Hide threads', 'New thread', 'New terminal', 'Browser', 'Files', 'Preview', 'Ideas', 'Project tools', 'Settings', 'Logout']);
    expect(screen.queryByLabelText('Workspace knowledge')).not.toBeInTheDocument();
  });

  it('passes current conversation context and insertion actions from sidebar project tools', async () => {
    const props = buildProps({ currentSessionId: 'selected-conversation', latestAssistantText: 'Current assistant response', onInsertPrompt: vi.fn(), onSelectHistorySession: vi.fn() });
    render(<ThreadsSidebar {...props} />);
    const tools = screen.getByRole('button', { name: 'Project tools' });
    fireEvent.click(tools);
    fireEvent.click(await screen.findByRole('button', { name: 'Start worktree task' }));
    expect(props.onCreateSession.mock.calls).toEqual([['C:/repo/worktree']]);
    fireEvent.click(tools);
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks & schedules' }));
    expect(await screen.findByText('Task parent: selected-conversation')).toBeInTheDocument();
    expect(screen.getByText('Task response: Current assistant response')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add task context' }));
    fireEvent.click(tools);
    fireEvent.click(screen.getByRole('tab', { name: 'Memory' }));
    fireEvent.click(screen.getByRole('button', { name: 'Suggestions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Current assistant response' }));
    expect(props.onInsertPrompt.mock.calls).toEqual([['Task context'], ['Review project suggestions']]);
    fireEvent.click(tools);
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore saved thread' }));
    expect(props.onSelectHistorySession.mock.calls).toEqual([['saved-conversation']]);
    expect(props.onSelectSession).not.toHaveBeenCalled();
    expect(tools).toHaveFocus();
  });

  it('uses the active session as the default task parent and leaves insertion disabled without a callback', async () => {
    render(<ThreadsSidebar {...buildProps()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Project tools' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Tasks & schedules' }));
    expect(await screen.findByText('Task parent: session-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add task context' })).toBeDisabled();
  });

  it('opens project knowledge from project tools and inserts its selected context into the current draft', async () => {
    const onInsertPrompt = vi.fn();
    render(<ThreadsSidebar {...buildProps({ onInsertPrompt })} />);
    const knowledge = screen.getByRole('button', { name: 'Project tools' });
    fireEvent.click(knowledge);
    fireEvent.click(await screen.findByRole('tab', { name: 'Memory' }));
    expect(await screen.findByLabelText('Project knowledge')).toHaveValue('Keep project conventions.');
    fireEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
    expect(onInsertPrompt.mock.calls).toEqual([['Workspace knowledge:\nKeep project conventions.']]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(knowledge).toHaveFocus();
  });

  it('opens the workspace composer from home and new thread without launching a shell', () => {
    const onOpenWorkspaceStart = vi.fn();
    const onCreateSession = vi.fn();
    render(<ThreadsSidebar {...buildProps({ onOpenWorkspaceStart, onCreateSession })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Terminal v4 home' }));
    fireEvent.click(screen.getByRole('button', { name: 'New thread' }));
    expect(onOpenWorkspaceStart).toHaveBeenCalledTimes(2);
    expect(onCreateSession).not.toHaveBeenCalled();
  });

  it('opens each workspace app from its rail button', () => {
    const onOpenIdeas = vi.fn();
    const onToggleFileManager = vi.fn();
    const onTogglePreview = vi.fn();
    render(<ThreadsSidebar {...buildProps({ onOpenIdeas, onToggleFileManager, onTogglePreview })} />);
    for (const name of ['Ideas', 'Files', 'Preview']) fireEvent.click(screen.getByRole('button', { name }));
    expect([onOpenIdeas, onToggleFileManager, onTogglePreview].map(fn => fn.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it('explains why Ideas needs a project thread', () => {
    render(<ThreadsSidebar {...buildProps({ onOpenIdeas: undefined })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ideas' }));
    expect(screen.getByText('Open a project thread to use Ideas.')).toBeVisible();
  });

  it('offers Add project inside the project filter', () => {
    const onAddProject = vi.fn();
    render(<ThreadsSidebar {...buildProps({ onAddProject })} />);
    expect(screen.queryByRole('button', { name: 'Add Project' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter threads by project' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Project' }));
    expect([onAddProject.mock.calls.length, screen.queryByRole('dialog', { name: 'Projects' })]).toEqual([1, null]);
  });

  it('keeps project actions out of the empty sidebar until a workspace is selected', () => {
    render(<ThreadsSidebar {...buildProps({ workspacePath: null })} />);
    expect(screen.queryByRole('button', { name: 'Project tools' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Workspace knowledge' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter threads by project' }));
    expect(screen.getByRole('button', { name: 'Add Project' })).toBeEnabled();
  });

  it('keeps New terminal available before a workspace has been selected', () => {
    const onCreateTerminal = vi.fn();
    render(<ThreadsSidebar {...buildProps({ workspacePath: '', projects: [], sessionsGroupedByProject: [], pinnedSessions: [], archivedSessions: [], onCreateTerminal })} />);
    const terminal = screen.getByRole('button', { name: 'New terminal', exact: true });
    expect(terminal.closest('.pro-sidebar-rail')).not.toBeNull();
    fireEvent.click(terminal);
    expect(onCreateTerminal).toHaveBeenCalledTimes(1);
  });

  it('renders settings and sign out in the rail, leaving light and dark to Settings', () => {
    render(<ThreadsSidebar {...buildProps()} />);
    const rail = document.querySelector('.pro-sidebar-rail');
    expect([...['Settings', 'Logout'].map(name => rail.contains(screen.getByRole('button', { name }))), screen.queryByRole('button', { name: 'Toggle Theme' })]).toEqual([true, true, null]);
  });

  it('titles the open panel Threads, with no header or footer controls of its own', () => {
    render(<ThreadsSidebar {...buildProps()} />);
    const panel = document.querySelector('.threads-fold');
    expect({
      heading: screen.getByRole('heading', { name: 'Threads' }).closest('.threads-fold') === panel,
      footer: panel.querySelector('footer'),
      buttonsOutsideRail: ['Minimize sidebar', 'Settings', 'New thread', 'More options'].filter(name => screen.queryAllByLabelText(name).some(node => !node.closest('.pro-sidebar-rail'))),
    }).toEqual({ heading: true, footer: null, buttonsOutsideRail: [] });
  });

  it('hides the threads panel from the rail toggle, which shows it is open', () => {
    const onToggle = vi.fn();
    render(<ThreadsSidebar {...buildProps({ onToggle })} />);
    const toggle = screen.getByRole('button', { name: 'Hide threads' });
    expect([toggle.getAttribute('aria-expanded'), toggle.classList.contains('active')]).toEqual(['true', true]);
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('hides the thread list when collapsed but keeps the rail toggle available', () => {
    render(<ThreadsSidebar {...buildProps({ isCollapsed: true })} />);
    expect(document.querySelector('.threads-card-list')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show threads' })).toBeInTheDocument();
  });

  it('keeps archived threads out of Active and in Done, reachable from the keyboard', async () => {
    const user = userEvent.setup();
    const props = buildProps({ activeSessionId: null });
    render(<ThreadsSidebar {...props} />);
    expect(screen.queryByRole('button', { name: 'Select Archived work' })).not.toBeInTheDocument();
    screen.getByRole('tab', { name: /^Active,/ }).focus();
    await user.keyboard('{End}');
    expect(screen.getByRole('tab', { name: /^Done,/ })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('button', { name: 'Open Archived work' }));
    expect([props.onSelectSession.mock.calls, screen.getByRole('button', { name: 'Restore Archived work' }).tagName]).toEqual([[['session-4']], 'BUTTON']);
  });

  it('keeps named collapsed controls reachable by Tab and activates them with Enter', async () => {
    const user = userEvent.setup();
    const props = buildProps({ isCollapsed: true, onOpenWorkspaceStart: vi.fn(), onToggleBrowser: vi.fn() });
    const { closeWorkspaceToolsPanel, registerWorkspaceToolsHost, useWorkspaceToolsRequest } = await import('../utils/workspaceToolsPanel');
    const tools = renderHook(() => useWorkspaceToolsRequest());
    const unregisterTools = registerWorkspaceToolsHost();
    render(<ThreadsSidebar {...props} />);
    const controls = [
      ['Terminal v4 home', props.onOpenWorkspaceStart],
      ['Show threads', props.onToggle],
      ['New thread', props.onOpenWorkspaceStart],
      ['Browser', props.onToggleBrowser],
      ['Files', props.onToggleFileManager],
      ['Preview', props.onTogglePreview],
      ['Ideas', props.onOpenIdeas],
      ['Project tools', null],
      ['Settings', props.onOpenSettings],
      ['Logout', props.logout],
    ];

    expect(screen.getByRole('button', { name: 'Show threads' })).toHaveAttribute('aria-expanded', 'false');
    for (const [name, callback] of controls) {
      const callsBefore = callback?.mock.calls.length;
      await user.tab();
      expect(screen.getByRole('button', { name })).toHaveFocus();
      await user.keyboard('{Enter}');
      if (callback) expect(callback).toHaveBeenCalledTimes(callsBefore + 1);
      else expect(tools.result.current?.workspacePath).toBe('C:/repo');
    }
    act(() => { closeWorkspaceToolsPanel(); unregisterTools(); });
    expect(props.onCreateSession).not.toHaveBeenCalled();
  });

  it('shows empty state when no projects and no sessions', () => {
    render(<ThreadsSidebar {...buildProps({ projects: [], sessionsGroupedByProject: [], pinnedSessions: [], archivedSessions: [] })} />);
    expect(screen.getByText('No threads yet')).toBeInTheDocument();
  });

  it('offers to start the first thread from an empty sidebar, but not for a search that matched nothing', async () => {
    const onOpenWorkspaceStart = vi.fn();
    render(<ThreadsSidebar {...buildProps({ projects: [], sessionsGroupedByProject: [], pinnedSessions: [], archivedSessions: [], onOpenWorkspaceStart })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start a thread' }));
    fireEvent.change(screen.getByLabelText('Search threads'), { target: { value: 'nothing here' } });
    expect({ opened: onOpenWorkspaceStart.mock.calls.length, button: screen.queryByRole('button', { name: 'Start a thread' }) }).toEqual({ opened: 1, button: null });
  });

  it('shows a folder\'s changes and pull request once, on its most recently active thread', async () => {
    const pullRequest = { number: 42, url: 'https://github.com/acme/app/pull/42', title: 'Ship it', state: 'OPEN', isDraft: false, checks: { passed: 1, failed: 0, pending: 0 } };
    apiFetch.mockImplementation(async url => (url === '/api/workspace/git/branches'
      ? { ok: true, json: async () => ({ branches: { 'C:\\repo': 'feat/rows' }, details: { 'C:\\repo': { diff: { files: 2, added: 9, removed: 3 }, pullRequest } } }) }
      : { ok: true, json: async () => ({}) }));
    const older = buildSession('session-old', 'Older thread', { updatedAt: '2026-03-01T00:00:00.000Z' });
    const newer = buildSession('session-new', 'Newer thread', { updatedAt: '2026-03-06T00:00:00.000Z' });
    render(<ThreadsSidebar {...buildProps({ sessionsGroupedByProject: [{ projectName: 'terminal v4', projectPath: 'C:\\repo', sessions: [older, newer] }], pinnedSessions: [], archivedSessions: [] })} />);
    const chip = await screen.findByRole('link', { name: 'Pull request #42 is open: Ship it' });
    const rowOf = name => screen.getByRole('button', { name: `Select ${name}` }).closest('.threads-session-item');
    expect({
      owner: rowOf('Newer thread').contains(chip),
      ownerDiff: Boolean(rowOf('Newer thread').querySelector('[aria-label^="2 files with uncommitted changes"]')),
      otherFacts: rowOf('Older thread').querySelectorAll('.thread-pr-chip, .thread-diff-counts').length,
      href: chip.getAttribute('href'),
    }).toEqual({ owner: true, ownerDiff: true, otherFacts: 0, href: pullRequest.url });
    apiFetch.mockReset();
  });

  it('keeps git facts on visible rows rather than a thread tucked into the Working shelf', async () => {
    apiFetch.mockImplementation(async url => (url === '/api/workspace/git/branches'
      ? { ok: true, json: async () => ({ branches: { 'C:\\repo': 'feat' }, details: { 'C:\\repo': { diff: { files: 1, added: 1, removed: 0 }, pullRequest: null } } }) }
      : { ok: true, json: async () => ({}) }));
    const lifecycle = { supported: true, snoozed: false, requiresAttention: false };
    const visible = buildSession('ss-visible', 'Visible thread', { updatedAt: '2026-03-01T00:00:00.000Z' });
    const working = buildSession('ss-working', 'Background thread', { updatedAt: '2026-03-06T00:00:00.000Z', status: 'running', isBusy: true, threadLifecycle: lifecycle });
    render(<ThreadsSidebar {...buildProps({ activeSessionId: null, sessionsGroupedByProject: [{ projectName: 'terminal v4', projectPath: 'C:\\repo', sessions: [visible, working] }], pinnedSessions: [], archivedSessions: [] })} />);
    const diff = await screen.findByRole('img', { name: /1 file with uncommitted changes/ });
    expect(diff.closest('.threads-session-item').dataset.threadId).toBe('ss-visible');
    apiFetch.mockReset();
  });

  it('shows ⌘1–9 hints while ⌘ is held and jumps to threads in the order drawn', async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const props = buildProps();
    render(<ThreadsSidebar {...props} />);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true })); vi.advanceTimersByTime(300); });
    const hints = [...document.querySelectorAll('.thread-jump-hint')].map(hint => [hint.closest('.threads-session-item').dataset.threadId, hint.textContent]);
    act(() => { window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' })); });
    const afterRelease = document.querySelectorAll('.thread-jump-hint').length;
    act(() => { jumpToThread(1); });
    vi.useRealTimers();
    expect({ hints, afterRelease, selected: props.onSelectSession.mock.calls }).toEqual({
      hints: [['session-3', '⌘1'], ['session-1', '⌘2'], ['session-2', '⌘3']],
      afterRelease: 0,
      selected: [['session-1']],
    });
  });

  it('announces loading instead of claiming there are no threads while sessions load', () => {
    const props = buildProps({ projects: [], sessionsGroupedByProject: [], pinnedSessions: [], archivedSessions: [], sessionsLoading: true });
    const { rerender } = render(<ThreadsSidebar {...props} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading threads…');
    expect(screen.queryByText('No threads yet')).not.toBeInTheDocument();
    rerender(<ThreadsSidebar {...props} sessionsLoading={false} />);
    expect(screen.getByText('No threads yet')).toBeInTheDocument();
    expect(screen.queryByText('Loading threads…')).not.toBeInTheDocument();
  });

  it('lists manually added projects without sessions in the project filter', () => {
    render(<ThreadsSidebar {...buildProps({ projects: [{ path: 'C:\\manual-project', name: 'manual-project' }], sessionsGroupedByProject: [], pinnedSessions: [], archivedSessions: [] })} />);
    expect(openProjects()).toHaveTextContent('manual-project');
  });

  it('does not duplicate a manual project when a session group uses forward slashes', () => {
    render(<ThreadsSidebar {...buildProps({
      projects: [{ path: 'C:\\repo\\uplifting', name: 'uplifting' }],
      sessionsGroupedByProject: [{ projectName: 'uplifting', projectPath: 'C:/repo/uplifting', sessions: [buildSession('session-1', 'Implement feature', { thread: { projectPath: 'C:/repo/uplifting' } })] }],
      pinnedSessions: [], archivedSessions: []
    })} />);
    expect(screen.getByText('Implement feature')).toBeInTheDocument();
    expect([...openProjects().querySelectorAll('.threads-project-row .threads-project-row-name')].map(row => row.textContent)).toEqual(['uplifting']);
  });

  it('shows threads as soon as they load for an already listed project', () => {
    const { rerender } = render(<ThreadsSidebar {...buildProps({ sessionsGroupedByProject: [], pinnedSessions: [], archivedSessions: [] })} />);
    expect(screen.queryByText('Implement feature')).not.toBeInTheDocument();
    rerender(<ThreadsSidebar {...buildProps({ pinnedSessions: [], archivedSessions: [] })} />);
    expect(screen.getByText('Implement feature')).toBeInTheDocument();
  });

  it('orders threads by most recent activity across projects', () => {
    render(<ThreadsSidebar {...buildProps({
      pinnedSessions: [], archivedSessions: [],
      sessionsGroupedByProject: [
        { projectName: 'alpha', projectPath: '/alpha', sessions: [buildSession('old', 'Older work', { updatedAt: '2026-03-01T10:00:00.000Z', thread: { projectPath: '/alpha' } })] },
        { projectName: 'beta', projectPath: '/beta', sessions: [buildSession('new', 'Newest work', { updatedAt: '2026-03-05T10:00:00.000Z', thread: { projectPath: '/beta' } })] },
      ],
    })} />);
    expect([...document.querySelectorAll('.threads-recent .threads-session-topic')].map(node => node.textContent)).toEqual(['Newest work', 'Older work']);
  });

  it('filters the thread list to one project and back to all projects', () => {
    render(<ThreadsSidebar {...buildProps({
      pinnedSessions: [], archivedSessions: [],
      projects: [],
      sessionsGroupedByProject: [
        { projectName: 'alpha', projectPath: '/alpha', sessions: [buildSession('a', 'Alpha work', { thread: { projectPath: '/alpha' } })] },
        { projectName: 'beta', projectPath: '/beta', sessions: [buildSession('b', 'Beta work', { thread: { projectPath: '/beta' } })] },
      ],
    })} />);
    openProjects();
    fireEvent.click(screen.getByRole('button', { name: 'Show only beta' }));
    const visible = () => [...document.querySelectorAll('.threads-recent .threads-session-topic')].map(node => node.textContent);
    expect(visible()).toEqual(['Beta work']);
    expect(screen.getByRole('button', { name: 'Filter threads by project' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Filter threads by project' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show all projects' }));
    expect(visible()).toEqual(['Alpha work', 'Beta work']);
  });


  it('searches thread titles, project names and paths', async () => {
    const user = userEvent.setup();
    const props = buildProps({ pinnedSessions: [], archivedSessions: [], projects: [{ path: '/manual', name: 'Manual project' }] });
    render(<ThreadsSidebar {...props} />);
    const search = screen.getByRole('textbox', { name: 'Search threads' });
    await user.type(search, 'layout');
    expect([...document.querySelectorAll('.threads-recent .threads-session-topic')].map(node => node.textContent)).toEqual(['Fix layout']);
    await user.clear(search);
    await user.type(search, 'terminal v4');
    expect(screen.getByRole('button', { name: 'Select Implement feature' })).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, 'C:\\repo');
    expect(screen.getByRole('button', { name: 'Select Fix layout' })).toBeInTheDocument();
  });


  it('searches saved conversation content and opens the matching session', async () => {
    const onSelectHistorySession = vi.fn();
    apiFetch.mockResolvedValue({ ok: true, json: async () => [{ sessionId: 'saved-1', title: 'Earlier work', snippet: 'Found the compiler fix.', workspacePath: '/repo', kind: 'structured' }] });
    render(<ThreadsSidebar {...buildProps({ onSelectHistorySession })} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'compiler' } });
    const result = await screen.findByRole('button', { name: /Earlier work.*Found the compiler fix/ });
    expect(apiFetch).toHaveBeenCalledWith('/api/workspace/history?q=compiler&limit=20', { signal: expect.any(AbortSignal) });
    fireEvent.click(result);
    expect(onSelectHistorySession).toHaveBeenCalledWith('saved-1');
  });

  it('passes the complete search result through the dedicated navigation callback', async () => {
    const row = { sessionId: 'saved-1', title: 'Earlier work', snippet: 'Found it', matchType: 'message', anchor: { type: 'message', messageId: 'msg-1', role: 'assistant' } };
    const onSelectHistoryResult = vi.fn();
    const onSelectHistorySession = vi.fn();
    apiFetch.mockResolvedValue({ ok: true, json: async () => [row] });
    render(<ThreadsSidebar {...buildProps({ onSelectHistoryResult, onSelectHistorySession })} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'Found' } });
    fireEvent.click(await screen.findByRole('button', { name: /Earlier work.*Found it/ }));
    expect(onSelectHistoryResult).toHaveBeenCalledWith(row);
    expect(onSelectHistorySession).not.toHaveBeenCalled();
  });

  it('discards stale content results when the search changes', async () => {
    let resolveOld;
    let searches = 0;
    apiFetch.mockImplementation(url => {
      if (!String(url).startsWith('/api/workspace/history')) return Promise.resolve({ ok: false, json: async () => ({}) });
      searches += 1;
      return searches === 1
        ? new Promise(resolve => { resolveOld = resolve; })
        : Promise.resolve({ ok: true, json: async () => [{ sessionId: 'new', title: 'New result', snippet: 'new text', workspacePath: '/repo' }] });
    });
    render(<ThreadsSidebar {...buildProps()} />);
    const input = screen.getByRole('textbox', { name: 'Search threads' });
    fireEvent.change(input, { target: { value: 'old' } });
    await waitFor(() => expect(historyCalls()).toHaveLength(1));
    fireEvent.change(input, { target: { value: 'new' } });
    expect(await screen.findByText('new text')).toBeInTheDocument();
    await act(async () => resolveOld({ ok: true, json: async () => [{ sessionId: 'old', title: 'Old result', snippet: 'old text' }] }));
    expect(screen.queryByText('old text')).not.toBeInTheDocument();
  });

  it('clears saved search results on account switch and rejects late responses', async () => {
    act(() => setUser({ id: 'search-account-a' }));
    let resolveOld, oldSignal;
    apiFetch.mockImplementation((url, options) => {
      if (url.startsWith('/api/workspace/history') && !resolveOld) {
        oldSignal = options.signal;
        return new Promise(resolve => { resolveOld = resolve; });
      }
      return Promise.resolve({ ok: true, json: async () => [] });
    });
    const view = render(<ThreadsSidebar {...buildProps()} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'private note' } });
    await waitFor(() => expect(resolveOld).toBeTypeOf('function'));
    act(() => setUser({ id: 'search-account-b' }));
    expect(oldSignal.aborted).toBe(true);
    expect(screen.getByRole('textbox', { name: 'Search threads' })).toHaveValue('');
    await act(async () => resolveOld({ ok: true, json: async () => [{ sessionId: 'old', title: 'Account A result', snippet: 'private note' }] }));
    expect(screen.queryByText('Account A result')).not.toBeInTheDocument();
    view.unmount();
    act(() => clearTokens(true));
  });

  it('clears saved search results immediately when the environment changes', async () => {
    apiFetch.mockImplementation(url => Promise.resolve({ ok: true, json: async () => url.startsWith('/api/workspace/history')
      ? [{ sessionId: 'old', title: 'Home result', snippet: 'needle' }] : [] }));
    const view = render(<ThreadsSidebar {...buildProps()} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'needle' } });
    expect(await screen.findByText('Home result')).toBeInTheDocument();
    act(() => setActiveEnvironment({ id: 'synthetic-remote-search' }));
    expect(screen.queryByText('Home result')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Search threads' })).toHaveValue('');
    view.unmount();
    act(() => setActiveEnvironment(null));
  });

  it('does not send a pending search to a newly selected environment', async () => {
    const view = render(<ThreadsSidebar {...buildProps()} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'private lookup' } });
    act(() => setActiveEnvironment({ id: 'new-search-environment' }));
    await act(async () => new Promise(resolve => setTimeout(resolve, 400)));
    expect(apiFetch.mock.calls.filter(([url]) => url.startsWith('/api/workspace/history'))).toEqual([]);
    view.unmount();
    act(() => setActiveEnvironment(null));
  });

  it('scopes content search to the selected original project path', async () => {
    render(<ThreadsSidebar {...buildProps({ projects: [], pinnedSessions: [], archivedSessions: [], sessionsGroupedByProject: [{projectName: 'Alpha', projectPath: '/AlphaCase', sessions: [buildSession('a', 'Alpha', {thread: {projectPath: '/AlphaCase'}})]}] })} />);
    openProjects();
    fireEvent.click(screen.getByRole('button', { name: 'Show only Alpha' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'compiler' } });
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/workspace/history?' + new URLSearchParams({ q: 'compiler', limit: '20', path: '/AlphaCase' }), { signal: expect.any(AbortSignal) }));
  });

  it('does not search all projects when a selected project disappears', async () => {
    const props = buildProps({ projects: [], pinnedSessions: [], archivedSessions: [], sessionsGroupedByProject: [{projectName: 'Alpha', projectPath: '/AlphaCase', sessions: [buildSession('a', 'Alpha', {thread: {projectPath: '/AlphaCase'}})]}] });
    const { rerender } = render(<ThreadsSidebar {...props} />);
    openProjects();
    fireEvent.click(screen.getByRole('button', { name: 'Show only Alpha' }));
    rerender(<ThreadsSidebar {...props} sessionsGroupedByProject={[]} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'compiler' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Selected project is no longer available');
    expect(apiFetch.mock.calls.filter(([url]) => url.startsWith('/api/workspace/history'))).toEqual([]);
  });

  it('clears content results and ignores an in-flight response', async () => {
    let resolveSearch;
    apiFetch.mockImplementation(url => (String(url).startsWith('/api/workspace/history')
      ? new Promise(resolve => { resolveSearch = resolve; }) : Promise.resolve({ ok: false, json: async () => ({}) })));
    render(<ThreadsSidebar {...buildProps()} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'compiler' } });
    await waitFor(() => expect(historyCalls()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    await act(async () => resolveSearch({ ok: true, json: async () => [{ sessionId: 'old', title: 'Old result', snippet: 'old text' }] }));
    expect(screen.queryByLabelText('Saved conversation results')).not.toBeInTheDocument();
  });

  it('reports content search errors while retaining title matches', async () => {
    apiFetch.mockResolvedValue({ ok: false, json: async () => ({ error: 'History unavailable' }) });
    render(<ThreadsSidebar {...buildProps()} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'layout' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('History unavailable');
    expect(screen.getByRole('button', { name: 'Select Fix layout' })).toBeInTheDocument();
  });

  it('starts a new thread in a project from the project filter with the keyboard', async () => {
    const user = userEvent.setup();
    const props = buildProps({ pinnedSessions: [], archivedSessions: [] });
    render(<ThreadsSidebar {...props} />);
    openProjects();
    screen.getByRole('button', { name: 'New thread in terminal v4' }).focus();
    await user.keyboard('{Enter}');
    expect(props.onCreateSession).toHaveBeenCalledWith('C:\\repo');
  });

  it('puts the rail before the threads list, so the list is the last stop when tabbing', () => {
    render(<ThreadsSidebar {...buildProps()} />);
    const list = document.querySelector('.threads-card-list');
    expect(document.querySelector('.pro-sidebar-rail').compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders pinned section when pinned sessions exist', () => {
    render(<ThreadsSidebar {...buildProps({ projectFolders: false })} />);

    expect(screen.getByText('Pinned')).toBeInTheDocument();
  });

  it('shows a pinned thread only once when it is also in its project session list', () => {
    const pinned = buildSession('pinned', 'Pinned investigation', { thread: { pinned: true, topic: 'Pinned investigation', projectPath: 'C:\\repo' } });
    const other = buildSession('other', 'Other thread');
    render(<ThreadsSidebar {...buildProps({ sessionsGroupedByProject: [{ projectName: 'terminal v4', projectPath: 'C:\\repo', sessions: [pinned, other] }], pinnedSessions: [pinned], archivedSessions: [] })} />);
    expect(screen.getAllByRole('button', { name: 'Select Pinned investigation' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Select Other thread' })).toBeVisible();
    fireEvent.change(screen.getByRole('textbox', { name: 'Search threads' }), { target: { value: 'Pinned' } });
    expect(screen.getAllByRole('button', { name: 'Select Pinned investigation' })).toHaveLength(1);
  });

  it('calls onCloseProject with the project path and session ids', () => {
    const onCloseProject = vi.fn();
    render(<ThreadsSidebar {...buildProps({ onCloseProject })} />);
    openProjects();
    fireEvent.click(screen.getByRole('button', { name: 'Close project terminal v4' }));
    expect(onCloseProject).toHaveBeenCalledWith('C:\\repo', ['session-1', 'session-2', 'session-3', 'session-4']);
  });

  it('downloads a zipped project from the project filter', () => {
    render(<ThreadsSidebar {...buildProps()} />);
    openProjects();
    fireEvent.click(screen.getByRole('button', { name: 'Zip and download terminal v4' }));
    expect(downloadProjectArchiveMock).toHaveBeenCalledWith('C:\\repo');
  });

  it('reveals archived search results and restores the disclosure after clearing search', async () => {
    const user = userEvent.setup();
    render(<ThreadsSidebar {...buildProps()} />);
    const search = screen.getByRole('textbox', {name: 'Search threads'});
    await user.type(search, 'Archived work');
    expect(screen.getByRole('button', {name: 'Select Archived work'})).toBeInTheDocument();
    await user.click(screen.getByRole('button', {name: 'Clear search'}));
    expect(search).toHaveFocus();
    expect(search).toHaveValue('');
    expect(screen.queryByRole('button', {name: 'Select Archived work'})).not.toBeInTheDocument();
  });

  it('labels empty search results accurately and clears them with Escape', async () => {
    const user = userEvent.setup();
    render(<ThreadsSidebar {...buildProps()} />);
    const search = screen.getByRole('textbox', {name: 'Search threads'});
    await user.type(search, 'unmatched query');
    expect(screen.getByText('No matching thread names or projects')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', {name: 'Select Implement feature'})).toBeInTheDocument();
    expect(search).toHaveValue('');
  });



});


describe('ThreadsSidebar project close scope', () => {
  it('closes complete owned project membership when search only renders one thread', () => {
    const owned = [buildSession('one', 'Amber'), buildSession('two', 'Violet')];
    const archived = buildSession('archived', 'Archive', {thread: {archived: true, projectPath: 'C:/repo'}});
    const pinned = buildSession('pinned', 'Pin', {thread: {pinned: true, projectPath: 'C:/repo'}});
    const onCloseProject = vi.fn();
    render(<ThreadsSidebar {...buildProps({ sessionsGroupedByProject: [{projectPath: 'C:/repo', projectName: 'Repo', sessions: owned}, {projectPath: '/outside', projectName: 'Outside', sessions: [buildSession('outside', 'Amber outside')]}], pinnedSessions: [pinned], archivedSessions: [archived], projects: [], onCloseProject })} />);
    fireEvent.change(screen.getByRole('textbox', {name: 'Search threads'}), {target: {value: 'Amber'}});
    expect(screen.queryByText('Violet')).not.toBeInTheDocument();
    openProjects();
    const close = screen.getByRole('button', {name: 'Close project Repo'});
    expect(close.title).toContain('4 threads');
    fireEvent.click(close);
    expect(onCloseProject.mock.calls).toEqual([['C:/repo', ['one', 'two', 'pinned', 'archived']]]);
  });
});
