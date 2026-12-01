import { describe, expect, it } from 'vitest';
import { approvalAllowLabel } from './approvalAllowLabel';

describe('approvalAllowLabel', () => {
  it.each([
    [{ toolName: 'Bash', toolInput: { command: 'ls' } }, 'Allow this exact command for this chat'],
    [{ toolName: 'mcp__shell__exec', toolInput: { command: 'ls' } }, 'Allow this exact command for this chat'],
    [{ toolName: 'Bash', toolInput: {} }, null],
    [{ toolName: 'Bash', toolInput: { command: '  ' } }, null],
    [{ toolName: 'Edit', toolInput: { file_path: '/a' } }, 'Allow all edits for this chat'],
    [{ toolName: 'edit_files' }, 'Allow all edits for this chat'],
    [{ toolName: 'WebFetch', toolInput: { url: 'x' } }, 'Allow all WebFetch actions for this chat'],
    [{}, 'Allow for this chat'],
  ])('%j -> %s', (approval, label) => {
    expect(approvalAllowLabel(approval, true)).toBe(label);
  });

  it('keeps the general label for agents that do not remember the exact command', () => {
    expect(approvalAllowLabel({ toolName: 'run_command', toolInput: { command: 'ls' } })).toBe('Allow for this session');
  });
});
