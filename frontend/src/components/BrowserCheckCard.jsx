import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useToolImage } from './V4ToolImages';
import './BrowserCheckCard.css';

function place(url) {
  try { const value = new URL(url); return `${value.host}${value.pathname === '/' ? '' : value.pathname}`; } catch { return ''; }
}

function Shot({ sessionId, shot }) {
  const image = useToolImage(sessionId, { artifactId: shot.id, mimeType: 'image/png' }, true);
  const url = image.status === 'ready' ? image.url : '';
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
      ? <button type="button" className="browser-check-thumb" onClick={() => setOpen(true)} aria-label={`Enlarge ${name}`}><img src={url} alt={name} onError={image.fail} /></button>
      : <span className="browser-check-thumb is-empty" role="status">{image.status === 'loading' ? 'Loading screenshot…' : 'Screenshot unavailable'}</span>}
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
