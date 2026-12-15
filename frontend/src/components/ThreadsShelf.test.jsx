import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ThreadsSidebar from './ThreadsSidebar';
import { useThreadShelf } from '../hooks/useThreadShelf';
import { resetAppCardPreferences } from '../utils/appCardPreferences';
import { doneRows, groupShelf } from '../utils/threadShelf';

const apiFetch = vi.fn();
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetch(...args) }));
vi.mock('../contexts/ThemeContext', () => ({ useTheme: () => ({ theme: 'dark', toggleTheme: vi.fn() }) }));
vi.mock('./WorkspaceToolsButton', () => ({ WorkspaceToolsButton: () => null }));

const MIN = 60 * 1000;
const base = (id, title, extra = {}) => ({
  id, title, shell: 'claude', runtime: 'claude', status: 'idle', updatedAt: '2026-03-05T18:00:00.000Z', cwd: '/repo',
  thread: { topic: title, projectPath: '/repo', lastActivityAt: '2026-03-05T18:00:00.000Z', ...extra.thread }, ...extra,
});
const plain = (id, title) => base(id, title, { threadLifecycle: { supported: true, snoozed: false, requiresAttention: false } });
const later = (id, title, inMs) => base(id, title, { threadLifecycle: { supported: true, snoozed: true, requiresAttention: false, snoozedUntilMs: Date.now() + inMs } });
const wrapped = (id, title, activity) => base(id, title, { status: 'completed', thread: { lastActivityAt: activity }, threadLifecycle: { supported: true, snoozed: false, requiresAttention: false, settlementSupported: true, settled: true } });
const archived = (id, title) => base(id, title, { thread: { archived: true, lastActivityAt: '2026-03-04T00:00:00.000Z' } });

function buildProps(overrides = {}) {
  const sessions = overrides.sessions ?? [plain('ss-live', 'Live work')];
  return {
    isCollapsed: false, workspacePath: '/repo', onToggle: vi.fn(), projects: [{ path: '/repo', name: 'repo' }],
    sessionsGroupedByProject: [{ projectName: 'repo', projectPath: '/repo', sessions }],
    pinnedSessions: [], archivedSessions: [], activeSessionId: null, sessionActivity: {},
    onSelectSession: vi.fn(), onPinSession: vi.fn(), onUnpinSession: vi.fn(), onArchiveSession: vi.fn(), onUnarchiveSession: vi.fn().mockResolvedValue({}),
    onUpdateThreadMetadata: vi.fn().mockResolvedValue({}), onTopicChange: vi.fn(), onCloseSession: vi.fn(), onCreateSession: vi.fn(), onCloseProject: vi.fn(),
    onAddProject: vi.fn(), onOpenSettings: vi.fn(), showPreview: false, onTogglePreview: vi.fn(), showFileManager: false, onToggleFileManager: vi.fn(), logout: vi.fn(),
    ...overrides,
  };
}
const shelfProps = overrides => {
  const sessions = [
    plain('ss-live', 'Live work'),
    later('ss-b', 'Dark mode previews', 3 * 3600 * 1000), later('ss-a', 'Fix the login bug', 41 * MIN + 30000), later('ss-c', 'Rewrite onboarding', 2 * 3600 * 1000),
    wrapped('ss-w1', 'Old wrapped', '2026-03-01T00:00:00.000Z'), wrapped('ss-w2', 'New wrapped', '2026-03-04T00:00:00.000Z'),
  ];
  return buildProps({ sessions, archivedSessions: [archived('ss-x', 'Archived work')], ...overrides });
};
const tab = name => screen.getByRole('tab', { name: new RegExp(`^${name},`) });
const openTab = async name => { await userEvent.click(tab(name)); return screen.getByRole('tabpanel', { name: `${name} threads` }); };
const rowIds = panel => [...panel.querySelectorAll('.shelf-row')].map(row => row.dataset.threadId);

beforeEach(() => {
  localStorage.clear();
  resetAppCardPreferences();
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({ ok: true, json: async () => [] });
});

describe('the Active, Later and Done tabs', () => {
  it('sit above the list with a count each, Active selected, and no Shelf line, panel or old sections', () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    expect(screen.getAllByRole('tab').map(node => [node.getAttribute('aria-label'), node.getAttribute('aria-selected')])).toEqual([
      ['Active, 1 thread', 'true'], ['Later, 3 threads, one is due back within the hour', 'false'], ['Done, 3 threads', 'false'],
    ]);
    expect([screen.queryByRole('button', { name: /^Shelf,/ }), screen.queryByRole('region', { name: 'Shelf' }), ...['Snoozed threads', 'Settled threads', 'Archived threads'].map(name => screen.queryByRole('region', { name }))]).toEqual([null, null, null, null, null]);
    expect(screen.getByRole('tabpanel', { name: 'Active threads' })).toContainElement(screen.getByRole('button', { name: 'Select Live work' }));
  });

  it('show even when Later and Done are empty, and say what goes there', async () => {
    render(<ThreadsSidebar {...buildProps()} />);
    expect(screen.getAllByRole('tab').map(node => node.getAttribute('aria-label'))).toEqual(['Active, 1 thread', 'Later, 0 threads', 'Done, 0 threads']);
    expect(await openTab('Later')).toHaveTextContent('Nothing for later. Swipe a thread left and choose Later.');
    expect(await openTab('Done')).toHaveTextContent('Nothing done yet. Swipe a thread left to wrap it up.');
  });

  it('show the due-back dot on Later only when something returns within the hour', () => {
    const view = render(<ThreadsSidebar {...shelfProps()} />);
    expect(document.querySelector('[data-thread-tab=later] .thread-tab-due')).not.toBeNull();
    view.rerender(<ThreadsSidebar {...shelfProps({ sessions: [later('ss-far', 'Far away', 5 * 3600 * 1000)], archivedSessions: [] })} />);
    expect([tab('Later').getAttribute('aria-label'), document.querySelector('.thread-tab-due')]).toEqual(['Later, 1 thread', null]);
  });

  it('move with the arrow keys', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    tab('Active').focus();
    await userEvent.keyboard('{ArrowRight}');
    expect([tab('Later').getAttribute('aria-selected'), document.activeElement]).toEqual(['true', tab('Later')]);
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(tab('Done')).toHaveAttribute('aria-selected', 'true');
  });

  it('keep Working in Active, because it is live', () => {
    const working = base('ss-run', 'Running now', { status: 'running', isBusy: true, threadLifecycle: { supported: true, snoozed: false, requiresAttention: false } });
    render(<ThreadsSidebar {...shelfProps({ sessions: [plain('ss-live', 'Live work'), working], sessionActivity: { 'ss-run': { isBusy: true } } })} />);
    expect([screen.getByRole('button', { name: 'Working (1)' }).closest('[role=tabpanel]').getAttribute('aria-label'), tab('Active').getAttribute('aria-label')]).toEqual(['Active threads', 'Active, 2 threads']);
  });
});

describe('the Later and Done lists', () => {
  it('Later is soonest back first with a time badge; Done is wrapped up and archived together, newest first', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    const laterPanel = await openTab('Later');
    expect([rowIds(laterPanel), laterPanel.querySelector('.shelf-time').textContent]).toEqual([['ss-a', 'ss-c', 'ss-b'], 'in 42m']);
    const donePanel = await openTab('Done');
    expect([...donePanel.querySelectorAll('.shelf-row')].map(row => [row.dataset.threadId, row.dataset.shelfKind])).toEqual([['ss-w2', 'wrapped'], ['ss-x', 'archived'], ['ss-w1', 'wrapped']]);
    expect(donePanel.querySelector('[data-thread-id=ss-x] .shelf-row-meta').textContent).toMatch(/^Archived · \d+d$/);
  });

  it('open a thread from its row and stay on the tab, marking the open one', async () => {
    const props = shelfProps();
    const view = render(<ThreadsSidebar {...props} />);
    const panel = await openTab('Later');
    await userEvent.click(within(panel).getByRole('button', { name: 'Open Fix the login bug' }));
    view.rerender(<ThreadsSidebar {...props} activeSessionId="ss-a" />);
    expect([props.onSelectSession.mock.calls, tab('Later').getAttribute('aria-selected'), screen.getByRole('button', { name: 'Open Fix the login bug' }).getAttribute('aria-current')]).toEqual([[['ss-a']], 'true', 'true']);
  });

  it.each([
    ['Later', 'Bring back Fix the login bug', ['ss-a', { wakeSnooze: true }], 'onUpdateThreadMetadata'],
    ['Done', 'Bring back New wrapped', ['ss-w2', { settled: false }], 'onUpdateThreadMetadata'],
    ['Done', 'Restore Archived work', ['ss-x'], 'onUnarchiveSession'],
  ])('%s: %s is one small action', async (name, label, args, handler) => {
    const props = shelfProps();
    render(<ThreadsSidebar {...props} />);
    const panel = await openTab(name);
    await userEvent.click(within(panel).getByRole('button', { name: label }));
    expect(props[handler].mock.calls).toEqual([args]);
  });

  it('say so when bringing a thread back fails', async () => {
    render(<ThreadsSidebar {...shelfProps({ onUpdateThreadMetadata: vi.fn().mockRejectedValue(new Error('Server busy.')) })} />);
    const panel = await openTab('Later');
    await userEvent.click(within(panel).getByRole('button', { name: 'Bring back Fix the login bug' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Could not bring back thread. Server busy.');
  });

  it('follow the search, and the tab counts show the matches', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Search threads' }), 'login');
    expect(screen.getAllByRole('tab').map(node => node.getAttribute('aria-label'))).toEqual(['Active, 0 threads', 'Later, 1 thread, one is due back within the hour', 'Done, 0 threads']);
    expect(rowIds(await openTab('Later'))).toEqual(['ss-a']);
    expect(await openTab('Done')).toHaveTextContent('No matching threads');
  });
});

describe('Active, the open thread and search', () => {
  it('drops a thread from Active once it is in Later or Done, even while it is open', () => {
    render(<ThreadsSidebar {...shelfProps({ activeSessionId: 'ss-a' })} />);
    expect([screen.queryByRole('button', { name: 'Select Fix the login bug' }), screen.queryByRole('button', { name: 'Select Archived work' })]).toEqual([null, null]);
  });

  it('while searching on Active, lists matches from Later and Done at the end, tagged with their tab', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Search threads' }), 'o');
    const found = screen.getByRole('region', { name: 'In Later and Done' });
    const tagged = [...found.querySelectorAll('.threads-card')].map(card => [card.dataset.threadId, card.querySelector('.threads-shelf-tag')?.textContent]);
    expect(tagged).toEqual(expect.arrayContaining([['ss-b', 'Later'], ['ss-x', 'Done'], ['ss-w1', 'Done']]));
  });

  it('does not list Later or Done threads that do not match the search', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Search threads' }), 'login');
    expect([...screen.getByRole('region', { name: 'In Later and Done' }).querySelectorAll('.threads-card')].map(card => card.dataset.threadId)).toEqual(['ss-a']);
  });
});

describe('doneRows', () => {
  it('merges wrapped up and archived newest first, grouped by project in order of each project newest thread', () => {
    const other = (id, title, at) => base(id, title, { cwd: '/other', thread: { projectPath: '/other', lastActivityAt: at } });
    const groups = groupShelf({
      sessions: [wrapped('ss-w1', 'Old wrapped', '2026-03-01T00:00:00.000Z'), wrapped('ss-w2', 'New wrapped', '2026-03-05T00:00:00.000Z')],
      archived: [archived('ss-x', 'Archived work'), { ...other('ss-o', 'Other archived', '2026-03-02T00:00:00.000Z'), thread: { ...other('ss-o', '', '').thread, topic: 'Other archived', archived: true, lastActivityAt: '2026-03-02T00:00:00.000Z' } }],
    });
    expect(doneRows(groups).map(section => [section.name, section.rows.map(row => `${row.session.id}:${row.kind}`)])).toEqual([
      ['repo', ['ss-w2:wrapped', 'ss-x:archived', 'ss-w1:wrapped']],
      ['other', ['ss-o:archived']],
    ]);
  });
});

describe('useThreadShelf', () => {
  it('wakes once when the soonest thread enters the hour, and again when it returns', () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const sessions = [{ id: 'ss-a', threadLifecycle: { supported: true, snoozed: true, requiresAttention: false, snoozedUntilMs: now + 2 * 3600 * 1000 } }];
      const { result } = renderHook(() => useThreadShelf({ sessions, archived: [], activity: {} }));
      expect(result.current.dueSoon).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      act(() => { vi.advanceTimersByTime(3600 * 1000 + 100); });
      expect(result.current.dueSoon).toBe(true);
      act(() => { vi.advanceTimersByTime(3600 * 1000); });
      expect([result.current.groups.count, result.current.dueSoon, vi.getTimerCount()]).toEqual([0, false, 0]);
    } finally { vi.useRealTimers(); }
  });

  it('sets no timer when nothing is Back later', () => {
    vi.useFakeTimers();
    try {
      renderHook(() => useThreadShelf({ sessions: [], archived: [], activity: {} }));
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
