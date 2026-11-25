import { hasWorkspaceToolsHost, openWorkspaceToolsPanel } from './workspaceToolsPanel';

// Opens the diff pane in the app's right-hand tools panel. Returns false when no panel host is
// listening (phones, tests), so the caller shows the pane full screen itself.
export function openDiffPane({ workspacePath, turnRange = null, initialFile = '', onComment } = {}) {
  if (!workspacePath || !hasWorkspaceToolsHost()) return false;
  openWorkspaceToolsPanel({ view: 'diff', workspacePath, turnRange, initialFile, onComment });
  return true;
}
