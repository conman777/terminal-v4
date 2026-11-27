import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { captureAuthScope, isAuthScopeCurrent } from '../utils/auth';
import { getEnvironmentSignal } from '../utils/remoteEnvironments';
import { subscribeCatalogUpdated } from '../utils/catalogEvents';
import { PLAN_MARKER } from '../utils/planMode';
import {
  IDEAS_LIMITS,
  buildBreakdownModelOptions,
  buildIdeasBreakdownPrompt,
  countActiveIdeas,
  createIdeaThought,
  extractAssistantReplyText,
  ideasContentEqual,
  ideasLimitMessage,
  mergeIdeas,
  parseIdeasFromSnapshot,
} from '../utils/orchestraIdeas';

export const BREAKDOWN_POLL_DELAYS_MS = Object.freeze({ first: 1000, factor: 1.5, max: 5000 });
const BREAKDOWN_TIMEOUT_MS = 180_000;
const MAX_SAVE_ATTEMPTS = 4;
const REFRESH_MIN_GAP_MS = 2000;
const TERMINAL_SESSION_STATUSES = new Set(['idle', 'completed', 'done', 'error', 'failed', 'interrupted', 'cancelled']);

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function nextBreakdownPollDelay(previous) {
  const { first, factor, max } = BREAKDOWN_POLL_DELAYS_MS;
  return previous ? Math.min(max, Math.round(previous * factor)) : first;
}

async function cleanupTempSession(tempSessionId, interruptFirst = false) {
  if (!tempSessionId) return;
  const encoded = encodeURIComponent(tempSessionId);
  if (interruptFirst) {
    await apiFetch(`/api/structured/sessions/${encoded}/interrupt`, { method: 'POST' }).catch(() => {});
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await apiFetch(`/api/structured/sessions/${encoded}`, { method: 'DELETE' }).catch(() => null);
    if (response?.ok || response?.status === 404) return;
    await sleep(1000).catch(() => {});
  }
}

const ideasUrl = (path) => `/api/workspace/ideas?${new URLSearchParams({ path })}`;

export function useOrchestraIdeas({ workspacePath, sessionId, currentSession, enabled = false, canExecute = true }) {
  const [thoughts, setThoughts] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [catalogAgents, setCatalogAgents] = useState([]);
  const [selectedModelKey, setSelectedModelKey] = useState('');
  const [breakingDown, setBreakingDown] = useState(false);
  const [breakingCount, setBreakingCount] = useState(0);
  const [breakdownError, setBreakdownError] = useState('');

  const stateRef = useRef({ thoughts: [], tasks: [] });
  stateRef.current = { thoughts, tasks };
  const saveChainRef = useRef(Promise.resolve());
  const scopeRef = useRef({ path: '', auth: null, signal: null });
  // Last document the server confirmed for this scope ({ revision, thoughts, tasks }); null until loaded.
  const baseRef = useRef(null);
  const breakdownAbortRef = useRef(null);
  const tempSessionIdRef = useRef(null);

  const modelOptions = useMemo(
    () => buildBreakdownModelOptions(catalogAgents, currentSession),
    [catalogAgents, currentSession]
  );

  const selectedModel = useMemo(
    () => modelOptions.find(option => option.key === selectedModelKey) || modelOptions[0] || null,
    [modelOptions, selectedModelKey]
  );

  const loadCatalog = useCallback(async (signal) => {
    try {
      const response = await apiFetch('/api/agent/catalog', { signal, cache: 'no-store' });
      if (!response.ok) return;
      const data = await response.json();
      if (!signal?.aborted && Array.isArray(data?.agents)) {
        setCatalogAgents(data.agents);
      }
    } catch {
      // Fall back to the active session's model when catalog is unavailable.
    }
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    void loadCatalog(controller.signal);
    const unsubscribe = subscribeCatalogUpdated(() => {
      void loadCatalog(controller.signal);
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [enabled, loadCatalog]);

  const isScopeCurrent = useCallback((scope) => scopeRef.current === scope && Boolean(scope.controller)
    && !scope.controller.signal.aborted && !scope.signal?.aborted && isAuthScopeCurrent(scope.auth), []);

  const showDocument = useCallback((next) => {
    stateRef.current = next;
    setThoughts(next.thoughts);
    setTasks(next.tasks);
  }, []);

  const saveNow = useCallback(async (scope) => {
    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
      const base = baseRef.current;
      if (!isScopeCurrent(scope) || !base) return;
      const local = stateRef.current;
      if (ideasContentEqual(local, base)) return;
      const limitMessage = ideasLimitMessage(local);
      if (limitMessage) {
        setError(limitMessage);
        return;
      }
      const response = await apiFetch(ideasUrl(scope.path), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseRevision: base.revision, thoughts: local.thoughts, tasks: local.tasks }),
      });
      const body = await response.json().catch(() => null);
      if (!isScopeCurrent(scope)) return;
      if (response.ok) {
        baseRef.current = { revision: body?.revision, thoughts: local.thoughts, tasks: local.tasks };
        setError('');
        return;
      }
      if (response.status === 409 && body?.current) {
        if (body.notice) setNotice(body.notice);
        showDocument(mergeIdeas(base, stateRef.current, body.current));
        baseRef.current = body.current;
        continue;
      }
      throw new Error(body?.error || 'Could not save project ideas');
    }
    if (isScopeCurrent(scope) && baseRef.current && !ideasContentEqual(stateRef.current, baseRef.current)) {
      setError('Ideas keep changing on another device. Your changes are kept here; they will save on your next edit.');
    }
  }, [isScopeCurrent, showDocument]);

  const syncFromServer = useCallback(async (scope) => {
    if (!isScopeCurrent(scope)) return;
    let response = await apiFetch(ideasUrl(scope.path), { signal: scope.controller.signal, cache: 'no-store' });
    let body = await response.json().catch(() => null);
    if (!response.ok && body?.code === 'ideas_unreadable') {
      // The server moved the unreadable file aside; the next read starts from an empty pad.
      if (isScopeCurrent(scope)) setNotice(body.error);
      response = await apiFetch(ideasUrl(scope.path), { signal: scope.controller.signal, cache: 'no-store' });
      body = await response.json().catch(() => null);
    }
    if (!isScopeCurrent(scope)) return;
    if (!response.ok || !body?.revision) {
      throw new Error(body?.error || 'Could not load project ideas');
    }
    const remote = {
      revision: body.revision,
      thoughts: Array.isArray(body.thoughts) ? body.thoughts : [],
      tasks: Array.isArray(body.tasks) ? body.tasks : [],
    };
    if (baseRef.current?.revision !== remote.revision || !ideasContentEqual(stateRef.current, remote)) {
      showDocument(mergeIdeas(baseRef.current, stateRef.current, remote));
    }
    baseRef.current = remote;
    setError('');
    await saveNow(scope);
  }, [isScopeCurrent, saveNow, showDocument]);

  // Loads, refreshes and saves run one at a time per scope so the base revision always
  // matches the last document this device saw.
  const enqueue = useCallback((scope, job) => {
    saveChainRef.current = saveChainRef.current
      .catch(() => {})
      .then(() => job(scope))
      .catch(jobError => {
        if (jobError?.name === 'AbortError' || !isScopeCurrent(scope)) return;
        setError(jobError?.message || 'Could not sync project ideas.');
      });
    return saveChainRef.current;
  }, [isScopeCurrent]);

  useEffect(() => {
    setError('');
    setNotice('');
    setBreakdownError('');
    baseRef.current = null;
    stateRef.current = { thoughts: [], tasks: [] };
    setThoughts([]);
    setTasks([]);
    if (!enabled || !workspacePath) {
      scopeRef.current = { path: '', auth: null, signal: null };
      setLoading(false);
      return undefined;
    }
    const scope = {
      path: workspacePath,
      auth: captureAuthScope(),
      signal: getEnvironmentSignal(),
      controller: new AbortController(),
      saveQueued: false,
      lastSyncAt: 0,
    };
    scopeRef.current = scope;

    setLoading(true);
    scope.lastSyncAt = Date.now();
    void enqueue(scope, syncFromServer).finally(() => {
      if (scopeRef.current === scope) setLoading(false);
    });

    const refresh = () => {
      if (document.visibilityState === 'hidden' || Date.now() - scope.lastSyncAt < REFRESH_MIN_GAP_MS) return;
      scope.lastSyncAt = Date.now();
      void enqueue(scope, syncFromServer);
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      scope.controller.abort();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, enqueue, syncFromServer, workspacePath]);

  useEffect(() => () => {
    breakdownAbortRef.current?.abort();
    const activeTemp = tempSessionIdRef.current;
    tempSessionIdRef.current = null;
    if (activeTemp) void cleanupTempSession(activeTemp, true);
  }, [workspacePath]);

  const persist = useCallback(() => {
    const scope = scopeRef.current;
    if (!scope.controller || scope.saveQueued) return;
    // One queued save is enough: it sends whatever the pad holds when it runs.
    scope.saveQueued = true;
    void enqueue(scope, async () => {
      scope.saveQueued = false;
      await saveNow(scope);
    });
  }, [enqueue, saveNow]);

  const applyUpdate = useCallback((updater) => {
    const next = updater(stateRef.current);
    showDocument(next);
    persist();
    return next;
  }, [persist, showDocument]);

  const dismissNotice = useCallback(() => setNotice(''), []);

  const addThought = useCallback((text) => {
    const created = createIdeaThought(text);
    if (!created) return false;
    if (stateRef.current.thoughts.length >= IDEAS_LIMITS.thoughts) {
      setError(`This pad holds up to ${IDEAS_LIMITS.thoughts} thoughts. Delete some to add more.`);
      return false;
    }
    applyUpdate(current => ({
      thoughts: [...current.thoughts, created],
      tasks: current.tasks,
    }));
    return true;
  }, [applyUpdate]);

  // Adds thoughts and waits for the save; true only when the server's copy holds every one of them.
  const importThoughts = useCallback(async (incoming) => {
    const scope = scopeRef.current;
    if (!scope.controller || !baseRef.current || !Array.isArray(incoming)) return false;
    const known = new Set(stateRef.current.thoughts.map(item => item.id));
    const fresh = incoming.filter(item => !known.has(item.id));
    if (stateRef.current.thoughts.length + fresh.length > IDEAS_LIMITS.thoughts) {
      setError(`This pad holds up to ${IDEAS_LIMITS.thoughts} thoughts. Delete some to add more.`);
      return false;
    }
    if (fresh.length) showDocument({ thoughts: [...stateRef.current.thoughts, ...fresh], tasks: stateRef.current.tasks });
    await enqueue(scope, saveNow);
    const saved = new Set((baseRef.current?.thoughts || []).map(item => item.id));
    return isScopeCurrent(scope) && incoming.every(item => saved.has(item.id));
  }, [enqueue, isScopeCurrent, saveNow, showDocument]);

  const deleteThought = useCallback((id) => {
    applyUpdate(current => ({
      thoughts: current.thoughts.filter(item => item.id !== id),
      tasks: current.tasks.map(task => ({
        ...task,
        from: Array.isArray(task.from) ? task.from.filter(sourceId => sourceId !== id) : [],
      })),
    }));
  }, [applyUpdate]);

  const toggleTask = useCallback((id) => {
    applyUpdate(current => ({
      thoughts: current.thoughts,
      tasks: current.tasks.map(task => (task.id === id ? { ...task, selected: !task.selected } : task)),
    }));
  }, [applyUpdate]);

  const toggleAllReady = useCallback(() => {
    applyUpdate(current => {
      const ready = current.tasks.filter(task => !task.ask || task.answer);
      const nextSelected = !ready.every(task => task.selected);
      return {
        thoughts: current.thoughts,
        tasks: current.tasks.map(task => (!task.ask || task.answer ? { ...task, selected: nextSelected } : task)),
      };
    });
  }, [applyUpdate]);

  const clearTaskSelection = useCallback(() => {
    applyUpdate(current => ({
      thoughts: current.thoughts,
      tasks: current.tasks.map(task => ({ ...task, selected: false })),
    }));
  }, [applyUpdate]);

  const renameTask = useCallback((id, title) => {
    const trimmed = String(title || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);
    if (!trimmed) return;
    applyUpdate(current => ({
      thoughts: current.thoughts,
      tasks: current.tasks.map(task => (task.id === id ? { ...task, title: trimmed } : task)),
    }));
  }, [applyUpdate]);

  const discardTask = useCallback((id) => {
    applyUpdate(current => ({
      thoughts: current.thoughts,
      tasks: current.tasks.filter(task => task.id !== id),
    }));
  }, [applyUpdate]);

  const answerTask = useCallback((id, option) => {
    const cleaned = String(option || '').trim();
    if (!cleaned) return;
    if (cleaned.toLowerCase() === 'skip it') {
      discardTask(id);
      return;
    }
    applyUpdate(current => ({
      thoughts: current.thoughts,
      tasks: current.tasks.map(task => (task.id === id ? { ...task, answer: cleaned, selected: true } : task)),
    }));
  }, [applyUpdate, discardTask]);

  const markPlanned = useCallback((taskIds) => {
    const plannedSet = new Set(taskIds);
    applyUpdate(current => ({
      thoughts: current.thoughts,
      tasks: current.tasks.filter(task => !plannedSet.has(task.id)),
    }));
  }, [applyUpdate]);

  const stopBreakdown = useCallback(() => {
    breakdownAbortRef.current?.abort();
    breakdownAbortRef.current = null;
    const tempId = tempSessionIdRef.current;
    tempSessionIdRef.current = null;
    setBreakingDown(false);
    setBreakingCount(0);
    if (tempId) void cleanupTempSession(tempId, true);
  }, []);

  const breakDownThoughts = useCallback(async () => {
    if (!canExecute || !workspacePath || breakingDown) return false;
    const unused = stateRef.current.thoughts.filter(item => !item.used);
    if (!unused.length) return false;
    const chosen = selectedModel;
    if (!chosen?.provider) {
      setBreakdownError('Pick a structured agent model to break down thoughts.');
      return false;
    }

    const controller = new AbortController();
    breakdownAbortRef.current?.abort();
    breakdownAbortRef.current = controller;
    const scope = scopeRef.current;
    const isActive = () => !controller.signal.aborted && scopeRef.current === scope
      && !scope.signal?.aborted && isAuthScopeCurrent(scope.auth);

    setBreakdownError('');
    setBreakingDown(true);
    setBreakingCount(unused.length);

    let tempId = null;
    let settled = false;
    try {
      const createRes = await apiFetch('/api/structured/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          cwd: workspacePath,
          provider: chosen.provider,
          ...(chosen.model ? { model: chosen.model } : {}),
          ...(chosen.reasoning ? { reasoning: chosen.reasoning } : {}),
          title: 'Ideas breakdown',
        }),
      });
      const created = await createRes.json().catch(() => null);
      if (!createRes.ok || !created?.id) {
        throw new Error(created?.error || 'Could not start ideas breakdown session.');
      }
      tempId = created.id;
      tempSessionIdRef.current = tempId;

      // Hide the scratch session from the thread list; it is deleted once the reply is in.
      await apiFetch(`/api/structured/sessions/${encodeURIComponent(tempId)}/thread`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ archived: true, ...(sessionId ? { companionOf: sessionId } : {}) }),
      }).catch(() => {});

      // Plan turns run read-only (Claude plan mode, Codex read-only sandbox, CLI plan modes).
      // V4 has no per-turn plan mode, so it keeps its normal tool approvals.
      const isV4 = created.runtime === 'v4' || chosen.provider === 'v4';
      const sendRes = await apiFetch(`/api/structured/sessions/${encodeURIComponent(tempId)}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ content: `${isV4 ? '' : PLAN_MARKER}${buildIdeasBreakdownPrompt(unused)}` }),
      });
      if (!sendRes.ok) {
        const sendPayload = await sendRes.json().catch(() => null);
        throw new Error(sendPayload?.error || 'Could not send thoughts to the model.');
      }

      const deadline = Date.now() + BREAKDOWN_TIMEOUT_MS;
      let parsedTasks = [];
      let delay = 0;
      while (Date.now() < deadline) {
        delay = nextBreakdownPollDelay(delay);
        await sleep(delay, controller.signal);
        if (!isActive()) return false;
        const pollRes = await apiFetch(`/api/structured/sessions/${encodeURIComponent(tempId)}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!pollRes.ok) continue;
        const snapshot = await pollRes.json().catch(() => null);
        parsedTasks = parseIdeasFromSnapshot(snapshot, unused);
        const status = String(snapshot?.status || '').toLowerCase();
        const finished = TERMINAL_SESSION_STATUSES.has(status);
        if (finished) settled = true;
        if (parsedTasks.length) break;
        if (status === 'waiting_approval') {
          throw new Error('The model requested a tool approval during breakdown. Try a different model or simpler thoughts.');
        }
        if (finished) {
          const eventError = Array.isArray(snapshot?.events)
            ? [...snapshot.events].reverse().find(event => event?.type === 'error' || event?.type === 'turn_failed')?.message
            : '';
          throw new Error(eventError || (extractAssistantReplyText(snapshot)
            ? 'Could not parse potential tasks from the reply. Try breaking them down again.'
            : 'The model finished without returning potential tasks.'));
        }
      }

      if (!isActive()) return false;
      if (!parsedTasks.length) {
        throw new Error('The model took too long to break down these thoughts. Try again.');
      }
      if (stateRef.current.tasks.length + parsedTasks.length > IDEAS_LIMITS.tasks) {
        throw new Error(`This would go past ${IDEAS_LIMITS.tasks} potential tasks. Plan or discard some first, then break down again.`);
      }

      const usedIds = new Set(unused.map(item => item.id));
      applyUpdate(current => ({
        thoughts: current.thoughts.map(item => (usedIds.has(item.id) ? { ...item, used: true } : item)),
        tasks: [...current.tasks, ...parsedTasks],
      }));
      return true;
    } catch (runError) {
      if (runError?.name === 'AbortError') return false;
      if (isActive()) {
        setBreakdownError(runError?.message || 'Could not break down thoughts.');
      }
      return false;
    } finally {
      if (tempSessionIdRef.current === tempId) tempSessionIdRef.current = null;
      if (breakdownAbortRef.current === controller) breakdownAbortRef.current = null;
      if (isActive()) {
        setBreakingDown(false);
        setBreakingCount(0);
      }
      if (tempId) void cleanupTempSession(tempId, !settled);
    }
  }, [applyUpdate, breakingDown, canExecute, selectedModel, sessionId, workspacePath]);

  const activeCount = useMemo(() => countActiveIdeas(thoughts, tasks), [thoughts, tasks]);
  const unusedCount = useMemo(() => thoughts.filter(item => !item.used).length, [thoughts]);

  return {
    thoughts,
    tasks,
    loading,
    error,
    notice,
    dismissNotice,
    activeCount,
    unusedCount,
    modelOptions,
    selectedModel,
    setSelectedModelKey,
    breakingDown,
    breakingCount,
    breakdownError,
    addThought,
    importThoughts,
    deleteThought,
    toggleTask,
    toggleAllReady,
    clearTaskSelection,
    renameTask,
    discardTask,
    answerTask,
    markPlanned,
    breakDownThoughts,
    stopBreakdown,
  };
}
