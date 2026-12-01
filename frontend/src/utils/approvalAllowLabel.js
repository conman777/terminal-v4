const COMMAND_TOOLS = new Set(['bash', 'shell', 'powershell', 'run_command', 'execute_command']);
const EDIT_TOOLS = new Set(['edit', 'multiedit', 'write', 'notebookedit', 'edit_files']);

// What "Allow ... for this chat" really remembers. Only Claude chats remember the exact command
// for command-running tools (the whole tool for everything else), so only they get the precise
// wording; other agents keep the general label. Returns null when there is nothing exact to allow.
export function approvalAllowLabel(approval, exact = false) {
  if (!exact) return 'Allow for this session';
  const tool = String(approval?.toolName || '');
  const command = typeof approval?.toolInput?.command === 'string' ? approval.toolInput.command.trim() : '';
  if (command) return 'Allow this exact command for this chat';
  if (COMMAND_TOOLS.has(tool.toLowerCase())) return null;
  if (EDIT_TOOLS.has(tool.toLowerCase())) return 'Allow all edits for this chat';
  return tool ? `Allow all ${tool} actions for this chat` : 'Allow for this chat';
}
