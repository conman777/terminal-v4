import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { subscribeEnvironment } from '../utils/remoteEnvironments';
import { LazyPanel } from './LazyPanel';
import { lazyWithChunkRecovery } from '../utils/lazyWithChunkRecovery';
import './WorkspaceToolsButton.css';

const FollowupQueuePanel = lazyWithChunkRecovery(() => import('./FollowupQueuePanel'), 'FollowupQueuePanel', (module) => module.FollowupQueuePanel);

function QueueDialog({ sessionId, onClose }) {
  const dialog = useRef(null);
  useEffect(() => { dialog.current?.focus(); }, []);
  function handleKeyDown(event) {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    if (event.key !== 'Tab') return;
    const fields = dialog.current?.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href]');
    if (!fields?.length) return;
    const first = fields[0], last = fields[fields.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
  return createPortal(<div className="modal-overlay workspace-tools-overlay" onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
    <section className="workspace-tools-dialog" style={{ maxWidth: 760 }} role="dialog" aria-modal="true" aria-label="Follow-up queue" tabIndex={-1} ref={dialog} onKeyDown={handleKeyDown}>
      <div className="workspace-tools-content"><LazyPanel name="the follow-up queue"><FollowupQueuePanel sessionId={sessionId} active={true} onClose={onClose} /></LazyPanel></div>
    </section>
  </div>, document.body);
}

export function FollowupQueueButton({ sessionId, queue = null, required = true, variant = 'text' }) {
  const [openSession, setOpenSession] = useState(null);
  const trigger = useRef(null);
  useEffect(() => { setOpenSession(null); }, [sessionId]);
  useEffect(() => subscribeEnvironment(() => setOpenSession(null)), []);
  const waiting = queue?.snapshot ? queue.snapshot.order.length : 0;
  function close() { setOpenSession(null); trigger.current?.focus(); }
  if (!required && queue?.status !== 'available') return null;
  return <>
    {variant === 'menu' ? <button type="button" className="composer-menu-item composer-queue-menu-item" ref={trigger} aria-label="Open follow-up queue" disabled={!sessionId} onClick={() => setOpenSession(sessionId)}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M4 7h11M4 12h11M4 17h7M18 14v6M15 17h6" /></svg>
      <span>Follow-up queue</span>
      {waiting > 0 && <span className="composer-queue-count">{waiting}</span>}
    </button> : variant === 'icon' ? <button type="button" className="composer-queue-trigger" ref={trigger} aria-label="Open follow-up queue" title={`Follow-up queue${waiting > 0 ? ` · ${waiting} waiting` : ''}`} disabled={!sessionId} onClick={() => setOpenSession(sessionId)}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M4 7h11M4 12h11M4 17h7M18 14v6M15 17h6" /></svg>
      {waiting > 0 && <span className="composer-queue-count">{waiting}</span>}
    </button> : <button type="button" className="workspace-tools-button" style={{ minHeight: 44 }} ref={trigger} aria-label="Open follow-up queue" disabled={!sessionId} onClick={() => setOpenSession(sessionId)}>Queue{waiting > 0 ? ` (${waiting})` : ''}</button>}
    {sessionId && openSession === sessionId && <QueueDialog key={sessionId} sessionId={sessionId} onClose={close} />}
  </>;
}
