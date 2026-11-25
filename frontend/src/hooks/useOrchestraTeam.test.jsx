import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useOrchestraTeam } from './useOrchestraTeam';
import { buildOrchestraGraph, withPlanEdits } from '../utils/orchestraGraph';
import { withOrchestraInstructions } from '../utils/orchestraMode';
import { apiFetch } from '../utils/api';
import { TEAM_RESULTS_PREFIX, TEAM_START_TEXT, teamResultsText, normalizeTeam } from '../utils/orchestraTeam';

const ports = vi.hoisted(() => ({ links: [], inventory: [], leadEvents: null, lineage: vi.fn() }));
vi.mock('../utils/api', () => ({ apiFetch: vi.fn(async url => ({ ok: true, json: async () => url.includes('view=inventory') ? ports.inventory : url.includes('/api/structured/sessions/') ? { events: ports.leadEvents || messages.map(message => ({ ...message, type: message.role === 'user' ? 'user_message_accepted' : 'message_completed' })) } : { links: ports.links } })) }));
vi.mock('../utils/threadLineageApi', () => ({ recordThreadLineage: (...args) => { ports.lineage(...args); if (args[3]?.replaces) ports.links = ports.links.map(link => link.childId === args[3].replaces ? { ...link, orchestraKey: undefined } : link); ports.links.push({ childId: args[0], parentId: args[1], kind: args[2], ...args[3] }); return Promise.resolve(true); } }));
vi.mock('../utils/agentLauncher', () => ({ resolveAgentSessionLaunch: async (agentId, selection) => ({ kind: 'structured', provider: agentId, model: selection.model }) }));

const team = normalizeTeam({ members: [
  { role: 'builder', agentId: 'codex', model: 'gpt-6-astra', label: 'Codex' },
  { role: 'builder', agentId: 'claude', model: 'sonnet', label: 'Sonnet' },
  { role: 'reviewer', agentId: 'claude', model: 'opus', label: 'Opus' },
] });
const card = value => `\`\`\`orchestra\n${JSON.stringify(value)}\n\`\`\``;
const plan = card({ type: 'plan', tasks: [
  { title: 'Add filters', agent: 'builder-1', parallel: true }, { title: 'Add editing', agent: 'builder-2', parallel: true }, { title: 'Check it all', agent: 'reviewer' },
] });
const messages = [
  { role: 'user', content: withOrchestraInstructions('Add filters and editing', { team }), messageId: 'u0' },
  { role: 'assistant', content: plan, messageId: 'p1' },
  { role: 'user', content: TEAM_START_TEXT, messageId: 'u1' },
];

function setup({ messageList = messages, existing = [], leadId = 'ss-lead', busy = false } = {}) {
  const sessions = [...existing];
  const deps = {
    createStructuredSession: vi.fn(async options => {
      const session = { id: `ss-${sessions.length + 1}`, title: options.title, runtime: options.provider, accessMode: 'auto-edit', options };
      sessions.push(session);
      return session;
    }),
    sendToSession: vi.fn(async () => ({ accepted: true })),
    updateAccess: vi.fn(async () => {}),
    sendLeadMessage: vi.fn(async () => {}),
  };
  const props = () => ({ lead: { id: leadId, cwd: '/repo', provider: 'claude' }, messages: messageList, steps: buildOrchestraGraph({ messages: messageList }).steps,
    sessions: [...sessions], leadBusy: busy, ...deps });
  const hook = renderHook(current => useOrchestraTeam(current), { initialProps: props() });
  return { hook, deps, sessions, refresh: () => hook.rerender(props()) };
}

beforeEach(() => { ports.links = []; ports.inventory = []; ports.leadEvents = null; ports.lineage.mockReset(); });

describe('useOrchestraTeam', () => {
  it('starts the parallel tasks on their own models, then the reviewer, then reports to the lead once', async () => {
    const { hook, deps, sessions, refresh } = setup();
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(2));
    expect(sessions.map(session => [session.title, session.options.provider, session.options.model, session.options.cwd])).toEqual([
      ['Task 1 · Add filters', 'codex', 'gpt-6-astra', '/repo'], ['Task 2 · Add editing', 'claude', 'sonnet', '/repo'],
    ]);
    expect(ports.lineage.mock.calls).toEqual([['ss-1', 'ss-lead', 'fork', { orchestraKey: 'build:p1:task:0' }], ['ss-2', 'ss-lead', 'fork', { orchestraKey: 'build:p1:task:1' }]]);
    expect(deps.updateAccess.mock.calls).toEqual([['ss-2', 'supervised']]);
    expect(deps.sendToSession.mock.calls[0][1]).toContain('Your task: 1. Add filters');

    refresh();
    await waitFor(() => expect(Object.keys(hook.result.current.workers)).toEqual(['0', '1']));
    act(() => hook.result.current.reportWorker('ss-1', { state: 'done', activity: 'Added filters.', reply: 'Added filters.' }));
    refresh();
    expect(deps.createStructuredSession).toHaveBeenCalledTimes(2);

    act(() => hook.result.current.reportWorker('ss-2', { state: 'done', activity: 'Added editing.', reply: 'Added editing.' }));
    refresh();
    await waitFor(() => expect(deps.createStructuredSession).toHaveBeenCalledTimes(3));
    expect([sessions[2].title, sessions[2].options.model]).toEqual(['Task 3 · Check it all', 'opus']);
    expect(deps.sendLeadMessage).not.toHaveBeenCalled();

    refresh();
    await waitFor(() => expect(hook.result.current.workers[2]?.sessionId).toBe('ss-3'));
    act(() => hook.result.current.reportWorker('ss-3', { state: 'done', activity: 'All good.', reply: 'All good.' }));
    refresh();
    await waitFor(() => expect(deps.sendLeadMessage).toHaveBeenCalledTimes(1));
    expect(deps.updateAccess.mock.calls.at(-1)).toEqual(['ss-lead', 'supervised']);
    const sent = deps.sendLeadMessage.mock.calls[0][0];
    expect(sent.startsWith(TEAM_RESULTS_PREFIX)).toBe(true);
    expect(sent).toContain('Task 2 · Add editing (Sonnet)\nAdded editing.');
    refresh();
    expect(deps.sendLeadMessage).toHaveBeenCalledTimes(1);
  });

  it('starts each worker on the edited task, brief and model when the plan was edited', async () => {
    const edited = [
      { title: 'Add filter buttons', brief: 'Buttons and render() in app.js', parallel: true, agent: 'builder-2' },
      { title: 'Add editing', parallel: true, agent: 'builder-1' },
    ];
    const messageList = [...messages.slice(0, 2), { role: 'user', content: withOrchestraInstructions(withPlanEdits(TEAM_START_TEXT, edited), { team }), messageId: 'u1' }];
    const { deps, sessions } = setup({ messageList, leadId: 'edited-lead' });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(2));
    expect(sessions.map(session => [session.title, session.options.provider, session.options.model])).toEqual([
      ['Task 1 · Add filter buttons', 'claude', 'sonnet'], ['Task 2 · Add editing', 'codex', 'gpt-6-astra'],
    ]);
    const prompts = deps.sendToSession.mock.calls.map(call => call[1]);
    expect(prompts.find(prompt => prompt.includes('Your task: 1.'))).toContain('Your task: 1. Add filter buttons\nButtons and render() in app.js');
    expect(prompts.every(prompt => prompt.includes('2. Add editing') && !prompt.includes('Check it all'))).toBe(true);
  });

  it('publishes a worker snapshot again only when its helpers change', async () => {
    const { hook } = setup({ messageList: messages.slice(0, 2), leadId: 'helper-lead' });
    const base = { state: 'working', activity: 'Delegating', reply: '' };
    const working = { key: 'helper:t1:0', title: 'Scan the tests', status: 'working', note: 'Working…', result: '', error: '' };
    act(() => hook.result.current.reportWorker('ss-x', { ...base, helpers: [working] }));
    const first = hook.result.current.snapshots;
    act(() => hook.result.current.reportWorker('ss-x', { ...base, helpers: [{ ...working }] }));
    expect(hook.result.current.snapshots).toBe(first);
    act(() => hook.result.current.reportWorker('ss-x', { ...base, helpers: [{ ...working, status: 'done', note: 'Found 3.', result: 'Found 3.' }] }));
    expect(hook.result.current.snapshots['ss-x'].helpers).toEqual([{ ...working, status: 'done', note: 'Found 3.', result: 'Found 3.' }]);
    act(() => hook.result.current.reportWorker('ss-x', { ...base, helpers: [{ ...working, status: 'done', note: 'Found 3.', result: 'Found 3.' }, { ...working, key: 'helper:t2:0' }] }));
    expect(hook.result.current.snapshots['ss-x'].helpers.map(helper => helper.key)).toEqual(['helper:t1:0', 'helper:t2:0']);
  });

  it('does not launch workers for a question in the normal composer', async () => {
    const { deps } = setup({ messageList: [...messages.slice(0, 2), { role: 'user', content: 'Why these tasks?' }] });
    await act(async () => {});
    expect(deps.createStructuredSession).not.toHaveBeenCalled();
  });

  it('finds renamed and archived workers outside the visible inventory by their build identity', async () => {
    ports.links = [0, 1].map(index => ({ childId: `old-${index}`, parentId: 'archived-lead', kind: 'fork', orchestraKey: `build:p1:task:${index}` }));
    ports.inventory = [0, 1].map(index => ({ id: `old-${index}`, title: 'Renamed', runtime: 'codex', status: 'idle', thread: { archived: true } }));
    const { hook, deps } = setup({ leadId: 'archived-lead' });
    await waitFor(() => expect(hook.result.current.workers[1]?.sessionId).toBe('old-1'));
    expect(deps.createStructuredSession).not.toHaveBeenCalled();
  });

  it('uses the newest session status instead of an older visible-list entry', async () => {
    ports.links = [0, 1].map(index => ({ childId: `old-${index}`, parentId: 'status-lead', kind: 'fork', orchestraKey: `build:p1:task:${index}` }));
    ports.inventory = [{ id: 'old-0', runtime: 'codex', status: 'failed', statusSeq: 20 }];
    const { hook } = setup({ leadId: 'status-lead', existing: [{ id: 'old-0', status: 'running', statusSeq: 10 }] });
    await waitFor(() => expect(hook.result.current.workers[0]).toMatchObject({ status: 'failed', statusSeq: 20 }));
  });

  it('does not reuse an earlier build with the same task titles', async () => {
    ports.links = [{ childId: 'old', parentId: 'new-plan-lead', kind: 'fork', orchestraKey: 'build:p0:task:0' }];
    const { deps } = setup({ leadId: 'new-plan-lead', existing: [{ id: 'old', title: 'Task 1 · Add filters' }] });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(2));
    expect(deps.sendToSession.mock.calls.map(call => call[0])).not.toContain('old');
  });

  it('settles failed turns, advances the next wave, and retries with a replacement worker', async () => {
    const { hook, deps, refresh } = setup({ leadId: 'retry-lead', busy: true });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(2));
    refresh();
    act(() => {
      hook.result.current.reportWorker('ss-1', { state: 'failed', activity: 'Stopped', reply: '' });
      hook.result.current.reportWorker('ss-2', { state: 'done', activity: 'Done', reply: 'Done' });
    });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(3));
    act(() => hook.result.current.retryWorker(0));
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(4));
    expect(ports.lineage.mock.calls.at(-1)[3]).toEqual({ orchestraKey: 'build:p1:task:0', replaces: 'ss-1' });
  });

  it('reports the new result when a failed worker is retried before the done card', async () => {
    const { hook, deps, refresh } = setup({ leadId: 'report-retry-lead' });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(2));
    refresh();
    act(() => {
      hook.result.current.reportWorker('ss-1', { state: 'failed', reply: '' });
      hook.result.current.reportWorker('ss-2', { state: 'done', reply: 'Second done' });
    });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(3));
    refresh();
    act(() => hook.result.current.reportWorker('ss-3', { state: 'done', reply: 'Reviewed' }));
    await waitFor(() => expect(deps.sendLeadMessage).toHaveBeenCalledTimes(1));
    act(() => hook.result.current.retryWorker(0));
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(4));
    refresh();
    act(() => hook.result.current.reportWorker('ss-4', { state: 'done', reply: 'Retried successfully' }));
    await waitFor(() => expect(deps.sendLeadMessage).toHaveBeenCalledTimes(2));
    expect(deps.sendLeadMessage.mock.calls.at(-1)[0]).toContain('Retried successfully');
  });

  it('checks fresh lead history before reporting results from a stale client', async () => {
    ports.leadEvents = [...messages, { role: 'user', content: teamResultsText(['Add filters', 'Add editing', 'Check it all'].map((title, index) => ({ title, member: team.members[index], reply: 'Done' }))), messageId: 'results' }]
      .map(message => ({ ...message, type: message.role === 'user' ? 'user_message_accepted' : 'message_completed' }));
    const { hook, deps, refresh } = setup({ leadId: 'already-reported-lead' });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(2));
    refresh();
    act(() => {
      hook.result.current.reportWorker('ss-1', { state: 'done', reply: 'Done' });
      hook.result.current.reportWorker('ss-2', { state: 'done', reply: 'Done' });
    });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(3));
    refresh();
    act(() => hook.result.current.reportWorker('ss-3', { state: 'done', reply: 'Done' }));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/structured/sessions/already-reported-lead', { cache: 'no-store' }));
    await act(async () => {});
    expect(deps.sendLeadMessage).not.toHaveBeenCalled();
  });

  it('reports to a Claude lead whose live messages have positional keys but whose history has seq identity', async () => {
    const live = messages.map(({ messageId, ...message }) => message);
    ports.leadEvents = messages.map(({ messageId, ...message }, index) => ({ ...message, seq: index + 1, type: message.role === 'user' ? 'user_message_accepted' : 'message_completed' }));
    const { hook, deps, refresh } = setup({ messageList: live, leadId: 'claude-lead' });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(2));
    refresh();
    act(() => {
      hook.result.current.reportWorker('ss-1', { state: 'done', reply: 'Done' });
      hook.result.current.reportWorker('ss-2', { state: 'done', reply: 'Done' });
    });
    await waitFor(() => expect(deps.sendToSession).toHaveBeenCalledTimes(3));
    refresh();
    act(() => hook.result.current.reportWorker('ss-3', { state: 'done', reply: 'Reviewed' }));
    await waitFor(() => expect(deps.sendLeadMessage).toHaveBeenCalledTimes(1));
    expect(deps.sendLeadMessage.mock.calls[0][0].startsWith(TEAM_RESULTS_PREFIX)).toBe(true);
  });

  it('releases the report claim when an attempt is abandoned so a later mount can still deliver', async () => {
    ports.leadEvents = [];
    const first = setup({ leadId: 'abandoned-lead' });
    await waitFor(() => expect(first.deps.sendToSession).toHaveBeenCalledTimes(2));
    first.refresh();
    act(() => {
      first.hook.result.current.reportWorker('ss-1', { state: 'done', reply: 'Done' });
      first.hook.result.current.reportWorker('ss-2', { state: 'done', reply: 'Done' });
    });
    await waitFor(() => expect(first.deps.sendToSession).toHaveBeenCalledTimes(3));
    first.refresh();
    act(() => first.hook.result.current.reportWorker('ss-3', { state: 'done', reply: 'Done' }));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/structured/sessions/abandoned-lead', { cache: 'no-store' }));
    await act(async () => {});
    expect(first.deps.sendLeadMessage).not.toHaveBeenCalled();
    first.hook.unmount();

    ports.leadEvents = null;
    const second = setup({ leadId: 'abandoned-lead' });
    await waitFor(() => expect(second.hook.result.current.workers[2]?.sessionId).toBe('ss-3'));
    act(() => ['ss-1', 'ss-2', 'ss-3'].forEach(id => second.hook.result.current.reportWorker(id, { state: 'done', reply: 'Done' })));
    await waitFor(() => expect(second.deps.sendLeadMessage).toHaveBeenCalledTimes(1));
  });

  it('does nothing for a thread without a team', async () => {
    const createStructuredSession = vi.fn();
    const plain = [{ role: 'user', content: withOrchestraInstructions('Add filters'), messageId: 'u0' }, messages[1], messages[2]];
    renderHook(() => useOrchestraTeam({ lead: { id: 'ss-lead', cwd: '/repo' }, messages: plain, steps: buildOrchestraGraph({ messages: plain }).steps,
      sessions: [], createStructuredSession, sendToSession: vi.fn(), updateAccess: vi.fn(), sendLeadMessage: vi.fn(), leadBusy: false }));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(createStructuredSession).not.toHaveBeenCalled();
  });
});
