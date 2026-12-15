// Keeps the last few errors and failed requests in memory so a problem report can include them.
// Nothing here polls or sends anything; it only listens and records.
const LIMIT = 50;
const errors = [];
const requests = [];
let installed = false;

function push(list, entry) {
  list.push(entry);
  if (list.length > LIMIT) list.splice(0, list.length - LIMIT);
}

function clip(value, max = 500) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// Query strings and fragments can carry tokens, so only the path is kept.
export function safePath(url) {
  try {
    return new URL(url, window.location.origin).pathname;
  } catch {
    return clip(String(url).split(/[?#]/)[0], 200);
  }
}

export function recordError(error, source = 'error') {
  const message = error instanceof Error ? error.message : (typeof error === 'string' ? error : error?.message);
  push(errors, {
    at: new Date().toISOString(),
    source,
    message: clip(message || 'Unknown error'),
    stack: error instanceof Error && error.stack ? clip(error.stack, 1500) : undefined,
  });
}

// Probes where "not found" is an expected answer (the feature is off), not a failure.
const EXPECTED_NOT_FOUND = [/\/input-capabilities$/];

export function recordFailedRequest(method, url, status) {
  const path = safePath(url);
  if (status === 404 && EXPECTED_NOT_FOUND.some(pattern => pattern.test(path))) return;
  push(requests, {
    at: new Date().toISOString(),
    method: String(method || 'GET').toUpperCase(),
    path,
    status: status ?? 'network error',
  });
}

export function installProblemCapture(target = window) {
  if (installed || !target?.addEventListener) return;
  installed = true;
  target.addEventListener('error', (event) => recordError(event.error || event.message, 'error'));
  target.addEventListener('unhandledrejection', (event) => recordError(event.reason, 'unhandled promise'));
}

export function recentProblemSignals(sinceMs = 10 * 60 * 1000, now = Date.now()) {
  const recent = (entry) => now - Date.parse(entry.at) <= sinceMs;
  return { errors: errors.filter(recent), requests: requests.filter(recent) };
}

export function clearProblemSignals() {
  errors.length = 0;
  requests.length = 0;
}
