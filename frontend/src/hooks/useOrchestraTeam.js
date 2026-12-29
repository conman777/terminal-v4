import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { TEAM_START_TEXT, readTeam } from '../utils/orchestraTeam';
import { cancelPlanStart, joinPlanStart, planStartInFlight, planStartRequested, requestPlanStart, startPlanOnce } from '../utils/orchestraStart';
import { readOrchestraRuns } from '../utils/orchestraRuns';

// The server runs the team (see docs/features/ORCHESTRA.md); this hook only shows its progress,
// so every device sees the same run and closing the tab does not stop it.
export const TEAM_REFRESH_MS = 3000;
const START_FAILURE = 'Could not start: ';
const UNREACHABLE = 'The server could not be reached.';
const NOT_BEGUN = 'The team has not begun yet.';

const errorText = (data, status) => (typeof data?.error === 'string' && data.error) || (typeof data?.message === 'string' && data.message) || `The server answered ${status}.`;

const matchesBuild = (run, build) => Array.isArray(run?.tasks) && run.tasks.length === build.tasks.length
  && run.tasks.every((task, index) => task.title === build.tasks[index].title);

const isUnmerged = task => task.state === 'done' && task.merge === 'notMerged';

function runNotice(run) {
  if (!run) return '';
  if (run.status === 'interrupted') return run.error || 'The server restarted while the team was working. Retry the stopped tasks to carry on.';
  if (run.status === 'failed') return run.error || 'The team could not deliver its results to the lead.';
  // An unmerged task says so in its own box; its attention note, written for the lead, is not repeated here.
  const onTask = run.tasks.flatMap((task, index) => (isUnmerged(task) ? [`Task ${index + 1} · ${task.title}: `] : []));
  const attention = (run.attention || []).filter(note => !onTask.some(prefix => note.startsWith(prefix)));
  if (attention.length) return `Needs attention: ${attention.join(' ')}`;
  if (run.status === 'running' && run.error) return run.error;
  return '';
}

// Shows an Orchestra team from the lead's thread: once the plan is started the server gives each
// task to a worker thread on its member's model, a wave at a time, and reports to the lead at the end.
export function useOrchestraTeam({ lead, messages, steps, sessions, leadStreaming = false }) {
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
    // device or a reload gets the same run back. Only the page whose user pressed Start asks: a thread
    // that is merely opened shows what the server already has and never starts anything.
    const perform = async () => {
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
        return { error: UNREACHABLE };
      }
      return response.ok && data?.run ? { run: data.run } : { error: errorText(data, response.status) };
    };
    const apply = result => {
      if (cancelled) return;
      if (result.run) {
        setStartError('');
        setStarted(result.run);
      } else {
        setStartError(result.error);
      }
    };
    const start = async ({ again = false } = {}) => {
      if (asked || !wantsStart.current) return;
      // A start already on its way (from before this effect restarted) is joined, not asked for again.
      const joined = again ? null : joinPlanStart(leadId);
      if (joined) {
        asked = true;
        apply(await joined);
        return;
      }
      if (!again) {
        if (!planStartRequested(leadId)) return;
        cancelPlanStart(leadId);
      }
      // Whatever the answer, ask once: a refusal is shown with "Try again" instead of being re-posted every refresh.
      asked = true;
      apply(await startPlanOnce(leadId, perform));
    };
    startAgainRef.current = () => {
      asked = false;
      setStartError('');
      return start({ again: true });
    };
    // The first read of a thread is shared with whoever else just asked; the timer, a return to the
    // page and a change we made ask the server again.
    let latest = 0;
    let pending = false;
    let confirmedMissing = false;
    const refresh = async ({ fresh = false, periodic = false } = {}) => {
      if (periodic && pending) return;
      const request = ++latest;
      pending = true;
      const current = () => !cancelled && request === latest;
      try {
        const list = await readOrchestraRuns(leadId, { fresh });
        if (!current()) return;
        if (list?.length) confirmedMissing = false;
        if (list) setRuns(list);
        await start();
        // A plan that was started but never reached the server (the page that started it closed first) can be started again by hand.
        // The notice waits for a second, fresh read, so a run that is just being created is not reported as missing.
        const missing = () => !asked && wantsStart.current && !planStartRequested(leadId) && !planStartInFlight(leadId);
        if (list && !list.length && !confirmedMissing && current() && missing()) {
          const again = await readOrchestraRuns(leadId, { fresh: true });
          if (!current() || !again) return;
          if (again.length) setRuns(again);
          else if (missing()) {
            confirmedMissing = true;
            setStartError(NOT_BEGUN);
          }
        }
      } catch { /* Keep the last confirmed run; the next refresh tries again. */ }
      finally { if (current()) pending = false; }
    };
    const visible = () => globalThis.document?.visibilityState !== 'hidden';
    const schedule = () => {
      clearInterval(timer);
      timer = visible() ? setInterval(() => { if (runningRef.current) void refresh({ fresh: true, periodic: true }); }, TEAM_REFRESH_MS) : null;
    };
    const onVisibility = () => {
      if (visible()) void refresh({ fresh: true });
      schedule();
    };
    refreshRef.current = () => refresh({ fresh: true });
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
      return [[index, { sessionId: task.workerId, runtime: session?.runtime, status: session?.status, statusSeq: session?.statusSeq, taskRunning: ['starting', 'working'].includes(task.state), member: task.member }]];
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

  const unmerged = useMemo(() => Object.fromEntries((run?.tasks || []).flatMap((task, index) => (
    isUnmerged(task) ? [[index, { note: task.mergeNote || '', path: task.worktree?.path || '', branch: task.worktree?.branch || '' }]] : []))), [run]);

  // The lead may merge a refused task itself, after the run was reported and the timer stopped.
  const hasUnmerged = Object.keys(unmerged).length > 0;
  const leadWasStreaming = useRef(false);
  useEffect(() => {
    if (leadWasStreaming.current && !leadStreaming && hasUnmerged) void refreshRef.current();
    leadWasStreaming.current = leadStreaming;
  }, [leadStreaming, hasUnmerged]);

  const control = useMemo(() => {
    if (!run) return { members: null, tasks: [], status: '', leftovers: [], startError, actionError, busy: acting };
    return {
      runId: run.id,
      members: run.tasks.map(task => task.member || null),
      tasks: run.tasks.map(task => ({
        attempt: task.attempt, revision: task.revision, pendingRevision: task.pendingRevision, previous: task.previous,
        state: task.state, error: task.error || '', merge: task.merge, skippedBecause: task.skippedBecause ?? null,
        waitingForApprovalSince: task.waitingForApprovalSince || null, lastActivityAt: task.lastActivityAt || null,
        startedAt: task.startedAt ?? null, reply: task.reply || '', branch: task.worktree?.branch || '',
        // The reviewer finished and reported a problem, as opposed to a worker that broke off.
        foundProblem: task.state === 'failed' && Boolean(task.error) && (run.attention || []).includes(`Verification: ${task.error}`),
      })),
      status: run.status,
      autoRepair: run.autoRepair === true, repairTask: run.repairTask,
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
  const act = useCallback(async (label, path, body) => {
    if (!run) return;
    setActionError('');
    setActing(true);
    let accepted = false;
    try {
      const response = await apiFetch(`/api/orchestra/runs/${encodeURIComponent(run.id)}${path}`, {
        method: 'POST', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.run) {
        accepted = true;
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
    return accepted;
  }, [run]);
  const reviseTask = useCallback((index, message) => act('revise the task', `/tasks/${index}/revise`, {
    workerId: run?.tasks[index]?.workerId, message,
  }), [act, run]);
  const retryWorker = useCallback(index => act('retry the task', `/tasks/${index}/retry`), [act]);
  const stopTask = useCallback(index => act('stop the task', `/tasks/${index}/cancel`), [act]);
  const mergeAgain = useCallback(index => act('merge the task', `/tasks/${index}/merge`), [act]);
  const stopRun = useCallback(() => act('stop the run', '/cancel'), [act]);
  const resumeRun = useCallback(() => act('resume the run', '/resume'), [act]);
  const retryStart = useCallback(() => startAgainRef.current(), []);
  // Called by the send path when the user presses Start: the plan is then asked of the server from this page.
  // Gives back a function that takes the mark back if the message was not sent.
  const markStart = useCallback(text => {
    if (!leadId || typeof text !== 'string' || !text.startsWith(TEAM_START_TEXT)) return () => {};
    requestPlanStart(leadId);
    return () => cancelPlanStart(leadId);
  }, [leadId]);
  const controls = useMemo(() => ({ ...control, reviseTask, stopTask, stopRun, mergeAgain, resumeRun, retryStart }),
    [control, reviseTask, stopTask, stopRun, mergeAgain, resumeRun, retryStart]);

  return { team, active, run, workers, states, snapshots, failures, unmerged, notice: runNotice(run), control: controls, markStart, reportWorker, registerApprover, approveWorker, retryWorker };
}
