import { useSyncExternalStore } from 'react';

// The open thread's working folder, published by the app shell for the Browser panel's app bar.
let current = '';
const listeners = new Set();

/** The folder the thread actually works in: an Orchestra worker's worktree, not its lead's project. */
export function browserAppFolder(session, projectInfo) {
  if (typeof session?.id === 'string' && session.id.startsWith('ss-')) {
    return session.worktreeCwd || session.cwd || session.thread?.projectPath || '';
  }
  return projectInfo?.cwd || session?.cwd || '';
}

export function publishBrowserAppFolder(folder) {
  const next = typeof folder === 'string' ? folder : '';
  if (next === current) return;
  current = next;
  listeners.forEach(listener => listener());
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const read = () => current;

export function useBrowserAppFolder() {
  return useSyncExternalStore(subscribe, read, read);
}
