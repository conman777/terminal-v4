import { useEffect, useState } from 'react';
import { apiGet } from '../utils/api';
import './OrchestraProjectMap.css';

const labels = {
  done: 'Done', working: 'Working', starting: 'Starting', merging: 'Merging', waiting: 'Waiting',
  notMerged: 'Not merged', failed: 'Failed', skipped: 'Skipped',
};

const unresolved = task => ['failed', 'skipped', 'notMerged'].includes(task.state);

const needsReview = run => ['failed', 'interrupted'].includes(run.status) || run.tasks.some(unresolved);

function PlanRow({ attentionOnly, run, sessionId, onOpenThread, onSelectTask }) {
  const done = run.tasks.filter(task => task.state === 'done').length;
  const needsAttention = needsReview(run);
  const filterTasks = attentionOnly && run.tasks.some(unresolved);
  if (attentionOnly && !needsAttention) return null;
  const current = run.leadId === sessionId;
  return (
    <details className="orc-map-plan">
      <summary>
        <span className="orc-map-caption">
          <strong>{run.title}</strong>
          <span>{current && 'This thread · '}{new Date(run.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
        </span>
        <span className="orc-map-progress">
          <span className="orc-map-track" aria-hidden="true">
            {run.tasks.map((task, index) => <i key={index} data-state={task.state} />)}
          </span>
          <span>{done} of {run.tasks.length} done</span>
          {needsAttention ? <span className="orc-map-attention">Needs attention</span> : run.status === 'running' && <span>Running</span>}
        </span>
      </summary>
      <ol>
        {run.tasks.map((task, index) => filterTasks && !unresolved(task) ? null : (
          <li key={index} data-state={task.state}>
            <span>{index + 1}</span>
            <div className="orc-map-worker">
              {current && onSelectTask
                ? <button type="button" className="orc-link-btn" onClick={() => onSelectTask(index)}>{task.title}</button>
                : task.workerId && onOpenThread
                ? <button type="button" className="orc-link-btn" onClick={() => onOpenThread(task.workerId)}>{task.title}</button>
                : <span>{task.title}</span>}
              {task.model && <div className="orc-map-owner">
                {task.workerId && onOpenThread ? <button type="button" className="orc-link-btn" onClick={() => onOpenThread(task.workerId)}>
                  {task.role === 'reviewer' ? 'Reviewer' : 'Builder'} · {task.model} · Attempt {task.attempt || 1}
                </button> : <span>{task.model}</span>}
                {onOpenThread && task.previousWorkers?.map((id, previous) =>
                  <button key={id} type="button" className="orc-link-btn" onClick={() => onOpenThread(id)}>Previous worker {previous + 1}</button>)}
              </div>}
            </div>
            <span>{labels[task.state] || 'Unknown'}</span>
          </li>
        ))}
      </ol>
      {!current && onOpenThread && <button type="button" className="orc-btn" onClick={() => onOpenThread(run.leadId)}>Open plan thread</button>}
    </details>
  );
}

function ProjectPlans({ workspacePath, sessionId, onOpenThread, currentRunId, runStatus, onSelectTask }) {
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [plans, setPlans] = useState(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    let pending = false;
    const load = async () => {
      if (pending || document.hidden || signal.aborted) return;
      clearTimeout(timer);
      pending = true;
      try {
        const data = await apiGet(`/api/orchestra/project-map?${new URLSearchParams({ path: workspacePath })}`, { cache: 'no-store', signal });
        if (signal.aborted) return;
        setPlans(data);
        setFailed(false);
        if (data.runs.some(run => run.status === 'running')) timer = setTimeout(load, 15000);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        pending = false;
      }
    };
    void load();
    document.addEventListener('visibilitychange', load);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [workspacePath, currentRunId, runStatus, refresh]);

  return (
    <div className="orc-map-plans">
      <div className="orc-map-toolbar">
        <span>{plans && plans.total > plans.runs.length ? `Showing ${plans.runs.length} of ${plans.total} team plans` : 'Team plans in this folder'}</span>
        <button type="button" className="orc-link-btn" onClick={() => setRefresh(value => value + 1)}>Refresh plans</button>
      </div>
      {failed ? <span role="alert">Couldn’t refresh plans. Check your connection and try again.</span>
        : !plans && <span role="status">Loading plans…</span>}
      {plans?.runs.length === 0 && <span>No team plans have started here yet.</span>}
      {plans?.runs.length > 0 && <label><input type="checkbox" checked={attentionOnly} onChange={event => setAttentionOnly(event.target.checked)} /> Needs attention only</label>}
      {attentionOnly && plans?.runs.length > 0 && !plans.runs.some(needsReview) && <span>No unresolved plans in this list.</span>}
      {plans?.runs.map(run => <PlanRow attentionOnly={attentionOnly} key={run.id} run={run} sessionId={sessionId} onOpenThread={onOpenThread} onSelectTask={run.id === currentRunId ? onSelectTask : null} />)}
    </div>
  );
}

export function OrchestraProjectMap({ workspacePath, ...props }) {
  const [openedPath, setOpenedPath] = useState(null);
  if (!workspacePath) return null;
  const open = openedPath === workspacePath;
  return (
    <div className="orc-map">
      <button type="button" className="orc-link-btn" aria-expanded={open} onClick={() => setOpenedPath(open ? null : workspacePath)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> Project map
      </button>
      {open && <ProjectPlans workspacePath={workspacePath} {...props} />}
    </div>
  );
}
