import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { apiGet } from '../utils/api';
import { captureAuthScope, subscribeAuth } from '../utils/auth';
import { getEnvironmentSignal, getEnvironmentStorage, subscribeEnvironment } from '../utils/remoteEnvironments';
import { installCommandFor, shouldShowWelcome, welcomeAgents } from '../utils/agentSetup';
import { notifyCatalogUpdated } from '../utils/catalogEvents';
import { NativeHistoryPanel } from './NativeHistoryPanel';
import { ThreadProviderMark } from './ThreadRowMeta';
import './WelcomePanel.css';

const DISMISSED_KEY = 'tv4WelcomeDismissed';
const authSnapshot = () => JSON.stringify(captureAuthScope());
const STATUS = {
  ready: 'Ready',
  'auth-required': 'Sign in needed',
  'not-installed': 'Not installed',
  disabled: 'Turned off',
  'not-configured': 'Needs an API key',
  unavailable: 'Unavailable',
  checking: 'Checking…',
};
const AGENT_SESSIONS = { claude: { runtime: 'claude', aiType: 'claude' }, codex: { runtime: 'codex' }, v4: { runtime: 'v4' } };

function readDismissed(key) { try { return getEnvironmentStorage().getItem(key) === '1'; } catch { return false; } }

// Whether the welcome panel applies: a first run, or nothing can start a conversation yet, and not
// hidden by this account. `settled` turns true once that is known; until then show neither the
// panel nor the setup check.
export function useWelcomeState({ hasThreads, enabled = true }) {
  const signal = useSyncExternalStore(subscribeEnvironment, getEnvironmentSignal, getEnvironmentSignal);
  const auth = useSyncExternalStore(subscribeAuth, authSnapshot, authSnapshot);
  const storageKey = useMemo(() => {
    const identity = JSON.parse(auth);
    return `${DISMISSED_KEY}:${encodeURIComponent(identity.home)}:${encodeURIComponent(identity.userId || '')}`;
  }, [auth]);
  const [dismissed, setDismissed] = useState(() => readDismissed(storageKey));
  const [data, setData] = useState({ providers: null, catalog: null, failed: false });
  useEffect(() => { setDismissed(readDismissed(storageKey)); }, [storageKey, signal]);

  const load = useCallback(async controller => {
    const options = { signal: controller.signal };
    const [providers, catalog] = await Promise.allSettled([apiGet('/api/agent/providers', options), apiGet('/api/agent/catalog', options)]);
    if (controller.signal.aborted) return;
    setData({
      providers: providers.status === 'fulfilled' && Array.isArray(providers.value?.providers) ? providers.value.providers : [],
      catalog: catalog.status === 'fulfilled' && Array.isArray(catalog.value?.agents) ? catalog.value.agents : [],
      failed: providers.status === 'rejected' && catalog.status === 'rejected',
    });
  }, []);
  useEffect(() => {
    if (dismissed || !enabled) return undefined;
    const controller = new AbortController();
    setData({ providers: null, catalog: null, failed: false });
    void load(controller);
    return () => controller.abort();
  }, [dismissed, enabled, load, signal, auth]);

  const agents = welcomeAgents(data.providers, data.catalog);
  const visible = enabled && !dismissed && !data.failed && shouldShowWelcome({ hasThreads, agents });
  const settled = enabled && (dismissed || data.failed || !agents.some(agent => agent.status === 'checking'));
  // Keeps the current list on screen (and focus on its button) while it reloads.
  const reload = useCallback(async () => { notifyCatalogUpdated(); await load(new AbortController()); }, [load]);
  const dismiss = useCallback(() => {
    try { getEnvironmentStorage().setItem(storageKey, '1'); } catch { /* hidden for this view only */ }
    setDismissed(true);
  }, [storageKey]);
  return { visible, settled, agents, hasThreads, reload, dismiss, scope: `${auth}\0${storageKey}`, signal };
}

// First-run and "nothing works yet" panel below the start composer: which agents are ready, how to
// install or sign in to the others, where to begin and how to reach this workspace from a phone.
export function WelcomePanel({ welcome, projectPath = '', onLaunchProviderTerminal, onOpenSettings, onAddWorkspace, onInsertPrompt }) {
  const { agents, hasThreads, reload, dismiss, signal } = welcome;
  const [doctor, setDoctor] = useState(null);
  const [notice, setNotice] = useState('');
  const [showImport, setShowImport] = useState(false);
  const [copied, setCopied] = useState('');
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    apiGet('/api/system/doctor', { signal: controller.signal })
      .then(report => { if (!controller.signal.aborted) setDoctor(report && typeof report === 'object' ? report : null); })
      .catch(() => { /* The phone link and extra checks are optional here. */ });
    return () => controller.abort();
  }, [welcome.scope, signal]);

  const refresh = async () => {
    setNotice('');
    setChecking(true);
    try { await reload(); } finally { setChecking(false); }
  };
  const launch = async (provider, mode, doneNotice) => {
    setNotice('');
    try {
      await onLaunchProviderTerminal(provider, { mode });
      setNotice(doneNotice);
    } catch (failure) {
      setNotice(failure?.message || 'The terminal could not be opened.');
    }
  };
  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); setCopied(what); } catch { setCopied(''); }
  };
  const issues = Array.isArray(doctor?.checks) ? doctor.checks.filter(check => check.required && !check.ok) : [];
  const phoneUrl = typeof doctor?.phoneUrl === 'string' && /^https?:\/\//.test(doctor.phoneUrl) ? doctor.phoneUrl : '';

  const action = agent => {
    if (agent.id === 'v4') {
      return agent.status === 'not-configured' && onOpenSettings
        ? <button type="button" onClick={onOpenSettings}>Add API key</button> : null;
    }
    if (agent.status === 'not-installed') {
      const command = installCommandFor(agent.id, agent.provider?.hostShell);
      if (!command) return null;
      return onLaunchProviderTerminal
        ? <button type="button" title={command} onClick={() => launch({ id: `${agent.id}-install`, label: `Install ${agent.label}`, command }, 'run', `Installing ${agent.label} in a new terminal. Check again when it finishes.`)}>Install</button>
        : <button type="button" title={command} onClick={() => copy(command, agent.id)}>{copied === agent.id ? 'Copied' : 'Copy install command'}</button>;
    }
    if (agent.status === 'auth-required' && agent.provider) {
      return onLaunchProviderTerminal
        ? <button type="button" onClick={() => launch(agent.provider, 'login', `Signing in to ${agent.label} in a new terminal. Check again when you're done.`)}>Sign in</button>
        : <code>{agent.provider.loginCommand || agent.provider.command}</code>;
    }
    return null;
  };

  return (
    <section className="welcome-panel" aria-labelledby="welcome-panel-title">
      <header className="welcome-panel-head">
        <div>
          <h2 id="welcome-panel-title">{hasThreads ? 'Finish setting up' : 'Welcome to Terminal V4'}</h2>
          <p>{hasThreads ? 'No coding agent is ready to start a conversation yet.' : 'Connect an agent, open a project, and start your first thread.'}</p>
        </div>
        <button type="button" className="welcome-panel-dismiss" onClick={dismiss}>Hide</button>
      </header>

      <div className="welcome-panel-section" role="group" aria-label="Coding agents">
        <div className="welcome-panel-section-head">
          <h3>Coding agents</h3>
          <button type="button" className="welcome-panel-link" disabled={checking} onClick={refresh}>{checking ? 'Checking…' : 'Check again'}</button>
        </div>
        <ul className="welcome-agents">
          {agents.map(agent => (
            <li key={agent.id} className={`welcome-agent status-${agent.status}`}>
              <ThreadProviderMark session={{ id: agent.id, ...AGENT_SESSIONS[agent.id] }} decorative />
              <span className="welcome-agent-name">{agent.label}</span>
              <span className="welcome-agent-status">{STATUS[agent.status]}</span>
              <span className="welcome-agent-action">{action(agent)}</span>
            </li>
          ))}
        </ul>
        {notice && <p className="welcome-panel-notice" role="status">{notice}</p>}
        {issues.map(issue => <p key={issue.id} className="welcome-panel-issue" role="alert"><strong>{issue.label}:</strong> {issue.fix}</p>)}
      </div>

      <div className="welcome-panel-section" role="group" aria-label="Get started">
        <h3>Get started</h3>
        <div className="welcome-panel-actions">
          {onAddWorkspace && <button type="button" onClick={onAddWorkspace}>Open a project</button>}
          <button type="button" aria-expanded={showImport} disabled={!projectPath} onClick={() => setShowImport(open => !open)}
            title={projectPath ? undefined : 'Choose or open a project first'}>Import from Claude or Codex history</button>
        </div>
        {!projectPath && <p className="welcome-panel-hint">Choose a project below to import its earlier Claude or Codex conversations.</p>}
        {showImport && projectPath && <div className="welcome-panel-import">
          <NativeHistoryPanel workspacePath={projectPath} onInsertPrompt={onInsertPrompt ? prompt => { onInsertPrompt(prompt); setShowImport(false); } : undefined} />
        </div>}
      </div>

      {phoneUrl && <div className="welcome-panel-section" role="group" aria-label="Phone access">
        <h3>Use it from your phone</h3>
        <p className="welcome-panel-hint">Open this address on a phone signed in to the same Tailscale network.</p>
        <div className="welcome-phone">
          <code>{phoneUrl}</code>
          <button type="button" onClick={() => copy(phoneUrl, 'phone')}>{copied === 'phone' ? 'Copied' : 'Copy link'}</button>
        </div>
      </div>}
    </section>
  );
}
