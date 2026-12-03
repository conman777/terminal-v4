export const STOP_FIRST_NOTICE = { message: 'Stop the thread first' };
export const SWIPE_BUTTON_WIDTH = 80;
export const SWIPE_SINGLE_WIDTH = 88;

const isStructured = session => typeof session?.id === 'string' && session.id.startsWith('ss-');

// What swiping left offers on a row: an optional "Later" button plus one end action. A full swipe commits the end action.
// `shelfKind` is set for a shelved thread that is showing in the list (the open thread, or a search match).
export function threadSwipeEnd(session, { onArchive, onUnarchive, onUpdateThreadMetadata }, shelfKind = null) {
  const archived = Boolean(session.thread?.archived);
  const lifecycle = session.threadLifecycle;
  const canSettle = Boolean(onUpdateThreadMetadata && !archived && lifecycle?.settlementSupported === true
    && (lifecycle.settled || lifecycle.canSettle === true) && lifecycle.requiresAttention === false);
  const canLater = Boolean(onUpdateThreadMetadata && isStructured(session) && !archived && !shelfKind
    && lifecycle?.supported === true && lifecycle.snoozed !== true && lifecycle.requiresAttention === false);
  const kind = archived || shelfKind === 'archived' ? 'unarchive'
    : shelfKind ? 'bring-back'
      : canSettle && !lifecycle.settled ? 'settle' : 'archive';
  const handler = { archive: onArchive, unarchive: onUnarchive, settle: onUpdateThreadMetadata, 'bring-back': onUpdateThreadMetadata }[kind];
  const later = canLater && Boolean(handler);
  return {
    canSettle,
    canLater: later,
    kind,
    label: { archive: 'Archive', unarchive: 'Unarchive', settle: 'Wrap up', 'bring-back': 'Bring back' }[kind],
    handler,
    width: later ? SWIPE_BUTTON_WIDTH * 2 : SWIPE_SINGLE_WIDTH,
  };
}
