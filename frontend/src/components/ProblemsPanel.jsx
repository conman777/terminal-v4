import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../utils/api';
import { deleteProblem, listProblems, problemTitle, updateProblem } from '../utils/problemReport';
import { SetupChecklist } from './SetupChecklist';
import './ProblemReports.css';

function Thumbnail({ problem }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!problem.screenshot) return undefined;
    let url = '';
    let cancelled = false;
    apiFetch(`/api/problems/${encodeURIComponent(problem.id)}/screenshot`)
      .then(response => (response.ok ? response.blob() : null))
      .then(blob => { if (blob && !cancelled) { url = URL.createObjectURL(blob); setSrc(url); } })
      .catch(() => {});
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [problem.id, problem.screenshot]);
  if (!problem.screenshot) return <div className="problem-thumb is-empty" aria-hidden="true" />;
  return src ? <a className="problem-thumb" href={src} target="_blank" rel="noreferrer"><img src={src} alt="" /></a>
    : <div className="problem-thumb" aria-hidden="true" />;
}

function when(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function summary(problem) {
  const context = problem.context || {};
  const errors = context.errors?.length || 0;
  const failed = context.requests?.length || 0;
  const parts = [errors ? `${errors} error${errors === 1 ? '' : 's'}` : 'No errors'];
  if (failed) parts.push(`${failed} failed request${failed === 1 ? '' : 's'}`);
  parts.push(when(problem.createdAt));
  if (/iPhone|iPad|Android/i.test(context.device?.userAgent || '')) parts.push('phone');
  return parts.join(' · ');
}

const STATUS_LABEL = { open: 'Open', fixing: 'Agent working', dismissed: 'Done' };

export function ProblemsPanel({ open, onClose, onFix, onOpenThread, onReport }) {
  const [state, setState] = useState({ problems: null, sourceDir: null });
  const [diagnostics, setDiagnostics] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setState(await listProblems()); setError(''); } catch (failure) { setError(failure.message); }
  }, []);
  useEffect(() => {
    if (open) load();
    else setDiagnostics(false);
  }, [load, open]);
  if (!open) return null;

  const act = async (problem, action) => {
    setBusy(problem.id); setError('');
    try {
      if (action === 'fix') {
        if (!state.sourceDir) throw new Error('V4\'s source folder could not be found on this Mac.');
        const sessionId = await onFix(problem, state.sourceDir);
        if (sessionId) await updateProblem(problem.id, { status: 'fixing', threadId: sessionId });
      } else if (action === 'done') {
        await updateProblem(problem.id, { status: 'dismissed' });
      } else if (action === 'reopen') {
        await updateProblem(problem.id, { status: 'open' });
      } else if (action === 'delete') {
        await deleteProblem(problem.id);
      }
      await load();
    } catch (failure) {
      // The thread exists with the task in its draft; link it so a retry does not start a second one.
      if (action === 'fix' && failure?.sessionId) {
        await updateProblem(problem.id, { status: 'fixing', threadId: failure.sessionId }).catch(() => {});
        await load();
        setError('The thread was created but the agent did not start. Open the thread to send the task.');
      } else {
        setError(failure?.message || 'That did not work. Try again.');
      }
    } finally {
      setBusy('');
    }
  };

  const all = state.problems || [];
  const active = all.filter(problem => problem.status !== 'dismissed');
  const shown = showDone ? all : active;
  return (
    <div className="modal-overlay" onPointerDown={event => { if (event.target === event.currentTarget) onClose?.(); }}>
      <div className="modal-content problems-panel" role="dialog" aria-modal="true" aria-label="Problems"
        onKeyDown={event => { if (event.key === 'Escape') onClose?.(); }}>
        <header>
          <h2>Problems</h2>
          <span className="problems-count">{state.problems ? `${active.length} open` : ''}</span>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>×</button>
        </header>
        {error && <p className="problem-report-error" role="alert">{error}</p>}
        {state.problems === null ? !error && <p role="status">Loading…</p>
          : shown.length === 0 ? <p className="problems-empty">{all.length ? 'Nothing open.' : 'No problems reported yet.'} Use “Report a problem” from the menu while you work.</p>
            : <ul className="problems-list">
              {shown.map(problem => (
                <li key={problem.id} className={`problem-item is-${problem.status}`}>
                  <Thumbnail problem={problem} />
                  <div className="problem-body">
                    <p className="problem-title">{problemTitle(problem)}</p>
                    <p className="problem-meta"><span className={`problem-dot is-${problem.status}`} aria-hidden="true" />{STATUS_LABEL[problem.status]} · {summary(problem)}</p>
                    <div className="problem-actions">
                      {problem.status === 'open' && <>
                        <button type="button" className="btn-primary" disabled={busy === problem.id} onClick={() => act(problem, 'fix')}>{busy === problem.id ? 'Starting…' : 'Fix with agent'}</button>
                        <button type="button" className="btn-secondary" disabled={busy === problem.id} onClick={() => act(problem, 'done')}>Dismiss</button>
                      </>}
                      {problem.status === 'fixing' && <>
                        {problem.threadId && <button type="button" className="btn-primary" onClick={() => { onOpenThread?.(problem.threadId); onClose?.(); }}>Open thread</button>}
                        <button type="button" className="btn-secondary" disabled={busy === problem.id} onClick={() => act(problem, 'done')}>Mark done</button>
                      </>}
                      {problem.status === 'dismissed' && <>
                        <button type="button" className="btn-secondary" disabled={busy === problem.id} onClick={() => act(problem, 'reopen')}>Reopen</button>
                        <button type="button" className="btn-secondary problem-delete" disabled={busy === problem.id} onClick={() => act(problem, 'delete')}>Delete</button>
                      </>}
                    </div>
                  </div>
                </li>
              ))}
            </ul>}
        {diagnostics && <SetupChecklist />}
        <footer className="problems-footer">
          {error && <button type="button" className="btn-secondary" onClick={load}>Reload reports</button>}
          <button type="button" className="btn-secondary" aria-expanded={diagnostics} onClick={() => setDiagnostics(value => !value)}>
            {diagnostics ? 'Hide diagnostics' : 'Run diagnostics'}
          </button>
          {all.length > active.length && (
            <button type="button" className="btn-secondary" onClick={() => setShowDone(value => !value)}>
              {showDone ? 'Hide done' : `Show done (${all.length - active.length})`}
            </button>
          )}
          {onReport && <button type="button" className="btn-secondary" onClick={() => { onClose?.(); onReport(); }}>Report a problem</button>}
        </footer>
      </div>
    </div>
  );
}

export default ProblemsPanel;
