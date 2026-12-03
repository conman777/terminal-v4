import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { useBrowserAppFolder } from '../utils/browserAppFolder';
import './BrowserAppBar.css';

// Asks the Browser panel to show a page. Contract: window CustomEvent, detail { url }.
export const OPEN_BROWSER_URL_EVENT = 'v4:open-browser-url';
// Asks the app to show a terminal. Contract: cancelable window CustomEvent, detail { sessionId };
// a handler that shows it calls preventDefault(), otherwise the bar shows the output inline.
export const OPEN_TERMINAL_EVENT = 'v4:open-terminal-session';

const STARTING_POLL_MS = 1500;
const RUNNING_POLL_MS = 15000;

async function call(path, options = {}) {
  const response = await apiFetch(path, { ...options, home: true, cache: 'no-store' });
  if (response.status === 204) return null;
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || 'Something went wrong. Try again.');
  return value;
}

function clock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function PhoneIcon() {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <rect x="5" y="2" width="14" height="20" rx="2" /><path d="M12 18h.01" />
  </svg>;
}

function CloseIcon() {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"><path d="m6 6 12 12M6 18 18 6" /></svg>;
}

export function DevServerBar({ folder }) {
  const [info, setInfo] = useState(null);
  const [share, setShare] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [shareHelp, setShareHelp] = useState(false);
  const [logs, setLogs] = useState(null);
  const [, setTick] = useState(0);
  const previousStatus = useRef(null);
  const announce = useRef(false);
  const announced = useRef('');
  const autoTried = useRef('');
  const current = useRef(folder);
  current.current = folder;

  const query = `/api/dev-servers?path=${encodeURIComponent(folder || '')}`;
  const accept = useCallback((value, forFolder) => {
    if (!value || forFolder !== current.current) return;
    const status = value.run?.status || null;
    // Once per run: a restart on a config change must not pull the Browser off the user's page.
    if (status === 'running' && value.run.url && announced.current !== value.run.sessionId
      && (announce.current || previousStatus.current === 'starting')) {
      announce.current = false;
      announced.current = value.run.sessionId;
      window.dispatchEvent(new CustomEvent(OPEN_BROWSER_URL_EVENT, { detail: { url: value.run.url } }));
    }
    previousStatus.current = status;
    setInfo(value);
  }, []);

  const load = useCallback(async () => {
    if (!folder) return null;
    try {
      const value = await call(query);
      accept(value, folder);
      return value;
    } catch (loadError) {
      if (folder === current.current) setError(loadError.message);
      return null;
    }
  }, [accept, folder, query]);

  const start = useCallback(async ({ auto = false } = {}) => {
    setBusy(true); setError(''); announce.current = true;
    try {
      accept(await call('/api/dev-servers/start', { method: 'POST', body: { path: folder, auto } }), folder);
    } catch (startError) {
      announce.current = false;
      setError(startError.message);
    } finally { setBusy(false); }
  }, [accept, folder]);

  useEffect(() => {
    setInfo(null); setShare(null); setError(''); setLogs(null); setShareHelp(false);
    previousStatus.current = null; announce.current = false;
    let cancelled = false;
    load().then(value => {
      if (cancelled || !value) return;
      if (value.remembered && !value.blocked && !value.run && autoTried.current !== folder) {
        autoTried.current = folder;
        start({ auto: true });
      }
    });
    return () => { cancelled = true; };
  }, [folder]); // eslint-disable-line react-hooks/exhaustive-deps

  const status = info?.run?.status;
  useEffect(() => {
    if (status !== 'starting' && status !== 'running') return undefined;
    let timer = null;
    let cancelled = false;
    const schedule = () => {
      clearTimeout(timer);
      if (cancelled || document.visibilityState !== 'visible') return;
      // Every load schedules the next one, so one failed request does not end polling.
      timer = setTimeout(async () => { await load(); schedule(); }, status === 'starting' ? STARTING_POLL_MS : RUNNING_POLL_MS);
    };
    const visible = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible') load().then(schedule);
    };
    schedule();
    document.addEventListener('visibilitychange', visible);
    return () => { cancelled = true; clearTimeout(timer); document.removeEventListener('visibilitychange', visible); };
  }, [status, load]);

  const port = status === 'running' ? info.run.port : null;
  useEffect(() => {
    if (!port) { setShare(null); return undefined; }
    let cancelled = false;
    call('/api/tailnet-shares').then(list => {
      if (!cancelled) setShare((list || []).find(item => item.targetPort === port) || null);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [port]);

  useEffect(() => {
    if (!share) return undefined;
    const timer = setTimeout(() => { setShare(null); setTick(value => value + 1); }, Math.max(0, share.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [share]);

  const stop = async () => {
    setBusy(true); setError(''); setLogs(null);
    // The phone link would otherwise keep forwarding to whatever takes this port next.
    if (share) await stopSharing();
    try { accept(await call('/api/dev-servers/stop', { method: 'POST', body: { path: folder } }), folder); }
    catch (stopError) { setError(stopError.message); }
    finally { setBusy(false); }
  };

  const forget = async () => {
    setBusy(true); setError('');
    try { accept(await call(`/api/dev-servers/remembered?path=${encodeURIComponent(folder)}`, { method: 'DELETE' }), folder); }
    catch (forgetError) { setError(forgetError.message); }
    finally { setBusy(false); }
  };

  const showLogs = async () => {
    const sessionId = info?.run?.sessionId;
    if (!sessionId) return;
    const event = new CustomEvent(OPEN_TERMINAL_EVENT, { detail: { sessionId }, cancelable: true });
    if (!window.dispatchEvent(event)) return;
    if (logs) { setLogs(null); return; }
    try {
      const value = await call(`${query}&logs=true`);
      accept(value, folder);
      setLogs(value?.run?.lastLines || []);
    } catch (logError) { setError(logError.message); }
  };

  const openInSafari = async () => {
    if (!port) return;
    // iOS only opens a new tab during the tap itself, so open it now and point it at the link after.
    const tab = window.open('about:blank', '_blank');
    setError(''); setShareHelp(false);
    try {
      const created = await call('/api/tailnet-shares', { method: 'POST', body: { port } });
      setShare(created);
      if (tab) { tab.opener = null; tab.location.href = created.url; } else window.open(created.url, '_blank', 'noopener');
    } catch (shareError) {
      tab?.close();
      setError(shareError.message);
      setShareHelp(true);
    }
  };

  const stopSharing = async () => {
    if (!share) return;
    try { await call(`/api/tailnet-shares/${share.id}`, { method: 'DELETE' }); } catch { /* already ended */ }
    setShare(null);
  };

  if (!folder || !info) return null;
  const suggestion = info.suggestion;
  const run = info.run;
  if (!suggestion && !run) return null;
  const command = run?.command || suggestion?.command;
  const where = (run?.relativeCwd ?? suggestion?.relativeCwd) || '';
  const commandText = <code className="browser-app-bar-command" title={where ? `${command} in ${where}` : command}>{command}</code>;
  const liveShare = share && share.expiresAt > Date.now() ? share : null;

  let line;
  let actions;
  if (info.blocked && !run) {
    line = <span className="browser-app-bar-text">{info.blocked}</span>;
    actions = null;
  } else if (status === 'running' || status === 'starting') {
    line = status === 'running'
      ? <span className="browser-app-bar-text">{commandText}<span className="browser-app-bar-meta"> · started for you</span></span>
      : <span className="browser-app-bar-text"><span className="browser-app-bar-meta">Starting </span>{commandText}<span className="browser-app-bar-meta">…</span></span>;
    actions = <>
      <button type="button" onClick={showLogs} aria-expanded={logs ? true : undefined}>Logs</button>
      <button type="button" onClick={stop} disabled={busy}>Stop</button>
      {status === 'running' && <button type="button" className="browser-app-bar-safari" onClick={openInSafari} aria-label="Open in Safari on your phone" title={liveShare ? `Phone link works until ${clock(liveShare.expiresAt)}` : 'Open this app on your phone over Tailscale'}><PhoneIcon /><span className="browser-app-bar-label">Open in Safari</span></button>}
      {status === 'running' && liveShare && <>
        <span className="browser-app-bar-meta browser-app-bar-until">until {clock(liveShare.expiresAt)}</span>
        <button type="button" className="browser-app-bar-icon" onClick={stopSharing} aria-label="Stop sharing to your phone" title="Stop sharing"><CloseIcon /></button>
      </>}
    </>;
  } else if (status === 'exited') {
    const last = run.lastLines?.[run.lastLines.length - 1];
    line = <span className="browser-app-bar-text">{commandText}<span className="browser-app-bar-meta"> stopped{last ? ` · ${last}` : ''}</span></span>;
    actions = <>
      <button type="button" onClick={showLogs}>Logs</button>
      <button type="button" onClick={() => start()} disabled={busy || Boolean(info.blocked)}>Start</button>
      {info.remembered && <button type="button" onClick={forget} disabled={busy}>Forget</button>}
    </>;
  } else if (info.remembered) {
    line = <span className="browser-app-bar-text">{commandText}<span className="browser-app-bar-meta"> is off</span></span>;
    actions = <>
      <button type="button" onClick={() => start()} disabled={busy}>Start</button>
      <button type="button" onClick={forget} disabled={busy}>Forget</button>
    </>;
  } else {
    line = <span className="browser-app-bar-text"><span className="browser-app-bar-meta">Run </span>{commandText}<span className="browser-app-bar-meta">{where ? ` in ${where}` : ''} to open your app here?</span></span>;
    actions = <button type="button" className="browser-app-bar-primary" onClick={() => start()} disabled={busy}>Start</button>;
  }

  const lines = logs;
  return <div className="browser-app-bar" data-status={status || 'idle'}>
    <div className="browser-app-bar-row" role="status">
      {line}
      {actions && <span className="browser-app-bar-actions">{actions}</span>}
    </div>
    {error && <p className="browser-app-bar-error" role="alert">{error}{shareHelp ? ' Phone links use this computer’s Tailscale address, so Tailscale needs to be on here and on your phone.' : ''}</p>}
    {lines && <pre className="browser-app-bar-logs" aria-label="Latest output">{lines.length ? lines.join('\n') : 'No output yet.'}</pre>}
  </div>;
}

// The app shell publishes the open thread's folder with publishBrowserAppFolder.
export default function BrowserAppBar() {
  return <DevServerBar folder={useBrowserAppFolder()} />;
}
