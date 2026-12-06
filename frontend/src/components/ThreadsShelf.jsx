import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getPreferredSessionTopic } from '../utils/sessionTopic';
import { projectNameFromPath } from '../utils/projectBadge';
import { shelfAge, shelfKindLabel, shelfTimeBadge } from '../utils/threadShelf';
import { setVisibleInterval } from '../utils/visibleInterval';
import './ThreadsShelf.css';

const SECTIONS = [
  { kind: 'later', key: 'later' },
  { kind: 'wrapped', key: 'wrapped' },
  { kind: 'archived', key: 'archived' },
];
const ACTION_LABEL = { later: 'Bring back', wrapped: 'Bring back', archived: 'Restore' };

const SHELF_ICON = <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18M3 18h18M6 6v12M18 6v12" /></svg>;
const CHEVRON = <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>;

// Bring back / Restore, with one request at a time and an honest message when it fails.
export function useShelfActions({ onUpdateThreadMetadata, onUnarchiveSession }) {
  const [pendingId, setPendingId] = useState(null);
  const [error, setError] = useState(null);
  const pendingRef = useRef(false);
  const bringBack = useCallback(async (session, kind) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPendingId(session.id);
    setError(null);
    try {
      const result = kind === 'later' ? await onUpdateThreadMetadata?.(session.id, { wakeSnooze: true })
        : kind === 'wrapped' ? await onUpdateThreadMetadata?.(session.id, { settled: false })
          : await onUnarchiveSession?.(session.id);
      if (result === false || result?.ok === false) throw result?.error || new Error('Try again.');
    } catch (failure) {
      setError({ id: session.id, message: `Could not ${kind === 'archived' ? 'restore' : 'bring back'} thread. ${failure?.message || 'Try again.'}` });
    } finally {
      pendingRef.current = false;
      setPendingId(null);
    }
  }, [onUpdateThreadMetadata, onUnarchiveSession]);
  const clearError = useCallback(() => setError(null), []);
  return { pendingId, error, bringBack, clearError };
}

function ShelfRow({ session, kind, now, pending, disabled, onOpen, onBringBack }) {
  const topic = getPreferredSessionTopic(session.thread?.topic, session.title || 'New session');
  const project = projectNameFromPath(session.thread?.projectPath || session.cwd);
  const activityAt = session.thread?.lastActivityAt || session.updatedAt || session.createdAt;
  const age = kind === 'later' ? '' : shelfAge(activityAt, now);
  const badge = kind === 'later' ? shelfTimeBadge(session.threadLifecycle?.snoozedUntilMs, now) : '';
  const quiet = [project, age].filter(Boolean).join(' · ');
  return (
    <li className="shelf-row" data-thread-id={session.id} data-shelf-kind={kind}>
      <button type="button" className="shelf-row-open" title={topic} aria-label={`Open ${topic}`} onClick={() => onOpen(session.id)}>
        <span className="shelf-row-title">{topic}</span>
        {quiet && <span className="shelf-row-meta">{quiet}</span>}
      </button>
      {badge && <span className="shelf-time" title="Comes back">{badge}</span>}
      <button type="button" className="shelf-row-action" disabled={disabled} aria-label={`${ACTION_LABEL[kind]} ${topic}`} onClick={() => onBringBack(session, kind)}>
        {pending ? '…' : ACTION_LABEL[kind]}
      </button>
    </li>
  );
}

// The three folding sections, shared by the desktop panel and the phone sheet.
export function ShelfSections({ groups, open, onToggle, onOpen, actions, now = Date.now() }) {
  const visible = SECTIONS.filter(section => groups[section.key].length > 0);
  if (visible.length === 0) return <p className="shelf-empty">Nothing on the Shelf</p>;
  return (
    <div className="shelf-sections">
      {actions.error && (
        <div className="shelf-error" role="alert">
          <span>{actions.error.message}</span>
          <button type="button" onClick={actions.clearError}>Dismiss</button>
        </div>
      )}
      {visible.map(({ kind, key }) => {
        const rows = groups[key];
        const expanded = open[key] === true;
        return (
          <section key={kind} className="shelf-section" aria-label={`${shelfKindLabel(kind)} threads`}>
            <button type="button" className="shelf-section-head" aria-expanded={expanded} aria-label={`${shelfKindLabel(kind)} (${rows.length})`} onClick={() => onToggle(key)}>
              <span className={`shelf-chevron${expanded ? ' expanded' : ''}`} aria-hidden="true">{CHEVRON}</span>
              <span className="shelf-section-title">{shelfKindLabel(kind)}</span>
              <span className="shelf-section-count" aria-hidden="true">{rows.length}</span>
            </button>
            {expanded && (
              <ul className="shelf-list">
                {rows.map(session => (
                  <ShelfRow key={session.id} session={session} kind={kind} now={now} pending={actions.pendingId === session.id}
                    disabled={actions.pendingId !== null} onOpen={onOpen} onBringBack={actions.bringBack} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

// One quiet line at the bottom of the thread list.
export function ThreadsShelfBar({ count, dueSoon, expanded, onOpen, buttonRef }) {
  if (count === 0) return null;
  return (
    <button ref={buttonRef} type="button" className="threads-shelf-bar" aria-haspopup="dialog" aria-expanded={expanded} onClick={onOpen}
      aria-label={`Shelf, ${count} ${count === 1 ? 'thread' : 'threads'}${dueSoon ? ', one is due back within the hour' : ''}`}>
      {SHELF_ICON}
      <span className="threads-shelf-bar-label">Shelf</span>
      {dueSoon && <span className="threads-shelf-bar-due" aria-hidden="true" />}
      <span className="threads-shelf-bar-count" aria-hidden="true">{count}</span>
    </button>
  );
}

function useMinuteClock(active) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    return setVisibleInterval(() => setTick(value => value + 1), 30000);
  }, [active]);
}

function useEscape(onClose) {
  useEffect(() => {
    const onKeyDown = event => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);
}

// Desktop: covers the thread list until closed. "← Shelf" at the top, Esc closes.
export default function ThreadsShelf({ groups, open, onToggle, onClose, onOpenThread, onUpdateThreadMetadata, onUnarchiveSession }) {
  const actions = useShelfActions({ onUpdateThreadMetadata, onUnarchiveSession });
  const headRef = useRef(null);
  useMinuteClock(groups.later.length > 0);
  useEscape(onClose);
  useEffect(() => { headRef.current?.focus(); }, []);
  return (
    <div className="threads-shelf-panel" role="region" aria-label="Shelf">
      <button ref={headRef} type="button" className="threads-shelf-head" aria-label="Close Shelf" onClick={onClose}>
        <span aria-hidden="true">←</span>
        <span>Shelf</span>
      </button>
      <div className="threads-shelf-scroll">
        <ShelfSections groups={groups} open={open} onToggle={onToggle} onOpen={onOpenThread} actions={actions} />
      </div>
    </div>
  );
}

const CLOSE_DRAG_PX = 90;
const CLOSE_FLICK_PX_PER_MS = 0.6;
const CLOSE_FLICK_MIN_PX = 30;

// Phone: a bottom sheet. Drag the header down or tap outside to close.
export function MobileShelfSheet({ groups, onClose, onOpenThread, onUpdateThreadMetadata, onUnarchiveSession }) {
  const actions = useShelfActions({ onUpdateThreadMetadata, onUnarchiveSession });
  const [open, setOpen] = useState({ later: true, wrapped: false, archived: false });
  const sheetRef = useRef(null);
  const closeRef = useRef(null);
  const drag = useRef(null);
  useMinuteClock(groups.later.length > 0);
  useEscape(onClose);
  useEffect(() => { closeRef.current?.focus(); }, []);

  const move = event => {
    if (!drag.current) return;
    const dy = Math.max(0, event.clientY - drag.current.y);
    drag.current.dy = dy;
    drag.current.velocity = (event.clientY - drag.current.lastY) / Math.max(1, event.timeStamp - drag.current.lastT);
    drag.current.lastY = event.clientY;
    drag.current.lastT = event.timeStamp;
    if (sheetRef.current) { sheetRef.current.style.transition = 'none'; sheetRef.current.style.transform = `translateY(${dy}px)`; }
  };
  const end = event => {
    const state = drag.current;
    drag.current = null;
    try { event.currentTarget.releasePointerCapture?.(event.pointerId); } catch { /* already released */ }
    if (!state || !sheetRef.current) return;
    if (event.type === 'pointerup' && (state.dy >= CLOSE_DRAG_PX || (state.dy >= CLOSE_FLICK_MIN_PX && state.velocity >= CLOSE_FLICK_PX_PER_MS))) { onClose(); return; }
    sheetRef.current.style.transition = 'transform 180ms cubic-bezier(.2,.8,.2,1)';
    sheetRef.current.style.transform = '';
  };
  const start = event => {
    if (event.target.closest('button') || (event.button ?? 0) > 0) return;
    drag.current = { y: event.clientY, dy: 0, lastY: event.clientY, lastT: event.timeStamp, velocity: 0 };
    try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* not capturable */ }
  };
  const stop = event => event.stopPropagation();

  return createPortal(
    <div className="threads-shelf-sheet-root" onTouchStart={stop} onTouchMove={stop} onTouchEnd={stop}>
      <div className="threads-shelf-backdrop" data-testid="shelf-backdrop" onClick={onClose} />
      <div ref={sheetRef} className="threads-shelf-sheet" role="dialog" aria-modal="true" aria-label="Shelf">
        <div className="threads-shelf-sheet-top" onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
          <div className="threads-shelf-grab" aria-hidden="true" />
          <div className="threads-shelf-sheet-title">
            <span>Shelf</span>
            <button ref={closeRef} type="button" className="threads-shelf-sheet-close" aria-label="Close Shelf" onClick={onClose}>Close</button>
          </div>
        </div>
        <div className="threads-shelf-scroll">
          <ShelfSections groups={groups} open={open} onToggle={key => setOpen(previous => ({ ...previous, [key]: !previous[key] }))} onOpen={onOpenThread} actions={actions} />
        </div>
      </div>
    </div>, document.body
  );
}
