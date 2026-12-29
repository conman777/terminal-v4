import { memo, useState, useCallback, useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { getPreferredSessionTopic } from '../utils/sessionTopic';
import { ProjectBadge } from './ProjectBadge';
import { DiffCounts, JumpHint, PullRequestChip, ThreadProviderMark, WorkingDuration, workingLabel } from './ThreadRowMeta';
import { settlementUnavailableReason } from '../utils/snoozeChoices';
import { shelfTimeBadge } from '../utils/threadShelf';
import { MachineTag } from './AppCards';
import { isDefaultBranch, threadNeedsUser } from '../utils/appCards';
import { isStructuredSessionId } from '../utils/structuredSessions';
import { useThreadLinkCopy } from '../hooks/useThreadLinkCopy';
import { useSwipeRow } from '../hooks/useSwipeRow';
import ThreadSwipeActions from './ThreadSwipeActions';
import LaterMenu from './LaterMenu';
import { STOP_FIRST_NOTICE, threadSwipeEnd } from '../utils/threadSwipe';
import { expectThreadReturn } from '../utils/threadFlight';

function formatRelativeTime(isoString) {
  if (!isoString) return '';
  const diffMs = Date.now() - new Date(isoString).getTime();
  if (!Number.isFinite(diffMs)) return '';
  const diffMinutes = Math.floor(Math.max(0, diffMs) / 60000);
  const diffHours = Math.floor(diffMinutes / 60);
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays > 0) return `${diffDays}d`;
  if (diffHours > 0) return `${diffHours}h`;
  if (diffMinutes > 0) return `${diffMinutes}m`;
  return 'now';
}

const ThreadsSessionItem = memo(function ThreadsSessionItem({
  session,
  projectName = '',
  branch = null,
  isBusy,
  busySince = 0,
  gitDetails = null,
  jumpHint = null,
  isActive,
  hasActivity,
  onSelect,
  onPin,
  onUnpin,
  onArchive,
  onUnarchive,
  onTopicChange,
  onRenameSession,
  onClose,
  onMarkUnread,
  onUpdateThreadMetadata,
  onItemRef,
  reorder = null,
  onShowRelated,
  onEditGroups,
  onOpenWindow,
  onNotice,
  cardLayout = false,
  machineName = '',
  machineColor = '',
  shelfKind = null,
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState('');
  const [contextMenu, setContextMenu] = useState(null);
  const [pendingAction, setPendingAction] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [laterAnchor, setLaterAnchor] = useState(null);
  const pendingActionRef = useRef(null);
  const inputRef = useRef(null);
  const selectRef = useRef(null);
  const actionsRef = useRef(null);
  const menuRef = useRef(null);
  const openerRef = useRef(null);
  const restoreTitleFocusRef = useRef(false);
  const menuId = useId();
  const linkCopy = useThreadLinkCopy();
  const errorId = useId();
  const thread = session.thread || {};
  const topic = getPreferredSessionTopic(thread.topic, session.title || 'New session');
  const isPinned = Boolean(thread.pinned);
  const isArchived = Boolean(thread.archived);
  const lifecycle = session.threadLifecycle;
  const activityAt = thread.lastActivityAt || session.updatedAt || session.createdAt;
  const sessionAge = formatRelativeTime(activityAt);
  const resolvedIsBusy = typeof isBusy === 'boolean' ? isBusy : Boolean(session.isBusy);
  const needsAttention = threadNeedsUser(session);
  const showReadyIndicator = !resolvedIsBusy && Boolean(hasActivity) && !isActive;

  useEffect(() => {
    if (!isEditing && restoreTitleFocusRef.current) {
      restoreTitleFocusRef.current = false;
      selectRef.current?.focus();
    }
  }, [isEditing]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setContextMenu(null);
    if (restoreFocus) openerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!contextMenu) return;
    const menu = menuRef.current;
    const rect = menu.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0;
    const top = viewport?.offsetTop || 0;
    menu.style.left = `${Math.max(left + 8, Math.min(contextMenu.x, left + (viewport?.width || window.innerWidth) - rect.width - 8))}px`;
    menu.style.top = `${Math.max(top + 8, Math.min(contextMenu.y, top + (viewport?.height || window.innerHeight) - rect.height - 8))}px`;
    menu.querySelector('button')?.focus();
    const dismiss = event => {
      if (!menu.contains(event.target) && !actionsRef.current?.contains(event.target)) closeMenu();
    };
    const dismissOnResize = () => closeMenu(true);
    const dismissOnScroll = event => { if (!menu.contains(event.target)) closeMenu(); };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('scroll', dismissOnScroll, true);
    window.addEventListener('resize', dismissOnResize);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('scroll', dismissOnScroll, true);
      window.removeEventListener('resize', dismissOnResize);
    };
  }, [contextMenu, closeMenu]);

  const openMenu = useCallback((event) => {
    event.preventDefault();
    event.stopPropagation();
    if (pendingActionRef.current) return;
    openerRef.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    setContextMenu({ x: event.clientX || rect.left, y: event.clientY || rect.bottom });
  }, []);

  const startRename = () => {
    if (pendingActionRef.current || isEditing) return;
    setActionError(null);
    setEditValue(topic);
    setIsEditing(true);
  };

  const runAction = async (label, action) => {
    if (pendingActionRef.current) return false;
    pendingActionRef.current = label;
    setPendingAction(label);
    setActionError(null);
    try {
      const result = await action();
      if (result?.ok === false) throw result.error || new Error('Try again.');
      return true;
    } catch (error) {
      setActionError({ label, action, message: `Could not ${label.toLowerCase()}. ${error?.message || 'Try again.'}` });
      return false;
    } finally {
      pendingActionRef.current = null;
      setPendingAction(null);
    }
  };

  const handleEditSubmit = async (restoreFocus = false) => {
    if (pendingActionRef.current) return;
    const focusSource = document.activeElement;
    const shouldRestoreFocus = restoreFocus && inputRef.current?.parentElement.contains(focusSource);
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== topic) {
      const succeeded = await runAction('Rename thread', () => (onRenameSession || onTopicChange)?.(session.id, trimmed));
      if (!succeeded) return;
    }
    setActionError(null);
    restoreTitleFocusRef.current = shouldRestoreFocus && (document.activeElement === focusSource || document.activeElement === document.body);
    setIsEditing(false);
  };

  const folderPath = session.thread?.projectPath || session.cwd || '';
  const end = threadSwipeEnd(session, { onArchive, onUnarchive, onUpdateThreadMetadata }, shelfKind);
  const { canSettle, kind: endKind, label: endLabel, handler: endHandler } = end;
  const startHandler = isPinned ? onUnpin : onPin;
  const swipeAction = (label, call) => runAction(label, async () => {
    const result = await call();
    return result === false ? { ok: false, error: new Error('Try again.') } : result;
  });
  const commitSwipe = side => {
    if (side === 'start') return swipeAction(isPinned ? 'Unpin' : 'Pin', () => startHandler(session.id));
    if (endKind === 'archive') return swipeAction('Archive', () => onArchive(session.id, { via: 'swipe' }));
    if (endKind === 'unarchive') return swipeAction('Unarchive', () => onUnarchive(session.id));
    if (endKind === 'bring-back') return swipeAction('Bring back', () => onUpdateThreadMetadata(session.id, shelfKind === 'later' ? { wakeSnooze: true } : { settled: false }));
    return swipeAction('Wrap up', () => onUpdateThreadMetadata(session.id, { settled: true })).then(ok => {
      if (ok) onNotice?.({ message: 'Thread wrapped up', actionLabel: 'Undo', ms: 5000, onAction: () => { expectThreadReturn(session.id, 'done'); return onUpdateThreadMetadata(session.id, { settled: false }); } });
      return ok;
    });
  };
  const sendLater = seconds => swipeAction('Back later', () => onUpdateThreadMetadata(session.id, { snoozeForSeconds: seconds })).then(ok => {
    if (ok) onNotice?.({ message: `Back later · ${shelfTimeBadge(Date.now() + seconds * 1000)}`, actionLabel: 'Undo', ms: 5000, onAction: () => { expectThreadReturn(session.id, 'later'); return onUpdateThreadMetadata(session.id, { wakeSnooze: true }); } });
    return ok;
  });
  const swipe = useSwipeRow({
    enabled: !isEditing && !contextMenu && !pendingAction,
    mouse: true,
    canEnd: Boolean(endHandler),
    canStart: Boolean(startHandler),
    endBlocked: resolvedIsBusy && endKind !== 'unarchive' && endKind !== 'bring-back',
    endWidth: end.width,
    resetKey: `${session.id}|${isArchived}|${isPinned}|${lifecycle?.settled === true}|${lifecycle?.snoozed === true}|${endKind}|${end.canLater}|${shelfKind || ''}`,
    endDestination: endKind === 'settle' || endKind === 'archive' ? 'done' : null,
    flightId: session.id,
    onSwipeStart: () => reorder?.onDragEnd?.(),
    onBlocked: () => onNotice?.(STOP_FIRST_NOTICE),
    onCommit: commitSwipe,
  });
  const chooseLater = seconds => {
    setLaterAnchor(null);
    if (swipe.phase === 'open') swipe.activate('end', () => sendLater(seconds), 'later');
    else sendLater(seconds);
  };
  const settleBlockedReason = !isArchived && lifecycle?.requiresAttention !== true ? settlementUnavailableReason(session) : null;
  const navigationItems = [
    ...(onShowRelated ? [{ label: 'Related threads', action: () => onShowRelated(session.id) }] : []),
    ...(reorder?.canMoveUp ? [{ label: 'Move up', action: () => reorder.onMove(-1) }] : []),
    ...(reorder?.canMoveDown ? [{ label: 'Move down', action: () => reorder.onMove(1) }] : []),
  ];
  const menuItems = [
    { label: 'Rename thread', action: startRename },
    { label: isPinned ? 'Unpin' : 'Pin', action: () => (isPinned ? onUnpin : onPin)?.(session.id) },
    ...(onEditGroups && !isArchived ? [{ label: 'Pinned groups…', action: () => onEditGroups(session.id) }] : []),
    ...(onOpenWindow && isStructuredSessionId(session.id) ? [{
      label: 'Open in new window',
      action: () => onOpenWindow(session.id),
    }] : []),
    { label: isArchived ? 'Unarchive' : 'Archive', action: () => (isArchived ? onUnarchive : onArchive)?.(session.id) },
    ...(onUpdateThreadMetadata && typeof session.id === 'string' && session.id.startsWith('ss-') && !isArchived && lifecycle?.supported === true && (lifecycle.snoozed || !lifecycle.requiresAttention)
      ? (lifecycle.snoozed
        ? [{ label: 'Bring back', action: () => onUpdateThreadMetadata(session.id, { wakeSnooze: true }) }]
        : [{ label: 'Later…', action: () => setLaterAnchor({ x: contextMenu?.x ?? 0, y: contextMenu?.y ?? 0 }) }]) : []),
    ...(canSettle
      ? [{ label: lifecycle.settled ? 'Bring back' : 'Wrap up', action: () => onUpdateThreadMetadata(session.id, { settled: !lifecycle.settled }) }] : []),
    ...(settleBlockedReason ? [{ label: 'Wrap up unavailable', disabled: true, title: settleBlockedReason }] : []),
    ...(onMarkUnread && !hasActivity ? [{ label: 'Mark as unread', action: () => onMarkUnread(session.id) }] : []),
    ...(folderPath ? [{ label: 'Copy folder path', action: () => navigator.clipboard?.writeText(folderPath) }] : []),
    ...(branch ? [{ label: 'Copy branch name', action: () => navigator.clipboard?.writeText(branch) }] : []),
    ...(isStructuredSessionId(session.id) ? [{ label: 'Copy link', action: () => linkCopy.copy(session.id) }] : []),
    { label: 'Copy thread ID', action: () => navigator.clipboard?.writeText(session.id) },
    { label: 'Close thread', action: () => onClose?.(session.id), danger: true }
  ];

  return (
    <div ref={swipe.shellRef} className="threads-swipe" data-phase={swipe.phase} data-armed={swipe.armed || undefined} data-shake={swipe.shake || undefined}>
    <div
      ref={onItemRef}
      className={`threads-session-item threads-card${isActive ? ' active' : ''}${isArchived ? ' archived' : ''}${reorder?.dragging ? ' thread-reorder-dragging' : ''}${reorder?.dropMark ? ` thread-reorder-over-${reorder.dropMark}` : ''}`}
      draggable={reorder?.draggable && !isEditing && swipe.phase === 'idle' ? true : undefined}
      data-thread-id={session.id}
      onDragStart={reorder?.draggable ? event => reorder.onDragStart(event) : undefined}
      onDragOver={reorder?.draggable ? event => reorder.onDragOver(event) : undefined}
      onDragLeave={reorder?.draggable ? event => reorder.onDragLeave(event) : undefined}
      onDrop={reorder?.draggable ? event => reorder.onDrop(event) : undefined}
      onDragEnd={reorder?.draggable ? event => reorder.onDragEnd(event) : undefined}
      aria-busy={Boolean(pendingAction)}
      onClick={event => { if (!event.target.closest('button, input, a')) onSelect?.(session.id); }}
      onDoubleClick={event => {
        if (event.target.closest('button, input') && !event.target.closest('.threads-session-select')) return;
        event.preventDefault();
        startRename();
      }}
      onContextMenu={event => {
        if (event.target.closest('input')) return;
        event.preventDefault();
        event.stopPropagation();
        if (pendingActionRef.current) return;
        openerRef.current = selectRef.current;
        setContextMenu({x: event.clientX, y: event.clientY});
      }}
    >
      <div className="threads-row-main">
        <ThreadProviderMark session={session} />
        <div className={`threads-session-content ${actionError ? 'has-action-error' : ''}`}>
          {isEditing ? (
            <input
              ref={inputRef}
              type="text"
              className="threads-session-edit"
              aria-label="Thread title"
              aria-invalid={actionError?.label === 'Rename thread' ? true : undefined}
              aria-describedby={actionError ? errorId : undefined}
              readOnly={Boolean(pendingAction)}
              value={editValue}
              onChange={event => { setEditValue(event.target.value); setActionError(null); }}
              onBlur={() => { if (!actionError) handleEditSubmit(); }}
              onKeyDown={event => {
                if (pendingActionRef.current) return;
                if (event.key === 'Enter') { event.preventDefault(); handleEditSubmit(true); }
                if (event.key === 'Escape') { event.preventDefault(); setActionError(null); restoreTitleFocusRef.current = true; setIsEditing(false); }
              }}
              autoFocus
            />
          ) : (
            <button
              ref={selectRef}
              type="button"
              className="threads-session-select"
              aria-label={`Select ${topic}`}
              aria-pressed={Boolean(isActive)}
              title={topic}
              onClick={() => onSelect?.(session.id)}
              onKeyDown={event => {
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openMenu(event);
                if (event.altKey && reorder && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                  event.preventDefault();
                  reorder.onMove(event.key === 'ArrowUp' ? -1 : 1);
                }
              }}
            >
              <span className="threads-session-topic">{topic}</span>
            </button>
          )}
          {linkCopy.state === 'copied' && !actionError && <span className="threads-session-copied" role="status">Link copied</span>}
          {actionError && (
            <div className="threads-session-action-error">
              <span id={errorId} role="alert">{actionError.message}</span>
              <button type="button" onClick={() => actionError.label === 'Rename thread' ? handleEditSubmit(true) : runAction(actionError.label, actionError.action)}>Retry</button>
            </div>
          )}
        </div>
        {shelfKind && <span className="threads-shelf-tag" title={`This thread is in ${shelfKind === 'later' ? 'Later' : 'Done'}`}>{shelfKind === 'later' ? 'Later' : 'Done'}</span>}
        {jumpHint !== null ? <JumpHint index={jumpHint} />
          : needsAttention || resolvedIsBusy || showReadyIndicator
          ? <span className={`threads-session-indicator ${needsAttention ? 'attention' : resolvedIsBusy ? 'busy' : 'ready'}`} role="img" aria-label={needsAttention ? 'Needs attention' : resolvedIsBusy ? workingLabel(busySince) : 'Ready to review'}>
            {resolvedIsBusy && !needsAttention ? <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.8" opacity=".2" />
              <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg> : <span className="threads-session-ready-dot" aria-hidden="true" />}
            <span aria-hidden="true">{needsAttention ? 'Needs you' : resolvedIsBusy ? 'Working' : cardLayout ? '✓ Done' : 'New'}</span>
            {resolvedIsBusy && !needsAttention && <span aria-hidden="true"><WorkingDuration since={busySince} /></span>}
          </span>
          : sessionAge && <time className="threads-session-time" dateTime={activityAt} title={activityAt}>{sessionAge}</time>}
        <button
          ref={actionsRef}
          type="button"
          className="threads-action-btn threads-session-more"
          aria-label={`Thread actions for ${topic}`}
          aria-haspopup="menu"
          aria-expanded={Boolean(contextMenu)}
          aria-controls={contextMenu ? menuId : undefined}
          title="Thread actions"
          disabled={Boolean(pendingAction)}
          onClick={event => contextMenu ? closeMenu(true) : openMenu(event)}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg>
        </button>
      </div>
      {(cardLayout || projectName || branch || isPinned || gitDetails?.pullRequest || gitDetails?.diff) && <div className="threads-card-foot">
        {cardLayout && machineName && <MachineTag name={machineName} color={machineColor} />}
        {!cardLayout && projectName && <ProjectBadge name={projectName} />}
        {!cardLayout && projectName && <span className="threads-card-project" title={projectName}>{projectName}</span>}
        {branch && !(cardLayout && isDefaultBranch(branch)) && <span className="threads-card-branch" title={branch}>{branch}</span>}
        {cardLayout && <span className="app-spacer" />}
        <PullRequestChip pullRequest={gitDetails?.pullRequest} />
        <DiffCounts diff={gitDetails?.diff} />
        {isPinned && <svg className="threads-card-pin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-label="Pinned" role="img">
          <path d="m16 3 5 5-4 1-3 5v4l-3-3-6 6 6-6-3-3h4l5-3z" />
        </svg>}
      </div>}
      {swipe.phase !== 'idle' && swipe.side && <ThreadSwipeActions side={swipe.side} endLabel={endHandler ? endLabel : null} startLabel={startHandler ? (isPinned ? 'Unpin' : 'Pin') : null} onActivate={swipe.activate}
        onLater={end.canLater ? rect => setLaterAnchor({ x: rect.left, y: rect.bottom + 4 }) : undefined} />}
      {laterAnchor && <LaterMenu anchor={laterAnchor} onChoose={chooseLater} onClose={() => setLaterAnchor(null)} />}
      {contextMenu && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          className="threads-session-menu"
          role="menu"
          aria-label={`Actions for ${topic}`}
          style={{left: contextMenu.x, top: contextMenu.y}}
          onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) closeMenu(); }}
          onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); return; }
            const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')];
            const index = buttons.indexOf(document.activeElement);
            const next = {ArrowDown: (index + 1) % buttons.length, ArrowUp: (index + buttons.length - 1) % buttons.length, Home: 0, End: buttons.length - 1}[event.key];
            if (next !== undefined) { event.preventDefault(); buttons[next].focus(); }
          }}
        >
          {[...navigationItems, ...menuItems].map(item => <button key={item.label} type="button" role="menuitem" className={item.danger ? 'danger' : undefined} disabled={item.disabled} title={item.title} onClick={() => {
            closeMenu(true);
            if (item.label === 'Rename thread') startRename();
            else runAction(item.label, item.action);
          }}>{item.label}</button>)}
        </div>, document.body
      )}
    </div>
    </div>
  );
});

export default ThreadsSessionItem;
