import { useSyncExternalStore } from 'react';

const PROJECT_FOLDERS_KEY = 'terminalV4SidebarProjectFolders';
const CHANGE_EVENT = 'terminal-v4-sidebar-preferences';

export function readSidebarProjectFolders() {
  try { return localStorage.getItem(PROJECT_FOLDERS_KEY) === 'true'; } catch { return false; }
}

export function writeSidebarProjectFolders(enabled) {
  try { localStorage.setItem(PROJECT_FOLDERS_KEY, enabled ? 'true' : 'false'); } catch { /* preference stays in memory only */ }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(listener) {
  const onStorage = event => { if (event.key === PROJECT_FOLDERS_KEY) listener(); };
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener('storage', onStorage);
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener('storage', onStorage); };
}

export function useSidebarProjectFolders() {
  return useSyncExternalStore(subscribe, readSidebarProjectFolders, () => false);
}
