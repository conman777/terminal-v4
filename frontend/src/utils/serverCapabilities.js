import { useSyncExternalStore } from 'react';
import { getActiveEnvironment, subscribeEnvironment } from './remoteEnvironments';

// The oldest server this screen works with at all. API_LEVEL in rust/crates/core/src/lib.rs is the
// server's own level and may be higher: a newer capability is offered only on servers that report it
// (see serverSupports), so raise this only when the screen cannot work without a capability.
export const REQUIRED_API_LEVEL = 2;
// The first level whose server reads up to 8 builders in an Orchestra team (it read 4 before).
export const EIGHT_BUILDERS_API_LEVEL = 2;
// The first level whose server runs a team plan look only when the start message asks for it.
export const LOOK_ONLY_API_LEVEL = 3;
export const ORCHESTRA_REVISIONS_API_LEVEL = 4;

const CHECK_GAP_MS = 5 * 60 * 1000;
const DISMISSED_KEY = 'terminal-v4-server-banner-dismissed';
const UNKNOWN = Object.freeze({ known: false, environmentId: '', apiLevel: 0, gitSha: '', builtAt: '' });

let info = UNKNOWN;
let lastCheckAt = 0;
let inFlight = null;
let dismissedInMemory = false;
const listeners = new Set();

const environmentId = () => getActiveEnvironment()?.id || '';

function publish(next) {
  info = next;
  listeners.forEach(listener => listener());
}

// A server that predates the handshake answers { status } only, which counts as level 0.
export function parseServerInfo(body) {
  const level = Number(body?.apiLevel);
  return {
    ...(body?.macPathAliases === true ? { macPathAliases: true } : {}),
    apiLevel: Number.isInteger(level) && level > 0 ? level : 0,
    gitSha: typeof body?.gitSha === 'string' ? body.gitSha : '',
    builtAt: typeof body?.builtAt === 'string' ? body.builtAt : '',
  };
}

export function getServerInfo() {
  return info.environmentId === environmentId() ? info : UNKNOWN;
}

export function subscribeServerInfo(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Whether the server this screen talks to is known to offer a capability. Until the first answer
// arrives it is not known, so callers fall back to what every server can do.
export function serverSupports(level, snapshot = getServerInfo()) {
  return snapshot.known && snapshot.apiLevel >= level;
}

export function isServerOlderThanScreen(snapshot = getServerInfo()) {
  return snapshot.known && snapshot.apiLevel < REQUIRED_API_LEVEL;
}

export function useServerInfo() {
  return useSyncExternalStore(subscribeServerInfo, getServerInfo, getServerInfo);
}

export function useServerSupports(level) {
  return serverSupports(level, useServerInfo());
}

export function isBannerDismissed(storage = globalThis.sessionStorage) {
  try { return storage?.getItem(DISMISSED_KEY) === '1' || dismissedInMemory; } catch { return dismissedInMemory; }
}

export function dismissBanner(storage = globalThis.sessionStorage) {
  dismissedInMemory = true;
  try { storage?.setItem(DISMISSED_KEY, '1'); } catch { /* The dismissal still holds for this page load. */ }
}

async function defaultFetcher() {
  const { apiFetch } = await import('./api');
  return apiFetch('/api/health', { cache: 'no-store' });
}

// Asks the server for its level, at most once per five minutes unless forced.
export function checkServerInfo({ fetcher = defaultFetcher, now = Date.now, force = false } = {}) {
  const at = now();
  if (inFlight) return inFlight;
  if (!force && lastCheckAt && at - lastCheckAt < CHECK_GAP_MS) return Promise.resolve(getServerInfo());
  lastCheckAt = at;
  const asked = environmentId();
  inFlight = (async () => {
    try {
      const response = await fetcher();
      if (!response?.ok) return getServerInfo();
      const body = await response.json();
      if (asked === environmentId()) publish({ known: true, environmentId: asked, ...parseServerInfo(body) });
    } catch {
      // A failed check leaves what is known as it was; the next focus tries again.
    } finally {
      inFlight = null;
    }
    return getServerInfo();
  })();
  return inFlight;
}

// Checks on load and whenever the window comes back, never more often than the gap allows.
export function installServerLevelChecks({ windowRef = window, documentRef = document, fetcher, now } = {}) {
  const run = (force = false) => {
    if (documentRef.visibilityState === 'hidden') return;
    checkServerInfo({ fetcher, now, force });
  };
  const onFocus = () => run();
  const onEnvironment = () => run(true);
  run();
  windowRef.addEventListener('focus', onFocus);
  documentRef.addEventListener('visibilitychange', onFocus);
  const unsubscribe = subscribeEnvironment(onEnvironment);
  return () => {
    windowRef.removeEventListener('focus', onFocus);
    documentRef.removeEventListener('visibilitychange', onFocus);
    unsubscribe();
  };
}

export function resetServerCapabilitiesForTests() {
  info = UNKNOWN;
  lastCheckAt = 0;
  inFlight = null;
  dismissedInMemory = false;
  listeners.clear();
}
