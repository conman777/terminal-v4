import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { subscribeEnvironment } from '../utils/remoteEnvironments';
import { ConversationContextPanel } from './ConversationContextPanel';
import './ConversationContextPanel.css';

function ContextDialog({ onClose, triggerRef, ...props }) {
  const dialog = useRef(null);
  useEffect(() => {
    const background = [...new Set([document.getElementById('root'), triggerRef.current?.closest('[role="dialog"]')])].filter(Boolean);
    const previous = background.map(element => element.inert);
    background.forEach(element => { element.inert = true; });
    dialog.current?.focus();
    return () => {
      background.forEach((element, index) => { element.inert = previous[index]; });
      triggerRef.current?.focus({ preventScroll: true });
    };
  }, []);
  function keyDown(event) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    if (event.key !== 'Tab') return;
    const fields = dialog.current?.querySelectorAll('button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], summary');
    if (!fields?.length) { event.preventDefault(); return; }
    const first = fields[0], last = fields[fields.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
  return createPortal(<div className="conversation-context-overlay" onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
    <section className="conversation-context-dialog" ref={dialog} role="dialog" aria-modal="true" aria-label="Conversation context" tabIndex={-1} onKeyDown={keyDown}>
      <ConversationContextPanel {...props} active={true} onClose={onClose} />
    </section>
  </div>, document.body);
}

const CONTEXT_ICON = <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true"><path d="m8 1.75 6 3.25-6 3.25L2 5z" /><path d="m2 8 6 3.25L14 8M2 11l6 3.25L14 11" /></svg>;

function usageTrigger(usage) {
  const title = `${usage.label} · ${usage.detail}${usage.tone === 'critical' ? ' · Compact to free up space' : ''}`;
  const content = usage.tone === 'critical' ? `${usage.percent}% · Compact` : usage.tone === 'warning' ? `${usage.percent}%` : CONTEXT_ICON;
  return { title, content };
}

export function ConversationContextButton({ sessionId, active = true, usage = null, ...props }) {
  const [openSession, setOpenSession] = useState(null), trigger = useRef(null);
  const composer = usage && usageTrigger(usage);
  useEffect(() => { setOpenSession(null); }, [sessionId, active]);
  useEffect(() => subscribeEnvironment(() => setOpenSession(null)), []);
  function close() { setOpenSession(null); }
  return <><button type="button" className={composer ? 'composer-context-trigger' : 'workspace-tools-button conversation-context-trigger'} ref={trigger} aria-label="Open conversation context"
    data-tone={usage?.tone} title={composer?.title} aria-haspopup="dialog" aria-expanded={Boolean(sessionId && active && openSession === sessionId)} disabled={!sessionId || !active} onClick={() => setOpenSession(sessionId)}>{composer ? composer.content : 'Context'}</button>
    {active && sessionId && openSession === sessionId && <ContextDialog {...props} key={sessionId} sessionId={sessionId} triggerRef={trigger} onClose={close} />}</>;
}
