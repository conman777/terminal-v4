const THREAD_PARAM = 'thread';

const currentWindow = () => (typeof window === 'undefined' ? undefined : window);

// The stable link of a thread: this page's address with ?thread=<structured session id>.
export function threadLink(sessionId, location = currentWindow()?.location) {
  const url = new URL(location.href);
  url.searchParams.set(THREAD_PARAM, sessionId);
  return url.href;
}

// The thread a ?thread= link asks for. The parameter is left in the address bar.
export function readLaunchThread(win = currentWindow()) {
  if (!win?.location) return null;
  return new URL(win.location.href).searchParams.get(THREAD_PARAM) || null;
}

// Points the address bar at the active thread (or drops the parameter when there is none) without a new history entry.
export function syncThreadLocation(sessionId, win = currentWindow()) {
  if (!win?.location || !win.history?.replaceState) return;
  const url = new URL(win.location.href);
  if (sessionId) url.searchParams.set(THREAD_PARAM, sessionId);
  else if (url.searchParams.has(THREAD_PARAM)) url.searchParams.delete(THREAD_PARAM);
  else return;
  const next = url.pathname + url.search + url.hash;
  if (next === win.location.pathname + win.location.search + win.location.hash) return;
  win.history.replaceState(win.history.state, '', next);
}
