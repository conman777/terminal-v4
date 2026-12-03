import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ThreadsSidebar from './ThreadsSidebar';
import { MobileShelfSheet } from './ThreadsShelf';
import { useThreadShelf } from '../hooks/useThreadShelf';
import { resetAppCardPreferences } from '../utils/appCardPreferences';
import { groupShelf } from '../utils/threadShelf';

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
const openShelf = async (name = /^Shelf,/) => { await userEvent.click(screen.getByRole('button', { name })); return screen.getByRole('region', { name: 'Shelf' }); };

beforeEach(() => {
  localStorage.clear();
  resetAppCardPreferences();
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({ ok: true, json: async () => [] });
});

describe('the Shelf line', () => {
  it('replaces the Snoozed, Settled and Archived sections with one line and a total', () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    expect(screen.getByRole('button', { name: /^Shelf, 6 threads/ })).toHaveTextContent('Shelf6');
    expect(['Snoozed threads', 'Settled threads', 'Archived threads'].map(name => screen.queryByRole('region', { name }))).toEqual([null, null, null]);
    expect(screen.getByRole('button', { name: 'Select Live work' })).toBeVisible();
  });

  it('is absent when nothing is on the Shelf', () => {
    render(<ThreadsSidebar {...buildProps()} />);
    expect(screen.queryByRole('button', { name: /^Shelf,/ })).not.toBeInTheDocument();
  });

  it('shows a small dot only when a Back later thread is due within the hour', () => {
    const view = render(<ThreadsSidebar {...shelfProps()} />);
    expect(screen.getByRole('button', { name: /due back within the hour/ })).toBeVisible();
    view.rerender(<ThreadsSidebar {...shelfProps({ sessions: [later('ss-far', 'Far away', 5 * 3600 * 1000)], archivedSessions: [] })} />);
    expect(screen.getByRole('button', { name: 'Shelf, 1 thread' })).toBeVisible();
    expect(document.querySelector('.threads-shelf-bar-due')).toBeNull();
  });

  it('keeps Working in the list, because it is live', () => {
    const working = base('ss-run', 'Running now', { status: 'running', isBusy: true, threadLifecycle: { supported: true, snoozed: false, requiresAttention: false } });
    render(<ThreadsSidebar {...shelfProps({ sessions: [plain('ss-live', 'Live work'), working], sessionActivity: { 'ss-run': { isBusy: true } } })} />);
    expect(screen.getByRole('button', { name: 'Working (1)' })).toBeVisible();
  });
});

describe('the Shelf panel', () => {
  it('covers the list with Back later open and the other two folded', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    const panel = await openShelf();
    expect(within(panel).getByRole('button', { name: 'Close Shelf' })).toHaveTextContent('Shelf');
    expect([
      within(panel).getByRole('button', { name: 'Back later (3)' }).getAttribute('aria-expanded'),
      within(panel).getByRole('button', { name: 'Wrapped up (2)' }).getAttribute('aria-expanded'),
      within(panel).getByRole('button', { name: 'Archived (1)' }).getAttribute('aria-expanded'),
    ]).toEqual(['true', 'false', 'false']);
    expect(document.querySelector('.threads-list-body')).toHaveAttribute('aria-hidden', 'true');
    expect(document.querySelector('.threads-list-body')).toHaveAttribute('inert');
  });

  it('lists Back later soonest first with a time badge, and Wrapped up newest first', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    const panel = await openShelf();
    const rows = () => [...panel.querySelectorAll('.shelf-row')].map(row => [row.dataset.threadId, row.querySelector('.shelf-time')?.textContent ?? null]);
    expect(rows().map(([id]) => id)).toEqual(['ss-a', 'ss-c', 'ss-b']);
    expect(rows()[0][1]).toBe('in 42m');
    await userEvent.click(within(panel).getByRole('button', { name: 'Wrapped up (2)' }));
    expect([...panel.querySelectorAll('[data-shelf-kind=wrapped]')].map(row => row.dataset.threadId)).toEqual(['ss-w2', 'ss-w1']);
  });

  it('opens a thread from its row and closes the panel', async () => {
    const props = shelfProps();
    render(<ThreadsSidebar {...props} />);
    const panel = await openShelf();
    await userEvent.click(within(panel).getByRole('button', { name: 'Open Fix the login bug' }));
    expect(props.onSelectSession.mock.calls).toEqual([['ss-a']]);
    expect(screen.queryByRole('region', { name: 'Shelf' })).not.toBeInTheDocument();
  });

  it.each([
    ['Back later', 'Bring back Fix the login bug', ['ss-a', { wakeSnooze: true }], 'onUpdateThreadMetadata'],
    ['Wrapped up', 'Bring back New wrapped', ['ss-w2', { settled: false }], 'onUpdateThreadMetadata'],
    ['Archived', 'Restore Archived work', ['ss-x'], 'onUnarchiveSession'],
  ])('%s has one small action', async (section, label, args, handler) => {
    const props = shelfProps();
    render(<ThreadsSidebar {...props} />);
    const panel = await openShelf();
    if (section !== 'Back later') await userEvent.click(within(panel).getByRole('button', { name: new RegExp(`^${section} \\(`) }));
    await userEvent.click(within(panel).getByRole('button', { name: label }));
    expect(props[handler].mock.calls).toEqual([args]);
  });

  it('says so when bringing a thread back fails', async () => {
    const props = shelfProps({ onUpdateThreadMetadata: vi.fn().mockRejectedValue(new Error('Server busy.')) });
    render(<ThreadsSidebar {...props} />);
    const panel = await openShelf();
    await userEvent.click(within(panel).getByRole('button', { name: 'Bring back Fix the login bug' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Could not bring back thread. Server busy.');
  });

  it('closes with Esc or the ← Shelf button and puts focus back on the Shelf line', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    await openShelf();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Shelf' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Shelf,/ })).toHaveFocus();
    await openShelf();
    await userEvent.click(screen.getByRole('button', { name: 'Close Shelf' }));
    expect(screen.queryByRole('region', { name: 'Shelf' })).not.toBeInTheDocument();
  });

  it('says so when the last shelved thread comes back while it is open', async () => {
    const props = shelfProps({ sessions: [later('ss-a', 'Only one', 3 * 3600 * 1000)], archivedSessions: [] });
    const view = render(<ThreadsSidebar {...props} />);
    await openShelf();
    view.rerender(<ThreadsSidebar {...props} sessionsGroupedByProject={[{ projectName: 'repo', projectPath: '/repo', sessions: [plain('ss-a', 'Only one')] }]} />);
    expect(screen.getByText('Nothing on the Shelf')).toBeVisible();
  });
});

describe('the open thread and search', () => {
  it('keeps the open thread in the list with a muted Shelf tag, until you switch away', () => {
    const props = shelfProps({ activeSessionId: 'ss-a' });
    const view = render(<ThreadsSidebar {...props} />);
    const row = screen.getByRole('button', { name: 'Select Fix the login bug' });
    expect(row.closest('.threads-card')).toHaveTextContent('Shelf');
    expect(screen.queryByRole('button', { name: 'Select Dark mode previews' })).not.toBeInTheDocument();
    view.rerender(<ThreadsSidebar {...props} activeSessionId="ss-live" />);
    expect(screen.queryByRole('button', { name: 'Select Fix the login bug' })).not.toBeInTheDocument();
  });

  it('keeps an open archived thread in the list too', () => {
    render(<ThreadsSidebar {...shelfProps({ activeSessionId: 'ss-x' })} />);
    expect(screen.getByRole('button', { name: 'Select Archived work' }).closest('.threads-card')).toHaveTextContent('Shelf');
  });

  it('finds shelved threads by name, tagged Shelf', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Search threads' }), 'o');
    const found = screen.getByRole('region', { name: 'On the Shelf' });
    const tagged = [...found.querySelectorAll('.threads-card')].map(card => [card.dataset.threadId, card.querySelector('.threads-shelf-tag')?.textContent]);
    expect(tagged).toEqual(expect.arrayContaining([['ss-b', 'Shelf'], ['ss-x', 'Shelf'], ['ss-w1', 'Shelf']]));
    expect(screen.queryByRole('region', { name: 'Shelf' })).not.toBeInTheDocument();
  });

  it('does not list shelved threads that do not match the search', async () => {
    render(<ThreadsSidebar {...shelfProps()} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Search threads' }), 'login');
    expect([...screen.getByRole('region', { name: 'On the Shelf' }).querySelectorAll('.threads-card')].map(card => card.dataset.threadId)).toEqual(['ss-a']);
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

describe('MobileShelfSheet', () => {
  const groups = () => groupShelf({
    sessions: [later('ss-a', 'Fix the login bug', 41 * MIN + 30000), later('ss-b', 'Dark mode previews', 3 * 3600 * 1000), wrapped('ss-w', 'Old wrapped', '2026-03-01T00:00:00.000Z')],
    archived: [archived('ss-x', 'Archived work')],
  });
  const mount = (overrides = {}) => {
    const props = { groups: groups(), onClose: vi.fn(), onOpenThread: vi.fn(), onUpdateThreadMetadata: vi.fn().mockResolvedValue({}), onUnarchiveSession: vi.fn().mockResolvedValue({}), ...overrides };
    render(<MobileShelfSheet {...props} />);
    return props;
  };
  const pointer = (node, type, clientY, extra = {}) => fireEvent(node, new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0, clientY, ...extra }));

  it('is a dialog with the same three sections, Back later open', () => {
    mount();
    const sheet = screen.getByRole('dialog', { name: 'Shelf' });
    expect([...sheet.querySelectorAll('.shelf-section-head')].map(head => [head.getAttribute('aria-label'), head.getAttribute('aria-expanded')])).toEqual([
      ['Back later (2)', 'true'], ['Wrapped up (1)', 'false'], ['Archived (1)', 'false'],
    ]);
    expect([...sheet.querySelectorAll('.shelf-row')].map(row => row.dataset.threadId)).toEqual(['ss-a', 'ss-b']);
  });

  it('opens a thread and brings one back', async () => {
    const props = mount();
    await userEvent.click(screen.getByRole('button', { name: 'Open Fix the login bug' }));
    await userEvent.click(screen.getByRole('button', { name: 'Bring back Dark mode previews' }));
    expect([props.onOpenThread.mock.calls, props.onUpdateThreadMetadata.mock.calls]).toEqual([[['ss-a']], [['ss-b', { wakeSnooze: true }]]]);
  });

  it('closes by tapping outside, with Esc, or with Close', async () => {
    const props = mount();
    await userEvent.click(screen.getByTestId('shelf-backdrop'));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await userEvent.click(screen.getByRole('button', { name: 'Close Shelf' }));
    expect(props.onClose).toHaveBeenCalledTimes(3);
  });

  it('closes when the header is dragged down far enough, and springs back when it is not', () => {
    const props = mount();
    const top = document.querySelector('.threads-shelf-sheet-top');
    pointer(top, 'pointerdown', 100);
    pointer(top, 'pointermove', 120);
    pointer(top, 'pointerup', 120);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(document.querySelector('.threads-shelf-sheet').style.transform).toBe('');
    pointer(top, 'pointerdown', 100);
    pointer(top, 'pointermove', 220);
    pointer(top, 'pointerup', 220);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps touches on the sheet away from the drawer behind it', () => {
    const reached = vi.fn();
    render(<div onTouchStart={reached} onTouchEnd={reached}><MobileShelfSheet groups={groups()} onClose={vi.fn()} onOpenThread={vi.fn()} /></div>);
    fireEvent.touchStart(screen.getByRole('dialog', { name: 'Shelf' }), { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(screen.getByRole('dialog', { name: 'Shelf' }), { changedTouches: [{ clientX: -80, clientY: 10 }] });
    expect(reached).not.toHaveBeenCalled();
  });
});
