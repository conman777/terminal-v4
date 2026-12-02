import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { readTeam } from '../utils/orchestraTeam';

// The server runs the team (see docs/features/ORCHESTRA.md); this hook only shows its progress,
// so every device sees the same run and closing the tab does not stop it.
export const TEAM_REFRESH_MS = 10000;
const START_FAILURE = 'Could not start: ';
const UNREACHABLE = 'The server could not be reached.';

const errorText = (data, status) => (typeof data?.error === 'string' && data.error) || (typeof data?.message === 'string' && data.message) || `The server answered ${status}.`;

const matchesBuild = (run, build) => Array.isArray(run?.tasks) && run.tasks.length === build.tasks.length
  && run.tasks.every((task, index) => task.title === build.tasks[index].title);

function runNotice(run) {
  if (!run) return '';
  if (run.status === 'interrupted') return run.error || 'The server restarted while the team was working. Retry the stopped tasks to carry on.';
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
  const [startError, setStartError] = useState('');
  const [actionError, setActionError] = useState('');
  const [acting, setActing] = useState(false);
  const approvers = useRef(new Map());
  const refreshRef = useRef(() => {});
  const startAgainRef = useRef(() => {});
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
    setRuns(null); setStarted(null); setSnapshots({}); setStartError(''); setActionError('');
    if (!active) return undefined;
    let cancelled = false;
    let timer = null;
    let asked = false;
    // Ask the server to run the plan the lead started. It runs each started plan once, so another
    // device or a reload gets the same run back.
    const start = async () => {
      if (asked || !wantsStart.current) return;
      // Whatever the answer, ask once: a refusal is shown with "Try again" instead of being re-posted every refresh.
      asked = true;
      let response;
      let data = null;
      try {
        response = await apiFetch('/api/orchestra/runs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ leadId }),
        });
        data = await response.json().catch(() => null);
      } catch {
        if (!cancelled) setStartError(UNREACHABLE);
        return;
      }
      if (cancelled) return;
      if (response.ok && data?.run) {
        setStartError('');
        setStarted(data.run);
      } else {
        setStartError(errorText(data, response.status));
      }
    };
    startAgainRef.current = () => {
      asked = false;
      setStartError('');
      return start();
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
      startAgainRef.current = () => {};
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
        return [[index, snapshots[task.workerId]?.state === 'needs' || task.waitingForApprovalSince ? 'needs' : 'working']];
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

  const control = useMemo(() => {
    if (!run) return { members: null, tasks: [], status: '', leftovers: [], startError, actionError, busy: acting };
    return {
      members: run.tasks.map(task => task.member || null),
      tasks: run.tasks.map(task => ({
        state: task.state, error: task.error || '', merge: task.merge, mergeNote: task.mergeNote || '', skippedBecause: task.skippedBecause ?? null,
        waitingForApprovalSince: task.waitingForApprovalSince || null, lastActivityAt: task.lastActivityAt || null,
        startedAt: task.startedAt ?? null, reply: task.reply || '', branch: task.worktree?.branch || '',
      })),
      status: run.status,
      lookOnly: run.lookOnly === true,
      error: run.error || '',
      leftovers: Array.isArray(run.leftovers) ? run.leftovers : [],
      startError: '', actionError, busy: acting,
    };
  }, [run, startError, actionError, acting]);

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
  // One call for every control: the answer replaces the run, a refusal says why where the user is looking.
  const act = useCallback(async (label, path) => {
    if (!run) return;
    setActionError('');
    setActing(true);
    try {
      const response = await apiFetch(`/api/orchestra/runs/${encodeURIComponent(run.id)}${path}`, { method: 'POST' });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.run) {
        setStarted(current => (current?.id === data.run.id ? data.run : current));
        setRuns(current => (current || []).map(candidate => (candidate.id === data.run.id ? data.run : candidate)));
      } else {
        setActionError(`Couldn't ${label}: ${errorText(data, response.status)}`);
      }
    } catch {
      setActionError(`Couldn't ${label}: ${UNREACHABLE}`);
    }
    setActing(false);
    void refreshRef.current();
  }, [run]);
  const retryWorker = useCallback(index => act('retry the task', `/tasks/${index}/retry`), [act]);
  const stopTask = useCallback(index => act('stop the task', `/tasks/${index}/cancel`), [act]);
  const mergeAgain = useCallback(index => act('merge the task', `/tasks/${index}/merge`), [act]);
  const stopRun = useCallback(() => act('stop the run', '/cancel'), [act]);
  const resumeRun = useCallback(() => act('resume the run', '/resume'), [act]);
  const retryStart = useCallback(() => startAgainRef.current(), []);
  const controls = useMemo(() => ({ ...control, stopTask, stopRun, mergeAgain, resumeRun, retryStart }),
    [control, stopTask, stopRun, mergeAgain, resumeRun, retryStart]);

  return { team, active, run, workers, states, snapshots, failures, notice: runNotice(run), control: controls, reportWorker, registerApprover, approveWorker, retryWorker };
}
