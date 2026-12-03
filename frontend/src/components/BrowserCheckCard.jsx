import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiFetch } from '../utils/api';
import { getEnvironmentSignal } from '../utils/remoteEnvironments';
import './BrowserCheckCard.css';

const IMAGE_BYTES = 8 * 1024 * 1024;

function place(url) {
  try { const value = new URL(url); return `${value.host}${value.pathname === '/' ? '' : value.pathname}`; } catch { return ''; }
}

function useShot(sessionId, id) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, getEnvironmentSignal()]);
    let objectUrl = '';
    setUrl(''); setFailed(false);
    void (async () => {
      try {
        const response = await apiFetch(`/api/workspace-browser/shots/${encodeURIComponent(sessionId)}/${id}`, { signal });
        if (!response.ok) throw new Error('unavailable');
        const blob = await response.blob();
        if (signal.aborted) return;
        if (blob.size > IMAGE_BYTES || blob.type !== 'image/png') throw new Error('invalid');
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      } catch { if (!signal.aborted) setFailed(true); }
    })();
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [sessionId, id]);
  return { url, failed };
}

function Shot({ sessionId, shot }) {
  const { url, failed } = useShot(sessionId, shot.id);
  const [open, setOpen] = useState(false);
  const name = [shot.label, place(shot.url)].filter(Boolean).join(' · ') || 'Screenshot';
  useEffect(() => {
    if (!open) return undefined;
    const close = event => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [open]);
  return <figure className="browser-check-shot">
    {url
      ? <button type="button" className="browser-check-thumb" onClick={() => setOpen(true)} aria-label={`Enlarge ${name}`}><img src={url} alt={name} /></button>
      : <span className="browser-check-thumb is-empty" role="status">{failed ? 'Screenshot unavailable' : 'Loading screenshot…'}</span>}
    <figcaption>{shot.label && <span className="browser-check-label">{shot.label}</span>}{place(shot.url)}</figcaption>
    {open && url && createPortal(<div className="browser-check-viewer" role="dialog" aria-modal="true" aria-label={name} onClick={() => setOpen(false)}>
      <img src={url} alt={name} />
      <button type="button" autoFocus onClick={() => setOpen(false)}>Close</button>
    </div>, document.body)}
  </figure>;
}

function ConsoleLine({ console: result }) {
  if (!result.errors) return <p className="browser-check-console">Page loads · no console errors</p>;
  const text = `Page loads · ${result.errors} console error${result.errors === 1 ? '' : 's'}`;
  return <details className="browser-check-console">
    <summary>{text}</summary>
    {result.details.length > 0 && <ul>{result.details.map((line, index) => <li key={index}>{line}</li>)}</ul>}
  </details>;
}

/** The agent's own look at the page after a turn: screenshots and, if it read the console, one quiet line. */
export default function BrowserCheckCard({ sessionId, shots, console: result }) {
  if (!sessionId) return null;
  return <section className="browser-check" aria-label="Browser check">
    {shots.length > 0 && <div className={`browser-check-shots${shots.some(shot => shot.label) ? ' is-pair' : ''}`}>
      {shots.map(shot => <Shot key={shot.id + shot.label} sessionId={sessionId} shot={shot} />)}
    </div>}
    {result && <ConsoleLine console={result} />}
  </section>;
}
