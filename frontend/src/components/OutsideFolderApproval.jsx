import './OutsideFolderApproval.css';

const TAIL_LENGTH = 18;

// The path keeps its end visible: a long folder shortens in the middle, never past the button edge.
export function MiddleTruncated({ text }) {
  if (text.length <= TAIL_LENGTH + 8) return <span className="outside-approval-path-text">{text}</span>;
  return <>
    <span className="outside-approval-path-head">{text.slice(0, -TAIL_LENGTH)}</span>
    <span className="outside-approval-path-tail">{text.slice(-TAIL_LENGTH)}</span>
  </>;
}

// A request that reaches outside the chat's project folder: allow it once, allow the whole folder
// for this chat, or deny. Enter and Escape answer while focus is inside the card.
export function OutsideFolderApproval({ approval, count = 1, disabled = false, allowFolder = true, onApprove }) {
  const { path, grantable } = approval.outsideFolder;
  const decide = (approved, options) => { if (!disabled) onApprove?.(approved, approval, undefined, options); };
  const onKeyDown = event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') { event.preventDefault(); decide(false); return; }
    if (event.key === 'Enter' && !event.target.closest?.('button, summary, a, pre')) { event.preventDefault(); decide(true); }
  };
  const folderLabel = `Allow ${path} for this chat`;
  return (
    <div className="structured-approval-prompt structured-outside-approval" role="group" aria-label="Approval required" tabIndex={0} onKeyDown={onKeyDown}>
      <div className="structured-approval-title" role="status">Waiting for approval{count > 1 ? ` · 1 of ${count}` : ''}</div>
      <p className="structured-approval-question">Claude wants to read outside this project</p>
      <code className="outside-approval-folder">{path}</code>
      <details className="structured-tool-details">
        <summary>Details</summary>
        <p>Tool: <code>{approval.toolName}</code></p>
        {approval.toolInput != null && <pre className="structured-approval-input" tabIndex={0} aria-label="Approval details" data-conversation-scroll-region>{JSON.stringify(approval.toolInput, null, 2)}</pre>}
      </details>
      <div className="desktop-interactive-prompt-actions outside-approval-actions">
        <button type="button" className="desktop-interactive-action primary outside-approval-once" disabled={disabled} onClick={() => decide(true)}>Allow once</button>
        {grantable && allowFolder && <button type="button" className="desktop-interactive-action secondary outside-approval-folder-button" aria-label={folderLabel} title={folderLabel} disabled={disabled} onClick={() => decide(true, { forSession: true })}>
          <span aria-hidden="true">Allow </span>
          <span className="outside-approval-path" aria-hidden="true"><MiddleTruncated text={path} /></span>
          <span aria-hidden="true"> for this chat</span>
        </button>}
        <button type="button" className="desktop-interactive-action secondary outside-approval-deny" disabled={disabled} onClick={() => decide(false)}>Deny</button>
      </div>
    </div>
  );
}
