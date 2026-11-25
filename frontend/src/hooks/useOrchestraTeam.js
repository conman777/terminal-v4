import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { captureAuthScope, isAuthScopeCurrent } from '../utils/auth';
import { getEnvironmentCacheScope, getEnvironmentSignal } from '../utils/remoteEnvironments';
import { apiFetch } from '../utils/api';
import { resolveAgentSessionLaunch } from '../utils/agentLauncher';
import { recordThreadLineage } from '../utils/threadLineageApi';
import { buildOrchestraGraph, findMatchingBuild } from '../utils/orchestraGraph';
import { stripOrchestraInstructions, withOrchestraInstructions } from '../utils/orchestraMode';
import { memberFor, nextTeamWave, readTeam, teamAccessMode, teamResultsText, isTeamResultsText, workerPrompt, workerTitle } from '../utils/orchestraTeam';

// The server records thread links as fork or worktree only, so workers are linked as forks.
const WORKER_LINK = 'fork';
const starting = new Set();
const reporting = new Set();
const taskIdentity = (build, index) => `${build.key}:task:${index}`;

async function loadWorkerLinks(leadId) {
  const response = await apiFetch('/api/thread-lineage', { cache: 'no-store' });
  if (!response.ok) throw new Error('Related threads are unavailable');
  const data = await response.json();
  return (Array.isArray(data?.links) ? data.links : [])
    .filter(link => link.parentId === leadId && link.kind === WORKER_LINK);
}

// Runs an Orchestra team from the lead's thread: once the plan is started, each task goes to a
// new worker thread on its member's model, a wave at a time, and the lead gets every reply at the end.
export function useOrchestraTeam({ lead, messages, steps, sessions, createStructuredSession, sendToSession, updateAccess, sendLeadMessage, leadBusy }) {
  const team = useMemo(() => readTeam(messages), [messages]);
  const build = useMemo(() => [...steps].reverse().find(step => step.kind === 'build') || null, [steps]);
  const request = useMemo(() => steps.find(step => step.kind === 'user')?.text || '', [steps]);
  const active = Boolean(team && build && lead?.id);
  const tasks = useMemo(() => build?.tasks || [], [build]);
  const [links, setLinks] = useState(null);
  const [inventory, setInventory] = useState([]);
  const [snapshots, setSnapshots] = useState({});
  const [failures, setFailures] = useState({});
  // Tasks this device has started; they count as working until their thread shows up.
  const [launched, setLaunched] = useState({});
  const reported = useRef(null);
  const approvers = useRef(new Map());
  const buildScope = useMemo(() => ({ auth: captureAuthScope(), environment: getEnvironmentSignal() }), [lead?.id, build?.key]);
  const buildScopeRef = useRef(buildScope); buildScopeRef.current = buildScope;
  const isCurrent = () => buildScopeRef.current === buildScope && isAuthScopeCurrent(buildScope.auth) && !buildScope.environment.aborted;

  useEffect(() => {
    setLinks(null); setSnapshots({}); setFailures({}); setLaunched({});
    if (!active) return undefined;
    let cancelled = false;
    const refresh = async () => {
      try {
        const [related, response] = await Promise.all([loadWorkerLinks(lead.id), apiFetch('/api/structured/sessions?view=inventory', { cache: 'no-store' })]);
        if (!response.ok) throw new Error('Worker threads are unavailable');
        const all = await response.json();
        if (!Array.isArray(all)) throw new Error('Worker inventory is invalid');
        if (!cancelled) { setInventory(all); setLinks(related); }
      } catch { /* Keep the last confirmed identities. */ }
    };
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [active, lead?.id, build?.key]);

  const workers = useMemo(() => {
    if (!active || !links) return {};
    const known = new Map(sessions.map(session => [session.id, session]));
    inventory.forEach(session => {
      if ((session.statusSeq || 0) >= (known.get(session.id)?.statusSeq || 0)) known.set(session.id, session);
    });
    return Object.fromEntries(tasks.flatMap((task, index) => {
      const link = links.find(link => link.orchestraKey === taskIdentity(build, index));
      const session = link && known.get(link.childId);
      return link ? [[index, { sessionId: link.childId, runtime: session?.runtime, status: session?.status, statusSeq: session?.statusSeq, member: memberFor(team, task, index) }]] : [];
    }));
  }, [active, links, inventory, sessions, tasks, team, build]);

  const states = useMemo(() => Object.fromEntries(tasks.flatMap((_, index) => {
    if (failures[index]) return [[index, 'failed']];
    if (workers[index]) return [[index, snapshots[workers[index].sessionId]?.state || 'working']];
    return launched[index] ? [[index, 'working']] : [];
  })), [tasks, workers, snapshots, failures, launched]);

  const reportWorker = useCallback((sessionId, snapshot) => {
    setSnapshots(current => {
      const previous = current[sessionId];
      if (previous && ['state', 'activity', 'reply', 'approval', 'isApproving', 'approvalError', 'isStreaming'].every(key => previous[key] === snapshot[key])
        && JSON.stringify(previous.helpers || []) === JSON.stringify(snapshot.helpers || [])) return current;
      return { ...current, [sessionId]: snapshot };
    });
  }, []);

  const startWorker = useCallback(async (index, replaces = null) => {
    const current = () => buildScopeRef.current === buildScope && isAuthScopeCurrent(buildScope.auth) && !buildScope.environment.aborted;
    const task = tasks[index];
    const member = memberFor(team, task, index);
    const title = workerTitle(index, task.title);
    const identity = taskIdentity(build, index);
    const claim = JSON.stringify([captureAuthScope().userId, getEnvironmentCacheScope(), lead.id, identity]);
    if (starting.has(claim)) return;
    starting.add(claim);
    try {
      // Check again just before creating: another tab or device may have started it.
      const fresh = await loadWorkerLinks(lead.id);
      if (!current()) return;
      if (fresh.some(link => link.orchestraKey === identity && link.childId !== replaces)) { setLinks(fresh); return; }
      const launch = await resolveAgentSessionLaunch(member.agentId, { model: member.model, reasoning: member.reasoning || undefined });
      if (!current()) return;
      if (launch.kind !== 'structured') throw new Error(`${member.label} can't run as a team member.`);
      const worker = await createStructuredSession({ cwd: lead.cwd, provider: launch.provider, model: launch.model, reasoning: launch.reasoning,
        serviceTier: launch.serviceTier, title, shouldSelectSession: () => false });
      if (!current()) return;
      if (!worker?.id) throw new Error('The worker thread could not be created.');
      const recorded = await recordThreadLineage(worker.id, lead.id, WORKER_LINK, { orchestraKey: identity, ...(replaces ? { replaces } : {}) });
      const related = await loadWorkerLinks(lead.id);
      if (!current()) return;
      setLinks(related);
      if (!recorded || !related.some(link => link.childId === worker.id && link.orchestraKey === identity)) {
        if (related.some(link => link.orchestraKey === identity)) return;
        throw new Error('The worker identity could not be saved.');
      }
      setInventory(current => [...current, { ...worker, status: 'running' }]);
      const access = teamAccessMode(launch.provider, lead.accessMode);
      if (access !== (worker.accessMode || 'auto-edit')) await updateAccess(worker.id, access).catch(() => {});
      if (!current()) return;
      const receipt = await sendToSession(worker.id, workerPrompt({ request, tasks, index }));
      if (receipt && receipt.accepted === false) throw new Error(`${member.label} did not accept the task.`);
    } catch (error) {
      if (current()) setFailures(current => ({ ...current, [index]: error.message || 'The worker could not start.' }));
    } finally { starting.delete(claim); }
  }, [build, buildScope, createStructuredSession, lead, request, sendToSession, tasks, team, updateAccess]);

  useEffect(() => {
    if (!active || build.finished || !links) return;
    const next = nextTeamWave(tasks, states);
    if (!next.length) return;
    setLaunched(current => ({ ...current, ...Object.fromEntries(next.map(index => [index, true])) }));
    next.forEach(index => { void startWorker(index); });
  }, [active, build, links, startWorker, states, tasks]);

  const allSettled = active && tasks.length > 0 && tasks.every((_, index) => states[index] === 'done' || states[index] === 'failed');
  useEffect(() => {
    if (!allSettled || build.finished || leadBusy) return;
    const results = tasks.map((task, index) => ({ title: task.title, member: memberFor(team, task, index),
      reply: failures[index] ? `Could not start: ${failures[index]}` : states[index] === 'failed' ? 'Worker failed or stopped without a complete reply.' : snapshots[workers[index]?.sessionId]?.reply || '' }));
    const text = teamResultsText(results);
    const claim = JSON.stringify([captureAuthScope().userId, getEnvironmentCacheScope(), lead.id, build.key, text]);
    if (reported.current === claim || reporting.has(claim)) return;
    reporting.add(claim);
    reported.current = claim;
    // The lead checks the team's work next, so it needs to be able to ask before running checks.
    const access = teamAccessMode(lead.provider, lead.accessMode);
    const ready = access !== (lead.accessMode || 'auto-edit') ? updateAccess(lead.id, access).catch(() => {}) : Promise.resolve();
    // Resolves true once the results are delivered (or already were) and false when the attempt was abandoned.
    const send = async () => {
      const response = await apiFetch(`/api/structured/sessions/${encodeURIComponent(lead.id)}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('The lead history could not be checked.');
      const snapshot = await response.json();
      if (!Array.isArray(snapshot?.events)) throw new Error('The lead history is unavailable.');
      const history = snapshot.events.flatMap(event => event.type === 'user_message_accepted' ? [{ ...event, role: 'user' }]
        : event.type === 'message_completed' ? [event] : []);
      const freshBuild = findMatchingBuild(buildOrchestraGraph({ messages: history }).steps, build);
      if (!isCurrent() || !freshBuild) return false;
      if (freshBuild.finished) return true;
      const latestResult = [...history].reverse().find(message => message.role === 'user' && isTeamResultsText(stripOrchestraInstructions(message.content)));
      if (freshBuild.events.some(event => event.kind === 'results') && stripOrchestraInstructions(latestResult?.content) === text) return true;
      const freshLinks = await loadWorkerLinks(lead.id);
      if (!isCurrent() || tasks.some((_, index) => workers[index] && !freshLinks.some(link => link.orchestraKey === taskIdentity(build, index) && link.childId === workers[index].sessionId))) return false;
      await sendLeadMessage(withOrchestraInstructions(text, { team }));
      return true;
    };
    const abandon = () => { if (reported.current === claim) reported.current = null; };
    ready.then(() => globalThis.navigator?.locks ? navigator.locks.request(`orchestra-report:${claim}`, send) : send())
      .then(settled => { if (!settled) abandon(); }, abandon)
      .finally(() => reporting.delete(claim));
  }, [allSettled, build, buildScope, failures, lead, leadBusy, sendLeadMessage, snapshots, states, tasks, team, updateAccess, workers]);

  const registerApprover = useCallback((sessionId, approve) => {
    if (approve) approvers.current.set(sessionId, approve); else approvers.current.delete(sessionId);
  }, []);
  const approveWorker = useCallback((sessionId, approved, answers, options) => approvers.current.get(sessionId)?.(approved, answers, options), []);
  const retryWorker = useCallback(index => {
    const without = current => {
      const next = { ...current };
      delete next[index];
      return next;
    };
    setFailures(without);
    const worker = workers[index];
    if (worker) {
      setSnapshots(current => ({ ...current, [worker.sessionId]: { state: 'working', activity: 'Restarting…', reply: '' } }));
      void startWorker(index, worker.sessionId);
    } else setLaunched(without);
  }, [startWorker, workers]);

  return { team, active, workers, states, snapshots, failures, reportWorker, registerApprover, approveWorker, retryWorker };
}
