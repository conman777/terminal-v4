import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { subscribeCatalogUpdated } from '../utils/catalogEvents';
import { getAiDisplayLabel } from '../utils/aiProviders';
import { getAgentReasoningLevels } from '../utils/agentReasoning';
import { savedConnectionBinding, savedConnectionOptions } from '../utils/savedConnectionAgents';
import { CODEX_SPEED_OPTIONS, serviceTierEntry } from '../utils/agentServiceTier';
import { ComposerPicker } from './ComposerPicker';
import { AgentModelMenu } from './AgentModelMenu';
import { ModelSettingsPopover } from './ModelSettingsPopover';
import { isConversationAgent } from '../utils/agentLauncher';
import './AgentModelPicker.css';

function initialReasoning(agent, modelId) {
  const levels = getAgentReasoningLevels(agent, modelId) || [];
  if (agent?.runtime === 'v4') {
    const model = agent.models?.find(candidate => candidate.id === modelId)
      || (!modelId ? agent.models?.find(candidate => candidate.default) || agent.models?.[0] : null);
    if (levels.includes(model?.defaultReasoning)) return model.defaultReasoning;
    return levels.includes('high') ? 'high' : levels[0] || '';
  }
  if (levels.includes('xhigh')) return 'xhigh';
  if (levels.includes('high')) return 'high';
  return levels[0] || '';
}

function selectionFor(agent, model, reasoning, serviceTier) {
  const levels = getAgentReasoningLevels(agent, model.id);
  const isConnection = savedConnectionBinding(agent?.id);
  return {
    model: model.id,
    reasoning: levels !== null && !levels.includes(reasoning) ? initialReasoning(agent, model.id) : reasoning || '',
    ...serviceTierEntry(serviceTier),
    ...(!isConnection && agent?.launchCommand ? { launchCommand: agent.launchCommand } : {}),
    ...(!isConnection && agent?.hostShell ? { hostShell: agent.hostShell } : {}),
    ...(typeof agent?.available === 'boolean' ? { available: agent.available } : {}),
  };
}

function normalizeSelection(value) {
  if (!value || typeof value !== 'object' || typeof value.model !== 'string') return null;
  return {
    model: value.model.trim(),
    reasoning: typeof value.reasoning === 'string' ? value.reasoning : '',
    ...serviceTierEntry(value.serviceTier),
    ...(typeof value.launchCommand === 'string' ? { launchCommand: value.launchCommand } : {}),
    ...(typeof value.hostShell === 'string' ? { hostShell: value.hostShell } : {}),
    ...(typeof value.available === 'boolean' ? { available: value.available } : {}),
  };
}

// syncSelection=false limits onChange to deliberate user choices (no catalog defaults or normalization).
// `onContinueIn({ agentId, selection })`, given inside a thread, lets the menu offer other ready
// conversation agents; choosing one of their models (after a confirm step) hands the thread over.
export function AgentModelPicker({ agentId, value, onChange, providers = [], onSelectProvider, compact = false, disabled = false, syncSelection = true, menuControls = false, showSpeed = true, composerTrigger = false, settings = null, onContinueIn = null, pending = false, settingsError = '', className = '' }) {
  const [catalog, setCatalog] = useState(null);
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [customModel, setCustomModel] = useState('');
  const providedAgent = Array.isArray(providers) && providers.length > 0
    ? providers.find(candidate => candidate.id === agentId) || null
    : null;
  const [loading, setLoading] = useState(!providedAgent);
  const [error, setError] = useState('');
  const rootRef = useRef(null);
  const catalogRequestRef = useRef(0);
  const selectionCallbackRef = useRef(onChange);
  selectionCallbackRef.current = onChange;
  const currentSelectionRef = useRef({ agentId, value });
  currentSelectionRef.current = { agentId, value };
  const isConnection = savedConnectionBinding(agentId);
  const effectiveCatalog = catalog || (Array.isArray(providers) && providers.length > 0 ? { agents: providers } : null);
  const agent = (!isConnection || savedConnectionOptions(effectiveCatalog).some(option => option.id === agentId))
    ? effectiveCatalog?.agents?.find(candidate => candidate.id === agentId) || null : null;
  const selection = normalizeSelection(value);
  const reasoningLevels = getAgentReasoningLevels(agent, selection?.model) || [];
  const [handoff, setHandoff] = useState({ agentId: null, pending: null, busy: false, error: '' });
  const handoffTargets = onContinueIn
    ? (effectiveCatalog?.agents || []).filter(candidate => candidate.id === agentId
      || (isConversationAgent(candidate) && candidate.enabled !== false && candidate.available === true && !savedConnectionBinding(candidate.id)))
    : [];
  const handoffAgent = handoff.agentId && handoff.agentId !== agentId ? handoffTargets.find(candidate => candidate.id === handoff.agentId) || null : null;
  const continueIn = async () => {
    const { pending } = handoff;
    if (!pending || !handoffAgent || handoff.busy) return;
    setHandoff(current => ({ ...current, busy: true, error: '' }));
    try {
      await onContinueIn({ agentId: handoffAgent.id, selection: selectionFor(handoffAgent, pending.model, initialReasoning(handoffAgent, pending.model.id)) });
      setHandoff({ agentId: null, pending: null, busy: false, error: '' });
    } catch (failure) {
      setHandoff(current => ({ ...current, busy: false, error: failure?.message || 'The new thread could not be started.' }));
    }
  };
  const handoffMenu = onContinueIn && handoffTargets.length > 1 ? {
    providers: handoffTargets,
    onSelectProvider: id => setHandoff({ agentId: id === agentId ? null : id, pending: null, busy: false, error: '' }),
    ...(handoffAgent ? {
      agent: handoffAgent,
      agentId: handoffAgent.id,
      selection: null,
      reasoningLevels: [],
      showSpeed: false,
      onSelectModel: model => setHandoff(current => ({ ...current, pending: { model, label: model.label || model.id }, error: '' })),
      handoff: { pending: handoff.pending, busy: handoff.busy, error: handoff.error, onConfirm: continueIn, onCancel: () => setHandoff(current => ({ ...current, pending: null, error: '' })) },
    } : {}),
  } : {};
  const showSpeedControl = showSpeed && (agentId === 'codex' || agent?.runtime === 'codex');

  const loadCatalog = useCallback(async (refresh = false) => {
    const requestId = ++catalogRequestRef.current;
    setLoading(true);
    setError('');
    if (savedConnectionBinding(agentId)) {
      setCatalog(null);
      const previous = normalizeSelection(currentSelectionRef.current.value);
      if (syncSelection) selectionCallbackRef.current?.({ model: previous?.model || '', reasoning: '', available: false });
    }
    try {
      const response = await apiFetch(`/api/agent/catalog${refresh ? '?refresh=true' : ''}`);
      const payload = await response.json();
      if (requestId !== catalogRequestRef.current || currentSelectionRef.current.agentId !== agentId) return;
      if (!response.ok) throw new Error(payload?.error || 'Failed to load agent models');
      if (savedConnectionBinding(agentId) && !savedConnectionOptions(payload).some(option => option.id === agentId)) {
        throw new Error('This saved connection revision is no longer available. Choose its current entry when starting a conversation.');
      }
      setCatalog(payload);
      if (!syncSelection) return;
      const selectedAgent = payload.agents?.find(candidate => candidate.id === agentId);
      const savedSelection = normalizeSelection(currentSelectionRef.current.value);
      if (savedConnectionBinding(agentId)) {
        selectionCallbackRef.current?.(selectionFor(selectedAgent, { id: savedSelection?.model || '' }, ''));
      } else if (!savedSelection && selectedAgent?.models?.length) {
        const defaultModel = selectedAgent.models.find(model => model.default) || selectedAgent.models[0];
        selectionCallbackRef.current?.(selectionFor(selectedAgent, defaultModel, initialReasoning(selectedAgent, defaultModel.id)));
      } else if (!savedSelection && selectedAgent?.runtime === 'v4') {
        selectionCallbackRef.current?.(selectionFor(selectedAgent, { id: '' }, ''));
      }
    } catch (loadError) {
      if (requestId === catalogRequestRef.current) setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      if (requestId === catalogRequestRef.current) setLoading(false);
    }
  }, [agentId, syncSelection]);

  useEffect(() => {
    setIsOpen(false);
    setSearch('');
    setCustomModel('');
    setHandoff({ agentId: null, pending: null, busy: false, error: '' });
    if (providedAgent) {
      setLoading(false);
      setError('');
      if (syncSelection && !normalizeSelection(currentSelectionRef.current.value)) {
        if (providedAgent.models?.length) {
          const defaultModel = providedAgent.models.find(model => model.default) || providedAgent.models[0];
          selectionCallbackRef.current?.(selectionFor(providedAgent, defaultModel, initialReasoning(providedAgent, defaultModel.id)));
        } else if (providedAgent.runtime === 'v4') {
          selectionCallbackRef.current?.(selectionFor(providedAgent, { id: '' }, ''));
        }
      }
      return undefined;
    }
    void loadCatalog(false);
    return () => { catalogRequestRef.current += 1; };
  }, [agentId]);

  useEffect(() => subscribeCatalogUpdated(() => {
    void loadCatalog(true);
  }), [loadCatalog]);

  useEffect(() => {
    if (syncSelection && selection && agent) {
      const liveSelection = selectionFor(agent, { id: selection.model }, selection.reasoning, selection.serviceTier);
      if (JSON.stringify(liveSelection) !== JSON.stringify(selection)) selectionCallbackRef.current?.(liveSelection);
    }
  }, [agent, selection?.model, selection?.reasoning, selection?.serviceTier, selection?.launchCommand, selection?.hostShell, selection?.available]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const closeOnOutsideClick = event => {
      if (!rootRef.current?.contains(event.target)) setIsOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [isOpen]);

  const visibleModels = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (agent?.models || []).filter(model => !query || `${model.id} ${model.label}`.toLowerCase().includes(query));
  }, [agent, search]);

  const selectedModel = agent?.models?.find(model => model.id === selection?.model);
  const fallbackModel = !isConnection && (agent?.models?.find(model => model.default) || agent?.models?.[0]);
  const triggerLabel = loading && !selection ? 'Loading models…' : selectedModel?.label || selection?.model || fallbackModel?.label || (agent?.connectionProfile ? 'Choose a model ID' : agent?.runtime === 'v4' ? 'Provider default' : agent?.runtime === 'codex' ? 'Codex default' : 'Choose a model');

  const selectModel = model => {
    onChange?.(selectionFor(agent, model, selection?.reasoning || initialReasoning(agent, model.id), selection?.serviceTier));
    setIsOpen(false);
    setSearch('');
  };

  if (menuControls) {
    return <AgentModelMenu agent={agent} providers={providers} onSelectProvider={onSelectProvider} selection={selection} reasoningLevels={reasoningLevels} loading={loading} error={error}
      disabled={disabled} agentId={agentId} showSpeed={showSpeedControl} onRetry={() => void loadCatalog(true)} onSelectModel={selectModel} onChange={onChange} />;
  }

  if (compact) {
    const providerLabel = agent?.label || getAiDisplayLabel(agentId) || (agentId === 'codex' ? 'Codex' : agentId === 'claude' ? 'Claude Code' : 'Agent');
    const mark = agentId === 'codex' ? 'C' : agentId === 'claude' ? 'A' : (providerLabel || 'V')[0].toUpperCase();
    return <ModelSettingsPopover value={selection} modelLabel={triggerLabel} providerLabel={providerLabel}
      mark={mark} disabled={disabled} composerTrigger={composerTrigger} reasoningLevels={reasoningLevels} settings={settings}
      pending={pending} error={settingsError} className={className}
      triggerTitle={showSpeedControl ? 'Model, reasoning and speed' : 'Model and reasoning'}
      label={`${providerLabel} model ${triggerLabel}`} dialogLabel={`Choose ${providerLabel} model`}>
      <AgentModelMenu agent={agent} agentId={agentId} providers={providers} onSelectProvider={onSelectProvider} selection={selection} reasoningLevels={reasoningLevels} loading={loading} error={error}
        disabled={disabled} showSpeed={showSpeedControl} onRetry={() => void loadCatalog(true)} onSelectModel={selectModel} onChange={onChange}
        handoffAvailable={Boolean(handoffMenu.providers)} {...handoffMenu} />
    </ModelSettingsPopover>;
  }

  return (
    <div className={`tv4-agent-model-picker agent-model-picker-surface${compact ? ' tv4-agent-model-picker-compact' : ''}`} ref={rootRef} onKeyDown={event => {
      if (event.key === 'Escape' && isOpen) {
        event.preventDefault();
        event.stopPropagation();
        setIsOpen(false);
        rootRef.current?.querySelector('.tv4-agent-model-trigger')?.focus();
      }
    }}>
      <div className="tv4-agent-model-picker-label-row">
        <label>{compact ? 'Model' : `${agent?.label || 'Agent'} model`}</label>
        <span>{agent?.status === 'auth-required' ? 'authentication required' : agent?.status === 'not-installed' ? 'not installed' : agent?.status === 'not-configured' ? 'API key required' : agent?.runtime === 'v4' ? 'V4 agent' : 'Ready'}</span>
      </div>
      {isConnection && error && <p role="alert" className="tv4-agent-model-state error">{error}</p>}
      <div className={"tv4-agent-model-picker-controls" + (reasoningLevels.length || (compact && showSpeedControl) ? "" : " tv4-agent-model-controls-single")}>
        <button
          type="button"
          className={`tv4-agent-model-trigger${isOpen ? ' active' : ''}`}
          onClick={() => setIsOpen(open => !open)}
          disabled={disabled}
          aria-expanded={isOpen && !disabled ? 'true' : 'false'}
          aria-haspopup="dialog"
          aria-label={`${agent?.label || 'Agent'} model ${triggerLabel}`}
        >
          <span className={`tv4-agent-model-mark tv4-agent-model-mark-${agentId || 'agent'}`} aria-hidden="true">{agentId === 'codex' ? 'C' : agentId === 'claude' ? 'A' : agent?.runtime === 'v4' ? 'V' : 'G'}</span>
          <span className="tv4-agent-model-trigger-copy"><strong>{triggerLabel}</strong><small>{agent?.label || 'Terminal v4'}</small></span>
          <span className="tv4-agent-model-chevron" aria-hidden="true">⌄</span>
        </button>
        {reasoningLevels.length > 0 && (compact ? <ComposerPicker
          label="Agent reasoning effort" menuTitle="Reasoning" displayPrefix="Reasoning: " className="composer-picker-reasoning"
          value={reasoningLevels.includes(selection?.reasoning) ? selection.reasoning : initialReasoning(agent, selection?.model)}
          options={reasoningLevels.map(level => ({ value: level, label: level === 'xhigh' ? 'Extra high' : level.charAt(0).toUpperCase() + level.slice(1) }))}
          disabled={!selection || disabled} onChange={reasoning => selection && onChange?.({ ...selection, reasoning })}
        /> : (
          <label className="tv4-agent-reasoning-field">
            <span>Reasoning</span>
            <select value={reasoningLevels.includes(selection?.reasoning) ? selection.reasoning : initialReasoning(agent, selection?.model)} onChange={event => selection && onChange?.({ ...selection, reasoning: event.target.value })} disabled={!selection || disabled} aria-label="Agent reasoning effort">
              {reasoningLevels.map(level => <option key={level} value={level}>{level}</option>)}
            </select>
          </label>
        ))}
        {compact && showSpeedControl && <ComposerPicker
          label="Codex speed" menuTitle="Speed" displayPrefix="Speed: " className="composer-picker-speed"
          value={selection?.serviceTier || ''} options={CODEX_SPEED_OPTIONS}
          disabled={!selection || disabled} onChange={tier => selection && onChange?.({ ...selection, serviceTier: tier || null })}
        />}
      </div>
      {agent?.id === 'codex' && agent?.help && (!compact || agent.status !== 'ready') && <p className="tv4-agent-model-state">{agent.help}</p>}
      {agent?.status !== 'ready' && <div className={`tv4-agent-status tv4-agent-status-${agent?.status || 'unknown'}`}>{agent?.status === 'auth-required' ? `Log in to ${agent.label} before starting it.` : agent?.status === 'not-installed' ? `${agent.label} is not installed on this host.` : agent?.status === 'not-configured' ? 'Add an API key for this provider in Settings.' : agent?.status === 'unsupported' ? 'This provider needs an additional V4 adapter.' : 'Agent availability is unknown.'}</div>}
      {isOpen && !disabled && (
        <div className="tv4-agent-model-popover" role="dialog" aria-label={`Choose ${agent?.label || 'agent'} model`}>
          <div className="tv4-agent-model-popover-header">
            <input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search models…" aria-label={`Search ${agent?.label || 'agent'} models`} autoFocus />
            <button type="button" className="tv4-agent-model-refresh" onClick={() => void loadCatalog(true)} disabled={loading} aria-label="Refresh agent models" title="Refresh native agent status">↻</button>
          </div>
          {agent?.runtime === 'v4' && <div className="tv4-agent-custom-model">
            <label>Custom model ID<input value={customModel} onChange={event => setCustomModel(event.target.value)} placeholder="provider/model" maxLength={200} /></label>
            <button type="button" disabled={!customModel.trim()} onClick={() => selectModel({ id: customModel.trim() })}>Use custom model</button>
          </div>}
          <div className="tv4-agent-model-results">
            {loading && <div className="tv4-agent-model-state">Loading native agent catalog…</div>}
            {!loading && error && !isConnection && <div className="tv4-agent-model-state error">{error}</div>}
            {!loading && !error && visibleModels.length === 0 && <div className="tv4-agent-model-state">{agent?.runtime === 'v4' && !search ? 'Enter a model ID supported by this provider.' : 'No models match that search.'}</div>}
            {!loading && !error && visibleModels.map(model => (
              <button type="button" key={model.id} className={`tv4-agent-model-option${selection?.model === model.id ? ' selected' : ''}`} onClick={() => selectModel(model)} aria-label={model.label}>
                <span>{model.label}</span><small>{model.id}</small>{selection?.model === model.id && <span aria-hidden="true">✓</span>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
