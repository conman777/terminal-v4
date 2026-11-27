import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }));
vi.mock('../utils/auth', () => ({
  captureAuthScope: vi.fn(() => ({ generation: 1 })),
  isAuthScopeCurrent: vi.fn(() => true),
}));
vi.mock('../utils/catalogEvents', () => ({ subscribeCatalogUpdated: vi.fn(() => () => {}) }));

import { apiFetch } from '../utils/api';
import { PLAN_MARKER } from '../utils/planMode';
import { IDEAS_LIMITS, MISSING_IDEAS_REVISION } from '../utils/orchestraIdeas';
import { nextBreakdownPollDelay, useOrchestraIdeas } from './useOrchestraIdeas';

const WORKSPACE = '/repo/project';
const thought = (id, text) => ({ id, text, createdAt: '2026-11-23T10:00:00Z', used: false });

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// Minimal stand-in for the ideas API: compare-and-swap on a revision counter.
function createIdeasServer(initial = { thoughts: [], tasks: [] }) {
  const server = {
    doc: { revision: MISSING_IDEAS_REVISION, ...initial },
    saves: 0,
    puts: [],
    loadResponses: [],
    sessions: { replies: [], created: [], messages: [], patches: [], deletes: [], interrupts: [] },
    session: { runtime: 'claude', reply: '', events: null },
  };
  apiFetch.mockImplementation(async (url, options = {}) => {
    const method = options.method || 'GET';
    if (url === '/api/agent/catalog') return jsonResponse(200, { agents: [] });
    if (url.startsWith('/api/workspace/ideas')) {
      if (method === 'GET') {
        const queued = server.loadResponses.shift();
        return queued || jsonResponse(200, server.doc);
      }
      const body = JSON.parse(options.body);
      server.puts.push(body);
      if (body.baseRevision !== server.doc.revision) {
        return jsonResponse(409, { error: 'Ideas changed on another device', code: 'ideas_conflict', current: server.doc, notice: null });
      }
      server.saves += 1;
      server.doc = { revision: `r${server.saves}`, thoughts: body.thoughts, tasks: body.tasks };
      return jsonResponse(200, server.doc);
    }
    if (url === '/api/structured/sessions' && method === 'POST') {
      server.sessions.created.push(JSON.parse(options.body));
      return jsonResponse(201, { id: 'tmp-1', runtime: server.session.runtime });
    }
    if (url.endsWith('/thread')) {
      server.sessions.patches.push(JSON.parse(options.body));
      return jsonResponse(200, {});
    }
    if (url.endsWith('/message')) {
      server.sessions.messages.push(JSON.parse(options.body).content);
      return jsonResponse(200, {});
    }
    if (url.endsWith('/interrupt')) {
      server.sessions.interrupts.push(url);
      return jsonResponse(200, {});
    }
    if (url === '/api/structured/sessions/tmp-1' && method === 'DELETE') {
      server.sessions.deletes.push(url);
      return jsonResponse(200, { status: 'deleted' });
    }
    if (url === '/api/structured/sessions/tmp-1') {
      return jsonResponse(200, {
        status: 'idle',
        events: server.session.events || [{ type: 'message_completed', content: server.session.reply }],
      });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  });
  return server;
}

function renderIdeas(props = {}) {
  return renderHook(() => useOrchestraIdeas({
    workspacePath: WORKSPACE,
    sessionId: 'lead-1',
    currentSession: { aiType: 'claude', model: 'opus' },
    enabled: true,
    ...props,
  }));
}

async function loaded(result) {
  await waitFor(() => expect(result.current.loading).toBe(false));
}

describe('useOrchestraIdeas', () => {
  beforeEach(() => {
    apiFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('saves with the revision it loaded', async () => {
    const server = createIdeasServer({ thoughts: [thought('t1', 'Existing')], tasks: [] });
    server.doc.revision = 'r0';
    const { result } = renderIdeas();
    await loaded(result);

    act(() => { result.current.addThought('New idea'); });
    await waitFor(() => expect(server.saves).toBe(1));

    expect(server.puts[0]).toEqual({
      baseRevision: 'r0',
      thoughts: [thought('t1', 'Existing'), expect.objectContaining({ text: 'New idea' })],
      tasks: [],
    });
  });

  it('imports thoughts and resolves true only once the server holds them', async () => {
    const server = createIdeasServer({ thoughts: [thought('t1', 'Existing')], tasks: [] });
    server.doc.revision = 'r0';
    const { result } = renderIdeas();
    await loaded(result);

    let saved;
    await act(async () => { saved = await result.current.importThoughts([thought('note-a', 'From notes')]); });
    expect([saved, server.doc.thoughts.map(item => item.id)]).toEqual([true, ['t1', 'note-a']]);
  });

  it('reports a failed import when the server rejects the save', async () => {
    const server = createIdeasServer();
    const { result } = renderIdeas();
    await loaded(result);
    const ideasRoute = apiFetch.getMockImplementation();
    apiFetch.mockImplementation(async (url, options = {}) => (url.startsWith('/api/workspace/ideas') && options.method === 'PUT'
      ? jsonResponse(500, { error: 'Disk full' })
      : ideasRoute(url, options)));

    let saved;
    await act(async () => { saved = await result.current.importThoughts([thought('note-a', 'From notes')]); });
    expect([saved, server.saves, result.current.error]).toEqual([false, 0, 'Disk full']);
  });

  it('merges a stale save with the other device and retries instead of overwriting it', async () => {
    const server = createIdeasServer();
    const { result } = renderIdeas();
    await loaded(result);
    // The phone saves while this device still holds the empty pad it loaded.
    server.saves += 1;
    server.doc = { revision: 'phone-1', thoughts: [thought('p1', 'From phone')], tasks: [] };

    act(() => { result.current.addThought('From desktop'); });
    await waitFor(() => expect(server.saves).toBe(2));

    const texts = docs => docs.thoughts.map(item => item.text);
    expect([
      server.puts.map(put => put.baseRevision),
      texts(server.doc),
      texts(result.current),
      result.current.error,
    ]).toEqual([
      [MISSING_IDEAS_REVISION, 'phone-1'],
      ['From phone', 'From desktop'],
      ['From phone', 'From desktop'],
      '',
    ]);
  });

  it('shows the unreadable-file notice and keeps working from a fresh pad', async () => {
    const server = createIdeasServer();
    const notice = 'Saved ideas for this project could not be read. The file was kept as x.corrupt-1 in the workspace-ideas data folder and the pad started fresh.';
    server.loadResponses.push(jsonResponse(500, { error: notice, code: 'ideas_unreadable', keptAs: 'x.corrupt-1' }));
    const { result } = renderIdeas();
    await loaded(result);

    act(() => { result.current.addThought('After recovery'); });
    await waitFor(() => expect(server.saves).toBe(1));

    expect([result.current.notice, result.current.error, server.doc.thoughts.map(item => item.text)])
      .toEqual([notice, '', ['After recovery']]);
    act(() => { result.current.dismissNotice(); });
    expect(result.current.notice).toBe('');
  });

  it('refuses a thought past the cap and says so instead of dropping old ones', async () => {
    const full = Array.from({ length: IDEAS_LIMITS.thoughts }, (_, index) => thought(`t${index}`, `Idea ${index}`));
    const server = createIdeasServer({ thoughts: full, tasks: [] });
    server.doc.revision = 'r0';
    const { result } = renderIdeas();
    await loaded(result);

    let added;
    act(() => { added = result.current.addThought('One too many'); });

    expect([added, result.current.thoughts.length, result.current.error, server.puts.length]).toEqual([
      false,
      IDEAS_LIMITS.thoughts,
      `This pad holds up to ${IDEAS_LIMITS.thoughts} thoughts. Delete some to add more.`,
      0,
    ]);
  });

  it.each([
    ['claude', 'claude', true],
    ['v4', 'v4', false],
  ])('breaks down %s thoughts in a hidden scratch session and deletes it after', async (provider, runtime, planned) => {
    const server = createIdeasServer({ thoughts: [thought('t1', 'Bigger diff font')], tasks: [] });
    server.doc.revision = 'r0';
    server.session.runtime = runtime;
    server.session.reply = '```orchestra\n{"type":"ideas","tasks":[{"title":"Raise diff font size","brief":"","size":"s","from":[1]}]}\n```';
    const { result } = renderIdeas({ currentSession: { aiType: provider, model: 'm1' } });
    await loaded(result);

    let ok;
    await act(async () => { ok = await result.current.breakDownThoughts(); });
    await waitFor(() => expect(server.sessions.deletes).toHaveLength(1));

    expect([
      ok,
      server.sessions.created[0].provider,
      server.sessions.patches,
      server.sessions.messages[0].startsWith(PLAN_MARKER),
      result.current.tasks.map(task => task.title),
      result.current.thoughts[0].used,
      server.sessions.interrupts,
    ]).toEqual([
      true,
      provider,
      [{ archived: true, companionOf: 'lead-1' }],
      planned,
      ['Raise diff font size'],
      true,
      [],
    ]);
  });

  it('uses the newest parseable reply, skipping later plan steps and chatter', async () => {
    const server = createIdeasServer({ thoughts: [thought('t1', 'Bigger diff font')], tasks: [] });
    server.doc.revision = 'r0';
    server.session.events = [
      { type: 'message_completed', role: 'assistant', content: '```orchestra\n{"type":"ideas","tasks":[{"title":"Raise diff font size","size":"s","from":[1]}]}\n```' },
      { type: 'message_completed', role: 'plan', content: '{"explanation":null,"steps":[{"step":"Done","status":"completed"}]}' },
      { type: 'message_completed', role: 'assistant', content: 'That is everything.' },
    ];
    const { result } = renderIdeas();
    await loaded(result);

    let ok;
    await act(async () => { ok = await result.current.breakDownThoughts(); });

    expect([ok, result.current.breakdownError, result.current.tasks.map(task => task.title)])
      .toEqual([true, '', ['Raise diff font size']]);
  });
});

describe('nextBreakdownPollDelay', () => {
  it('backs off from one second to a five second ceiling', () => {
    const delays = [];
    let delay = 0;
    for (let index = 0; index < 7; index += 1) {
      delay = nextBreakdownPollDelay(delay);
      delays.push(delay);
    }
    expect(delays).toEqual([1000, 1500, 2250, 3375, 5000, 5000, 5000]);
  });
});
