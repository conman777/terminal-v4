import { useEffect, useCallback, useRef } from 'react';
import { workspaceKeyboardBlocked } from '../utils/workspaceKeyboardScope';
import { eventMatches, isMacPlatform, KEYBINDING_ACTIONS, loadBindings } from '../utils/keybindings';
import { jumpToThread, setThreadJumpAvailable } from '../utils/threadJump';

const ACTION_HANDLERS = {
  commandPalette: 'onCommandPalette',
  findInThread: 'onFindInThread',
  toggleSidebar: 'onToggleSidebar',
  togglePreview: 'onTogglePreview',
  toggleFullScreen: 'onToggleFullScreen',
  newTerminal: 'onNewTerminal',
  closeTerminal: 'onCloseTerminal',
  reportProblem: 'onReportProblem',
};

/**
 * Global keyboard shortcuts for desktop. Bindings come from Settings → Keyboard shortcuts
 * (see utils/keybindings.js); Escape leaves full screen. Cmd/Ctrl+1-9 jumps to a sidebar
 * thread while one pane is open (also from text boxes); with several panes, Cmd/Ctrl+1-8
 * focuses a pane instead.
 */
export function useKeyboardShortcuts({
  onCommandPalette,
  onFindInThread,
  onToggleSidebar,
  onTogglePreview,
  onToggleFullScreen,
  onFocusPane,
  onNewTerminal,
  onCloseTerminal,
  onReportProblem,
  onExitFullScreen,
  isFullScreen,
  paneCount = 1,
  enabled = true
}) {
  const handlersRef = useRef({});
  handlersRef.current = { onCommandPalette, onFindInThread, onToggleSidebar, onTogglePreview, onToggleFullScreen, onFocusPane, onNewTerminal, onCloseTerminal, onReportProblem, onExitFullScreen };

  const handleKeyDown = useCallback((e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const target = e.target;
    if (workspaceKeyboardBlocked(target)) return;
    const terminalInput = target.classList?.contains('xterm-helper-textarea');
    const typing = !terminalInput && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    const mac = isMacPlatform();
    const cmdOrCtrl = mac ? e.metaKey : e.ctrlKey;

    if (e.key === 'Escape' && isFullScreen) {
      e.preventDefault();
      handlersRef.current.onExitFullScreen?.();
      return;
    }

    const bindings = loadBindings();
    for (const action of KEYBINDING_ACTIONS) {
      if ((typing && !action.inInputs) || !eventMatches(e, bindings[action.id], mac)) continue;
      const handler = handlersRef.current[ACTION_HANDLERS[action.id]];
      if (!handler) return;
      e.preventDefault();
      handler();
      return;
    }

    if (cmdOrCtrl && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
      const index = parseInt(e.key, 10) - 1;
      if (paneCount <= 1) {
        if (jumpToThread(index)) e.preventDefault();
      } else if (!typing && index < Math.min(paneCount, 8)) {
        e.preventDefault();
        handlersRef.current.onFocusPane?.(index);
      }
    }
  }, [isFullScreen, paneCount]);

  useEffect(() => {
    setThreadJumpAvailable(enabled && paneCount <= 1);
  }, [enabled, paneCount]);

  useEffect(() => {
    if (!enabled) return;

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [handleKeyDown, enabled]);
}
