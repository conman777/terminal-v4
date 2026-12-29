import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPut } from '../utils/api';
import { apiKeyLabel, normalizeLaunchArgs } from '../utils/aiProviders';
import { notifyCatalogUpdated } from '../utils/catalogEvents';
import { getActiveEnvironment, getEnvironmentSignal, subscribeEnvironment } from '../utils/remoteEnvironments';
import { MountOnFirstOpen } from './MountOnFirstOpen';
import { ProviderConnectionsPanel } from './ProviderConnectionsPanel';
import './ProvidersPanel.css';

const TABS = [
  ['cli', 'CLI Agents'],
  ['keys', 'API Keys'],
  ['servers', 'Local Servers'],
];

const STATUS_LABELS = {
  ready: 'Ready',
  'auth-required': 'Sign in needed',
  'not-installed': 'Not installed',
  disabled: 'Disabled',
};

export function providerStatus(provider) {
  if (provider.installed === false || provider.status === 'not-installed') return 'not-installed';
  if (provider.enabled === false) return 'disabled';
  if (provider.status && STATUS_LABELS[provider.status]) return provider.status;
  if (provider.authenticated === false) return 'auth-required';
  return 'ready';
}

export function slugifyProviderId(name, command, takenIds = []) {
  const fromCommand = String(command || '').trim().split(/\s+/)[0].split(/[\\/]/).pop();
  let base = String(name || fromCommand || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!base) base = String(fromCommand || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!base) base = 'custom-cli';
  if (!/^[a-z]/.test(base) || base.length < 2) base = `cli-${base}`;
  base = base.slice(0, 36).replace(/-+$/, '');
  const taken = new Set(takenIds);
  let id = base;
  for (let suffix = 2; taken.has(id); suffix += 1) id = `${base}-${suffix}`;
  return id;
}

function errorMessage(error, fallback) {
  return error?.message || fallback;
}

export function ProvidersPanel({ onDirtyChange, onLaunchProviderTerminal }) {
  const [activeTab, setActiveTab] = useState('cli');
  const [dirty, setDirty] = useState({ cli: false, keys: false, servers: false });
  const ids = useId();
  const setSectionDirty = useMemo(() => Object.fromEntries(TABS.map(([tab]) => [tab, value => {
    setDirty(previous => previous[tab] === value ? previous : { ...previous, [tab]: value });
  }])), []);
  useEffect(() => { onDirtyChange?.(Object.values(dirty).some(Boolean)); }, [dirty, onDirtyChange]);

  return (
    <section className="providers-panel" aria-label="Providers">
      <div className="providers-panel-tabs" role="tablist" aria-label="Provider types">
        {TABS.map(([tab, label]) => (
          <button
            key={tab}
            type="button"
            role="tab"
            id={`${ids}-tab-${tab}`}
            aria-selected={activeTab === tab}
            aria-controls={`${ids}-panel-${tab}`}
            className={`providers-panel-tab${activeTab === tab ? ' active' : ''}`}
            onClick={() => setActiveTab(tab)}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${ids}-panel-cli`} aria-labelledby={`${ids}-tab-cli`} hidden={activeTab !== 'cli'}>
        <HomeCliAgentsTab onDirtyChange={setSectionDirty.cli} onLaunchProviderTerminal={onLaunchProviderTerminal} />
      </div>
      <div role="tabpanel" id={`${ids}-panel-keys`} aria-labelledby={`${ids}-tab-keys`} hidden={activeTab !== 'keys'}>
        <MountOnFirstOpen isOpen={activeTab === 'keys'}><ApiKeysTab onDirtyChange={setSectionDirty.keys} /></MountOnFirstOpen>
      </div>
      <div role="tabpanel" id={`${ids}-panel-servers`} aria-labelledby={`${ids}-tab-servers`} hidden={activeTab !== 'servers'}>
        <MountOnFirstOpen isOpen={activeTab === 'servers'}><ProviderConnectionsPanel onDirtyChange={setSectionDirty.servers} /></MountOnFirstOpen>
      </div>
    </section>
  );
}

function HomeCliAgentsTab({ onDirtyChange, onLaunchProviderTerminal }) {
  const [scope, setScope] = useState(() => ({ signal: getEnvironmentSignal(), generation: 0 }));
  const remote = Boolean(getActiveEnvironment());
  useEffect(() => {
    const updateScope = () => {
      const signal = getEnvironmentSignal();
      setScope(previous => signal === previous.signal ? previous : { signal, generation: previous.generation + 1 });
    };
    const unsubscribe = subscribeEnvironment(updateScope);
    updateScope();
    return unsubscribe;
  }, []);
  useEffect(() => { if (remote) onDirtyChange?.(false); }, [remote, onDirtyChange]);

  if (remote) return <p className="providers-panel-empty">CLI providers are managed on Home. Select Home to manage them.</p>;
  return <CliAgentsTab key={scope.generation} environmentSignal={scope.signal} onDirtyChange={onDirtyChange} onLaunchProviderTerminal={onLaunchProviderTerminal} />;
}

function CliAgentsTab({ environmentSignal, onDirtyChange, onLaunchProviderTerminal }) {
  const [copilotSession, setCopilotSession] = useState('default');
  const [copilotModel, setCopilotModel] = useState('');
  const [providers, setProviders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: '', command: '', launchArgs: '', loginCommand: '' });
  const [adding, setAdding] = useState(false);
  const mounted = useRef(true);
  const request = useRef(null);
  const formId = useId();

  const load = useCallback(async () => {
    if (environmentSignal.aborted) return;
    request.current?.abort();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, environmentSignal]);
    request.current = controller;
    setLoading(true);
    setLoadError('');
    try {
      const data = await apiGet('/api/agent/providers', { signal });
      if (signal.aborted || !mounted.current) return;
      setProviders(Array.isArray(data?.providers) ? data.providers : []);
    } catch (failure) {
      if (!signal.aborted && mounted.current) setLoadError(errorMessage(failure, 'Unable to load providers'));
    } finally {
      if (!signal.aborted && mounted.current) setLoading(false);
    }
  }, [environmentSignal]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current?.abort(); };
  }, [load]);

  const formDirty = showForm && Object.values(form).some(value => value.trim());
  useEffect(() => { onDirtyChange?.(formDirty); }, [formDirty, onDirtyChange]);

  const replaceProvider = next => {
    if (!next?.id) return false;
    setProviders(previous => previous.some(provider => provider.id === next.id)
      ? previous.map(provider => provider.id === next.id ? next : provider)
      : [...previous, next]);
    return true;
  };

  async function toggle(provider) {
    if (busyId || environmentSignal.aborted) return;
    setBusyId(provider.id);
    setActionError('');
    setNotice('');
    try {
      const result = await apiPut(`/api/agent/providers/${encodeURIComponent(provider.id)}`, { enabled: provider.enabled === false });
      if (!mounted.current) return;
      if (!replaceProvider(result?.provider)) await load();
      notifyCatalogUpdated();
    } catch (failure) {
      if (mounted.current) setActionError(`Could not update ${provider.label}: ${errorMessage(failure, 'Request failed')}`);
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  async function remove(provider) {
    if (busyId || environmentSignal.aborted) return;
    setBusyId(provider.id);
    setActionError('');
    setNotice('');
    try {
      await apiDelete(`/api/agent/providers/${encodeURIComponent(provider.id)}`);
      if (!mounted.current) return;
      setProviders(previous => previous.filter(candidate => candidate.id !== provider.id));
      setNotice(`${provider.label} removed.`);
      notifyCatalogUpdated();
    } catch (failure) {
      if (mounted.current) setActionError(`Could not remove ${provider.label}: ${errorMessage(failure, 'Request failed')}`);
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  async function launch(provider, mode) {
    if (environmentSignal.aborted) return;
    setActionError('');
    try {
      await onLaunchProviderTerminal?.(provider, { mode });
    } catch (failure) {
      if (mounted.current) setActionError(errorMessage(failure, `Could not open a terminal for ${provider.label}`));
    }
  }

  async function refresh() {
    setNotice('');
    setActionError('');
    await load();
    notifyCatalogUpdated();
  }

  async function addCustom(event) {
    event.preventDefault();
    if (adding || environmentSignal.aborted) return;
    const label = form.name.trim();
    const command = form.command.trim();
    if (!label || !command) return;
    const id = slugifyProviderId(label, command, providers.map(provider => provider.id));
    const launchArgs = normalizeLaunchArgs(form.launchArgs);
    const loginCommand = form.loginCommand.trim();
    setAdding(true);
    setActionError('');
    setNotice('');
    try {
      await apiPut(`/api/agent/providers/${encodeURIComponent(id)}`, {
        createOnly: true, enabled: true, label, command,
        ...(launchArgs.length ? { launchArgs } : {}),
        ...(loginCommand ? { loginCommand } : {}),
      });
      if (!mounted.current) return;
      setForm({ name: '', command: '', launchArgs: '', loginCommand: '' });
      setShowForm(false);
      setNotice(`${label} added.`);
      await load();
      notifyCatalogUpdated();
    } catch (failure) {
      if (mounted.current) setActionError(failure?.status === 409
        ? `A provider with ID “${id}” already exists. Refresh status and try again.`
        : `Could not add ${label}: ${errorMessage(failure, 'Request failed')}`);
    } finally {
      if (mounted.current) setAdding(false);
    }
  }

  const updateForm = (name, value) => setForm(previous => ({ ...previous, [name]: value }));

  return (
    <div className="providers-panel-body">
      <div className="providers-panel-toolbar">
        <p>Command-line agents on this host. Enable the ones you want in the agent pickers.</p>
        <button type="button" className="btn-secondary btn-small" onClick={refresh} disabled={loading}>{loading ? 'Refreshing…' : 'Refresh status'}</button>
      </div>
      {loadError && (
        <div className="providers-panel-error" role="alert">
          <span>Could not load CLI providers: {loadError}</span>
          <button type="button" className="btn-secondary btn-small" onClick={load}>Retry</button>
        </div>
      )}
      {actionError && <p className="providers-panel-error" role="alert">{actionError}</p>}
      {notice && <p className="providers-panel-notice" role="status">{notice}</p>}
      {loading && providers.length === 0 && !loadError && <p className="providers-panel-empty" role="status">Checking providers…</p>}
      {!loading && !loadError && providers.length === 0 && <p className="providers-panel-empty" role="status">No CLI providers found.</p>}
      <ul className="providers-panel-list" aria-label="CLI providers">
        {providers.map(provider => {
          const status = providerStatus(provider);
          const enabled = provider.enabled !== false;
          const installed = status !== 'not-installed';
          const copilot = provider.id === 'copilot-cli' && !provider.custom;
          const configurable = copilot && !normalizeLaunchArgs(provider.launchArgs).length;
          const invalidModel = configurable && copilotSession === 'model' && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(copilotModel);
          const sessionProvider = configurable && copilotSession !== 'default'
            ? { ...provider, launchArgs: [copilotSession === 'resume' ? '--resume' : `--model=${copilotSession === 'auto' ? 'auto' : copilotModel}`] }
            : provider;
          const busy = busyId === provider.id;
          return (
            <li key={provider.id} className="providers-card" data-provider={provider.id}>
              <div className="providers-card-main">
                <div className="providers-card-title">
                  <strong>{provider.label}</strong>
                  <span className={`providers-pill providers-pill-${status}`}>{copilot && status === 'ready' && provider.authenticated == null ? 'Installed' : STATUS_LABELS[status]}</span>
                  <span className="providers-badge">{provider.structured ? 'Structured + Terminal' : 'Terminal'}</span>
                  {provider.custom && <span className="providers-badge">Custom</span>}
                </div>
                <code className="providers-card-command">{provider.command}</code>
                {copilot && installed && <>
                  <small>Use your GitHub account with Copilot access. Sign in, then open a terminal. In Copilot, use /user show to check the account, /model to choose a model and /usage for session totals.</small>
                  {configurable ? <div className="providers-form-field">
                    <label htmlFor={`${formId}-copilot-session`}>Copilot session</label>
                    <select id={`${formId}-copilot-session`} value={copilotSession} onChange={event => setCopilotSession(event.target.value)}>
                      <option value="default">CLI default</option>
                      <option value="auto">Auto-select model</option>
                      <option value="model">Use model ID</option>
                      <option value="resume">Resume from session list</option>
                    </select>
                    {copilotSession === 'model' && <>
                      <label htmlFor={`${formId}-copilot-model`}>Copilot model ID</label>
                      <input id={`${formId}-copilot-model`} value={copilotModel} onChange={event => setCopilotModel(event.target.value)}
                        autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={100} aria-invalid={invalidModel} />
                      {invalidModel && <small>Enter a model ID from /model using letters, digits, dots, underscores or hyphens.</small>}
                    </>}
                  </div> : <small>Using configured launch arguments. Change models inside Copilot with /model.</small>}
                </>}
                {copilot && !installed && <small>Install GitHub Copilot CLI on the home computer and refresh this list.</small>}
                {!copilot && provider.help && (status !== 'ready' || (!provider.structured && !provider.custom)) && <small>{provider.help}</small>}
              </div>
              <div className="providers-card-actions">
                <button
                  type="button"
                  role="switch"
                  className="providers-switch"
                  aria-checked={enabled}
                  aria-label={`${enabled ? 'Disable' : 'Enable'} ${provider.label}`}
                  disabled={busy || Boolean(busyId)}
                  onClick={() => toggle(provider)}
                >
                  <span className="providers-switch-knob" aria-hidden="true" />
                </button>
                <button type="button" className="btn-secondary btn-small" disabled={!installed || !onLaunchProviderTerminal}
                  aria-label={`Sign in to ${provider.label}`} onClick={() => launch(provider, 'login')}>Sign in</button>
                <button type="button" className="btn-secondary btn-small" disabled={!enabled || !installed || !onLaunchProviderTerminal || invalidModel}
                  aria-label={`Open ${provider.label} terminal`} onClick={() => launch(sessionProvider, 'run')}>Open terminal</button>
                {provider.custom && (
                  <button type="button" className="btn-secondary btn-small providers-remove" disabled={Boolean(busyId)}
                    aria-label={`Remove ${provider.label}`} onClick={() => remove(provider)}>Remove</button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {showForm ? (
        <form className="providers-form" onSubmit={addCustom} aria-label="Add custom CLI provider">
          <div className="providers-form-field">
            <label htmlFor={`${formId}-name`}>Name</label>
            <input id={`${formId}-name`} value={form.name} onChange={event => updateForm('name', event.target.value)} placeholder="Cursor Agent" autoComplete="off" required />
          </div>
          <div className="providers-form-field">
            <label htmlFor={`${formId}-command`}>Command</label>
            <input id={`${formId}-command`} value={form.command} onChange={event => updateForm('command', event.target.value)} placeholder="cursor-agent or /usr/local/bin/my-cli" autoComplete="off" required />
          </div>
          <div className="providers-form-field">
            <label htmlFor={`${formId}-args`}>Launch args (optional)</label>
            <input id={`${formId}-args`} value={form.launchArgs} onChange={event => updateForm('launchArgs', event.target.value)} placeholder="--yolo" autoComplete="off" />
          </div>
          <div className="providers-form-field">
            <label htmlFor={`${formId}-login`}>Login command (optional)</label>
            <input id={`${formId}-login`} value={form.loginCommand} onChange={event => updateForm('loginCommand', event.target.value)} placeholder="cursor-agent login" autoComplete="off" />
          </div>
          <div className="providers-form-actions">
            <button type="submit" className="btn-primary btn-small" disabled={adding || !form.name.trim() || !form.command.trim()}>{adding ? 'Adding…' : 'Add provider'}</button>
            <button type="button" className="btn-secondary btn-small" disabled={adding} onClick={() => setShowForm(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <button type="button" className="btn-secondary btn-small providers-add" onClick={() => setShowForm(true)}>+ Add custom CLI provider</button>
      )}
    </div>
  );
}

function ApiKeysTab({ onDirtyChange }) {
  const [providers, setProviders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [values, setValues] = useState({});
  const [busyId, setBusyId] = useState(null);
  const mounted = useRef(true);
  const request = useRef(null);
  const searchId = useId();

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setLoadError('');
    try {
      const data = await apiGet('/api/agent/auth', { signal: controller.signal });
      if (controller.signal.aborted || !mounted.current) return;
      setProviders(Array.isArray(data?.providers) ? data.providers : []);
    } catch (failure) {
      if (!controller.signal.aborted && mounted.current) setLoadError(errorMessage(failure, 'Unable to load API providers'));
    } finally {
      if (!controller.signal.aborted && mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current?.abort(); };
  }, [load]);

  useEffect(() => { onDirtyChange?.(Object.values(values).some(value => value?.trim())); }, [values, onDirtyChange]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return providers
      .filter(provider => provider.methods?.includes('api-key'))
      .filter(provider => !needle || `${provider.label} ${provider.id}`.toLowerCase().includes(needle))
      .sort((a, b) => Number(Boolean(b.configured)) - Number(Boolean(a.configured)) || String(a.label).localeCompare(String(b.label)));
  }, [providers, query]);

  async function save(provider) {
    const value = values[provider.id]?.trim();
    if (!value || busyId) return;
    setBusyId(provider.id);
    setActionError('');
    setNotice('');
    try {
      await apiPut(`/api/agent/auth/${encodeURIComponent(provider.id)}/api-key`, { apiKey: value });
      if (!mounted.current) return;
      setValues(previous => ({ ...previous, [provider.id]: '' }));
      setNotice(`${apiKeyLabel(provider.label)} saved.`);
      notifyCatalogUpdated();
      await load();
    } catch (failure) {
      if (mounted.current) setActionError(errorMessage(failure, `Unable to save ${apiKeyLabel(provider.label)}`));
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  async function remove(provider) {
    if (busyId) return;
    setBusyId(provider.id);
    setActionError('');
    setNotice('');
    try {
      await apiDelete(`/api/agent/auth/${encodeURIComponent(provider.id)}/api-key`);
      if (!mounted.current) return;
      setNotice(`${apiKeyLabel(provider.label)} removed.`);
      notifyCatalogUpdated();
      await load();
    } catch (failure) {
      if (mounted.current) setActionError(errorMessage(failure, `Unable to remove ${apiKeyLabel(provider.label)}`));
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  return (
    <div className="providers-panel-body">
      <div className="providers-panel-toolbar">
        <p>API keys are stored encrypted on the Terminal V4 server.</p>
      </div>
      <div className="providers-form-field">
        <label htmlFor={searchId}>Search API providers</label>
        <input id={searchId} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search providers" autoComplete="off" />
      </div>
      {loadError && (
        <div className="providers-panel-error" role="alert">
          <span>Could not load API providers: {loadError}</span>
          <button type="button" className="btn-secondary btn-small" onClick={load}>Retry</button>
        </div>
      )}
      {actionError && <p className="providers-panel-error" role="alert">{actionError}</p>}
      {notice && <p className="providers-panel-notice" role="status">{notice}</p>}
      {loading && providers.length === 0 && !loadError && <p className="providers-panel-empty" role="status">Loading API providers…</p>}
      {!loading && !loadError && visible.length === 0 && <p className="providers-panel-empty" role="status">No API providers match.</p>}
      <ul className="providers-panel-list" aria-label="API key providers">
        {visible.map(provider => (
          <li key={provider.id} className="providers-card providers-card-key" data-provider={provider.id}>
            <div className="providers-card-main">
              <div className="providers-card-title">
                <strong>{provider.label}</strong>
                <span className={`providers-pill ${provider.configured ? 'providers-pill-ready' : 'providers-pill-disabled'}`}>{provider.configured ? 'Key saved' : 'No key'}</span>
              </div>
              {provider.configured && provider.masked && <code className="providers-card-command">{provider.masked}</code>}
            </div>
            <div className="providers-key-row">
              <input
                type="password"
                autoComplete="off"
                aria-label={apiKeyLabel(provider.label)}
                placeholder={provider.configured ? 'Paste a new key to replace' : 'Paste API key'}
                value={values[provider.id] || ''}
                disabled={Boolean(busyId)}
                onChange={event => setValues(previous => ({ ...previous, [provider.id]: event.target.value }))}
              />
              <button type="button" className="btn-primary btn-small" disabled={Boolean(busyId) || !values[provider.id]?.trim()}
                aria-label={`Save ${apiKeyLabel(provider.label)}`} onClick={() => save(provider)}>{busyId === provider.id ? 'Saving…' : 'Save'}</button>
              {provider.configured && (
                <button type="button" className="btn-secondary btn-small" disabled={Boolean(busyId)}
                  aria-label={`Remove ${apiKeyLabel(provider.label)}`} onClick={() => remove(provider)}>Remove</button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
