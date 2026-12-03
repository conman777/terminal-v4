import { getEnvironmentCacheScope } from './remoteEnvironments';
import { CATALOG_UPDATED_EVENT } from './catalogEvents';

// A few reads are asked for by several parts of the app while it starts (the settings, the agent catalog).
// They share one request: callers that ask while it is in flight, or within a few seconds of a good answer,
// get that answer. A change to what the read returns, or an explicit refresh, forgets it.
const SETTINGS = '/api/settings';
const CATALOG = '/api/agent/catalog';
const APPROVALS = '/api/workspace-browser/approvals';
const MAX_AGE_MS = { [SETTINGS]: 5000, [CATALOG]: 10000 };
const reads = new Map();

const keyFor = (url, options) => JSON.stringify([getEnvironmentCacheScope(), options.home === true, url]);

function forget(path) {
  for (const [key, entry] of reads) if (entry.path === path) reads.delete(key);
}

// What a request to `url` can change in the shared reads.
function forgetAfterChange(url) {
  const path = String(url).split('?')[0];
  if (path === SETTINGS) { forget(SETTINGS); forget(CATALOG); }
  if (path === CATALOG || path.startsWith('/api/agent/')) forget(CATALOG);
  if (path.startsWith(APPROVALS)) forget(APPROVALS);
}

export function resetSharedReads() {
  reads.clear();
}

if (typeof window !== 'undefined') window.addEventListener(CATALOG_UPDATED_EVENT, () => forget(CATALOG));

// Each caller may leave on its own signal without cancelling the request the others share.
export function leaveWith(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

const copyOf = response => (typeof response?.clone === 'function' ? response.clone() : response);

// The request itself belongs to nobody: it is cancelled only when every caller waiting on it has left.
function shareRead(key, path, maxAge, load, signal) {
  const known = reads.get(key);
  const entry = known && (known.pending || (known.ok && Date.now() - known.settledAt < maxAge)) ? known : null;
  if (entry) return join(key, entry, signal);
  const created = { path, pending: true, ok: false, settledAt: 0, waiters: 0, controller: new AbortController(), promise: null };
  created.promise = load(created.controller.signal).then(
    response => {
      Object.assign(created, { pending: false, ok: response?.ok === true, settledAt: Date.now() });
      if (!created.ok && reads.get(key) === created) reads.delete(key);
      return response;
    },
    error => {
      if (reads.get(key) === created) reads.delete(key);
      throw error;
    },
  );
  reads.set(key, created);
  return join(key, created, signal);
}

function join(key, entry, signal) {
  entry.waiters += 1;
  const leave = () => {
    entry.waiters -= 1;
    if (entry.waiters > 0 || !entry.pending) return;
    if (reads.get(key) === entry) reads.delete(key);
    entry.controller.abort();
  };
  signal?.addEventListener('abort', leave, { once: true });
  const result = leaveWith(entry.promise, signal).then(copyOf);
  const settled = () => signal?.removeEventListener('abort', leave);
  result.then(settled, settled);
  return result;
}

// `send(url, options)` is the real request.
export function sharedApiFetch(url, options, send) {
  const method = String(options.method || 'GET').toUpperCase();
  if (typeof url !== 'string') return send(url, options);
  if (method !== 'GET' || (url.split('?')[0] === CATALOG && url !== CATALOG)) {
    // A change, or a refresh asked for by name: the answer is new, so what was shared is old.
    forgetAfterChange(url);
    const sent = send(url, options);
    sent.then(() => forgetAfterChange(url), () => forgetAfterChange(url));
    return sent;
  }
  const maxAge = MAX_AGE_MS[url];
  if (!maxAge || options.cache === 'no-store' || options.cache === 'reload' || options.body) return send(url, options);

  const { signal: _signal, ...shared } = options;
  return shareRead(keyFor(url, options), url, maxAge, signal => send(url, { ...shared, signal }), options.signal);
}

// Whoever asks within `maxAgeMs` of the last good answer, or while it is in flight, gets that answer.
export function sharedRead(name, maxAgeMs, load, signal) {
  return shareRead(JSON.stringify([getEnvironmentCacheScope(), name]), name, maxAgeMs, load, signal);
}
