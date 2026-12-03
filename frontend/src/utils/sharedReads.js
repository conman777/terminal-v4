import { getEnvironmentCacheScope } from './remoteEnvironments';
import { CATALOG_UPDATED_EVENT } from './catalogEvents';

// A few reads are asked for by several parts of the app while it starts (the settings, the agent catalog).
// They share one request: callers that ask while it is in flight, or within a few seconds of a good answer,
// get that answer. A change to what the read returns, or an explicit refresh, forgets it.
const SETTINGS = '/api/settings';
const CATALOG = '/api/agent/catalog';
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

  const key = keyFor(url, options);
  const known = reads.get(key);
  if (known && (known.pending || (known.ok && Date.now() - known.settledAt < maxAge))) {
    return leaveWith(known.promise, options.signal).then(copyOf);
  }
  const { signal: _signal, ...shared } = options;
  const entry = { path: url, pending: true, ok: false, settledAt: 0, promise: null };
  entry.promise = send(url, shared).then(
    response => {
      Object.assign(entry, { pending: false, ok: response?.ok === true, settledAt: Date.now() });
      if (!entry.ok && reads.get(key) === entry) reads.delete(key);
      return response;
    },
    error => {
      if (reads.get(key) === entry) reads.delete(key);
      throw error;
    },
  );
  reads.set(key, entry);
  return leaveWith(entry.promise, options.signal).then(copyOf);
}
