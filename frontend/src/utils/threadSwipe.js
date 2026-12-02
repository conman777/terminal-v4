export function threadSwipeEnd(session, { onArchive, onUnarchive, onUpdateThreadMetadata }) {
  const archived = Boolean(session.thread?.archived);
  const lifecycle = session.threadLifecycle;
  const canSettle = Boolean(onUpdateThreadMetadata && session.runtime === 'v4' && !archived && lifecycle?.settlementSupported === true
    && (lifecycle.settled || lifecycle.canSettle === true) && lifecycle.requiresAttention === false);
  const kind = archived ? 'unarchive' : canSettle && !lifecycle.settled ? 'settle' : 'archive';
  return {
    canSettle,
    kind,
    label: { archive: 'Archive', unarchive: 'Unarchive', settle: 'Settle' }[kind],
    handler: { archive: onArchive, unarchive: onUnarchive, settle: onUpdateThreadMetadata }[kind],
  };
}

export const STOP_FIRST_NOTICE = { message: 'Stop the thread first' };
