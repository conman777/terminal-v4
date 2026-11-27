// One-time move of the retired Notes pad into Ideas thoughts.
export const MIGRATED_NOTE_CATEGORY = 'moved-to-ideas';
const MAX_THOUGHT_CHARS = 4000;
const PIECE_CHARS = 3800;
const MAX_ID_CHARS = 64;
const MAX_TIME_CHARS = 64;

const clean = value => (typeof value === 'string' ? value.replace(/\0/g, '') : '');

export function pendingNotes(notes) {
  return (Array.isArray(notes) ? notes : []).filter(item => item?.id && item.category !== MIGRATED_NOTE_CATEGORY);
}

function thoughtId(noteId, index) {
  const suffix = index === 0 ? '' : `-${index + 1}`;
  return `note-${String(noteId).slice(0, MAX_ID_CHARS - 5 - suffix.length)}${suffix}`;
}

function noteThoughts(note, createdAt) {
  const title = clean(note.title).trim();
  const content = clean(note.content).trim();
  const full = content ? `${title}\n\n${content}` : title;
  if (!full) return [];
  if (full.length <= MAX_THOUGHT_CHARS) return [{ id: thoughtId(note.id, 0), text: full, createdAt, used: false }];
  const pieces = [];
  for (let start = 0; start < full.length; start += PIECE_CHARS) pieces.push(full.slice(start, start + PIECE_CHARS));
  const label = (title || 'Note').slice(0, 100);
  return pieces.map((piece, index) => ({
    id: thoughtId(note.id, index),
    text: index === 0 ? piece : `${label} (continued ${index + 1}/${pieces.length})\n\n${piece}`,
    createdAt,
    used: false,
  }));
}

/**
 * Converts notes into Ideas thoughts. A note moves whole or not at all: notes that do not fit in
 * `room` are returned in `skipped` and stay in Notes. Notes whose first thought is already in the
 * pad count as moved, so a retried import never duplicates them.
 */
export function notesToIdeaThoughts(notes, { existingIds = new Set(), room = Infinity, now = new Date().toISOString() } = {}) {
  const thoughts = [];
  const migrated = [];
  const skipped = [];
  for (const note of pendingNotes(notes)) {
    if (existingIds.has(thoughtId(note.id, 0))) { migrated.push(note.id); continue; }
    const stamp = clean(note.createdAt || note.updatedAt).trim();
    const createdAt = stamp && stamp.length <= MAX_TIME_CHARS && !/[\x00-\x1f\x7f]/.test(stamp) ? stamp : now;
    const next = noteThoughts(note, createdAt);
    if (thoughts.length + next.length > room) { skipped.push(note.id); continue; }
    thoughts.push(...next);
    migrated.push(note.id);
  }
  return { thoughts, migrated, skipped };
}
