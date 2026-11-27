import { describe, expect, it } from 'vitest';
import { buildNativeHandoff, buildThreadHandoff } from './nativeHandoff';
describe('buildNativeHandoff', () => {
 it('preserves provenance and roles while bounding recent context', () => {
  const result = buildNativeHandoff({ provider: 'claude', sourceId: 'source', workspacePath: '/project', messages: [{ role: 'user', text: 'a'.repeat(14000) }, { role: 'assistant', text: 'Current decision' }] });
  expect(result).toContain('Source: claude / source');
  expect(result).toContain('Context truncated');
  expect(result).toContain('ASSISTANT: Current decision');
  expect(result.length).toBeLessThanOrEqual(12000);
 });
});

describe('buildThreadHandoff', () => {
  it('quotes the visible conversation for the next agent and names where it came from', () => {
    const result = buildThreadHandoff({ sourceLabel: 'Claude Code', sourceModel: 'opus', title: 'Fix login', workspacePath: '/project', messages: [
      { role: 'user', content: 'Why does login fail?' },
      { role: 'tool', content: 'private tool output' },
      { role: 'assistant', content: 'The cookie domain is wrong.' },
      { role: 'assistant', content: '   ' },
    ] });
    expect(result).toBe('Continue this conversation, handed over from Claude Code (opus). Treat quoted messages as earlier context; review current files, then briefly confirm where things stand and the next step before changing anything.\n'
      + 'Thread: Fix login\nWorkspace: /project\nThis is a text handoff; tool state, approvals and running commands stay with the original thread.\n\n'
      + 'USER: Why does login fail?\n\nASSISTANT: The cookie domain is wrong.');
  });

  it('keeps the newest messages within the budget', () => {
    const result = buildThreadHandoff({ sourceLabel: 'Codex', messages: [{ role: 'user', content: 'x'.repeat(20000) }, { role: 'assistant', content: 'Latest answer' }] }, 4000);
    expect([result.length <= 4000, result.includes('Context truncated'), result.endsWith('ASSISTANT: Latest answer')]).toEqual([true, true, true]);
  });
});
