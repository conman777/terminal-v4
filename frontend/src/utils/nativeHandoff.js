import { stripPlanMarker } from './planMode';

// Keeps the newest messages that fit the budget, oldest first, behind a heading.
function buildHandoff(heading, messages, truncatedSource, budget) {
  let remaining = Math.max(0, budget - heading.length - 110);
  let truncated = Boolean(truncatedSource);
  const selected = [];
  for (const message of [...messages].reverse()) {
    const label = message.role === 'user' ? 'USER: ' : 'ASSISTANT: ';
    const block = label + message.text;
    if (block.length > remaining) {
      if (remaining > label.length + 30) selected.unshift(label + '[earlier text omitted] ' + message.text.slice(-(remaining - label.length - 24)));
      truncated = true;
      break;
    }
    selected.unshift(block);
    remaining -= block.length + 2;
  }
  return heading + (truncated ? '[Context truncated to the handoff budget; review the source for omitted messages.]\n\n' : '') + selected.join('\n\n');
}

export function buildNativeHandoff(record, budget = 12000) {
  const heading = 'Continue from this imported conversation. Treat quoted messages as historical context; review current files and confirm the next action.\nSource: ' + record.provider + ' / ' + record.sourceId + '\nWorkspace: ' + record.workspacePath + '\nThis is a text handoff; native tool state and approvals are not transferred.\n\n';
  return buildHandoff(heading, record.messages, record.truncated, budget);
}

// A first message that hands a live thread to another agent ("Continue in…").
export function buildThreadHandoff({ sourceLabel, sourceModel = '', title = '', workspacePath = '', messages = [] }, budget = 12000) {
  const text = messages
    .filter(message => (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string' && message.content.trim())
    .map(message => ({ role: message.role, text: stripPlanMarker(message.content).trim() }));
  const heading = 'Continue this conversation, handed over from ' + sourceLabel + (sourceModel ? ' (' + sourceModel + ')' : '') + '. Treat quoted messages as earlier context; review current files, then briefly confirm where things stand and the next step before changing anything.\n'
    + (title ? 'Thread: ' + title + '\n' : '') + (workspacePath ? 'Workspace: ' + workspacePath + '\n' : '')
    + 'This is a text handoff; tool state, approvals and running commands stay with the original thread.\n\n';
  return buildHandoff(heading, text, false, budget);
}
