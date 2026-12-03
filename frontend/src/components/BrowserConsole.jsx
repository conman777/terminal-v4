import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';

const FILTERS = [['all', 'All'], ['errors', 'Errors'], ['network', 'Network']];
const MAX_SHOWN = 300;

async function call(path, options = {}) {
  const response = await apiFetch(path, { ...options, home: true, cache: 'no-store' });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || 'Could not read the console.');
  return value;
}

function where(entry) {
  if (entry.network) return entry.network.status ? `${entry.network.method} · ${entry.network.status}` : `${entry.network.method} · failed`;
  if (!entry.location?.url) return entry.kind === 'error' ? 'Uncaught error' : '';
  let file = entry.location.url;
  try { file = new URL(file).pathname.split('/').pop() || file; } catch { /* keep the address */ }
  return `${file}:${entry.location.line}`;
}

/**
 * Console messages, page errors and failed requests for the open tab. It reads new entries
 * only when the frame poll reports a newer log position, so it never polls on its own.
 */
export default function BrowserConsole({ sessionId, tabId, logSequence = 0, onClose }) {
  const [entries, setEntries] = useState([]);
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');
  const cursor = useRef({ tabId: null, next: 0, loading: false });

  useEffect(() => {
    if (!sessionId || !tabId) return undefined;
    const current = cursor.current;
    if (current.tabId !== tabId) { cursor.current = { tabId, next: 0, loading: false }; setEntries([]); }
    const state = cursor.current;
    if (state.loading || (state.next >= logSequence && state.next > 0)) return undefined;
    const controller = new AbortController();
    state.loading = true;
    call(`/api/workspace-browser/sessions/${sessionId}/logs?tabId=${encodeURIComponent(tabId)}&since=${state.next}`, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted || cursor.current !== state) return;
        state.next = Math.max(state.next, value.next || 0);
        if (value.entries?.length) setEntries(previous => [...previous, ...value.entries].slice(-MAX_SHOWN));
        setError('');
      })
      .catch(problem => { if (!controller.signal.aborted) setError(problem.message); })
      .finally(() => { state.loading = false; });
    return () => { controller.abort(); state.loading = false; };
  }, [sessionId, tabId, logSequence]);

  async function clear() {
    try {
      await call(`/api/workspace-browser/sessions/${sessionId}/logs?tabId=${encodeURIComponent(tabId)}`, { method: 'DELETE' });
      setEntries([]);
    } catch (problem) { setError(problem.message); }
  }

  const shown = entries.filter(entry => filter === 'all' || (filter === 'errors' ? entry.level === 'error' : entry.kind === 'network'));
  const errors = entries.filter(entry => entry.level === 'error').length;
  return <section className="workspace-browser-console" aria-label="Console">
    <div className="workspace-browser-console-bar">
      <div className="workspace-browser-console-filters" role="group" aria-label="Show">
        {FILTERS.map(([id, label]) => <button type="button" key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>
          {label}{id === 'errors' && errors > 0 ? <span className="workspace-browser-console-count"> {errors}</span> : null}
        </button>)}
      </div>
      <button type="button" disabled={!entries.length} onClick={clear}>Clear</button>
      <button type="button" onClick={onClose}>Done</button>
    </div>
    {error && <p className="workspace-browser-console-error" role="alert">{error}</p>}
    <ol className="workspace-browser-console-list">
      {shown.length === 0 && <li className="workspace-browser-console-empty">{entries.length ? 'Nothing here with this filter.' : 'No messages yet. Errors and failed requests from this page show up here.'}</li>}
      {shown.map(entry => <li key={entry.seq} data-level={entry.level} data-kind={entry.kind}>
        <span className="workspace-browser-console-text">{entry.text}</span>
        {where(entry) && <span className="workspace-browser-console-where">{where(entry)}</span>}
      </li>)}
    </ol>
  </section>;
}
