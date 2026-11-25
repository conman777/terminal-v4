import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../utils/api';
import { getActiveEnvironment } from '../utils/remoteEnvironments';
import { IDEAS_LIMITS } from '../utils/orchestraIdeas';
import { MIGRATED_NOTE_CATEGORY, notesToIdeaThoughts, pendingNotes } from '../utils/notesToIdeas';

const HIDDEN_KEY = 'terminalV4NotesImportHidden';
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function readHidden() {
  try { return localStorage.getItem(HIDDEN_KEY) === '1'; } catch { return false; }
}

/**
 * Offers to move notes from the retired Notes pad into this project's Ideas, once. Notes are
 * marked as moved on the server only after the pad has saved them, so nothing is lost and a
 * retry never duplicates them. Notes live on the home server, so this only runs there.
 */
export function IdeasNotesImport({ ideas, projectLabel }) {
  const [notes, setNotes] = useState([]);
  const [hidden, setHidden] = useState(readHidden);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const remote = Boolean(getActiveEnvironment());

  const load = useCallback(async (signal) => {
    const response = await apiFetch('/api/notes', { home: true, signal });
    if (!response.ok) return;
    const data = await response.json().catch(() => null);
    if (!signal?.aborted && Array.isArray(data?.notes)) setNotes(pendingNotes(data.notes));
  }, []);

  useEffect(() => {
    if (hidden || remote) return undefined;
    const controller = new AbortController();
    load(controller.signal).catch(() => {});
    return () => controller.abort();
  }, [hidden, load, remote]);

  const move = async () => {
    if (busy || !ideas?.importThoughts) return;
    setBusy(true); setError(''); setStatus('');
    try {
      const thoughts = ideas.thoughts || [];
      const result = notesToIdeaThoughts(notes, {
        existingIds: new Set(thoughts.map(item => item.id)),
        room: Math.max(0, IDEAS_LIMITS.thoughts - thoughts.length),
      });
      if (!result.migrated.length) {
        setError(`The pad is full. Delete some thoughts to make room for ${plural(notes.length, 'note')}.`);
        return;
      }
      const saved = result.thoughts.length ? await ideas.importThoughts(result.thoughts) : true;
      if (!saved) {
        setError('Could not save the notes into Ideas. Nothing changed in your notes; try again.');
        return;
      }
      const unmarked = [];
      for (const id of result.migrated) {
        const response = await apiFetch(`/api/notes/${encodeURIComponent(id)}`, { method: 'PUT', home: true, body: { category: MIGRATED_NOTE_CATEGORY } }).catch(() => null);
        if (!response?.ok) unmarked.push(id);
      }
      await load().catch(() => {});
      const moved = result.migrated.length - unmarked.length;
      setStatus([
        `Moved ${plural(moved, 'note')} into Ideas.`,
        result.skipped.length ? `${plural(result.skipped.length, 'note')} did not fit; delete some thoughts and move them later.` : '',
        unmarked.length ? `${plural(unmarked.length, 'note')} are in Ideas but could not be marked as moved; moving again will not duplicate them.` : '',
      ].filter(Boolean).join(' '));
    } finally {
      setBusy(false);
    }
  };

  const hide = () => {
    try { localStorage.setItem(HIDDEN_KEY, '1'); } catch { /* hiding is a per-device convenience */ }
    setHidden(true);
  };

  if (remote || (hidden && !status)) return null;
  if (!notes.length && !status && !error) return null;
  return (
    <section className="orc-ideas-import" aria-label="Notes to move into Ideas">
      {notes.length > 0 && <>
        <p>Notes now live in Ideas. Move your {plural(notes.length, 'saved note')} into {projectLabel}&rsquo;s pad as thoughts?</p>
        <div className="orc-ideas-import-actions">
          <button type="button" className="orc-ideas-btn is-primary" disabled={busy || ideas?.loading} onClick={() => void move()}>
            {busy ? 'Moving…' : `Move ${plural(notes.length, 'note')} here`}
          </button>
          <button type="button" className="orc-ideas-btn" disabled={busy} onClick={hide}>Not now</button>
        </div>
      </>}
      {status && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
