import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ThreadsSessionItem from './ThreadsSessionItem';
import ThreadsSidebar from './ThreadsSidebar';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ apiFetch }));
vi.mock('../contexts/ThemeContext', () => ({ useTheme: () => ({ theme: 'dark', toggleTheme: vi.fn() }) }));

const ROW_WIDTH = 300;
const session = (id = 'session-1', extra = {}, thread = {}) => ({ id, title: 'Old title', createdAt: '2026-03-05T18:00:00.000Z', thread: { topic: 'Old title', projectPath: '/repo', ...thread }, ...extra });
const settleable = { supported: true, settlementSupported: true, settled: false, canSettle: true, requiresAttention: false };

const pointer = (node, type, x, y = 100, pointerType = 'touch') => fireEvent(node, new PointerEvent(type, {
  bubbles: true, cancelable: true, pointerId: 7, pointerType, isPrimary: true, button: 0, clientX: x, clientY: y,
}));
const drag = (node, xs, { y = 100, release = true, pointerType } = {}) => {
  pointer(node, 'pointerdown', xs[0], y, pointerType);
  xs.slice(1).forEach(x => pointer(node, 'pointermove', x, y, pointerType));
  if (release) pointer(node, 'pointerup', xs.at(-1), y, pointerType);
};
const selectButton = (name = 'Old title') => screen.getByRole('button', { name: `Select ${name}` });
const shellOf = node => node.closest('.threads-swipe');
const rowOf = node => node.closest('.threads-session-item');
const FAR_LEFT = [250, 230, 180, 120, 70];
const SHORT_LEFT = [250, 230, 190, 170];
const FAR_RIGHT = [40, 60, 120, 180, 220];

function renderItem(props = {}) {
  const handlers = { onSelect: vi.fn(), onPin: vi.fn(), onUnpin: vi.fn(), onArchive: vi.fn().mockResolvedValue(true), onUnarchive: vi.fn(), onUpdateThreadMetadata: vi.fn().mockResolvedValue({}), onNotice: vi.fn() };
  const view = render(<ThreadsSessionItem session={session()} {...handlers} {...props} />);
  return { ...handlers, ...view };
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: ROW_WIDTH, bottom: 40, width: ROW_WIDTH, height: 40, toJSON() {} }));
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('swiping a thread row', () => {
  it('archives on a long swipe left, once, after the row has slid out', async () => {
    const { onArchive, onSelect } = renderItem();
    const select = selectButton();
    drag(select, FAR_LEFT);
    expect(onArchive).not.toHaveBeenCalled();
    await waitFor(() => expect(onArchive).toHaveBeenCalledTimes(1));
    expect(onArchive).toHaveBeenCalledWith('session-1', { via: 'swipe' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('leaves a short swipe open with a tappable Archive action, and tapping it archives', async () => {
    const { onArchive } = renderItem();
    drag(selectButton(), SHORT_LEFT);
    const archive = await screen.findByRole('button', { name: 'Archive' });
    expect(onArchive).not.toHaveBeenCalled();
    expect(shellOf(selectButton()).dataset.phase).toBe('open');
    fireEvent.click(archive);
    await waitFor(() => expect(onArchive).toHaveBeenCalledTimes(1));
  });

  it('closes an open row when tapping elsewhere or swiping back', async () => {
    renderItem();
    drag(selectButton(), SHORT_LEFT);
    expect(shellOf(selectButton()).dataset.phase).toBe('open');
    pointer(document.body, 'pointerdown', 10);
    await waitFor(() => expect(shellOf(selectButton()).dataset.phase).toBe('idle'));
    drag(selectButton(), SHORT_LEFT);
    expect(shellOf(selectButton()).dataset.phase).toBe('open');
    drag(selectButton(), [100, 120, 160, 200, 240]);
    await waitFor(() => expect(shellOf(selectButton()).dataset.phase).toBe('idle'));
    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();
  });

  it('does not select the thread when the tap lands on an open row', async () => {
    const { onSelect } = renderItem();
    drag(selectButton(), SHORT_LEFT);
    pointer(selectButton(), 'pointerdown', 20);
    pointer(selectButton(), 'pointerup', 20);
    fireEvent.click(selectButton());
    expect(onSelect).not.toHaveBeenCalled();
    await waitFor(() => expect(shellOf(selectButton()).dataset.phase).toBe('idle'));
  });

  it('toggles pin on a long swipe right, and unpin when pinned, without a toast', async () => {
    const { onPin, onUnpin, onNotice, rerender, ...rest } = renderItem();
    drag(selectButton(), FAR_RIGHT);
    await waitFor(() => expect(onPin).toHaveBeenCalledWith('session-1'));
    rerender(<ThreadsSessionItem session={session('session-1', {}, { pinned: true })} onSelect={vi.fn()} onPin={onPin} onUnpin={onUnpin} onArchive={rest.onArchive} onNotice={onNotice} />);
    drag(selectButton(), FAR_RIGHT);
    await waitFor(() => expect(onUnpin).toHaveBeenCalledWith('session-1'));
    expect({ pins: onPin.mock.calls.length, notices: onNotice.mock.calls.length }).toEqual({ pins: 1, notices: 0 });
  });

  it('labels the right-hand action Unpin for a pinned thread', () => {
    renderItem({ session: session('session-1', {}, { pinned: true }) });
    drag(selectButton(), [40, 60, 90, 110], { release: true });
    expect(screen.getByRole('button', { name: 'Unpin' })).toBeInTheDocument();
  });

  it('ignores vertical movement', () => {
    const { onArchive, onPin } = renderItem();
    const select = selectButton();
    pointer(select, 'pointerdown', 150, 100);
    pointer(select, 'pointermove', 152, 140);
    pointer(select, 'pointermove', 140, 190);
    pointer(select, 'pointerup', 140, 190);
    expect({ archived: onArchive.mock.calls.length, pinned: onPin.mock.calls.length, phase: shellOf(select).dataset.phase, transform: rowOf(select).style.transform }).toEqual({ archived: 0, pinned: 0, phase: 'idle', transform: '' });
  });

  it('does not start a swipe for a mouse drag', () => {
    const { onArchive } = renderItem();
    drag(selectButton(), FAR_LEFT, { pointerType: 'mouse' });
    expect({ archived: onArchive.mock.calls.length, phase: shellOf(selectButton()).dataset.phase }).toEqual({ archived: 0, phase: 'idle' });
  });

  it('springs back with a shake and a notice when the thread is running, and still pins', async () => {
    const { onArchive, onPin, onNotice } = renderItem({ isBusy: true });
    drag(selectButton(), FAR_LEFT);
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith({ message: 'Stop the thread first' }));
    expect(shellOf(selectButton()).dataset.shake).toBe('true');
    await waitFor(() => expect(shellOf(selectButton()).dataset.phase).toBe('idle'));
    drag(selectButton(), FAR_RIGHT);
    await waitFor(() => expect(onPin).toHaveBeenCalledTimes(1));
    expect(onArchive).not.toHaveBeenCalled();
  });

  it('does not archive a running thread from the open Archive button either', async () => {
    const { onArchive, onNotice } = renderItem({ isBusy: true });
    drag(selectButton(), SHORT_LEFT);
    fireEvent.click(await screen.findByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith({ message: 'Stop the thread first' }));
    expect(onArchive).not.toHaveBeenCalled();
  });

  it('settles a thread the menu would offer Settle for, and offers Undo through the notice', async () => {
    const { onArchive, onUpdateThreadMetadata, onNotice } = renderItem({ session: session('ss-work', { runtime: 'v4', status: 'idle', threadLifecycle: settleable }) });
    drag(selectButton(), SHORT_LEFT);
    expect(await screen.findByRole('button', { name: 'Settle' })).toBeInTheDocument();
    drag(selectButton(), [250, 230, 150, 70]);
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { settled: true }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
    const notice = onNotice.mock.calls[0][0];
    expect({ message: notice.message, actionLabel: notice.actionLabel, archived: onArchive.mock.calls.length }).toEqual({ message: 'Thread settled', actionLabel: 'Undo', archived: 0 });
    notice.onAction();
    expect(onUpdateThreadMetadata).toHaveBeenLastCalledWith('ss-work', { settled: false });
  });

  it('offers Unarchive instead on an archived thread', async () => {
    const { onUnarchive, onArchive } = renderItem({ session: session('session-1', {}, { archived: true }) });
    drag(selectButton(), SHORT_LEFT);
    fireEvent.click(await screen.findByRole('button', { name: 'Unarchive' }));
    await waitFor(() => expect(onUnarchive).toHaveBeenCalledWith('session-1'));
    expect(onArchive).not.toHaveBeenCalled();
  });

  it('puts the row back when archiving fails', async () => {
    const onArchive = vi.fn().mockResolvedValue(false);
    renderItem({ onArchive });
    drag(selectButton(), FAR_LEFT);
    await waitFor(() => expect(onArchive).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(shellOf(selectButton()).dataset.phase).toBe('idle'));
    expect(shellOf(selectButton()).style.height).toBe('');
  });

  it('runs the action straight away under reduced motion', () => {
    global.matchMedia = query => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} });
    const { onArchive } = renderItem();
    drag(selectButton(), FAR_LEFT);
    expect(onArchive).toHaveBeenCalledTimes(1);
    global.matchMedia = query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  });

  it('opens one row at a time', async () => {
    render(<><ThreadsSessionItem session={session('a', { title: 'Alpha' }, { topic: 'Alpha' })} onArchive={vi.fn()} onPin={vi.fn()} /><ThreadsSessionItem session={session('b', { title: 'Bravo' }, { topic: 'Bravo' })} onArchive={vi.fn()} onPin={vi.fn()} /></>);
    drag(selectButton('Alpha'), SHORT_LEFT);
    expect(shellOf(selectButton('Alpha')).dataset.phase).toBe('open');
    drag(selectButton('Bravo'), SHORT_LEFT);
    await waitFor(() => expect(shellOf(selectButton('Alpha')).dataset.phase).toBe('idle'));
    expect(shellOf(selectButton('Bravo')).dataset.phase).toBe('open');
  });
});

describe('swiping next to native drag', () => {
  const reorder = () => ({ draggable: true, dragging: false, dropMark: null, canMoveUp: false, canMoveDown: false, onMove: vi.fn(), onDragStart: vi.fn(), onDragOver: vi.fn(), onDragLeave: vi.fn(), onDrop: vi.fn(), onDragEnd: vi.fn() });

  it('keeps a draggable row draggable at rest', () => {
    renderItem({ reorder: reorder() });
    expect(rowOf(selectButton()).getAttribute('draggable')).toBe('true');
  });

  it('never fires onDragStart for a row that is being swiped or is open, and stops being draggable', () => {
    const dnd = reorder();
    renderItem({ reorder: dnd });
    const select = selectButton();
    pointer(select, 'pointerdown', 250);
    pointer(select, 'pointermove', 230);
    pointer(select, 'pointermove', 200);
    const mid = fireEvent.dragStart(rowOf(select));
    const draggableMid = rowOf(select).getAttribute('draggable');
    pointer(select, 'pointermove', 170);
    pointer(select, 'pointerup', 170);
    const open = fireEvent.dragStart(rowOf(select));
    expect({ mid, open, draggableMid, draggableOpen: rowOf(select).getAttribute('draggable'), starts: dnd.onDragStart.mock.calls.length, phase: shellOf(select).dataset.phase }).toEqual({ mid: false, open: false, draggableMid: null, draggableOpen: null, starts: 0, phase: 'open' });
  });

  it('lets a plain drag-start through when nothing is swiping', () => {
    const dnd = reorder();
    renderItem({ reorder: dnd });
    fireEvent.dragStart(rowOf(selectButton()));
    expect(dnd.onDragStart).toHaveBeenCalledTimes(1);
  });

  it('clears any stale reorder drag state when a swipe begins', () => {
    const dnd = reorder();
    renderItem({ reorder: dnd });
    drag(selectButton(), SHORT_LEFT);
    expect(dnd.onDragEnd).toHaveBeenCalled();
  });
});

describe('teardown leaves nothing behind', () => {
  const wait = ms => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

  it('does not swallow the next tap after swiping an open row closed', async () => {
    const { onSelect } = renderItem();
    drag(selectButton(), SHORT_LEFT);
    drag(selectButton(), [100, 120, 160, 200, 240]);
    await waitFor(() => expect(shellOf(selectButton()).dataset.phase).toBe('idle'));
    await wait(400);
    fireEvent.click(selectButton());
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('keeps the action and stays swiping when a new swipe starts while the row is still closing', async () => {
    renderItem();
    drag(selectButton(), [250, 230, 215]);
    expect(shellOf(selectButton()).dataset.phase).toBe('closing');
    pointer(selectButton(), 'pointerdown', 250);
    pointer(selectButton(), 'pointermove', 230);
    pointer(selectButton(), 'pointermove', 190);
    await wait(320);
    expect({ phase: shellOf(selectButton()).dataset.phase, action: Boolean(screen.queryByRole('button', { name: 'Archive' })), draggable: rowOf(selectButton()).getAttribute('draggable') }).toEqual({ phase: 'swiping', action: true, draggable: null });
    pointer(selectButton(), 'pointerup', 150);
    expect(shellOf(selectButton()).dataset.phase).toBe('open');
  });

  it('selects the thread on the next click after a window blur mid-swipe', async () => {
    const { onSelect } = renderItem();
    pointer(selectButton(), 'pointerdown', 250);
    pointer(selectButton(), 'pointermove', 230);
    pointer(selectButton(), 'pointermove', 190);
    fireEvent.blur(window);
    await waitFor(() => expect(shellOf(selectButton()).dataset.phase).toBe('idle'));
    fireEvent.click(selectButton());
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe('clearing the offset', () => {
  it.each([
    ['pointercancel', select => pointer(select, 'pointercancel', 200)],
    ['window blur', () => fireEvent.blur(window)],
  ])('removes the visual offset on %s', async (_name, interrupt) => {
    renderItem();
    const select = selectButton();
    pointer(select, 'pointerdown', 250);
    pointer(select, 'pointermove', 230);
    pointer(select, 'pointermove', 200);
    expect(rowOf(select).style.transform).toMatch(/translate3d\(-/);
    interrupt(select);
    expect(rowOf(select).style.transform).toBe('');
    await waitFor(() => expect(shellOf(select).dataset.phase).toBe('idle'));
    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();
  });

  it('resets the offset when the row is re-rendered as another thread', async () => {
    const { rerender, onArchive } = renderItem();
    drag(selectButton(), SHORT_LEFT);
    expect(shellOf(selectButton()).dataset.phase).toBe('open');
    rerender(<ThreadsSessionItem session={session('session-2')} onArchive={onArchive} onPin={vi.fn()} />);
    expect({ phase: shellOf(selectButton()).dataset.phase, transform: rowOf(selectButton()).style.transform }).toEqual({ phase: 'idle', transform: '' });
  });
});

describe('two-finger trackpad swipe', () => {
  const wheel = (node, deltaX, deltaY = 0) => fireEvent.wheel(node, { deltaX, deltaY, deltaMode: 0 });

  it('archives after a long sideways wheel gesture ends, and blocks the browser back swipe', async () => {
    const { onArchive } = renderItem();
    const select = selectButton();
    const results = [];
    for (let i = 0; i < 20; i += 1) results.push(wheel(select, 10));
    expect(results.every(notPrevented => notPrevented === false)).toBe(true);
    expect(onArchive).not.toHaveBeenCalled();
    await waitFor(() => expect(onArchive).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });

  it('opens on a short gesture', async () => {
    const { onArchive } = renderItem();
    const select = selectButton();
    for (let i = 0; i < 8; i += 1) wheel(select, 10);
    await waitFor(() => expect(shellOf(select).dataset.phase).toBe('open'), { timeout: 2000 });
    expect(onArchive).not.toHaveBeenCalled();
  });

  it('does nothing for a mostly vertical gesture', async () => {
    const { onArchive } = renderItem();
    const select = selectButton();
    const results = [];
    for (let i = 0; i < 10; i += 1) results.push(wheel(select, 3, 20));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
    expect({ results: results.every(Boolean), phase: shellOf(select).dataset.phase, archived: onArchive.mock.calls.length }).toEqual({ results: true, phase: 'idle', archived: 0 });
  });

  it('follows the fingers to the right for Pin', async () => {
    const { onPin } = renderItem();
    for (let i = 0; i < 20; i += 1) wheel(selectButton(), -10);
    await waitFor(() => expect(onPin).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });
});

describe('the sidebar toast', () => {
  const sidebarProps = (sessions, overrides = {}) => ({
    isCollapsed: false, workspacePath: '/repo', onToggle: vi.fn(), projects: [], sessionActivity: {}, activeSessionId: 'none',
    sessionsGroupedByProject: [{ projectName: 'Repo', projectPath: '/repo', sessions }],
    pinnedSessions: [], archivedSessions: [],
    onSelectSession: vi.fn(), onPinSession: vi.fn(), onUnpinSession: vi.fn(), onArchiveSession: vi.fn().mockResolvedValue(true), onUnarchiveSession: vi.fn(),
    onTopicChange: vi.fn(), onCloseSession: vi.fn(), onCreateSession: vi.fn(), onCloseProject: vi.fn(), onAddProject: vi.fn(),
    onOpenSettings: vi.fn(), onOpenBookmarks: vi.fn(), onOpenNotes: vi.fn(), onTogglePreview: vi.fn(), onToggleFileManager: vi.fn(), logout: vi.fn(),
    ...overrides,
  });
  const thread = id => ({ id, title: id, cwd: '/repo', updatedAt: '2026-03-05T18:00:00.000Z', thread: { topic: id, projectPath: '/repo' } });

  beforeEach(() => {
    apiFetch.mockReset();
    apiFetch.mockImplementation(async url => ({ ok: true, status: 200, json: async () => (url === '/api/thread-order' ? { revision: 1, projects: {} } : url === '/api/thread-lineage' ? { links: [] } : url.startsWith('/api/workspace/tasks') ? { tasks: [], schedules: [] } : url.startsWith('/api/workspace/git') ? { branches: {} } : []) }));
  });

  it('shows a Thread archived toast with Undo that restores the thread', async () => {
    const props = sidebarProps([thread('a'), thread('b')]);
    render(<ThreadsSidebar {...props} />);
    drag(screen.getByRole('button', { name: 'Select a' }), FAR_LEFT);
    await waitFor(() => expect(props.onArchiveSession).toHaveBeenCalledWith('a'));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(props.onUnarchiveSession).toHaveBeenCalledWith('a');
    expect(screen.queryByText('Thread archived')).not.toBeInTheDocument();
  });

  it('shows the toast as a status message and removes it after five seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const props = sidebarProps([thread('a')]);
    render(<ThreadsSidebar {...props} />);
    drag(screen.getByRole('button', { name: 'Select a' }), FAR_LEFT);
    expect(await screen.findByText('Thread archived')).toBeInTheDocument();
    expect(screen.getByText('Thread archived').closest('[role="status"]')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(4000); });
    expect(screen.getByText('Thread archived')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1500); });
    expect(screen.queryByText('Thread archived')).not.toBeInTheDocument();
  });

  it('keeps the menu Archive toast as it was', async () => {
    const props = sidebarProps([thread('a')]);
    render(<ThreadsSidebar {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thread actions for a' }));
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' })); });
    expect(props.onArchiveSession).toHaveBeenCalledWith('a');
    expect(await screen.findByText('Thread archived')).toBeInTheDocument();
  });

  it('tells you to stop a running thread first', async () => {
    const props = sidebarProps([thread('a')], { sessionActivity: { a: { isBusy: true, busySince: Date.now() } } });
    render(<ThreadsSidebar {...props} />);
    drag(screen.getByRole('button', { name: 'Select a' }), FAR_LEFT);
    expect(await screen.findByText('Stop the thread first')).toBeInTheDocument();
    expect(props.onArchiveSession).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });
});
