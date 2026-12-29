import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildComposerPayload, COMPOSER_NOTICES, useStructuredComposerSubmit } from './useStructuredComposerSubmit';

const enqueueServerFollowup = vi.hoisted(() => vi.fn());
const migrateLocalFollowups = vi.hoisted(() => vi.fn());
vi.mock('../utils/serverFollowupQueue', () => ({ enqueueServerFollowup, migrateLocalFollowups, MIGRATABLE_FOLLOWUPS: new Set(['queued', 'waiting', 'recovered']) }));

function makeQueue(initial = []) {
  let items = initial;
  return {
    get items() { return items; },
    update: vi.fn(fn => { items = fn(items); return true; }),
    holdLocal: vi.fn(),
  };
}

function build(overrides = {}) {
  const requestRef = { current: null };
  const nativeQueue = makeQueue();
  const calls = { notify: [], clear: [], setItems: [], submitting: [], step: 0 };
  const options = {
    sessionId: 'ss-1', session: { model: 'm' }, planMode: false, userImages: null, sendImageDraft: vi.fn(), handleChatSend: vi.fn(() => ({ queued: false })),
    isStructuredSession: true, isV4Session: false, isClaudeChat: false, isCodexSession: true, sessionInputAllowed: true,
    structured: { isStreaming: false, isSending: false, isInterrupting: false, sendMessage: vi.fn().mockResolvedValue({ accepted: true }), connectionState: 'online', historyOnly: false, requiresCleanup: false },
    orchestra: { active: false, step: null, team: null }, clearOrchestraStep: () => { calls.step += 1; },
    serverQueue: { status: 'unavailable', snapshot: null, refresh: vi.fn() }, nativeQueue, queuedMessages: nativeQueue.items, queueError: null,
    attachments: { items: [], setItems: fn => calls.setItems.push(fn), draftError: null, validate: () => true, dispatch: vi.fn(async (_items, isCurrent, run) => { if (!isCurrent()) return { started: false }; return { started: true, completion: run() }; }) },
    draft: { error: null, revision: 3, clear: (...args) => calls.clear.push(args) },
    requestRef, setSubmitting: value => calls.submitting.push(value),
    isSessionCurrent: () => true, notify: (message, meta) => calls.notify.push([message, meta.persistent]),
    ...overrides,
  };
  return { options, calls, nativeQueue, requestRef };
}
const submit = async (hook, text) => { await act(async () => { await hook.result.current.handleComposerSubmit(text); }); };

beforeEach(() => { enqueueServerFollowup.mockReset(); migrateLocalFollowups.mockReset(); migrateLocalFollowups.mockResolvedValue([]); });

describe('buildComposerPayload', () => {
  const base = { text: '  hello  ', attachmentPaths: [], isV4Session: false, hasUserImages: false, isStructuredSession: true, planMode: false, isClaudeOrCodex: true, orchestra: null };
  it.each([
    ['trims a structured message', base, 'hello'],
    ['prefixes the plan marker only when there is content', { ...base, planMode: true }, '[Plan] hello'],
    ['skips the plan marker for an empty submission', { ...base, planMode: true, text: '   ' }, ''],
    ['keeps the plan marker for an attachments-only submission', { ...base, planMode: true, text: '', attachmentPaths: ['/a.png'] }, '[Plan] Attached files:\n- /a.png'],
    ['joins attachment paths and text for a plain terminal', { ...base, isStructuredSession: false, attachmentPaths: ['/a', '/b'] }, '/a /b hello'],
  ])('%s', (_name, input, expected) => {
    expect(buildComposerPayload(input).payload).toBe(expected);
  });

  it('adds Orchestra instructions to a non-empty payload only when Orchestra is active', () => {
    const off = buildComposerPayload({ ...base, orchestra: { active: false } }).payload;
    const on = buildComposerPayload({ ...base, orchestra: { active: true, step: { label: 'Plan' } } }).payload;
    expect([off, on !== off, on.includes('hello'), buildComposerPayload({ ...base, text: '', orchestra: { active: true } }).payload]).toEqual(['hello', true, true, '']);
  });
});

describe('useStructuredComposerSubmit', () => {
  it('sends directly, clears the draft and attachments, and releases the request', async () => {
    const { options, calls, requestRef } = build();
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await submit(hook, 'hello');
    expect({ sent: options.structured.sendMessage.mock.calls, clear: calls.clear, attachments: calls.setItems.length, submitting: calls.submitting, notify: calls.notify, request: requestRef.current })
      .toEqual({ sent: [['hello']], clear: [[3, 'hello']], attachments: 1, submitting: [true, false], notify: [['', false]], request: null });
  });

  it('keeps the draft and reports a persistent notice when the agent does not accept the message', async () => {
    const { options, calls } = build();
    options.structured.sendMessage.mockResolvedValue({ accepted: false });
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await submit(hook, 'hello');
    expect({ clear: calls.clear, notify: calls.notify }).toEqual({ clear: [], notify: [[COMPOSER_NOTICES.notAccepted, true]] });
  });

  it('queues on the server while the agent is streaming and reports a held queue', async () => {
    enqueueServerFollowup.mockResolvedValue({ mode: 'held' });
    const { options, calls } = build();
    options.structured.isStreaming = true;
    options.serverQueue = { status: 'available', snapshot: { order: [] }, refresh: vi.fn() };
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await submit(hook, 'later');
    expect({ enqueued: enqueueServerFollowup.mock.calls, sent: options.structured.sendMessage.mock.calls.length, refreshed: options.serverQueue.refresh.mock.calls.length, clear: calls.clear, notify: calls.notify })
      .toEqual({ enqueued: [['ss-1', 'later']], sent: 0, refreshed: 1, clear: [[3, 'later']], notify: [[COMPOSER_NOTICES.serverQueuedHeld, false]] });
  });

  describe('with V4\'s own agent', () => {
    const v4 = (streaming, snapshot, items = []) => {
      const built = build({ isV4Session: true, isCodexSession: false, userImages: { items }, sendImageDraft: vi.fn().mockResolvedValue({ accepted: true }) });
      built.options.structured.isStreaming = streaming;
      built.options.serverQueue = { status: 'available', snapshot, refresh: vi.fn() };
      return built;
    };
    const run = async ({ options }) => {
      const hook = renderHook(() => useStructuredComposerSubmit(options));
      await submit(hook, 'later');
      return { queued: enqueueServerFollowup.mock.calls, direct: options.sendImageDraft.mock.calls.length };
    };
    beforeEach(() => enqueueServerFollowup.mockResolvedValue({ mode: 'running' }));

    it('queues text while the agent answers, and restarts an empty paused queue', async () => {
      const built = v4(true, { mode: 'held', order: [] });
      expect(await run(built)).toEqual({ queued: [['ss-1', 'later', { resumeEmpty: true }]], direct: 0 });
      expect(built.calls.clear).toEqual([[3, 'later']]);
    });
    it('queues behind messages that already have the next turn', async () => {
      expect(await run(v4(false, { mode: 'running', order: ['a'] }))).toEqual({ queued: [['ss-1', 'later', { resumeEmpty: true }]], direct: 0 });
    });
    it('sends directly beside a paused queue once the agent is free', async () => {
      expect(await run(v4(false, { mode: 'held', order: ['a'] }))).toEqual({ queued: [], direct: 1 });
    });
    it('never queues a message with pictures, which the queue cannot carry', async () => {
      expect((await run(v4(true, { mode: 'running', order: [] }, [{ localId: 'p' }]))).queued).toEqual([]);
    });
  });

  it('saves to the native queue without sending, and clears the notice only on platforms that ask for it', async () => {
    const results = [];
    for (const clearNoticeOnLocalQueue of [false, true]) {
      const { options, calls, nativeQueue } = build({ clearNoticeOnLocalQueue });
      options.structured.isStreaming = true;
      const hook = renderHook(() => useStructuredComposerSubmit(options));
      await submit(hook, 'later');
      results.push({ queued: nativeQueue.items.map(item => item.text), sent: options.structured.sendMessage.mock.calls.length, notify: calls.notify });
    }
    expect(results).toEqual([
      { queued: ['later'], sent: 0, notify: [] },
      { queued: ['later'], sent: 0, notify: [['', false]] },
    ]);
  });

  it('asks the user to wait while the server queue state is unknown during a response', async () => {
    const { options, calls } = build();
    options.structured.isStreaming = true;
    options.serverQueue = { status: 'unknown', snapshot: null, refresh: vi.fn() };
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await submit(hook, 'hello');
    expect({ notify: calls.notify, submitting: calls.submitting }).toEqual({ notify: [[COMPOSER_NOTICES.checkingQueue, true]], submitting: [] });
  });

  it('does not send and keeps the draft when the injected liveness check fails', async () => {
    const { options, calls, requestRef } = build({ isSessionCurrent: () => false });
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await submit(hook, 'hello');
    expect({ sent: options.structured.sendMessage.mock.calls.length, clear: calls.clear, notify: calls.notify, request: requestRef.current })
      .toEqual({ sent: 0, clear: [], notify: [[COMPOSER_NOTICES.selectionChanged, true]], request: null });
  });

  it('ignores a second submit while one is in flight, and blank text', async () => {
    const { options, calls } = build();
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await submit(hook, '   ');
    options.requestRef.current = {};
    await submit(hook, 'hello');
    expect({ sent: options.structured.sendMessage.mock.calls.length, submitting: calls.submitting }).toEqual({ sent: 0, submitting: [] });
  });

  it('reports the failure message and keeps the draft when sending throws', async () => {
    const { options, calls } = build();
    options.structured.sendMessage.mockRejectedValue(new Error('network down'));
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await submit(hook, 'hello');
    expect({ clear: calls.clear, notify: calls.notify }).toEqual({ clear: [], notify: [['network down', true]] });
  });

  it('clears the Orchestra step after a direct send when Orchestra is active', async () => {
    const { options, calls } = build();
    options.orchestra = { active: true, step: { key: 's', label: 'Step' }, team: null };
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await submit(hook, 'hello');
    expect(calls.step).toBe(1);
  });

  it('drains the head of the native queue once the agent is idle and removes it when accepted', async () => {
    const queue = makeQueue([{ id: 'q1', text: 'first', status: 'queued' }]);
    const { options } = build({ nativeQueue: queue, queuedMessages: queue.items });
    renderHook(() => useStructuredComposerSubmit(options));
    await act(async () => {});
    expect({ sent: options.structured.sendMessage.mock.calls, remaining: queue.items }).toEqual({ sent: [['first']], remaining: [] });
  });

  it('holds a drained message for review when the agent does not accept it', async () => {
    const queue = makeQueue([{ id: 'q1', text: 'first', status: 'queued' }]);
    const { options } = build({ nativeQueue: queue, queuedMessages: queue.items });
    options.structured.sendMessage.mockResolvedValue({ accepted: false });
    renderHook(() => useStructuredComposerSubmit(options));
    await act(async () => {});
    expect(queue.items).toEqual([{ id: 'q1', text: 'first', status: 'held' }]);
  });

  it('does not drain while streaming, offline, or when the server owns the queue', async () => {
    const outcomes = [];
    for (const patch of [{ structured: { isStreaming: true } }, { structured: { connectionState: 'offline' } }, { serverQueue: { status: 'available', snapshot: null, refresh: vi.fn() } }]) {
      const queue = makeQueue([{ id: 'q1', text: 'first', status: 'queued' }]);
      const { options } = build({ nativeQueue: queue, queuedMessages: queue.items });
      if (patch.structured) Object.assign(options.structured, patch.structured);
      if (patch.serverQueue) options.serverQueue = patch.serverQueue;
      renderHook(() => useStructuredComposerSubmit(options));
      await act(async () => {});
      outcomes.push([options.structured.sendMessage.mock.calls.length, queue.items.map(item => item.status)]);
    }
    expect(outcomes).toEqual([[0, ['queued']], [0, ['queued']], [0, ['queued']]]);
  });

  it('moves unsent tab-queue items into the server queue once and keeps uncertain ones for review', async () => {
    const items = [{ id: 'a', text: 'later', status: 'recovered' }, { id: 'b', text: 'maybe sent', status: 'held' }];
    migrateLocalFollowups.mockResolvedValue(['a']);
    const queue = makeQueue(items);
    const { options } = build({ nativeQueue: queue, queuedMessages: queue.items, serverQueue: { status: 'available', snapshot: { order: [] }, refresh: vi.fn() } });
    const hook = renderHook(() => useStructuredComposerSubmit(options));
    await act(async () => {});
    hook.rerender();
    await act(async () => {});
    expect({ calls: migrateLocalFollowups.mock.calls, left: queue.items, refreshed: options.serverQueue.refresh.mock.calls.length, sent: options.structured.sendMessage.mock.calls.length })
      .toEqual({ calls: [['ss-1', [items[0]]]], left: [items[1]], refreshed: 1, sent: 0 });
  });

  it('does not move tab-queue items while the server queue is unknown or absent', async () => {
    for (const status of ['unknown', 'unavailable']) {
      const queue = makeQueue([{ id: 'a', text: 'later', status: 'queued' }]);
      const { options } = build({ nativeQueue: queue, queuedMessages: queue.items, serverQueue: { status, snapshot: null, refresh: vi.fn() } });
      options.structured.isStreaming = true;
      renderHook(() => useStructuredComposerSubmit(options));
      await act(async () => {});
    }
    expect(migrateLocalFollowups).not.toHaveBeenCalled();
  });
});
