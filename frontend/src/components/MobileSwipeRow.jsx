import { useRef } from 'react';
import { useSwipeRow } from '../hooks/useSwipeRow';
import { STOP_FIRST_NOTICE, threadSwipeEnd } from '../utils/threadSwipe';
import ThreadSwipeActions from './ThreadSwipeActions';

const failed = result => result === false || result?.ok === false;

export default function MobileSwipeRow({
  session, isBusy = false, enabled = true, allowPin = true, className = 'md-thread-row', rowProps = null,
  onPin, onUnpin, onArchive, onUnarchive, onUpdateThreadMetadata, onNotice, onSwipeStart, main, below = null,
}) {
  const pinned = Boolean(session.thread?.pinned);
  const archived = Boolean(session.thread?.archived);
  const lifecycle = session.threadLifecycle;
  const end = threadSwipeEnd(session, { onArchive, onUnarchive, onUpdateThreadMetadata });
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
    if (end.kind === 'settle') {
      return attempt('settle thread', () => onUpdateThreadMetadata(id, { settled: true }), () => onNotice?.({ message: 'Thread settled', actionLabel: 'Undo', onAction: () => onUpdateThreadMetadata(id, { settled: false }) }));
    }
    return attempt('archive thread', () => onArchive(id), () => onNotice?.({ message: 'Thread archived', actionLabel: 'Undo', ms: 5000, onAction: () => onUnarchive?.(id) }));
  };

  const swipe = useSwipeRow({
    enabled,
    canEnd: Boolean(end.handler),
    canStart: Boolean(startHandler),
    endBlocked: isBusy && end.kind !== 'unarchive',
    resetKey: `${session.id}|${archived}|${pinned}|${lifecycle?.settled === true}`,
    onSwipeStart,
    onBlocked: () => onNotice?.(STOP_FIRST_NOTICE),
    onCommit: commit,
  });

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
        {swipe.phase !== 'idle' && swipe.side && <ThreadSwipeActions side={swipe.side} endLabel={end.handler ? end.label : null} startLabel={startHandler ? (pinned ? 'Unpin' : 'Pin') : null} onActivate={swipe.activate} />}
      </div>
      {below}
    </div>
  );
}
