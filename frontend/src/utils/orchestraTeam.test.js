import { checkServerInfo, resetServerCapabilitiesForTests } from './serverCapabilities';
import { describe, expect, it } from 'vitest';
import {
  MAX_TEAM_BUILDERS,
  TEAM_RESULTS_PREFIX,
  IN_THREAD_BUILDER_LIMIT,
  inThreadBuilderLimit,
  addBuilderFor,
  pinAgents,
  reassignAgents,
  sameTeam,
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

describe('sameTeam', () => {
  it('compares members by role, agent and model, ignoring labels and names', () => {
    expect([
      sameTeam(TEAM, normalizeTeam({ members: [{ ...CODEX, label: 'Other' }, SONNET, REVIEWER] })),
      sameTeam(TEAM, normalizeTeam({ members: [SONNET, CODEX, REVIEWER] })),
      sameTeam(TEAM, normalizeTeam({ members: [CODEX, SONNET] })),
      sameTeam(null, null),
      sameTeam(null, TEAM),
    ]).toEqual([true, false, false, true, false]);
  });
});

describe('reassignAgents', () => {
  const OPUS = { role: 'builder', agentId: 'claude', model: 'opus', label: 'Claude · Opus' };
  const three = normalizeTeam({ members: [CODEX, SONNET, OPUS, REVIEWER] });

  it('keeps each task on its member by model when a builder before it leaves', () => {
    const smaller = normalizeTeam({ members: [SONNET, OPUS, REVIEWER] });
    expect(reassignAgents(['builder-1', 'builder-2', 'builder-3', 'reviewer'], three, smaller)).toEqual({
      agents: ['builder-1', 'builder-1', 'builder-2', 'reviewer'], moved: [{ index: 0, to: 'builder-1' }], toLead: false,
    });
  });

  it('moves a removed last builder\'s tasks to the builder now in its place', () => {
    const smaller = normalizeTeam({ members: [CODEX, SONNET, REVIEWER] });
    expect(reassignAgents(['builder-3', 'builder-1'], three, smaller)).toEqual({
      agents: ['builder-2', 'builder-1'], moved: [{ index: 0, to: 'builder-2' }], toLead: false,
    });
  });

  it('follows the reviewer slot when its model changes, and moves reviewer tasks to the first builder when it is removed', () => {
    const swapped = normalizeTeam({ members: [CODEX, SONNET, OPUS, { ...REVIEWER, model: 'haiku' }] });
    const without = normalizeTeam({ members: [CODEX, SONNET, OPUS] });
    expect([
      reassignAgents(['reviewer'], three, swapped),
      reassignAgents(['reviewer'], three, without),
    ]).toEqual([
      { agents: ['reviewer'], moved: [], toLead: false },
      { agents: ['builder-1'], moved: [{ index: 0, to: 'builder-1' }], toLead: false },
    ]);
  });

  it('hands every assigned task to the lead when no builder remains, leaving unassigned tasks alone', () => {
    expect(reassignAgents(['builder-2', '', 'reviewer'], three, null)).toEqual({
      agents: ['', '', ''], moved: [{ index: 0, to: '' }, { index: 2, to: '' }], toLead: true,
    });
  });

  it('changes nothing when the team gains a member or had none', () => {
    const bigger = normalizeTeam({ members: [CODEX, SONNET, OPUS, SONNET, REVIEWER] });
    expect([
      reassignAgents(['builder-1', 'builder-3', 'reviewer'], three, bigger),
      reassignAgents(['', 'builder-1'], null, three),
    ]).toEqual([
      { agents: ['builder-1', 'builder-3', 'reviewer'], moved: [], toLead: false },
      { agents: ['', 'builder-1'], moved: [], toLead: false },
    ]);
  });
});

describe('addBuilderFor', () => {
  const OPUS = { agentId: 'claude', model: 'opus', label: 'Claude · Opus' };

  it('adds a new model as the last builder, before the reviewer, and names it', () => {
    const result = addBuilderFor(TEAM.members, OPUS);
    expect({ roles: result.members.map(member => `${member.role}:${member.model}`), name: result.name, limit: result.limit }).toEqual({
      roles: ['builder:gpt-6-astra', 'builder:sonnet', 'builder:opus', 'reviewer:sonnet'], name: 'builder-3', limit: false,
    });
  });

  it('starts a team from nothing', () => {
    expect(addBuilderFor([], OPUS)).toEqual({ members: [{ role: 'builder', ...OPUS }], name: 'builder-1', limit: false });
  });

  it('reuses an identical member instead of adding a copy, builder first, then the reviewer', () => {
    expect([
      addBuilderFor(TEAM.members, { agentId: 'claude', model: 'sonnet', label: 'x' }).name,
      addBuilderFor(normalizeTeam({ members: [CODEX, REVIEWER] }).members, { agentId: 'claude', model: 'sonnet', label: 'x' }).name,
      addBuilderFor(TEAM.members, { agentId: 'claude', model: 'sonnet', label: 'x' }).members.length,
    ]).toEqual(['builder-2', 'reviewer', TEAM.members.length]);
  });

  it('refuses a ninth builder and leaves the team as it was', () => {
    const full = Array.from({ length: MAX_TEAM_BUILDERS }, (_, index) => ({ role: 'builder', agentId: 'codex', model: `m${index}`, label: `M${index}` }));
    const result = addBuilderFor(full, OPUS);
    expect({ limit: result.limit, same: result.members === full, name: result.name }).toEqual({ limit: true, same: true, name: '' });
  });
});

describe('pinAgents', () => {
  it('gives tasks that name no member the member the team would hand them to, so a later team change cannot move them', () => {
    expect([
      pinAgents(['', 'builder-2', '', 'gone'], TEAM),
      pinAgents(['', 'builder-1'], null),
    ]).toEqual([['builder-1', 'builder-2', 'builder-1', 'builder-2'], ['', 'builder-1']]);
  });
});

describe('IN_THREAD_BUILDER_LIMIT', () => {
  it('never exceeds the cap the team itself allows', () => {
    expect(IN_THREAD_BUILDER_LIMIT).toBeLessThanOrEqual(MAX_TEAM_BUILDERS);
  });

  it('is what addBuilderFor stops at when given as the limit', () => {
    const full = Array.from({ length: IN_THREAD_BUILDER_LIMIT }, (_, index) => ({ role: 'builder', agentId: 'codex', model: `m${index}`, label: `M${index}` }));
    expect([addBuilderFor(full, { agentId: 'claude', model: 'opus', label: 'Opus' }, IN_THREAD_BUILDER_LIMIT).limit, addBuilderFor(full, { agentId: 'claude', model: 'opus', label: 'Opus' }).limit]).toEqual([true, false]);
  });
});

describe('inThreadBuilderLimit', () => {
  it('is 4 for a server that does not report the 8-builder API level, 8 for one that does', () => {
    expect([inThreadBuilderLimit(false), inThreadBuilderLimit(true)]).toEqual([4, 8]);
  });

  it('follows what the server reports when asked without a flag', async () => {
    resetServerCapabilitiesForTests();
    const unknown = inThreadBuilderLimit();
    await checkServerInfo({ fetcher: async () => ({ ok: true, json: async () => ({ status: 'ok' }) }), force: true });
    const missingLevel = inThreadBuilderLimit();
    await checkServerInfo({ fetcher: async () => ({ ok: true, json: async () => ({ status: 'ok', apiLevel: 1 }) }), force: true });
    const levelOne = inThreadBuilderLimit();
    await checkServerInfo({ fetcher: async () => ({ ok: true, json: async () => ({ status: 'ok', apiLevel: 2 }) }), force: true });
    const levelTwo = inThreadBuilderLimit();
    resetServerCapabilitiesForTests();
    expect([unknown, missingLevel, levelOne, levelTwo]).toEqual([4, 4, 4, 8]);
  });
});
