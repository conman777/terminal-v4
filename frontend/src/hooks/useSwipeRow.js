import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { COLLAPSE_AT_MS as FLY_COLLAPSE_AT_MS, COLLAPSE_MS as FLY_COLLAPSE_MS, GLIDE, findFlightTarget, landThreadReturn, launchFlight, takeThreadReturn } from '../utils/threadFlight';

export const ACTION_WIDTH = 88;
export const WHEEL_IDLE_MS = 120;
const LOCK_DISTANCE = 10;
const AXIS_RATIO = 1.5;
const COMMIT_FRACTION = 0.5;
const OPEN_FRACTION = 0.4;
const FLICK_VELOCITY = 0.8;
const PAIR_COMMIT_MARGIN = 28;
const PAIR_MAX_ROW_FRACTION = 0.62;
const NARROW_HOLD = 150;
const BACK_VELOCITY = 0.5;
const RESISTANCE = 0.35;
const SPRING = 'transform 200ms cubic-bezier(.2,.8,.2,1)';
const SLIDE_OUT_MS = 150;
const COLLAPSE_AT_MS = 110;
const COLLAPSE_MS = 180;
const SHAKE_MS = 360;
const FALLBACK_WIDTH = 280;

export function lockAxis(dx, dy, current = null) {
  if (current) return current;
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax > LOCK_DISTANCE && ax > AXIS_RATIO * ay) return 'x';
  if (ay > LOCK_DISTANCE) return 'y';
  return null;
}

// A native drag starts a few pixels into a mouse press, long before lockAxis has 10 px to judge. Only a start that
// is clearly sideways (same 1.5x rule) cancels the native drag; anything else, ties included, is left to reorder.
export function isSidewaysDrag(dx, dy) {
  return Math.abs(dx) > AXIS_RATIO * Math.abs(dy);
}

// A single button commits at half the row. Two held-open buttons would be reached before that on a narrow row,
// so a full swipe there must go clearly past them. On a narrow row the pair is also held at most 62% of the row wide.
export function holdWidth(rowWidth, wanted) {
  return wanted > ACTION_WIDTH ? Math.min(wanted, Math.max(ACTION_WIDTH, Math.round(rowWidth * PAIR_MAX_ROW_FRACTION))) : wanted;
}

export function commitThreshold(width, actionWidth = ACTION_WIDTH) {
  const half = width * COMMIT_FRACTION;
  return actionWidth > ACTION_WIDTH ? Math.max(half, actionWidth + PAIR_COMMIT_MARGIN) : half;
}

export function rubberBand(offset, width, threshold = width * COMMIT_FRACTION) {
  const magnitude = Math.abs(offset);
  if (magnitude <= threshold) return offset;
  const banded = Math.min(width, threshold + (magnitude - threshold) * RESISTANCE);
  return Math.sign(offset) * banded;
}

export function resolveRelease({ offset, width, velocity = 0, actionWidth = ACTION_WIDTH }) {
  const side = offset < 0 ? 'end' : 'start';
  const magnitude = Math.abs(offset);
  const toward = offset < 0 ? -velocity : velocity;
  const flickAt = actionWidth > ACTION_WIDTH ? actionWidth + 40 : ACTION_WIDTH;
  if (magnitude >= commitThreshold(width, actionWidth)) return { outcome: 'commit', side };
  if (magnitude >= flickAt && toward >= FLICK_VELOCITY) return { outcome: 'commit', side };
  if (toward <= -BACK_VELOCITY) return { outcome: 'close', side: null };
  if (magnitude >= actionWidth * OPEN_FRACTION) return { outcome: 'open', side };
  return { outcome: 'close', side: null };
}

export function wheelStep(state, { deltaX, deltaY, timeStamp }) {
  const started = !state || timeStamp - state.lastAt >= WHEEL_IDLE_MS;
  const base = started ? { x: 0, y: 0, axis: null, lockX: 0 } : state;
  let { x, y, axis, lockX } = base;
  if (axis === 'x') x -= deltaX;
  else if (axis !== 'y') {
    if (Math.abs(deltaX) >= Math.abs(deltaY)) x -= deltaX;
    y += Math.abs(deltaY);
    axis = lockAxis(x, y);
    if (axis === 'x') lockX = x;
  }
  return { x, y, axis, lockX, lastAt: timeStamp, fresh: started };
}

export function wheelGestureEnded(state, now) {
  return now - state.lastAt >= WHEEL_IDLE_MS;
}

export function prefersReducedMotion(win = typeof window === 'undefined' ? undefined : window) {
  return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

let openRowCloser = null;
function claimOpenRow(close) {
  if (openRowCloser && openRowCloser !== close) openRowCloser();
  openRowCloser = close;
}
function releaseOpenRow(close) {
  if (openRowCloser === close) openRowCloser = null;
}

const translate = offset => (offset ? `translate3d(${offset}px,0,0)` : '');

// `endDestination` names the tab a committed end swipe flies into ('later' or 'done'); `flightId` lets Undo fly the row back.
export function useSwipeRow({ enabled = true, mouse = false, canEnd = true, canStart = true, endBlocked = false, endWidth = ACTION_WIDTH, resetKey = '', endDestination = null, flightId = null, onCommit, onBlocked, onSwipeStart }) {
  const shellRef = useRef(null);
  const [phase, setPhase] = useState('idle');
  const [shake, setShake] = useState(false);
  const [armed, setArmed] = useState(false);
  const [side, setSide] = useState(null);
  const live = useRef({});
  live.current = { enabled, mouse, canEnd, canStart, endBlocked, endWidth, endDestination, flightId, onCommit, onBlocked, onSwipeStart, phase };
  const closeRef = useRef(null);
  const stableClose = useRef(null);
  if (!stableClose.current) stableClose.current = () => closeRef.current?.();
  const g = useRef({ gesture: null, rest: null, offset: 0, width: FALLBACK_WIDTH, timers: new Set(), swallowClick: 0, armed: false, engaged: false }).current;

  const rowOf = () => shellRef.current?.firstElementChild || null;
  const widthOf = side => (side === 'end' ? g.hold ?? live.current.endWidth : ACTION_WIDTH);
  const sideOffset = side => (side === 'end' ? -widthOf('end') : side === 'start' ? ACTION_WIDTH : 0);
  const later = (fn, ms) => {
    const id = setTimeout(() => { g.timers.delete(id); fn(); }, ms);
    g.timers.add(id);
    return id;
  };
  const clearTimers = () => { g.timers.forEach(clearTimeout); g.timers.clear(); };
  const cancelSettle = () => { if (g.settleTimer) { clearTimeout(g.settleTimer); g.timers.delete(g.settleTimer); g.settleTimer = null; } };

  // One teardown for every way an interaction can stop. A real release may still be followed by a click, so it
  // keeps swallowing clicks for a moment; a cancel, blur or reset is not, so the next click goes through.
  const endInteraction = ({ release = false } = {}) => {
    g.gesture = null;
    g.wheel = null;
    g.wheelSwiping = false;
    clearTimeout(g.wheelTimer);
    g.tapOnOpenUntil = 0;
    g.swallowClick = release ? Date.now() + 350 : 0;
  };

  const paint = (offset, animated) => {
    const row = rowOf();
    g.offset = offset;
    if (!row) return;
    row.style.transition = animated ? SPRING : 'none';
    row.style.transform = translate(offset);
  };

  const setArmedFlag = value => {
    if (g.armed === value) return;
    g.armed = value;
    setArmed(value);
    if (value) { try { navigator.vibrate?.(10); } catch { /* not supported */ } }
  };

  const settleTo = useCallback((side, done) => {
    const reduced = prefersReducedMotion();
    cancelSettle();
    g.rest = side;
    setArmedFlag(false);
    paint(sideOffset(side), !reduced);
    const finish = () => {
      const row = rowOf();
      if (row) row.style.willChange = '';
      if (!side) { g.engaged = false; setSide(null); setPhase('idle'); }
      done?.();
    };
    if (side) { setSide(side); setPhase('open'); claimOpenRow(stableClose.current); finish(); return; }
    releaseOpenRow(stableClose.current);
    setPhase('closing');
    if (reduced) finish(); else g.settleTimer = later(finish, 210);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  closeRef.current = () => { endInteraction({ release: true }); settleTo(null); };

  const reset = useCallback(() => {
    clearTimers();
    g.settleTimer = null;
    endInteraction();
    g.rest = null;
    g.armed = false;
    g.engaged = false;
    const shell = shellRef.current;
    const row = rowOf();
    if (row) { row.style.transform = ''; row.style.transition = ''; row.style.willChange = ''; }
    if (shell) { shell.style.height = ''; shell.style.marginBottom = ''; shell.style.transition = ''; shell.style.opacity = ''; }
    g.offset = 0;
    releaseOpenRow(stableClose.current);
    setArmed(false);
    setShake(false);
    setSide(null);
    setPhase('idle');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const flashBlocked = () => {
    live.current.onBlocked?.();
    setShake(true);
    later(() => setShake(false), SHAKE_MS);
  };

  const leave = (side, commit, destination) => {
    const shell = shellRef.current;
    const row = rowOf();
    const reduced = prefersReducedMotion();
    const target = side === 'end' && !reduced && row ? findFlightTarget(shell, destination ?? live.current.endDestination) : null;
    g.leaving = true;
    g.rest = null;
    setSide(side);
    setArmedFlag(false);
    releaseOpenRow(stableClose.current);
    setPhase('leaving');
    const run = async () => {
      let ok = true;
      try { ok = (await (commit || live.current.onCommit)?.(side)) !== false; } catch { ok = false; }
      if (!ok) restore();
    };
    if (reduced || !shell || !row) {
      if (shell) { shell.style.height = '0px'; shell.style.overflow = 'hidden'; }
      run();
      return;
    }
    const rect = shell.getBoundingClientRect();
    const height = rect.height;
    g.width = rect.width || g.width;
    const gap = parseFloat(getComputedStyle(shell.parentElement || shell).rowGap) || 0;
    // The row keeps its swiped look and flies into its tab, while the gap it leaves closes up underneath.
    if (target) {
      g.flight = launchFlight(shell, target, live.current.flightId);
      shell.style.height = `${height}px`;
      later(() => {
        shell.style.transition = `height ${FLY_COLLAPSE_MS}ms ${GLIDE}, margin-bottom ${FLY_COLLAPSE_MS}ms ${GLIDE}`;
        shell.style.height = '0px';
        shell.style.marginBottom = `${-gap}px`;
      }, FLY_COLLAPSE_AT_MS);
      later(run, FLY_COLLAPSE_AT_MS + FLY_COLLAPSE_MS);
      return;
    }
    row.style.transition = `transform ${SLIDE_OUT_MS}ms cubic-bezier(.4,0,.2,1)`;
    row.style.transform = translate(side === 'end' ? -g.width * 1.05 : g.width * 1.05);
    shell.style.height = `${height}px`;
    later(() => {
      shell.style.transition = `height ${COLLAPSE_MS}ms cubic-bezier(.2,.8,.2,1), margin-bottom ${COLLAPSE_MS}ms cubic-bezier(.2,.8,.2,1)`;
      shell.style.height = '0px';
      shell.style.marginBottom = `${-gap}px`;
    }, COLLAPSE_AT_MS);
    later(run, COLLAPSE_AT_MS + COLLAPSE_MS);
  };

  const restore = () => {
    const shell = shellRef.current;
    const row = rowOf();
    g.leaving = false;
    g.flight?.cancel();
    g.flight = null;
    if (shell) {
      shell.style.opacity = '';
      shell.style.transition = `height ${COLLAPSE_MS}ms cubic-bezier(.2,.8,.2,1), margin-bottom ${COLLAPSE_MS}ms cubic-bezier(.2,.8,.2,1)`;
      shell.style.height = '';
      shell.style.marginBottom = '';
    }
    if (row) { row.style.transition = SPRING; row.style.transform = ''; }
    g.offset = 0;
    later(() => { if (shell) { shell.style.transition = ''; } g.engaged = false; setSide(null); setPhase('idle'); }, 210);
  };

  const finishRelease = (offset, velocity) => {
    const { canEnd: end, canStart: start, endBlocked: blocked } = live.current;
    const decision = resolveRelease({ offset, width: g.width, velocity, actionWidth: widthOf(offset < 0 ? 'end' : 'start') });
    const allowed = decision.side === 'end' ? end : decision.side === 'start' ? start : true;
    if (!allowed || decision.outcome === 'close') { settleTo(null); return; }
    if (decision.outcome === 'open') { settleTo(decision.side); return; }
    if (decision.side === 'end' && blocked) { settleTo(null); flashBlocked(); return; }
    if (decision.side === 'start') {
      settleTo(null);
      live.current.onCommit?.('start');
      return;
    }
    leave(decision.side);
  };

  // `commit` replaces onCommit for this one leave, so a button can run a different action than a full swipe.
  // That other action is not the blocked end action, so it ignores `endBlocked`.
  const activate = (side, commit, destination) => {
    if (live.current.phase === 'leaving') return;
    if (side === 'end' && !commit && live.current.endBlocked) { settleTo(null); flashBlocked(); return; }
    if (side === 'start') { settleTo(null); live.current.onCommit?.('start'); return; }
    leave(side, commit, destination);
  };

  const follow = raw => {
    const { canEnd: end, canStart: start } = live.current;
    const allowed = raw < 0 ? end : start;
    const threshold = commitThreshold(g.width, widthOf(raw < 0 ? 'end' : 'start'));
    const shown = allowed ? rubberBand(raw, g.width, threshold) : Math.sign(raw) * Math.min(14, Math.abs(raw) * 0.2);
    paint(shown, false);
    setSide(raw < 0 ? 'end' : 'start');
    setArmedFlag(allowed && Math.abs(raw) >= threshold);
    return shown;
  };

  const beginSwipe = () => {
    const shell = shellRef.current;
    const row = rowOf();
    g.width = shell?.getBoundingClientRect().width || shell?.offsetWidth || FALLBACK_WIDTH;
    const hold = holdWidth(g.width, live.current.endWidth);
    g.hold = hold;
    shell?.style.setProperty('--swipe-hold', `${hold}px`);
    if (shell) shell.dataset.narrow = hold < NARROW_HOLD && live.current.endWidth > ACTION_WIDTH ? 'true' : '';
    cancelSettle();
    g.tapOnOpenUntil = 0;
    g.base = sideOffset(g.rest);
    g.engaged = true;
    if (row) row.style.willChange = 'transform';
    live.current.onSwipeStart?.();
    claimOpenRow(stableClose.current);
    setPhase('swiping');
  };

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return undefined;

    const swipeAllowed = () => live.current.enabled && (live.current.canEnd || live.current.canStart);

    const lockSwipe = (gesture, event, x) => {
      gesture.axis = 'x';
      gesture.originX = x;
      gesture.lastX = x;
      gesture.lastT = event.timeStamp;
      beginSwipe();
      try { shell.setPointerCapture?.(gesture.id); } catch { /* not capturable */ }
      g.swallowClick = Infinity;
      if (gesture.mouse) {
        const selection = window.getSelection?.();
        if (selection?.anchorNode && shell.contains(selection.anchorNode)) selection.removeAllRanges();
      }
    };

    const onPointerDown = event => {
      const cur = live.current;
      const isMouse = event.pointerType === 'mouse';
      if (isMouse) g.gesture = null;
      if (!cur.enabled || cur.phase === 'leaving' || !(event.pointerType === 'touch' || (isMouse && cur.mouse)) || !event.isPrimary || (event.button ?? 0) > 0) return;
      if (isMouse && event.ctrlKey) return;
      if (event.target.closest?.('input, textarea, select, [contenteditable="true"], .threads-swipe-action')) return;
      g.gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastT: event.timeStamp, velocity: 0, axis: null, originX: event.clientX, mouse: isMouse, curX: event.clientX, curY: event.clientY };
    };

    const onPointerMove = event => {
      const gesture = g.gesture;
      if (!gesture || gesture.id !== event.pointerId) return;
      if (gesture.mouse && event.buttons === 0) { g.gesture = null; return; }
      gesture.curX = event.clientX;
      gesture.curY = event.clientY;
      const dx = event.clientX - gesture.x;
      const dy = event.clientY - gesture.y;
      if (!gesture.axis) {
        const axis = lockAxis(dx, dy);
        if (axis === 'y') { g.gesture = null; return; }
        if (axis === 'x') {
          if (!swipeAllowed()) { g.gesture = null; return; }
          lockSwipe(gesture, event, event.clientX);
        }
        return;
      }
      const dt = event.timeStamp - gesture.lastT;
      if (dt >= 8) {
        gesture.velocity = 0.6 * ((event.clientX - gesture.lastX) / dt) + 0.4 * gesture.velocity;
        gesture.lastX = event.clientX;
        gesture.lastT = event.timeStamp;
      }
      gesture.raw = g.base + (event.clientX - gesture.originX);
      follow(gesture.raw);
    };

    const endGesture = event => {
      const gesture = g.gesture;
      if (!gesture || gesture.id !== event.pointerId) return;
      if (event.type === 'lostpointercapture' && (event.target !== shell || gesture.axis !== 'x')) return;
      g.gesture = null;
      try { shell.releasePointerCapture?.(event.pointerId); } catch { /* already released */ }
      if (gesture.axis !== 'x') return;
      g.swallowClick = Date.now() + 350;
      if (event.type !== 'pointerup') { settleTo(g.rest); return; }
      finishRelease(gesture.raw ?? g.base, gesture.velocity);
    };

    const onWheel = event => {
      const cur = live.current;
      if (!cur.enabled || event.ctrlKey || event.shiftKey) return;
      const horizontal = Math.abs(event.deltaX) >= Math.abs(event.deltaY) && event.deltaX !== 0;
      if (cur.phase === 'leaving') { if (horizontal) event.preventDefault(); return; }
      if (!cur.canEnd && !cur.canStart) return;
      if (g.gesture?.axis === 'x') return;
      if (g.wheelSwiping && g.wheel && wheelGestureEnded(g.wheel, event.timeStamp)) endWheel();
      const next = wheelStep(g.wheel, event);
      if (next.fresh) next.base = sideOffset(g.rest);
      else next.base = g.wheel.base;
      g.wheel = next;
      if (next.axis === 'y') return;
      if (horizontal || next.axis === 'x') event.preventDefault();
      if (next.axis !== 'x') return;
      if (!g.wheelSwiping) {
        g.wheelSwiping = true;
        beginSwipe();
        g.swallowClick = Infinity;
      }
      next.raw = next.base + (next.x - next.lockX);
      follow(next.raw);
      clearTimeout(g.wheelTimer);
      g.wheelTimer = setTimeout(endWheel, WHEEL_IDLE_MS);
    };
    const endWheel = () => {
      const wheel = g.wheel;
      g.wheelSwiping = false;
      g.wheel = null;
      g.swallowClick = Date.now() + 350;
      if (!wheel || wheel.axis !== 'x') return;
      finishRelease(wheel.raw ?? wheel.base, 0);
    };

    // The browser reports the press point as the dragstart position, so the decision uses the last tracked move.
    const onDragStart = event => {
      const gesture = g.gesture;
      if (gesture?.mouse && !gesture.axis && live.current.phase === 'idle' && swipeAllowed() && isSidewaysDrag(gesture.curX - gesture.x, gesture.curY - gesture.y)) {
        lockSwipe(gesture, event, gesture.curX);
      }
      if (g.gesture?.axis === 'x' || g.wheelSwiping || live.current.phase !== 'idle') {
        event.preventDefault();
        event.stopPropagation();
      }
      if (g.gesture && g.gesture.axis !== 'x') g.gesture = null;
    };

    const onSelectStart = event => {
      if (g.gesture?.axis === 'x') event.preventDefault();
    };

    const onClickCapture = event => {
      if (event.target.closest?.('.threads-swipe-action')) return;
      const swallow = g.swallowClick === Infinity || Date.now() < g.swallowClick;
      const tapOnOpen = Date.now() < g.tapOnOpenUntil;
      g.tapOnOpenUntil = 0;
      if (!swallow && !tapOnOpen) return;
      event.preventDefault();
      event.stopPropagation();
      if (tapOnOpen && live.current.phase === 'open') closeRef.current();
    };

    const onDocumentPointerDown = event => {
      if (live.current.phase !== 'open') return;
      if (!shell.contains(event.target)) {
        if (!event.target.closest?.('[data-swipe-keepopen]')) closeRef.current();
        return;
      }
      if (!event.target.closest?.('.threads-swipe-action')) g.tapOnOpenUntil = Date.now() + 600;
    };

    const onKeyDown = event => {
      if (event.key === 'Escape' && live.current.phase === 'open') closeRef.current();
    };

    const interrupt = () => {
      if (live.current.phase !== 'swiping' && !g.gesture) return;
      endInteraction();
      settleTo(g.rest);
    };

    shell.addEventListener('pointerdown', onPointerDown);
    shell.addEventListener('pointermove', onPointerMove);
    shell.addEventListener('pointerup', endGesture);
    shell.addEventListener('pointercancel', endGesture);
    shell.addEventListener('lostpointercapture', endGesture);
    shell.addEventListener('wheel', onWheel, { passive: false });
    shell.addEventListener('dragstart', onDragStart, true);
    shell.addEventListener('selectstart', onSelectStart, true);
    shell.addEventListener('click', onClickCapture, true);
    shell.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onDocumentPointerDown, true);
    window.addEventListener('blur', interrupt);
    return () => {
      shell.removeEventListener('pointerdown', onPointerDown);
      shell.removeEventListener('pointermove', onPointerMove);
      shell.removeEventListener('pointerup', endGesture);
      shell.removeEventListener('pointercancel', endGesture);
      shell.removeEventListener('lostpointercapture', endGesture);
      shell.removeEventListener('wheel', onWheel);
      shell.removeEventListener('dragstart', onDragStart, true);
      shell.removeEventListener('selectstart', onSelectStart, true);
      shell.removeEventListener('click', onClickCapture, true);
      shell.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      window.removeEventListener('blur', interrupt);
      clearTimeout(g.wheelTimer);
      clearTimers();
      releaseOpenRow(stableClose.current);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // After Undo the row mounts again; it comes back out of the tab it flew into.
  useLayoutEffect(() => {
    const pending = flightId ? takeThreadReturn(flightId) : null;
    if (pending && shellRef.current) landThreadReturn(shellRef.current, pending);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const lastReset = useRef(resetKey);
  useLayoutEffect(() => {
    if (lastReset.current === resetKey) return;
    lastReset.current = resetKey;
    reset();
  }, [resetKey, reset]);

  useLayoutEffect(() => {
    if (!enabled && (live.current.phase === 'open' || live.current.phase === 'swiping')) reset();
  }, [enabled, reset]);

  useLayoutEffect(() => {
    if (phase !== 'idle' || g.engaged) return;
    const row = rowOf();
    if (row && (row.style.transform || row.style.willChange)) { row.style.transform = ''; row.style.transition = ''; row.style.willChange = ''; }
  });

  return { shellRef, phase, side, shake, armed, activate, close: () => closeRef.current() };
}
