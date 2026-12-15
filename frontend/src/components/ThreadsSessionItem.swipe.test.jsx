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
  bubbles: true, cancelable: true, pointerId: 7, pointerType, isPrimary: true, button: 0, buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1, clientX: x, clientY: y,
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
const FULL_LEFT = [250, 230, 150, 60, 5];
const PARTIAL_LEFT = [250, 230, 190, 150];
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

  it.each(['v4', 'claude', 'codex'])('wraps up a %s thread the server says can be wrapped up, and offers Undo through the notice', async runtime => {
    const { onArchive, onUpdateThreadMetadata, onNotice } = renderItem({ session: session('ss-work', { runtime, status: 'idle', threadLifecycle: settleable }) });
    drag(selectButton(), PARTIAL_LEFT);
    expect(await screen.findByRole('button', { name: 'Wrap up' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Later' })).toBeInTheDocument();
    drag(selectButton(), FULL_LEFT);
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { settled: true }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
    const notice = onNotice.mock.calls[0][0];
    expect({ message: notice.message, actionLabel: notice.actionLabel, ms: notice.ms, archived: onArchive.mock.calls.length }).toEqual({ message: 'Thread wrapped up', actionLabel: 'Undo', ms: 5000, archived: 0 });
    notice.onAction();
    expect(onUpdateThreadMetadata).toHaveBeenLastCalledWith('ss-work', { settled: false });
  });

  it('shows Later and an honest Archive when the server cannot wrap the thread up', async () => {
    const lifecycle = { supported: true, settlementSupported: false, settled: false, canSettle: false, requiresAttention: false };
    const { onArchive } = renderItem({ session: session('ss-claude', { runtime: 'claude', status: 'idle', threadLifecycle: lifecycle }) });
    drag(selectButton(), PARTIAL_LEFT);
    expect(await screen.findByRole('button', { name: 'Archive' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Later' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Wrap up' })).not.toBeInTheDocument();
    expect(onArchive).not.toHaveBeenCalled();
  });

  it('keeps a plain terminal session to the single Archive button', async () => {
    renderItem();
    drag(selectButton(), SHORT_LEFT);
    await screen.findByRole('button', { name: 'Archive' });
    expect(screen.queryByRole('button', { name: 'Later' })).not.toBeInTheDocument();
  });

  it('holds two buttons open, and Later opens the menu without leaving the row', async () => {
    const { onUpdateThreadMetadata } = renderItem({ session: session('ss-work', { runtime: 'codex', status: 'idle', threadLifecycle: settleable }) });
    const select = selectButton();
    drag(select, PARTIAL_LEFT);
    fireEvent.click(await screen.findByRole('button', { name: 'Later' }));
    expect(await screen.findByRole('menu', { name: 'Bring it back' })).toBeInTheDocument();
    expect({ phase: shellOf(select).dataset.phase, transform: rowOf(select).style.transform, calls: onUpdateThreadMetadata.mock.calls.length }).toEqual({ phase: 'open', transform: 'translate3d(-160px,0,0)', calls: 0 });
  });

  it('slides the row out and sends the chosen time from Later, with a 5 second Undo', async () => {
    const { onUpdateThreadMetadata, onNotice } = renderItem({ session: session('ss-work', { runtime: 'claude', status: 'idle', threadLifecycle: settleable }) });
    drag(selectButton(), PARTIAL_LEFT);
    fireEvent.click(await screen.findByRole('button', { name: 'Later' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /In 1 hour/ }));
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { snoozeForSeconds: 3600 }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
    const notice = onNotice.mock.calls[0][0];
    expect({ message: notice.message.startsWith('Back later'), actionLabel: notice.actionLabel, ms: notice.ms }).toEqual({ message: true, actionLabel: 'Undo', ms: 5000 });
    notice.onAction();
    expect(onUpdateThreadMetadata).toHaveBeenLastCalledWith('ss-work', { wakeSnooze: true });
  });

  it('still lets a running thread go Later, but blocks Wrap up and Archive', async () => {
    const { onUpdateThreadMetadata, onNotice } = renderItem({ isBusy: true, session: session('ss-work', { runtime: 'claude', status: 'running', threadLifecycle: { ...settleable, canSettle: false } }) });
    drag(selectButton(), PARTIAL_LEFT);
    fireEvent.click(await screen.findByRole('button', { name: 'Archive' }));
    expect(onNotice).toHaveBeenCalledWith({ message: 'Stop the thread first' });
    drag(selectButton(), PARTIAL_LEFT);
    fireEvent.click(await screen.findByRole('button', { name: 'Later' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /In 3 hours/ }));
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { snoozeForSeconds: 10800 }));
  });

  it('brings a Later thread back with one button, and tags the row with its tab', async () => {
    const lifecycle = { supported: true, snoozed: true, snoozedUntilMs: Date.now() + 3600000, requiresAttention: false };
    const { onUpdateThreadMetadata } = renderItem({ shelfKind: 'later', session: session('ss-work', { runtime: 'claude', status: 'idle', threadLifecycle: lifecycle }) });
    expect(document.querySelector('.threads-shelf-tag').textContent).toBe('Later');
    drag(selectButton(), PARTIAL_LEFT);
    expect(screen.queryByRole('button', { name: 'Later' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back' }));
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { wakeSnooze: true }));
  });

  it('re-opens with the new buttons when the thread is wrapped up while held open', async () => {
    const { rerender, onArchive } = renderItem({ session: session('ss-work', { runtime: 'claude', status: 'idle', threadLifecycle: settleable }) });
    const select = selectButton();
    drag(select, PARTIAL_LEFT);
    await screen.findByRole('button', { name: 'Wrap up' });
    rerender(<ThreadsSessionItem session={session('ss-work', { runtime: 'claude', status: 'idle', threadLifecycle: { ...settleable, snoozed: true } })} onArchive={onArchive} onNotice={vi.fn()} onSelect={vi.fn()} />);
    expect(shellOf(selectButton()).dataset.phase).toBe('idle');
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

describe('dragging a row sideways with the mouse', () => {
  const reorder = () => ({ draggable: true, dragging: false, dropMark: null, canMoveUp: false, canMoveDown: false, onMove: vi.fn(), onDragStart: vi.fn(), onDragOver: vi.fn(), onDragLeave: vi.fn(), onDrop: vi.fn(), onDragEnd: vi.fn() });
  const mouse = (node, type, x, y = 100) => pointer(node, type, x, y, 'mouse');
  const wait = ms => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
  // The order a real browser reports: press, one small move, then the native dragstart, then the rest of the drag.
  function sidewaysDrag(node, row, xs, { release = true } = {}) {
    mouse(node, 'pointerdown', xs[0]);
    mouse(node, 'pointermove', xs[1]);
    const accepted = fireEvent.dragStart(row);
    xs.slice(2).forEach(x => mouse(node, 'pointermove', x));
    if (release) mouse(node, 'pointerup', xs.at(-1));
    return accepted;
  }

  it('archives on a long drag left, cancelling the native drag so reorder never starts', async () => {
    const dnd = reorder();
    const { onArchive, onSelect } = renderItem({ reorder: dnd });
    const select = selectButton();
    const accepted = sidewaysDrag(select, rowOf(select), [250, 246, 230, 180, 120, 70]);
    fireEvent.click(select);
    await waitFor(() => expect(onArchive).toHaveBeenCalledWith('session-1', { via: 'swipe' }));
    expect({ accepted, starts: dnd.onDragStart.mock.calls.length, selected: onSelect.mock.calls.length, archived: onArchive.mock.calls.length }).toEqual({ accepted: false, starts: 0, selected: 0, archived: 1 });
  });

  it('shows the action label under the row while it follows the pointer', () => {
    renderItem({ reorder: reorder() });
    const select = selectButton();
    sidewaysDrag(select, rowOf(select), [250, 246, 220, 200], { release: false });
    expect({ phase: shellOf(select).dataset.phase, transform: rowOf(select).style.transform, label: screen.getByRole('button', { name: 'Archive' }).textContent }).toEqual({ phase: 'swiping', transform: 'translate3d(-46px,0,0)', label: 'Archive' });
  });

  it('pins on a long drag right', async () => {
    const { onPin, onArchive } = renderItem({ reorder: reorder() });
    const select = selectButton();
    sidewaysDrag(select, rowOf(select), [40, 44, 90, 150, 220]);
    await waitFor(() => expect(onPin).toHaveBeenCalledWith('session-1'));
    expect(onArchive).not.toHaveBeenCalled();
  });

  it('springs back on a tiny drag and the click that follows does not open the thread', async () => {
    const { onArchive, onSelect } = renderItem({ reorder: reorder() });
    const select = selectButton();
    sidewaysDrag(select, rowOf(select), [250, 246, 236]);
    fireEvent.click(select);
    await waitFor(() => expect(shellOf(select).dataset.phase).toBe('idle'));
    expect({ archived: onArchive.mock.calls.length, selected: onSelect.mock.calls.length, transform: rowOf(select).style.transform, actions: screen.queryAllByRole('button', { name: 'Archive' }).length }).toEqual({ archived: 0, selected: 0, transform: '', actions: 0 });
  });

  it('opens on a medium drag like the touch swipe, and a click on the open row only closes it', async () => {
    const { onArchive, onSelect } = renderItem({ reorder: reorder() });
    const select = selectButton();
    sidewaysDrag(select, rowOf(select), [250, 246, 215, 185]);
    expect(shellOf(select).dataset.phase).toBe('open');
    fireEvent.click(select);
    expect({ archived: onArchive.mock.calls.length, selected: onSelect.mock.calls.length }).toEqual({ archived: 0, selected: 0 });
  });

  it('opens the thread on a click after the swipe-click window has passed', async () => {
    const { onSelect } = renderItem({ reorder: reorder() });
    const select = selectButton();
    sidewaysDrag(select, rowOf(select), [250, 246, 236]);
    await waitFor(() => expect(shellOf(select).dataset.phase).toBe('idle'));
    await wait(400);
    mouse(select, 'pointerdown', 100);
    mouse(select, 'pointerup', 100);
    fireEvent.click(select);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('lets a vertical drag start reorder and never swipes', () => {
    const dnd = reorder();
    const { onArchive } = renderItem({ reorder: dnd });
    const select = selectButton();
    mouse(select, 'pointerdown', 250, 100);
    mouse(select, 'pointermove', 251, 104);
    const accepted = fireEvent.dragStart(rowOf(select));
    mouse(select, 'pointermove', 150, 140);
    expect({ accepted, starts: dnd.onDragStart.mock.calls.length, archived: onArchive.mock.calls.length, phase: shellOf(select).dataset.phase, transform: rowOf(select).style.transform }).toEqual({ accepted: true, starts: 1, archived: 0, phase: 'idle', transform: '' });
  });

  it.each([
    ['a diagonal start', 254, 104],
    ['no movement yet', 250, 100],
    ['a mostly vertical start', 252, 106],
  ])('leaves %s to reorder', (_name, x, y) => {
    const dnd = reorder();
    renderItem({ reorder: dnd });
    const select = selectButton();
    mouse(select, 'pointerdown', 250, 100);
    mouse(select, 'pointermove', x, y);
    expect(fireEvent.dragStart(rowOf(select))).toBe(true);
    expect({ starts: dnd.onDragStart.mock.calls.length, phase: shellOf(select).dataset.phase }).toEqual({ starts: 1, phase: 'idle' });
  });

  it('swipes a row that cannot be reordered once the drag is clearly sideways', async () => {
    const { onArchive } = renderItem();
    const select = selectButton();
    mouse(select, 'pointerdown', 250);
    [240, 220, 170, 120, 70].forEach(x => mouse(select, 'pointermove', x));
    mouse(select, 'pointerup', 70);
    await waitFor(() => expect(onArchive).toHaveBeenCalledTimes(1));
  });

  it('ignores a vertical drag on a row that cannot be reordered', () => {
    const { onArchive, onSelect } = renderItem();
    const select = selectButton();
    mouse(select, 'pointerdown', 150, 100);
    mouse(select, 'pointermove', 152, 140);
    mouse(select, 'pointermove', 100, 190);
    mouse(select, 'pointerup', 100, 190);
    expect({ archived: onArchive.mock.calls.length, phase: shellOf(select).dataset.phase, transform: rowOf(select).style.transform }).toEqual({ archived: 0, phase: 'idle', transform: '' });
    fireEvent.click(select);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('selects the thread on a plain click and opens the actions menu from the button', async () => {
    const { onSelect } = renderItem({ reorder: reorder() });
    const select = selectButton();
    mouse(select, 'pointerdown', 100);
    mouse(select, 'pointermove', 101);
    mouse(select, 'pointerup', 101);
    fireEvent.click(select);
    expect(onSelect).toHaveBeenCalledTimes(1);
    const more = screen.getByRole('button', { name: 'Thread actions for Old title' });
    mouse(more, 'pointerdown', 280);
    mouse(more, 'pointerup', 280);
    fireEvent.click(more);
    expect(await screen.findByRole('menu')).toBeInTheDocument();
  });

  it('does not swipe from a press inside the rename box', () => {
    const { onArchive } = renderItem({ reorder: reorder() });
    fireEvent.doubleClick(selectButton());
    const input = screen.getByRole('textbox', { name: 'Thread title' });
    mouse(input, 'pointerdown', 250);
    mouse(input, 'pointermove', 246);
    mouse(input, 'pointermove', 150);
    mouse(input, 'pointerup', 150);
    expect({ archived: onArchive.mock.calls.length, phase: shellOf(input).dataset.phase }).toEqual({ archived: 0, phase: 'idle' });
  });

  it('forgets a press released outside the row, so later hovering does not drag it', () => {
    renderItem();
    const select = selectButton();
    mouse(select, 'pointerdown', 250);
    mouse(select, 'pointermove', 245);
    fireEvent(select, new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 40, clientY: 100 }));
    expect({ phase: shellOf(select).dataset.phase, transform: rowOf(select).style.transform }).toEqual({ phase: 'idle', transform: '' });
  });

  it('does not select text while the row is being dragged', () => {
    renderItem({ reorder: reorder() });
    const select = selectButton();
    const atRest = fireEvent(select, new Event('selectstart', { bubbles: true, cancelable: true }));
    sidewaysDrag(select, rowOf(select), [250, 246, 220], { release: false });
    const swiping = fireEvent(select, new Event('selectstart', { bubbles: true, cancelable: true }));
    expect({ atRest, swiping }).toEqual({ atRest: true, swiping: false });
  });

  it('puts the row back when the window loses focus mid-drag', async () => {
    const { onSelect } = renderItem({ reorder: reorder() });
    const select = selectButton();
    sidewaysDrag(select, rowOf(select), [250, 246, 220], { release: false });
    fireEvent.blur(window);
    await waitFor(() => expect(shellOf(select).dataset.phase).toBe('idle'));
    fireEvent.click(select);
    expect({ transform: rowOf(select).style.transform, selected: onSelect.mock.calls.length }).toEqual({ transform: '', selected: 1 });
  });

  it('wraps a thread up and offers Undo, like the touch swipe', async () => {
    const { onUpdateThreadMetadata, onNotice } = renderItem({ reorder: reorder(), session: session('ss-work', { runtime: 'claude', status: 'idle', threadLifecycle: settleable }) });
    const select = selectButton();
    sidewaysDrag(select, rowOf(select), [250, 246, 190, 100, 20]);
    await waitFor(() => expect(onUpdateThreadMetadata).toHaveBeenCalledWith('ss-work', { settled: true }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
    expect(onNotice.mock.calls[0][0]).toMatchObject({ message: 'Thread wrapped up', actionLabel: 'Undo' });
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
