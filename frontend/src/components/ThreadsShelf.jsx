import { useCallback, useEffect, useRef, useState } from 'react';
import { getPreferredSessionTopic } from '../utils/sessionTopic';
import { projectNameFromPath } from '../utils/projectBadge';
import { doneRows, shelfAge, shelfTimeBadge } from '../utils/threadShelf';
import { setVisibleInterval } from '../utils/visibleInterval';
import './ThreadsShelf.css';

const ACTION_LABEL = { later: 'Bring back', wrapped: 'Bring back', archived: 'Restore' };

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

function ShelfRow({ session, kind, now, active, pending, disabled, showProject, onOpen, onBringBack }) {
  const topic = getPreferredSessionTopic(session.thread?.topic, session.title || 'New session');
  const project = showProject ? projectNameFromPath(session.thread?.projectPath || session.cwd) : '';
  const activityAt = session.thread?.lastActivityAt || session.updatedAt || session.createdAt;
  const age = kind === 'later' ? '' : shelfAge(activityAt, now);
  const badge = kind === 'later' ? shelfTimeBadge(session.threadLifecycle?.snoozedUntilMs, now) : '';
  const quiet = [project, kind === 'archived' ? 'Archived' : '', age].filter(Boolean).join(' · ');
  return (
    <li className={`shelf-row${active ? ' active' : ''}`} data-thread-id={session.id} data-shelf-kind={kind}>
      <button type="button" className="shelf-row-open" title={topic} aria-label={`Open ${topic}`} aria-current={active ? 'true' : undefined} onClick={() => onOpen(session.id)}>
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

function useMinuteClock(active) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    return setVisibleInterval(() => setTick(value => value + 1), 30000);
  }, [active]);
}

const EMPTY = {
  later: 'Nothing for later. Swipe a thread left and choose Later.',
  done: 'Nothing done yet. Swipe a thread left to wrap it up.',
};

// The Later and Done tabs. Later is soonest back first; Done is wrapped up and archived together, newest first, by project.
export function ShelfTabList({ kind, groups, activeSessionId = null, searching = false, touch = false, onOpenThread, onUpdateThreadMetadata, onUnarchiveSession, id }) {
  const actions = useShelfActions({ onUpdateThreadMetadata, onUnarchiveSession });
  useMinuteClock(kind === 'later' && groups.later.length > 0);
  const now = Date.now();
  const sections = kind === 'later'
    ? (groups.later.length ? [{ key: 'later', name: '', rows: groups.later.map(session => ({ session, kind: 'later' })) }] : [])
    : doneRows(groups);
  const label = kind === 'later' ? 'Later' : 'Done';
  return (
    <div id={id} className={`shelf-tab-list${touch ? ' shelf-tab-list-touch' : ''}`} role="tabpanel" aria-label={`${label} threads`}>
      {actions.error && (
        <div className="shelf-error" role="alert">
          <span>{actions.error.message}</span>
          <button type="button" onClick={actions.clearError}>Dismiss</button>
        </div>
      )}
      {sections.length === 0 && <p className="shelf-empty">{searching ? 'No matching threads' : EMPTY[kind]}</p>}
      {sections.map(section => (
        <section key={section.key} className="shelf-group" aria-label={section.name || `${label} threads`}>
          {section.name && <div className="shelf-group-title">{section.name}</div>}
          <ul className="shelf-list">
            {section.rows.map(({ session, kind: rowKind }) => (
              <ShelfRow key={session.id} session={session} kind={rowKind} now={now} active={session.id === activeSessionId}
                showProject={kind === 'later'} pending={actions.pendingId === session.id} disabled={actions.pendingId !== null}
                onOpen={onOpenThread} onBringBack={actions.bringBack} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
