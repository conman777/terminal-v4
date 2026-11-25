import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { captureAuthScope, isAuthScopeCurrent } from '../utils/auth';
import { getEnvironmentSignal } from '../utils/remoteEnvironments';
import { subscribeCatalogUpdated } from '../utils/catalogEvents';
import {
  buildBreakdownModelOptions,
  buildIdeasBreakdownPrompt,
  countActiveIdeas,
  createIdeaThought,
  extractAssistantReplyText,
  parseIdeasBreakdownReply,
} from '../utils/orchestraIdeas';

const POLL_INTERVAL_MS = 1200;
const BREAKDOWN_TIMEOUT_MS = 180_000;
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

async function cleanupTempSession(tempSessionId, interruptFirst = false) {
  if (!tempSessionId) return;
  const encoded = encodeURIComponent(tempSessionId);
  if (interruptFirst) {
    await apiFetch(`/api/structured/sessions/${encoded}/interrupt`, { method: 'POST' }).catch(() => {});
  }
  await apiFetch(`/api/structured/sessions/${encoded}`, { method: 'DELETE' }).catch(() => {});
}

export function useOrchestraIdeas({ workspacePath, sessionId, currentSession, enabled = false, canExecute = true }) {
  const [thoughts, setThoughts] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [catalogAgents, setCatalogAgents] = useState([]);
  const [selectedModelKey, setSelectedModelKey] = useState('');
  const [breakingDown, setBreakingDown] = useState(false);
  const [breakingCount, setBreakingCount] = useState(0);
  const [breakdownError, setBreakdownError] = useState('');

  const stateRef = useRef({ thoughts: [], tasks: [] });
  stateRef.current = { thoughts, tasks };
  const saveChainRef = useRef(Promise.resolve());
  const scopeRef = useRef({ path: '', auth: null, signal: null });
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

  useEffect(() => {
    setError('');
    setBreakdownError('');
    if (!enabled || !workspacePath) {
      setThoughts([]);
      setTasks([]);
      setLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    const auth = captureAuthScope();
    const envSignal = getEnvironmentSignal();
    const scope = { path: workspacePath, auth, signal: envSignal };
    scopeRef.current = scope;
    const isCurrent = () => scopeRef.current === scope && !controller.signal.aborted && !envSignal.aborted && isAuthScopeCurrent(auth);

    setLoading(true);
    apiFetch(`/api/workspace/ideas?${new URLSearchParams({ path: workspacePath })}`, {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async response => {
        if (!response.ok) {
          const payload = await response.json().catch(() => null);
          throw new Error(payload?.error || 'Could not load project ideas');
        }
        return response.json();
      })
      .then(data => {
        if (!isCurrent()) return;
        setThoughts(Array.isArray(data?.thoughts) ? data.thoughts : []);
        setTasks(Array.isArray(data?.tasks) ? data.tasks : []);
      })
      .catch(loadError => {
        if (!isCurrent() || loadError?.name === 'AbortError') return;
        setError(loadError?.message || 'Could not load project ideas.');
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [enabled, workspacePath]);

  useEffect(() => () => {
    breakdownAbortRef.current?.abort();
    const activeTemp = tempSessionIdRef.current;
    tempSessionIdRef.current = null;
    if (activeTemp) void cleanupTempSession(activeTemp, true);
  }, [workspacePath]);

  const persist = useCallback((nextThoughts, nextTasks) => {
    const scope = scopeRef.current;
    if (!workspacePath || scope.path !== workspacePath) return;
    const payload = { thoughts: nextThoughts, tasks: nextTasks };
    saveChainRef.current = saveChainRef.current
      .catch(() => {})
      .then(async () => {
        if (scopeRef.current !== scope || scope.signal?.aborted || !isAuthScopeCurrent(scope.auth)) return;
        const response = await apiFetch(`/api/workspace/ideas?${new URLSearchParams({ path: workspacePath })}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error || 'Could not save project ideas');
        }
        if (scopeRef.current === scope) setError('');
      })
      .catch(saveError => {
        if (scopeRef.current === scope) {
          setError(saveError?.message || 'Could not save project ideas.');
        }
      });
  }, [workspacePath]);

  const applyUpdate = useCallback((updater) => {
    const current = stateRef.current;
    const next = updater(current);
    stateRef.current = next;
    setThoughts(next.thoughts);
    setTasks(next.tasks);
    persist(next.thoughts, next.tasks);
    return next;
  }, [persist]);

  const addThought = useCallback((text) => {
    const created = createIdeaThought(text);
    if (!created) return false;
    applyUpdate(current => ({
      thoughts: [...current.thoughts, created].slice(-200),
      tasks: current.tasks,
    }));
    return true;
  }, [applyUpdate]);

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

      if (sessionId) {
        await apiFetch(`/api/structured/sessions/${encodeURIComponent(tempId)}/thread`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({ companionOf: sessionId }),
        }).catch(() => {});
      }

      const sendRes = await apiFetch(`/api/structured/sessions/${encodeURIComponent(tempId)}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ content: buildIdeasBreakdownPrompt(unused) }),
      });
      if (!sendRes.ok) {
        const sendPayload = await sendRes.json().catch(() => null);
        throw new Error(sendPayload?.error || 'Could not send thoughts to the model.');
      }

      const deadline = Date.now() + BREAKDOWN_TIMEOUT_MS;
      let replyText = '';
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS, controller.signal);
        if (!isActive()) return false;
        const pollRes = await apiFetch(`/api/structured/sessions/${encodeURIComponent(tempId)}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!pollRes.ok) continue;
        const snapshot = await pollRes.json().catch(() => null);
        const candidate = extractAssistantReplyText(snapshot);
        if (candidate) {
          replyText = candidate;
          break;
        }
        const status = String(snapshot?.status || '').toLowerCase();
        if (status === 'waiting_approval') {
          throw new Error('The model requested a tool approval during breakdown. Try a different model or simpler thoughts.');
        }
        if (TERMINAL_SESSION_STATUSES.has(status)) {
          const eventError = Array.isArray(snapshot?.events)
            ? [...snapshot.events].reverse().find(event => event?.type === 'error' || event?.type === 'turn_failed')?.message
            : '';
          throw new Error(eventError || 'The model finished without returning potential tasks.');
        }
      }

      if (!isActive()) return false;
      const parsedTasks = parseIdeasBreakdownReply(replyText, unused);
      if (!parsedTasks.length) {
        throw new Error('Could not parse potential tasks from the reply. Try breaking them down again.');
      }

      const usedIds = new Set(unused.map(item => item.id));
      applyUpdate(current => ({
        thoughts: current.thoughts.map(item => (usedIds.has(item.id) ? { ...item, used: true } : item)),
        tasks: [...current.tasks, ...parsedTasks].slice(-100),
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
      if (tempId) void cleanupTempSession(tempId, controller.signal.aborted);
    }
  }, [applyUpdate, breakingDown, canExecute, selectedModel, sessionId, workspacePath]);

  const activeCount = useMemo(() => countActiveIdeas(thoughts, tasks), [thoughts, tasks]);
  const unusedCount = useMemo(() => thoughts.filter(item => !item.used).length, [thoughts]);

  return {
    thoughts,
    tasks,
    loading,
    error,
    activeCount,
    unusedCount,
    modelOptions,
    selectedModel,
    setSelectedModelKey,
    breakingDown,
    breakingCount,
    breakdownError,
    addThought,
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
