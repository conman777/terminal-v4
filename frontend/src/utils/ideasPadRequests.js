// Lets app-level entry points (sidebar, drawer, command palette) open the Ideas pad of the
// pane that shows a given thread. Panes register while they can host the pad.
const openers = new Map();

export function registerIdeasPad(sessionId, open) {
  if (!sessionId || typeof open !== 'function') return () => {};
  const list = openers.get(sessionId) || [];
  openers.set(sessionId, [...list, open]);
  return () => {
    const remaining = (openers.get(sessionId) || []).filter(entry => entry !== open);
    if (remaining.length) openers.set(sessionId, remaining);
    else openers.delete(sessionId);
  };
}

export function requestIdeasPad(sessionId) {
  const list = openers.get(sessionId);
  if (!list?.length) return false;
  list[list.length - 1]();
  return true;
}
