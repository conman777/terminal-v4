import { useSyncExternalStore } from 'react';

// One right-hand tools panel for the whole app. Buttons that used to open their own full-screen
// window ask the app shell to show the panel instead; when no shell is listening (phones, tests)
// they keep their own window.
let request = null;
let hosts = 0;
const listeners = new Set();
const emit = () => listeners.forEach(listener => listener());

export function registerWorkspaceToolsHost() {
  hosts += 1;
  return () => { hosts = Math.max(0, hosts - 1); if (!hosts && request) { request = null; emit(); } };
}

export const hasWorkspaceToolsHost = () => hosts > 0;

export function openWorkspaceToolsPanel(options) {
  request = { ...options, key: (request?.key || 0) + 1 };
  emit();
}

export function closeWorkspaceToolsPanel() {
  if (!request) return;
  request = null;
  emit();
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useWorkspaceToolsRequest() {
  return useSyncExternalStore(subscribe, () => request, () => null);
}
