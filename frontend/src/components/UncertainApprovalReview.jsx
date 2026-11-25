import { useState } from 'react';

export function UncertainApprovalReview({ approval, onReview, disabled, isStreaming }) {
  const [checked, setChecked] = useState(false);
  return <div className="cc-message cc-assistant"><div className="cc-assistant-bubble">
    <div className="structured-approval-prompt" role="group" aria-label="Uncertain approval decision">
      <div className="structured-approval-title" role="status">Approval decision needs review</div>
      <p>The decision may have been delivered. Stop the session and inspect the action and its results before continuing.</p>
      <p>{approval.description || approval.prompt || `Action: ${approval.toolName}`}</p>
      {approval.toolInput && <pre className="structured-approval-input" tabIndex={0} aria-label="Approval details" data-conversation-scroll-region>{JSON.stringify(approval.toolInput, null, 2)}</pre>}
      {approval.reviewUnavailable ? <p>This server cannot safely acknowledge the decision. Stop the session, inspect the terminal, and use a new conversation if further work is needed.</p> : <p>Acknowledging records your review; it does not resend or reverse the decision. Start a new request if further work is needed.</p>}
      {isStreaming && <p>Stop the session before acknowledging this review.</p>}
      {!approval.reviewUnavailable && <><label><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} /> I inspected the action and understand the decision may have been delivered.</label>
        <div className="desktop-interactive-prompt-actions"><button type="button" className="desktop-interactive-action secondary" disabled={!checked || disabled || isStreaming || !onReview} onClick={() => onReview?.(approval)}>Acknowledge review</button></div></>}
    </div>
  </div></div>;
}

