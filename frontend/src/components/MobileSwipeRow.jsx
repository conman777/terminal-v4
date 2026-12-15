import { useRef, useState } from 'react';
import { useSwipeRow } from '../hooks/useSwipeRow';
import { STOP_FIRST_NOTICE, threadSwipeEnd } from '../utils/threadSwipe';
import { shelfTimeBadge } from '../utils/threadShelf';
import ThreadSwipeActions from './ThreadSwipeActions';
import { expectThreadReturn } from '../utils/threadFlight';
import LaterMenu from './LaterMenu';

const failed = result => result === false || result?.ok === false;

export default function MobileSwipeRow({
  session, isBusy = false, enabled = true, allowPin = true, className = 'md-thread-row', rowProps = null,
  onPin, onUnpin, onArchive, onUnarchive, onUpdateThreadMetadata, onNotice, onSwipeStart, main, below = null, shelfKind = null,
}) {
  const pinned = Boolean(session.thread?.pinned);
  const archived = Boolean(session.thread?.archived);
  const lifecycle = session.threadLifecycle;
  const end = threadSwipeEnd(session, { onArchive, onUnarchive, onUpdateThreadMetadata }, shelfKind);
  const [laterAnchor, setLaterAnchor] = useState(null);
  const startHandler = allowPin && !archived ? (pinned ? onUnpin : onPin) : undefined;
  const busyRef = useRef(false);

  const attempt = async (verb, call, success) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    try {
      const result = await call();
      if (failed(result)) throw result?.error || new Error('Try again.');
      success?.();
      return true;
    } catch (error) {
      onNotice?.({ message: `Could not ${verb}. ${error?.message || 'Try again.'}` });
      return false;
    } finally {
      busyRef.current = false;
    }
  };

  const commit = side => {
    const id = session.id;
    if (side === 'start') return attempt(pinned ? 'unpin thread' : 'pin thread', () => startHandler(id));
    if (end.kind === 'unarchive') return attempt('restore thread', () => onUnarchive(id));
    if (end.kind === 'bring-back') return attempt('bring thread back', () => onUpdateThreadMetadata(id, shelfKind === 'later' ? { wakeSnooze: true } : { settled: false }));
    if (end.kind === 'settle') {
      return attempt('wrap up thread', () => onUpdateThreadMetadata(id, { settled: true }), () => onNotice?.({ message: 'Thread wrapped up', actionLabel: 'Undo', ms: 5000, onAction: () => { expectThreadReturn(id, 'done'); return onUpdateThreadMetadata(id, { settled: false }); } }));
    }
    return attempt('archive thread', () => onArchive(id), () => onNotice?.({ message: 'Thread archived', actionLabel: 'Undo', ms: 5000, onAction: () => { expectThreadReturn(id, 'done'); return onUnarchive?.(id); } }));
  };

  const sendLater = seconds => attempt('send thread to Later', () => onUpdateThreadMetadata(session.id, { snoozeForSeconds: seconds }),
    () => onNotice?.({ message: `Back later · ${shelfTimeBadge(Date.now() + seconds * 1000)}`, actionLabel: 'Undo', ms: 5000, onAction: () => { expectThreadReturn(session.id, 'later'); return onUpdateThreadMetadata(session.id, { wakeSnooze: true }); } }));

  const swipe = useSwipeRow({
    enabled,
    canEnd: Boolean(end.handler),
    canStart: Boolean(startHandler),
    endBlocked: isBusy && end.kind !== 'unarchive' && end.kind !== 'bring-back',
    endWidth: end.width,
    resetKey: `${session.id}|${archived}|${pinned}|${lifecycle?.settled === true}|${lifecycle?.snoozed === true}|${end.kind}|${end.canLater}|${shelfKind || ''}`,
    endDestination: end.kind === 'settle' || end.kind === 'archive' ? 'done' : null,
    flightId: session.id,
    onSwipeStart,
    onBlocked: () => onNotice?.(STOP_FIRST_NOTICE),
    onCommit: commit,
  });

  const chooseLater = seconds => {
    setLaterAnchor(null);
    if (swipe.phase === 'open') swipe.activate('end', () => sendLater(seconds), 'later');
    else sendLater(seconds);
  };
  const swipeable = Boolean(end.handler || startHandler);
  return (
    <div
      ref={swipe.shellRef}
      className={`${className} threads-swipe`}
      data-swipeable={swipeable || undefined}
      data-phase={swipe.phase}
      data-armed={swipe.armed || undefined}
      data-shake={swipe.shake || undefined}
      {...rowProps}
    >
      <div className="md-thread-row-main">
        {main}
        {swipe.phase !== 'idle' && swipe.side && <ThreadSwipeActions side={swipe.side} endLabel={end.handler ? end.label : null} startLabel={startHandler ? (pinned ? 'Unpin' : 'Pin') : null} onActivate={swipe.activate}
          onLater={end.canLater ? rect => setLaterAnchor({ x: rect.left, y: rect.bottom + 4 }) : undefined} />}
      </div>
      {laterAnchor && <LaterMenu anchor={laterAnchor} touch onChoose={chooseLater} onClose={() => setLaterAnchor(null)} />}
      {below}
    </div>
  );
}
