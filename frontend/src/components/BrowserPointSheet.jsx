import { useEffect, useId, useRef, useState } from 'react';
import { browserPickSource, browserPickTitle } from '../utils/browserPick';

/** What the user pointed at, with a note and "Add to message". A bottom sheet on phones. */
export default function BrowserPointSheet({ pick, thread, onAdd, onPickAnother, onClose }) {
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const noteId = useId();
  const sheet = useRef(null);
  useEffect(() => { setNote(''); setError(''); }, [pick]);
  useEffect(() => { sheet.current?.focus(); }, [pick]);
  const source = browserPickSource(pick);
  const [adding, setAdding] = useState(false);
  const add = async event => {
    event.preventDefault();
    if (!thread || adding) return;
    setAdding(true);
    let result;
    try { result = await onAdd(note); } catch { result = false; }
    setAdding(false);
    if (result !== true) setError(result || 'Couldn’t add this to the message. Open the thread and try again.');
  };
  return <form ref={sheet} tabIndex={-1} className="workspace-browser-point-sheet" aria-label="Pointed element" onSubmit={add}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
    <span className="workspace-browser-point-grab" aria-hidden="true" />
    <div className="workspace-browser-point-head">
      {pick.image?.data && <img className="workspace-browser-point-thumb" src={`data:image/png;base64,${pick.image.data}`} alt="" />}
      <div className="workspace-browser-point-name">
        <span className="workspace-browser-point-title">{browserPickTitle(pick)}</span>
        <span className="workspace-browser-point-source">{source || pick.component || pick.selector}</span>
      </div>
    </div>
    <label className="workspace-browser-sr-only" htmlFor={noteId}>Note for the agent</label>
    <textarea id={noteId} className="workspace-browser-point-note" rows={2} maxLength={2000} placeholder="What should change? (optional)" value={note} onChange={event => setNote(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) add(event); }} />
    {(error || !thread) && <p className="workspace-browser-point-error" role={error ? 'alert' : undefined}>{error || 'Open a thread to add this to a message.'}</p>}
    <div className="workspace-browser-point-actions">
      <button type="button" onClick={onPickAnother}>Pick another</button>
      <button type="submit" className="primary" disabled={!thread || adding}>{adding ? 'Adding…' : 'Add to message'}</button>
    </div>
  </form>;
}
