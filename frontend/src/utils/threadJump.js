import { useSyncExternalStore } from 'react';

// ⌘1–9 (Ctrl on other systems) jumps to the first nine threads in the sidebar. The sidebar
// registers the threads in the order it draws them; the global shortcut handler only knows
// whether the shortcut belongs to threads (one pane) or to panes (several).
export const THREAD_JUMP_LIMIT = 9;

let targets = null;
let available = true;
const listeners = new Set();
const emit = () => listeners.forEach(listener => listener());

export function registerThreadJumpTargets(ids, select) {
  const entry = { ids: ids.slice(0, THREAD_JUMP_LIMIT), select };
  targets = entry;
  return () => { if (targets === entry) targets = null; };
}

export function jumpToThread(index) {
  const id = available ? targets?.ids[index] : undefined;
  if (!id) return false;
  targets.select(id);
  return true;
}

export function setThreadJumpAvailable(next) {
  if (available === Boolean(next)) return;
  available = Boolean(next);
  emit();
}

const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
export const useThreadJumpAvailable = () => useSyncExternalStore(subscribe, () => available, () => available);
