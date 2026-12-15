import { useEffect, useMemo, useRef, useState } from 'react';
import { REPORT_UI_ATTRIBUTE, submitProblem } from '../utils/problemReport';
import './ProblemReports.css';

function contextLines(context) {
  const lines = [];
  if (context?.thread?.title) lines.push(`Thread "${context.thread.title}"`);
  else if (context?.screen) lines.push(`Screen ${context.screen}`);
  const errors = context?.errors?.length || 0;
  const requests = context?.requests?.length || 0;
  lines.push(errors ? `${errors} error${errors === 1 ? '' : 's'} in the last 10 minutes` : 'No recent errors');
  if (requests) {
    const last = context.requests[context.requests.length - 1];
    lines.push(`${requests} failed request${requests === 1 ? '' : 's'} (last: ${last.method} ${last.path} ${last.status})`);
  }
  if (context?.device?.viewport) lines.push(`Screen size ${context.device.viewport}`);
  return lines;
}

// Bottom sheet on phones, small dialog on desktop. `screenshot` is a Blob, null (none), or 'pending'.
export function ReportProblemSheet({ open, screenshot, context, onClose, onSent, onOpenProblems }) {
  const [note, setNote] = useState('');
  const [includeShot, setIncludeShot] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const textRef = useRef(null);
  const shotUrl = useMemo(() => (screenshot instanceof Blob ? URL.createObjectURL(screenshot) : ''), [screenshot]);
  useEffect(() => () => { if (shotUrl) URL.revokeObjectURL(shotUrl); }, [shotUrl]);
  useEffect(() => {
    if (!open) return;
    setNote(''); setIncludeShot(true); setSending(false); setError(''); setSent(false);
    textRef.current?.focus({ preventScroll: true });
  }, [open]);
  if (!open) return null;
  if (sent) {
    return (
      <div className="modal-overlay problem-report-overlay" {...{ [REPORT_UI_ATTRIBUTE]: '' }}
        onPointerDown={event => { if (event.target === event.currentTarget) onClose?.(); }}>
        <div className="modal-content problem-report-sheet" role="dialog" aria-modal="true" aria-label="Problem reported"
          onKeyDown={event => { if (event.key === 'Escape') onClose?.(); }}>
          <h2>Reported</h2>
          <p className="problem-report-sent" role="status">Saved on your Mac. You'll find it under Problems, where an agent can fix it.</p>
          <div className="problem-report-actions">
            {onOpenProblems && <button type="button" className="btn-secondary" onClick={onOpenProblems}>View problems</button>}
            <button type="button" className="btn-primary" autoFocus onClick={onClose}>Done</button>
          </div>
        </div>
      </div>
    );
  }

  const hasShot = screenshot instanceof Blob && includeShot;
  const canSend = !sending && screenshot !== 'pending' && (note.trim() || hasShot);
  const send = async (event) => {
    event.preventDefault();
    if (!canSend) return;
    setSending(true); setError('');
    try {
      const problem = await submitProblem({ note: note.trim(), context, screenshot: hasShot ? screenshot : null });
      setSent(true);
      setSending(false);
      onSent?.(problem);
    } catch (failure) {
      setError(failure?.message || 'The report could not be saved.');
      setSending(false);
    }
  };

  return (
    <div className="modal-overlay problem-report-overlay" {...{ [REPORT_UI_ATTRIBUTE]: '' }}
      onPointerDown={event => { if (event.target === event.currentTarget && !sending) onClose?.(); }}>
      <form className="modal-content problem-report-sheet" role="dialog" aria-modal="true" aria-label="Report a problem" onSubmit={send}
        onKeyDown={event => {
          if (event.key === 'Escape' && !sending) onClose?.();
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) send(event);
        }}>
        <h2>Report a problem</h2>
        <textarea ref={textRef} value={note} maxLength={4000} rows={3} placeholder="What went wrong?"
          aria-label="What went wrong?" onChange={event => setNote(event.target.value)} />
        <div className="problem-report-details">
          <div className={`problem-report-shot${hasShot ? '' : ' is-off'}`}>
            {screenshot === 'pending' ? <span role="status">Taking screenshot…</span>
              : shotUrl ? <img src={shotUrl} alt="Screenshot of this screen" />
                : <span>No screenshot</span>}
          </div>
          <div className="problem-report-context">
            <strong>Added automatically</strong>
            {contextLines(context).map(line => <span key={line}>{line}</span>)}
            {screenshot instanceof Blob && (
              <label className="problem-report-toggle">
                <input type="checkbox" checked={includeShot} onChange={event => setIncludeShot(event.target.checked)} />
                Include screenshot
              </label>
            )}
          </div>
        </div>
        {error && <p className="problem-report-error" role="alert">{error}</p>}
        <div className="problem-report-actions">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={sending}>Cancel</button>
          <button type="submit" className="btn-primary" disabled={!canSend}>{sending ? 'Sending…' : 'Send'}</button>
        </div>
      </form>
    </div>
  );
}

export default ReportProblemSheet;
