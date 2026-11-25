import { describe, expect, it } from 'vitest';
import {
  buildBreakdownModelOptions,
  buildIdeasBreakdownPrompt,
  buildPlanIdeasPrompt,
  countActiveIdeas,
  createIdeaThought,
  formatIdeaTime,
  parseIdeasBreakdownReply,
} from './orchestraIdeas';

describe('orchestraIdeas', () => {
  it('builds a read-only breakdown prompt and maps 1-based task provenance to thought ids', () => {
    const thoughts = [
      { id: 't-1', text: 'Sidebar buttons should open a side panel', createdAt: '2026-11-23T10:00:00Z', used: false },
      { id: 't-2', text: 'Maybe add a daily summary?', createdAt: '2026-11-23T11:00:00Z', used: false },
    ];
    const prompt = buildIdeasBreakdownPrompt(thoughts);
    expect(prompt).toContain('Do NOT modify any files or run shell commands');
    expect(prompt).toContain('1. Sidebar buttons should open a side panel');
    expect(prompt).toContain('2. Maybe add a daily summary?');

    const reply = [
      'Here are the tasks:',
      '```orchestra',
      JSON.stringify({
        type: 'ideas',
        tasks: [
          { title: 'Open sidebar tools in a side panel', brief: 'Keep chat visible while tools are open.', size: 'm', from: [1] },
          {
            title: 'Daily summary of finished work',
            brief: '',
            size: 'l',
            from: [2],
            ask: { question: 'Where should the summary go?', options: ['A morning message', 'Skip it'] },
          },
        ],
      }),
      '```',
    ].join('\n');

    const tasks = parseIdeasBreakdownReply(reply, thoughts);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({
      title: 'Open sidebar tools in a side panel',
      brief: 'Keep chat visible while tools are open.',
      size: 'm',
      from: ['t-1'],
      selected: true,
    });
    expect(tasks[1]).toMatchObject({
      title: 'Daily summary of finished work',
      size: 'l',
      from: ['t-2'],
      selected: false,
      ask: { question: 'Where should the summary go?', options: ['A morning message', 'Skip it'] },
    });
  });

  it('formats selected tasks cleanly for the Orchestra lead and counts active items', () => {
    const prompt = buildPlanIdeasPrompt([
      { id: 'k1', title: 'Larger diff font', brief: 'Match diff font size to chat size.', answer: null },
      { id: 'k2', title: 'Daily summary', brief: '', answer: 'A morning message' },
    ]);
    expect(prompt).toBe(
      'Plan these 2 ideas:\n• Larger diff font — Match diff font size to chat size.\n• Daily summary (Decision: A morning message)'
    );
    expect(countActiveIdeas([{ used: false }, { used: true }], [{ id: 'k1' }, { id: 'k2' }])).toBe(3);
  });

  it('creates thoughts, formats relative timestamps, and puts the current thread model first', () => {
    const thought = createIdeaThought('  keep composer above phone keyboard  ', new Date('2026-11-23T12:00:00Z'));
    expect(thought).toMatchObject({ text: 'keep composer above phone keyboard', used: false });
    expect(createIdeaThought('   ')).toBeNull();
    expect(formatIdeaTime('2026-11-23T11:55:00Z', Date.parse('2026-11-23T12:00:00Z'))).toBe('5m');
    expect(formatIdeaTime('2026-11-22T11:00:00Z', Date.parse('2026-11-23T12:00:00Z'))).toBe('yesterday');

    const models = buildBreakdownModelOptions(
      [
        {
          id: 'claude',
          label: 'Claude Code',
          available: true,
          enabled: true,
          runtime: 'claude',
          capabilities: { structured: true },
          models: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6', default: true }],
        },
        {
          id: 'codex',
          label: 'Codex',
          available: true,
          enabled: true,
          runtime: 'codex',
          capabilities: { structured: true },
          models: [{ id: 'gpt-5.4', label: 'GPT-5.4', default: true }],
        },
      ],
      { aiType: 'codex', model: 'gpt-5.4', reasoning: 'high' }
    );
    expect(models.map(item => [item.provider, item.label, item.badge])).toEqual([
      ['codex', 'GPT-5.4', 'This thread'],
      ['claude', 'Claude Opus 4.6', 'Claude Code'],
    ]);
  });
});
