import { describe, expect, it } from 'vitest';
import {
  IDEAS_LIMITS,
  MISSING_IDEAS_REVISION,
  buildBreakdownModelOptions,
  buildIdeasBreakdownPrompt,
  buildPlanIdeasPrompt,
  countActiveIdeas,
  createIdeaThought,
  formatIdeaTime,
  ideasLimitMessage,
  mergeIdeas,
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

const thought = (id, text, extra = {}) => ({ id, text, createdAt: '2026-11-23T10:00:00Z', used: false, ...extra });
const task = (id, title, extra = {}) => ({ id, title, brief: '', size: 's', from: [], selected: false, ...extra });

describe('mergeIdeas', () => {
  it('keeps additions from both devices and respects deletions made on either side', () => {
    const base = { revision: 'r1', thoughts: [thought('t1', 'Shared'), thought('t2', 'Deleted on phone'), thought('t3', 'Deleted here')], tasks: [] };
    const local = { thoughts: [thought('t1', 'Shared'), thought('t2', 'Deleted on phone'), thought('t5', 'Added here')], tasks: [] };
    const remote = { revision: 'r2', thoughts: [thought('t1', 'Shared'), thought('t3', 'Deleted here'), thought('t4', 'Added on phone')], tasks: [] };

    expect(mergeIdeas(base, local, remote)).toEqual({
      thoughts: [thought('t1', 'Shared'), thought('t4', 'Added on phone'), thought('t5', 'Added here')],
      tasks: [],
    });
  });

  it('merges field edits on the same item, letting this device win a same-field clash', () => {
    const base = { revision: 'r1', thoughts: [], tasks: [task('k1', 'Original', { selected: false, size: 's' })] };
    const local = { thoughts: [], tasks: [task('k1', 'Renamed here', { selected: false, size: 'l' })] };
    const remote = { revision: 'r2', thoughts: [], tasks: [task('k1', 'Renamed on phone', { selected: true, size: 's' })] };

    expect(mergeIdeas(base, local, remote).tasks).toEqual([task('k1', 'Renamed here', { selected: true, size: 'l' })]);
  });

  it('unions both sides without inferring deletions when there is no base or the stored file was reset', () => {
    const local = { thoughts: [thought('t1', 'Only in memory here')], tasks: [] };
    const remote = { revision: MISSING_IDEAS_REVISION, thoughts: [thought('t2', 'Fresh on server')], tasks: [] };
    const staleBase = { revision: 'r9', thoughts: [thought('t1', 'Only in memory here')], tasks: [] };
    const expected = { thoughts: [thought('t2', 'Fresh on server'), thought('t1', 'Only in memory here')], tasks: [] };

    expect([mergeIdeas(null, local, remote), mergeIdeas(staleBase, local, remote)]).toEqual([expected, expected]);
  });

  it('drops task links to thoughts that no longer exist after the merge', () => {
    const base = { revision: 'r1', thoughts: [thought('t1', 'Gone')], tasks: [] };
    const local = { thoughts: [], tasks: [] };
    const remote = { revision: 'r2', thoughts: [thought('t1', 'Gone')], tasks: [task('k1', 'From phone', { from: ['t1'] })] };

    expect(mergeIdeas(base, local, remote)).toEqual({ thoughts: [], tasks: [task('k1', 'From phone', { from: [] })] });
  });
});

describe('ideasLimitMessage', () => {
  it('reports when a list is over its cap and is quiet at the cap', () => {
    const many = (count, make) => Array.from({ length: count }, (_, index) => make(`x${index}`, 'item'));
    expect([
      ideasLimitMessage({ thoughts: many(IDEAS_LIMITS.thoughts, thought), tasks: many(IDEAS_LIMITS.tasks, task) }),
      ideasLimitMessage({ thoughts: many(IDEAS_LIMITS.thoughts + 1, thought), tasks: [] }),
      ideasLimitMessage({ thoughts: [], tasks: many(IDEAS_LIMITS.tasks + 1, task) }),
    ]).toEqual([
      '',
      `This pad holds up to ${IDEAS_LIMITS.thoughts} thoughts. Delete some to keep saving.`,
      `This pad holds up to ${IDEAS_LIMITS.tasks} potential tasks. Plan or discard some to keep saving.`,
    ]);
  });
});
