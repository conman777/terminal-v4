import { describe, expect, it } from 'vitest';
import {
  MAX_TEAM_BUILDERS,
  TEAM_RESULTS_PREFIX,
  isTeamResultsText,
  memberFor,
  modelLabelFor,
  normalizeTeam,
  readTeam,
  teamInstructionLines,
  teamMemberLabel,
  teamResultsText,
  workerTaskNumber,
  workerTitle,
} from './orchestraTeam';
import { withOrchestraInstructions } from './orchestraMode';

const CODEX = { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex · gpt-6-astra' };
const SONNET = { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' };
const REVIEWER = { role: 'reviewer', agentId: 'claude', model: 'sonnet', label: 'Claude · Sonnet' };
const TEAM = normalizeTeam({ members: [CODEX, SONNET, REVIEWER] });

describe('normalizeTeam', () => {
  it('names builders in order and keeps one reviewer', () => {
    expect(TEAM.members.map(member => [member.name, member.agentId, member.model])).toEqual([
      ['builder-1', 'codex', 'gpt-6-astra'], ['builder-2', 'claude', 'sonnet'], ['reviewer', 'claude', 'sonnet'],
    ]);
  });

  it('returns null without a builder', () => {
    expect(normalizeTeam({ members: [REVIEWER] })).toBeNull();
    expect(normalizeTeam(null)).toBeNull();
    expect(normalizeTeam({ members: [{ role: 'builder', agentId: '', model: 'x' }] })).toBeNull();
  });
});

describe('readTeam', () => {
  it('reads the team back from the latest Orchestra message on any device', () => {
    const messages = [
      { role: 'user', content: withOrchestraInstructions('Add filters', { team: TEAM }) },
      { role: 'assistant', content: 'Plan below.' },
    ];
    expect(readTeam(messages)).toEqual(TEAM);
  });

  it('is null for a single-agent Orchestra thread', () => {
    expect(readTeam([{ role: 'user', content: withOrchestraInstructions('Add filters') }])).toBeNull();
  });
});

describe('teamInstructionLines', () => {
  it('lists each member so the lead can assign tasks by name', () => {
    const text = teamInstructionLines(TEAM).join('\n');
    expect(text).toContain('- builder-1: Codex · gpt-6-astra (builds)');
    expect(text).toContain('- reviewer: Claude · Sonnet (reviews)');
    expect(text).toContain('"agent":"builder-1"');
  });
});

describe('memberFor', () => {
  it('uses the named member, then takes turns among builders', () => {
    expect([
      memberFor(TEAM, { agent: 'builder-2' }, 0).name,
      memberFor(TEAM, { agent: 'reviewer' }, 1).name,
      memberFor(TEAM, { agent: 'someone' }, 0).name,
      memberFor(TEAM, {}, 1).name,
      memberFor(TEAM, {}, 2).name,
    ]).toEqual(['builder-2', 'reviewer', 'builder-1', 'builder-2', 'builder-1']);
  });
});

describe('worker titles', () => {
  it('fits the server limit of 80 bytes', () => {
    const title = workerTitle(0, 'Theme switch: add a light/dark toggle button beside the heading that overrides the system theme');
    expect([new TextEncoder().encode(title).length <= 80, title.startsWith('Task 1 · Theme switch'), title.endsWith('…'), workerTaskNumber(title)]).toEqual([true, true, true, 1]);
  });

  it('round-trips the task number', () => {
    expect(workerTitle(1, 'Add All / Active / Done filter buttons')).toBe('Task 2 · Add All / Active / Done filter buttons');
    expect([workerTaskNumber('Task 2 · Add filters'), workerTaskNumber('Fix the build'), workerTaskNumber(undefined)]).toEqual([2, null, null]);
  });
});

describe('teamResultsText', () => {
  it('collects each worker reply under its task and is recognisable in the thread', () => {
    const text = teamResultsText([
      { title: 'Give todos ids', member: CODEX, reply: 'Added ids.' },
      { title: 'Add filter buttons', member: SONNET, reply: 'x'.repeat(2000) },
    ]);
    expect(text.startsWith(TEAM_RESULTS_PREFIX)).toBe(true);
    expect(text).toContain('Task 1 · Give todos ids (Codex · gpt-6-astra)\nAdded ids.');
    expect(text).toContain(`${'x'.repeat(1199)}…`);
    expect([isTeamResultsText(text), isTeamResultsText('Looks good. Start the plan.')]).toEqual([true, false]);
  });
});

describe('checking the work', () => {
  it('tells the lead to use one-shot checks and the bundled browser, never servers', () => {
    const lead = teamInstructionLines(TEAM).join('\n');
    for (const text of [lead]) {
      expect(text).toContain('Never start dev servers, watchers or anything else that keeps running');
      expect(text).toContain('"$PLAYWRIGHT_NODE_BIN" /tmp/check.mjs');
      expect(text).toContain("chromium.launch({ channel: 'chromium' })");
    }
  });
});

describe('the builder cap', () => {
  const builders = count => Array.from({ length: count }, (_, index) => ({ role: 'builder', agentId: 'claude', model: `m${index + 1}`, label: '' }));

  it('keeps up to eight builders, named builder-1 to builder-8, and the reviewer after them', () => {
    const team = normalizeTeam({ members: [...builders(10), REVIEWER] });
    expect(team.members.map(member => `${member.name}:${member.model}`)).toEqual([
      'builder-1:m1', 'builder-2:m2', 'builder-3:m3', 'builder-4:m4', 'builder-5:m5', 'builder-6:m6', 'builder-7:m7', 'builder-8:m8', 'reviewer:sonnet',
    ]);
    expect(MAX_TEAM_BUILDERS).toBe(8);
  });

  it('hands tasks past the fifth builder to the named member', () => {
    const team = normalizeTeam({ members: builders(8) });
    expect(memberFor(team, { agent: 'builder-8' }, 0).model).toBe('m8');
  });
});

describe('model labels', () => {
  const agents = [
    { id: 'claude', label: 'Claude Code', models: [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' }, { id: 'opus', label: 'Opus 5.5' }] },
    { id: 'codex', label: 'Codex', models: [{ id: 'gpt-6-astra' }] },
  ];

  it('builds a member label the same way for the picker and the lead line', () => {
    expect([teamMemberLabel(agents[0], agents[0].models[0]), teamMemberLabel(agents[1], agents[1].models[0])]).toEqual(['Claude Code · Sonnet 4.6', 'Codex · gpt-6-astra']);
  });

  it('finds the friendly label of the lead\'s model, preferring its own agent, and falls back to the raw id', () => {
    expect([
      modelLabelFor(agents, 'claude-sonnet-4-6'),
      modelLabelFor(agents, 'gpt-6-astra', 'codex'),
      modelLabelFor(agents, 'unknown-model'),
      modelLabelFor(null, 'claude-sonnet-4-6'),
      modelLabelFor(agents, ''),
    ]).toEqual(['Claude Code · Sonnet 4.6', 'Codex · gpt-6-astra', 'unknown-model', 'claude-sonnet-4-6', '']);
  });
});
