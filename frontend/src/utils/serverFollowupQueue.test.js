import { beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueServerFollowup, migrateLocalFollowups, probeServerFollowupQueue } from './serverFollowupQueue';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('./api', () => ({ apiFetch }));
const SID = 'ss-00000000000000000000000000000001';
const empty = { revision: 3, mode: 'running', holdReason: null, items: [], order: [] };
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const receipt = (options, revision) => response({ operationId: options.body.operationId, queueRevision: revision, itemId: options.body.operation.itemId, itemRevision: 1 });

beforeEach(() => apiFetch.mockReset());

describe('probeServerFollowupQueue', () => {
  it('reports available with the validated snapshot', async () => {
    apiFetch.mockResolvedValueOnce(response(empty));
    expect(await probeServerFollowupQueue(SID)).toEqual({ status: 'available', snapshot: empty });
  });
  it.each([409, 404, 403])('reports unavailable with a reason for %s', async code => {
    apiFetch.mockResolvedValueOnce(response({ error: 'Follow-up queues are available only in V4 conversations' }, code));
    expect(await probeServerFollowupQueue(SID)).toEqual({ status: 'unavailable', reason: 'Follow-up queues are available only in V4 conversations' });
  });
  it('reports unknown, never unavailable, when the host cannot be reached or answers 5xx', async () => {
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    expect((await probeServerFollowupQueue(SID)).status).toBe('unknown');
    apiFetch.mockResolvedValueOnce(response({}, 503));
    expect((await probeServerFollowupQueue(SID)).status).toBe('unknown');
  });
  it('reports unknown for an invalid snapshot so nothing is sent through it', async () => {
    apiFetch.mockResolvedValueOnce(response({ revision: 'x' }));
    expect((await probeServerFollowupQueue(SID)).status).toBe('unknown');
  });
});

describe('enqueueServerFollowup', () => {
  it('posts one enqueue against the current revision', async () => {
    apiFetch.mockResolvedValueOnce(response(empty));
    apiFetch.mockImplementationOnce(async (_url, options) => receipt(options, 4));
    const result = await enqueueServerFollowup(SID, 'later');
    const body = apiFetch.mock.calls[1][1].body;
    expect(body).toMatchObject({ expectedQueueRevision: 3, operation: { kind: 'enqueue', text: 'later', runWhenIdle: true } });
    expect(result).toEqual({ mode: 'running', queueRevision: 4 });
  });
  describe('with resumeEmpty', () => {
    const posted = () => apiFetch.mock.calls.filter(([, options]) => options?.method === 'POST').map(([, options]) => [options.body.operation.kind, options.body.expectedQueueRevision]);
    const id = '00000000-0000-4000-8000-00000000000a';
    const waiting = { itemId: id, revision: 1, text: 'earlier', inputRequestId: id, state: 'pending' };

    it('restarts a paused queue that had nothing waiting', async () => {
      apiFetch.mockResolvedValueOnce(response({ ...empty, mode: 'held', holdReason: 'manual' }));
      apiFetch.mockImplementationOnce(async (_url, options) => receipt(options, 4));
      apiFetch.mockResolvedValueOnce(response({ queueRevision: 5 }));
      const result = await enqueueServerFollowup(SID, 'later', { resumeEmpty: true });
      expect([result.mode, posted()]).toEqual(['running', [['enqueue', 3], ['resume', 4]]]);
    });
    it('leaves the queue paused when messages were already waiting', async () => {
      apiFetch.mockResolvedValueOnce(response({ ...empty, mode: 'held', holdReason: 'manual', items: [waiting], order: [id] }));
      apiFetch.mockImplementationOnce(async (_url, options) => receipt(options, 4));
      const result = await enqueueServerFollowup(SID, 'later', { resumeEmpty: true });
      expect([result.mode, posted()]).toEqual(['held', [['enqueue', 3]]]);
    });
    it('reports the queue as paused when it could not be restarted', async () => {
      apiFetch.mockResolvedValueOnce(response({ ...empty, mode: 'held', holdReason: 'manual' }));
      apiFetch.mockImplementationOnce(async (_url, options) => receipt(options, 4));
      apiFetch.mockResolvedValueOnce(response({ error: 'stale' }, 409));
      expect((await enqueueServerFollowup(SID, 'later', { resumeEmpty: true })).mode).toBe('held');
    });
  });
  it('retries a revision conflict once with a new operation identity', async () => {
    apiFetch.mockResolvedValueOnce(response(empty));
    apiFetch.mockResolvedValueOnce(response({ error: 'stale' }, 409));
    apiFetch.mockResolvedValueOnce(response({ ...empty, revision: 5 }));
    apiFetch.mockImplementationOnce(async (_url, options) => receipt(options, 6));
    await enqueueServerFollowup(SID, 'later');
    const [first, second] = [apiFetch.mock.calls[1][1].body, apiFetch.mock.calls[3][1].body];
    expect([second.expectedQueueRevision, second.operationId === first.operationId]).toEqual([5, false]);
  });
  it('throws a rejection without retrying twice and keeps the failure visible', async () => {
    apiFetch.mockImplementation(async (_url, options) => options?.method === 'POST' ? response({ error: 'stale' }, 409) : response(empty));
    await expect(enqueueServerFollowup(SID, 'later')).rejects.toThrow(/stale|changed/i);
    expect(apiFetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(2);
  });
  it('confirms an uncertain send through the operation receipt before reporting failure', async () => {
    apiFetch.mockResolvedValueOnce(response(empty));
    let operationId;
    apiFetch.mockImplementationOnce(async (_url, options) => { operationId = options.body.operationId; throw new Error('socket closed'); });
    apiFetch.mockImplementationOnce(async url => {
      expect(url).toBe(`/api/structured/sessions/${SID}/queue/operations/${operationId}`);
      return response({ operationId, queueRevision: 4, itemId: apiFetch.mock.calls[1][1].body.operation.itemId, itemRevision: 1 });
    });
    expect(await enqueueServerFollowup(SID, 'later')).toEqual({ mode: 'running', queueRevision: 4 });
  });
  it('reports an unconfirmed send as possibly queued when no receipt exists', async () => {
    apiFetch.mockResolvedValueOnce(response(empty));
    apiFetch.mockRejectedValueOnce(new Error('socket closed'));
    apiFetch.mockResolvedValueOnce(response({}, 404));
    await expect(enqueueServerFollowup(SID, 'later')).rejects.toMatchObject({ uncertain: true });
  });
});

describe('migrateLocalFollowups', () => {
  const local = (id, status, text = `message ${id.slice(-1)}`) => ({ id, status, text });
  const A = '00000000-0000-4000-8000-00000000000a', B = '00000000-0000-4000-8000-00000000000b', C = '00000000-0000-4000-8000-00000000000c';
  function host() {
    let queue = { ...empty, items: [], order: [] };
    apiFetch.mockImplementation(async (url, options = {}) => {
      if (typeof url !== 'string') return undefined; // the suite's beforeEach teardown calls the mock bare
      if (url.includes('/operations/')) return response({}, 404);
      if (options.method !== 'POST') return response(queue);
      const { itemId, text } = options.body.operation;
      queue = { ...queue, revision: queue.revision + 1, items: [...queue.items, { itemId, revision: 1, text, inputRequestId: itemId, state: 'pending' }], order: [...queue.order, itemId] };
      return response({ operationId: options.body.operationId, queueRevision: queue.revision, itemId, itemRevision: 1 });
    });
    return () => queue;
  }
  it('moves only unsent items, in order, keeping their ids', async () => {
    const queue = host();
    const moved = await migrateLocalFollowups(SID, [local(A, 'queued'), local(B, 'held'), local(C, 'recovered')]);
    expect({ moved, order: queue().order, texts: queue().items.map(item => item.text) })
      .toEqual({ moved: [A, C], order: [A, C], texts: ['message a', 'message c'] });
  });
  it('never enqueues an item twice when an earlier attempt already reached the host', async () => {
    const queue = host();
    await migrateLocalFollowups(SID, [local(A, 'queued')]);
    const moved = await migrateLocalFollowups(SID, [local(A, 'queued')]);
    expect({ moved, order: queue().order }).toEqual({ moved: [A], order: [A] });
  });
  it('stops at the first unconfirmed item and reports only what moved', async () => {
    host();
    const base = apiFetch.getMockImplementation();
    apiFetch.mockImplementation(async (url, options = {}) => {
      if (options.method === 'POST' && options.body.operation.itemId === B) throw new Error('socket closed');
      return base(url, options);
    });
    expect(await migrateLocalFollowups(SID, [local(A, 'queued'), local(B, 'waiting'), local(C, 'queued')])).toEqual([A]);
  });
});
