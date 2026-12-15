import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MobileDrawer } from './MobileDrawer';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ apiFetch }));

const ROW_WIDTH = 300;
const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
const thread = (id, extra = {}, session = {}) => ({ id, title: id, cwd: '/repo', ...session, thread: { topic: id, projectPath: '/repo', ...extra } });
const settleable = { supported: true, settlementSupported: true, settled: false, canSettle: true, requiresAttention: false };

function handlers() {
  return {
    onPinSession: vi.fn().mockResolvedValue({}), onUnpinSession: vi.fn().mockResolvedValue({}),
    onArchiveSession: vi.fn().mockResolvedValue({}), onUnarchiveSession: vi.fn().mockResolvedValue({}),
    onUpdateThreadMetadata: vi.fn().mockResolvedValue({}),
  };
}

function drawer(sessions, overrides = {}) {
  return {
    isOpen: true, onClose: vi.fn(), onCreateSession: vi.fn(), projects: [], activeSessions: sessions, archivedSessions: [], activeSessionId: null,
    sessionActivity: {}, onSelectSession: vi.fn(), onViewChange: vi.fn(), onFolderSelect: vi.fn(),
    sessionsGroupedByProject: [{ projectName: 'Repo', projectPath: '/repo', sessions }], ...handlers(), ...overrides,
  };
}

const TOUCH_FOR = { pointerdown: 'touchStart', pointermove: 'touchMove', pointerup: 'touchEnd', pointercancel: 'touchCancel' };
function finger(node, type, x, y = 100) {
  const point = { clientX: x, clientY: y };
  const touchInit = type === 'pointerup' || type === 'pointercancel' ? { touches: [], changedTouches: [point] } : { touches: [point], changedTouches: [point] };
  fireEvent(node, new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: x, clientY: y }));
  fireEvent[TOUCH_FOR[type]](node, touchInit);
}
const drag = (node, xs, { y = 100, release = true } = {}) => {
  finger(node, 'pointerdown', xs[0], y);
  xs.slice(1).forEach(x => finger(node, 'pointermove', x, y));
  if (release) finger(node, 'pointerup', xs.at(-1), y);
};
const FAR_LEFT = [250, 230, 180, 120, 70];
const SHORT_LEFT = [250, 230, 190, 170];
const PARTIAL_LEFT = [250, 230, 190, 150];
const FAR_RIGHT = [40, 60, 120, 180, 220];

const shell = id => document.querySelector(`[data-reorder-id="${id}"]`);
const target = id => shell(id).querySelector('.mobile-drawer-thread-item-modern');
const mainOf = id => shell(id).firstElementChild;

async function mount(sessions, overrides) {
  const props = drawer(sessions, overrides);
  const view = render(<MobileDrawer {...props} />);
  await act(async () => {});
  return { props, ...view };
}

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async url => (url === '/api/thread-order' ? reply(200, { revision: 1, projects: {} }) : url === '/api/thread-lineage' ? reply(200, { links: [] }) : url.startsWith('/api/workspace/tasks') ? reply(200, { tasks: [], schedules: [] }) : reply(200, [])));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: ROW_WIDTH, bottom: 52, width: ROW_WIDTH, height: 52, toJSON() {} }));
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); delete navigator.vibrate; delete document.elementFromPoint; });

describe('swiping a drawer thread row', () => {
  it('archives on a long swipe left and offers Undo', async () => {
    const { props } = await mount([thread('a'), thread('b')]);
    drag(target('a'), FAR_LEFT);
    await waitFor(() => expect(props.onArchiveSession).toHaveBeenCalledWith('a'));
    expect(props.onSelectSession).not.toHaveBeenCalled();
    const toast = await screen.findByRole('status', { name: '' });
    expect(toast).toHaveTextContent('Thread archived');
    await act(async () => { fireEvent.click(within(toast).getByRole('button', { name: 'Undo' })); });
    expect(props.onUnarchiveSession).toHaveBeenCalledWith('a');
    expect(screen.queryByText('Thread archived')).not.toBeInTheDocument();
  });

  it('keeps ignoring a mouse drag on a drawer row', async () => {
    const { props } = await mount([thread('a'), thread('b')]);
    const row = target('a');
    const mouse = (type, x) => fireEvent(row, new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: 100 }));
    mouse('pointerdown', 250);
    [246, 200, 150, 90, 40].forEach(x => mouse('pointermove', x));
    mouse('pointerup', 40);
    expect({ archived: props.onArchiveSession.mock.calls.length, phase: shell('a').dataset.phase || 'idle', transform: mainOf('a').style.transform }).toEqual({ archived: 0, phase: 'idle', transform: '' });
  });

  it('leaves a short swipe open with a tappable Archive action', async () => {
    const { props } = await mount([thread('a'), thread('b')]);
    drag(target('a'), SHORT_LEFT);
    const archive = await screen.findByRole('button', { name: 'Archive' });
    expect(shell('a').dataset.phase).toBe('open');
    expect(props.onArchiveSession).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(archive); });
    await waitFor(() => expect(props.onArchiveSession).toHaveBeenCalledWith('a'));
  });

  it('pins on a long swipe right and unpins a pinned thread', async () => {
    const { props, rerender } = await mount([thread('a'), thread('b')]);
    drag(target('a'), FAR_RIGHT);
    await waitFor(() => expect(props.onPinSession).toHaveBeenCalledWith('a'));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    const pinned = [thread('a', { pinned: true }), thread('b')];
    rerender(<MobileDrawer {...props} activeSessions={pinned} sessionsGroupedByProject={[{ projectName: 'Repo', projectPath: '/repo', sessions: pinned }]} />);
    drag(target('a'), FAR_RIGHT);
    await waitFor(() => expect(props.onUnpinSession).toHaveBeenCalledWith('a'));
  });

  it('sends a thread Later from the held-open row, with a 5 second Undo', async () => {
    const { props } = await mount([thread('ss-a', {}, { runtime: 'codex', threadLifecycle: settleable }), thread('b')]);
    drag(target('ss-a'), PARTIAL_LEFT);
    fireEvent.click(await screen.findByRole('button', { name: 'Later' }));
    const menu = await screen.findByRole('menu', { name: 'Bring it back' });
    expect(menu.className).toContain('threads-later-menu-touch');
    fireEvent.click(within(menu).getByRole('menuitem', { name: /In 3 hours/ }));
    await waitFor(() => expect(props.onUpdateThreadMetadata).toHaveBeenCalledWith('ss-a', { snoozeForSeconds: 10800 }));
    const toast = await screen.findByRole('status');
    expect(toast).toHaveTextContent('Back later');
    await act(async () => { fireEvent.click(within(toast).getByRole('button', { name: 'Undo' })); });
    expect(props.onUpdateThreadMetadata).toHaveBeenLastCalledWith('ss-a', { wakeSnooze: true });
  });

  it('wraps up a thread the server allows instead of archiving it, with Undo', async () => {
    const { props } = await mount([thread('ss-a', {}, { runtime: 'claude', threadLifecycle: settleable }), thread('b')]);
    drag(target('ss-a'), PARTIAL_LEFT);
    await screen.findByRole('button', { name: 'Wrap up' });
    expect(screen.getByRole('button', { name: 'Later' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Wrap up' }));
    await waitFor(() => expect(props.onUpdateThreadMetadata).toHaveBeenCalledWith('ss-a', { settled: true }));
    expect(props.onArchiveSession).not.toHaveBeenCalled();
    const toast = await screen.findByRole('status');
    expect(toast).toHaveTextContent('Thread wrapped up');
    await act(async () => { fireEvent.click(within(toast).getByRole('button', { name: 'Undo' })); });
    expect(props.onUpdateThreadMetadata).toHaveBeenLastCalledWith('ss-a', { settled: false });
  });

  it('springs a running thread back with "Stop the thread first"', async () => {
    const { props } = await mount([thread('a'), thread('b')], { sessionActivity: { a: { isBusy: true } } });
    drag(target('a'), FAR_LEFT);
    expect(await screen.findByRole('status')).toHaveTextContent('Stop the thread first');
    expect(props.onArchiveSession).not.toHaveBeenCalled();
    await waitFor(() => expect(shell('a').dataset.phase).toBe('idle'));
    expect(mainOf('a').style.transform).toBe('');
  });

  it('shows the toast again with the failure when archiving fails, and slides the row back', async () => {
    const { props } = await mount([thread('a'), thread('b')], { onArchiveSession: vi.fn().mockRejectedValue(new Error('offline')) });
    drag(target('a'), FAR_LEFT);
    expect(await screen.findByText(/Could not archive thread\. offline/)).toBeInTheDocument();
    await waitFor(() => expect(shell('a').dataset.phase).toBe('idle'));
    expect(props.onArchiveSession).toHaveBeenCalledTimes(1);
  });

  it('unarchives an archived search match on a swipe', async () => {
    const archived = thread('z', { archived: true });
    const { props } = await mount([thread('a'), thread('b')], { archivedSessions: [archived] });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search threads' }), { target: { value: 'z' } });
    const row = screen.getByRole('button', { name: 'Restore z' });
    drag(row, FAR_LEFT);
    await waitFor(() => expect(props.onUnarchiveSession).toHaveBeenCalledWith('z'));
  });

  it('ticks once with a 10ms vibration when the swipe crosses the commit threshold', async () => {
    navigator.vibrate = vi.fn();
    await mount([thread('a'), thread('b')]);
    drag(target('a'), [250, 230, 190, 100, 60, 40], { release: false });
    expect(navigator.vibrate.mock.calls).toEqual([[10]]);
    finger(target('a'), 'pointercancel', 40);
  });

  it('does not throw when the browser has no vibrate support', async () => {
    await mount([thread('a'), thread('b')]);
    expect(() => drag(target('a'), FAR_LEFT, { release: false })).not.toThrow();
    finger(target('a'), 'pointercancel', 70);
  });

  it('leaves no offset behind after pointercancel', async () => {
    await mount([thread('a'), thread('b')]);
    drag(target('a'), [250, 200, 150], { release: false });
    expect(mainOf('a').style.transform).toMatch(/translate3d\(-/);
    finger(target('a'), 'pointercancel', 150);
    await waitFor(() => expect(shell('a').dataset.phase).toBe('idle'));
    expect(mainOf('a').style.transform).toBe('');
    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();
  });
});

describe('swipe and long-press reorder on a drawer row', () => {
  it('still arms reorder on a long press that does not move', async () => {
    await mount([thread('a'), thread('b')]);
    vi.useFakeTimers();
    finger(target('a'), 'pointerdown', 100);
    act(() => { vi.advanceTimersByTime(600); });
    expect(shell('a')).toHaveClass('thread-reorder-armed');
    finger(target('a'), 'pointerup', 100);
    expect(shell('a').dataset.phase).toBe('idle');
  });

  it('turns a clear sideways move before the long press into a swipe and cancels the long press', async () => {
    await mount([thread('a'), thread('b')]);
    vi.useFakeTimers();
    finger(target('a'), 'pointerdown', 250);
    finger(target('a'), 'pointermove', 200);
    finger(target('a'), 'pointermove', 150);
    expect(shell('a').dataset.phase).toBe('swiping');
    act(() => { vi.advanceTimersByTime(600); });
    expect(shell('a')).not.toHaveClass('thread-reorder-armed');
    expect(shell('a').dataset.phase).toBe('swiping');
  });

  it('never swipes once reorder has started', async () => {
    await mount([thread('a'), thread('b')]);
    vi.useFakeTimers();
    finger(target('a'), 'pointerdown', 250);
    act(() => { vi.advanceTimersByTime(600); });
    expect(shell('a')).toHaveClass('thread-reorder-armed');
    finger(target('a'), 'pointermove', 200);
    finger(target('a'), 'pointermove', 120);
    finger(target('a'), 'pointerup', 120);
    expect(shell('a').dataset.phase).toBe('idle');
    expect(mainOf('a').style.transform).toBe('');
    expect(shell('a')).toHaveClass('thread-reorder-armed');
  });

  it('does not swipe a row that is armed through its options button', async () => {
    const { props } = await mount([thread('a'), thread('b')]);
    fireEvent.click(within(shell('a')).getByRole('button', { name: 'Thread options' }));
    drag(target('a'), FAR_LEFT);
    expect(shell('a').dataset.phase).toBe('idle');
    expect(props.onArchiveSession).not.toHaveBeenCalled();
  });

  it('does nothing for a vertical move, and the long press is cancelled', async () => {
    await mount([thread('a'), thread('b')]);
    vi.useFakeTimers();
    finger(target('a'), 'pointerdown', 150, 100);
    finger(target('a'), 'pointermove', 152, 130);
    finger(target('a'), 'pointermove', 153, 170);
    act(() => { vi.advanceTimersByTime(600); });
    finger(target('a'), 'pointerup', 153, 170);
    expect(shell('a').dataset.phase).toBe('idle');
    expect(mainOf('a').style.transform).toBe('');
    expect(shell('a')).not.toHaveClass('thread-reorder-armed');
  });
});

describe('the drawer close gesture', () => {
  const flick = node => {
    fireEvent.touchStart(node, { touches: [{ clientX: 250, clientY: 120 }] });
    fireEvent.touchEnd(node, { changedTouches: [{ clientX: 150, clientY: 124 }] });
  };

  it('does not close the drawer when a left flick starts on a swipeable row', async () => {
    const { props } = await mount([thread('a'), thread('b')]);
    flick(target('a'));
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('still closes on a left flick elsewhere in the drawer', async () => {
    const { props } = await mount([thread('a'), thread('b')]);
    flick(document.querySelector('.mobile-drawer-header-modern'));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('still closes on a left flick over a row that cannot swipe', async () => {
    const { props } = await mount([thread('a'), thread('b')], { onPinSession: undefined, onUnpinSession: undefined, onArchiveSession: undefined, onUnarchiveSession: undefined, onUpdateThreadMetadata: undefined });
    flick(target('a'));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});
