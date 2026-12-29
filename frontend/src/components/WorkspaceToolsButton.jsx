import { useEffect, useRef, useState } from 'react';
import { useMobileDetect } from '../hooks/useMobileDetect';
import { LazyPanel } from './LazyPanel';
import { lazyWithChunkRecovery } from '../utils/lazyWithChunkRecovery';
import { hasWorkspaceToolsHost, openWorkspaceToolsPanel } from '../utils/workspaceToolsPanel';
import './WorkspaceToolsButton.css';

const WorkspaceToolsDialog = lazyWithChunkRecovery(() => import('./WorkspaceToolsPanels'), 'WorkspaceToolsPanels', (module) => module.WorkspaceToolsDialog);

export function WorkspaceToolsButton(props) {
  const isMobile = useMobileDetect();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const wasOpen = useRef(false);
  const accessibleLabel = props.ariaLabel || props.label || 'Workspace tools';
  useEffect(() => { if (!open && wasOpen.current) triggerRef.current?.focus({ preventScroll: true }); wasOpen.current = open; }, [open]);
  function close() { setOpen(false); }
  return <>
    <button className={props.buttonClassName || `workspace-tools-button${props.iconOnly ? ' workspace-tools-button-icon-only' : ''}`} type="button" ref={triggerRef} aria-label={accessibleLabel}
      aria-haspopup="dialog" aria-expanded={open} title={accessibleLabel}
      disabled={!props.workspacePath} onClick={() => {
        if (!isMobile && hasWorkspaceToolsHost()) {
          openWorkspaceToolsPanel({ ...props, latestAssistantText: props.readLatestAssistantText?.() ?? props.latestAssistantText });
          props.onPanelOpened?.();
        } else setOpen(true);
      }}>
      {props.icon || (props.iconOnly && <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {props.initialTool === 'git'
          ? <><circle cx="6" cy="5" r="2" /><circle cx="18" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><path d="M6 7v10M18 7a8 8 0 0 1-8 8H6" /></>
          : props.initialTool === 'files'
            ? <path d="M3 7V5h6l2 2h10v13H3Z" />
            : <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />}
      </svg>)}
      {!props.iconOnly && (props.label || 'Tools')}
    </button>
    {open && <LazyPanel name="project tools"><WorkspaceToolsDialog key={props.workspacePath} {...props} latestAssistantText={props.readLatestAssistantText?.() ?? props.latestAssistantText} onClose={close} /></LazyPanel>}
  </>;
}
