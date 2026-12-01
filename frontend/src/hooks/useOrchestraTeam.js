import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { readTeam } from '../utils/orchestraTeam';

// The server runs the team (see docs/features/ORCHESTRA.md); this hook only shows its progress,
// so every device sees the same run and closing the tab does not stop it.
export const TEAM_REFRESH_MS = 10000;
const START_FAILURE = 'Could not start: ';

const matchesBuild = (run, build) => Array.isArray(run?.tasks) && run.tasks.length === build.tasks.length
  && run.tasks.every((task, index) => task.title === build.tasks[index].title);

function runNotice(run) {
  if (!run) return '';
  if (run.status === 'interrupted') return 'The server restarted while the team was working. Retry the stopped tasks to carry on.';
  if (run.status === 'failed') return run.error || 'The team could not deliver its results to the lead.';
  if (run.attention?.length) return `Needs attention: ${run.attention.join(' ')}`;
  if (run.status === 'running' && run.error) return run.error;
  return '';
}

// Shows an Orchestra team from the lead's thread: once the plan is started the server gives each
// task to a worker thread on its member's model, a wave at a time, and reports to the lead at the end.
export function useOrchestraTeam({ lead, messages, steps, sessions }) {
  const team = useMemo(() => readTeam(messages), [messages]);
  const build = useMemo(() => [...steps].reverse().find(step => step.kind === 'build') || null, [steps]);
  const active = Boolean(team && build && lead?.id);
  const leadId = lead?.id;
  const [runs, setRuns] = useState(null);
  const [started, setStarted] = useState(null);
  const [snapshots, setSnapshots] = useState({});
  const approvers = useRef(new Map());
  const refreshRef = useRef(() => {});
  const runningRef = useRef(true);
  const wantsStart = useRef(false);
  wantsStart.current = active && !build?.finished;

  const run = useMemo(() => {
    if (!active) return null;
    const fresh = started && runs?.find(candidate => candidate.id === started.id);
    return fresh || started || runs?.find(candidate => matchesBuild(candidate, build)) || null;
  }, [active, build, runs, started]);
  runningRef.current = !run || run.status === 'running';

  useEffect(() => {
    setRuns(null); setStarted(null); setSnapshots({});
    if (!active) return undefined;
    let cancelled = false;
    let timer = null;
    let asked = false;
    // Ask the server to run the plan the lead started. It runs each started plan once, so another
    // device or a reload gets the same run back.
    const start = async () => {
      if (asked || !wantsStart.current) return;
      const response = await apiFetch('/api/orchestra/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadId }),
      });
      const data = await response.json().catch(() => null);
      if (cancelled) return;
      if (response.ok && data?.run) {
        asked = true;
        setStarted(data.run);
      } else if (response.status === 404 || response.status === 409) {
        asked = true;
      }
    };
    const refresh = async () => {
      try {
        const response = await apiFetch(`/api/orchestra/runs?${new URLSearchParams({ leadId })}`, { cache: 'no-store' });
        if (response.ok) {
          const data = await response.json();
          if (!cancelled && Array.isArray(data?.runs)) setRuns(data.runs);
        }
        await start();
      } catch { /* Keep the last confirmed run; the next refresh tries again. */ }
    };
    const visible = () => globalThis.document?.visibilityState !== 'hidden';
    const schedule = () => {
      clearInterval(timer);
      timer = visible() ? setInterval(() => { if (runningRef.current) void refresh(); }, TEAM_REFRESH_MS) : null;
    };
    const onVisibility = () => {
      if (visible()) void refresh();
      schedule();
    };
    refreshRef.current = refresh;
    void refresh();
    schedule();
    globalThis.document?.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      clearInterval(timer);
      refreshRef.current = () => {};
      globalThis.document?.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, leadId, build?.key]);

  const workers = useMemo(() => {
    if (!run) return {};
    const known = new Map((sessions || []).map(session => [session.id, session]));
    return Object.fromEntries(run.tasks.flatMap((task, index) => {
      if (!task.workerId) return [];
      const session = known.get(task.workerId);
      return [[index, { sessionId: task.workerId, runtime: session?.runtime, status: session?.status, statusSeq: session?.statusSeq, member: task.member }]];
    }));
  }, [run, sessions]);

  const states = useMemo(() => {
    if (!run) return {};
    return Object.fromEntries(run.tasks.flatMap((task, index) => {
      if (task.state === 'done') return [[index, 'done']];
      if (task.state === 'failed' || task.state === 'skipped') return [[index, 'failed']];
      if (task.state === 'starting' || task.state === 'working') {
        return [[index, snapshots[task.workerId]?.state === 'needs' ? 'needs' : 'working']];
      }
      return [];
    }));
  }, [run, snapshots]);

  const failures = useMemo(() => {
    if (!run) return {};
    return Object.fromEntries(run.tasks.flatMap((task, index) => {
      if (task.state === 'skipped' && task.error) return [[index, task.error]];
      if (task.state === 'failed' && task.error?.startsWith(START_FAILURE)) return [[index, task.error.slice(START_FAILURE.length)]];
      return [];
    }));
  }, [run]);

  const reportWorker = useCallback((sessionId, snapshot) => {
    let settled = false;
    setSnapshots(current => {
      const previous = current[sessionId];
      if (previous && ['state', 'activity', 'reply', 'steps', 'approval', 'isApproving', 'approvalError', 'isStreaming'].every(key => previous[key] === snapshot[key])
        && JSON.stringify(previous.helpers || []) === JSON.stringify(snapshot.helpers || [])
        && JSON.stringify(previous.log || []) === JSON.stringify(snapshot.log || [])) return current;
      settled = previous?.state !== snapshot.state && ['done', 'failed'].includes(snapshot.state);
      return { ...current, [sessionId]: snapshot };
    });
    // A worker just finished on this device: show the server's next step without waiting for the timer.
    if (settled) setTimeout(() => refreshRef.current(), 1500);
  }, []);

  const registerApprover = useCallback((sessionId, approve) => {
    if (approve) approvers.current.set(sessionId, approve); else approvers.current.delete(sessionId);
  }, []);
  const approveWorker = useCallback((sessionId, approved, answers, options) => approvers.current.get(sessionId)?.(approved, answers, options), []);
  const retryWorker = useCallback(async index => {
    if (!run) return;
    try {
      const response = await apiFetch(`/api/orchestra/runs/${encodeURIComponent(run.id)}/tasks/${index}/retry`, { method: 'POST' });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.run) {
        setStarted(current => (current?.id === data.run.id ? data.run : current));
        setRuns(current => (current || []).map(candidate => (candidate.id === data.run.id ? data.run : candidate)));
      }
    } catch { /* The next refresh shows the current state. */ }
    void refreshRef.current();
  }, [run]);

  return { team, active, run, workers, states, snapshots, failures, notice: runNotice(run), reportWorker, registerApprover, approveWorker, retryWorker };
}
