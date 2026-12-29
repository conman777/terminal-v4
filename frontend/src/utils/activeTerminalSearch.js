import { useSyncExternalStore } from 'react';

let activeTerminal = null;
const listeners = new Set();

export function registerSearchTerminal(terminal) {
  activeTerminal = terminal;
  listeners.forEach(notify => notify());
  return () => {
    if (activeTerminal !== terminal) return;
    activeTerminal = null;
    listeners.forEach(notify => notify());
  };
}

function subscribe(notify) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useSearchTerminal() {
  return useSyncExternalStore(subscribe, () => activeTerminal);
}
