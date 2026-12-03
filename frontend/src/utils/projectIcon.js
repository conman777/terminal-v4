import { useEffect, useState } from 'react';
import { apiFetch } from './api';
import { getEnvironmentCacheScope } from './remoteEnvironments';

const KINDS = new Set(['terminal', 'web', 'game', 'library', 'generic']);
const MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);
const MAX_ENCODED_LENGTH = 200 * 1024;
const requests = new Map();

export function parseProjectAppearance(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const kind = KINDS.has(body.kind) ? body.kind : 'generic';
  const icon = body.icon;
  const valid = icon && MIME_TYPES.has(icon.mime) && typeof icon.data === 'string'
    && icon.data.length <= MAX_ENCODED_LENGTH && /^[A-Za-z0-9+/]+={0,2}$/.test(icon.data);
  return { kind, iconUrl: valid ? `data:${icon.mime};base64,${icon.data}` : '' };
}

// Folders V4 keeps in its own data directory (task and Orchestra checkouts) are outside the folders the server
// may read an icon from, so asking is always refused.
const MANAGED_CHECKOUT = /[\\/]workspace-git[\\/](?:[^\\/]+[\\/])*checkouts[\\/]/;

// A folder the server answered 403 or 404 for stays unasked for the rest of the browser session, not just the page load.
const MISSES_KEY = 'terminal-v4:project-appearance-misses';
const MISS_LIMIT = 300;
const readMisses = () => {
  try {
    const stored = JSON.parse(sessionStorage.getItem(MISSES_KEY) || '[]');
    return new Set(Array.isArray(stored) ? stored : []);
  } catch { return new Set(); }
};
const rememberMiss = key => {
  try {
    const misses = [...readMisses(), key].slice(-MISS_LIMIT);
    sessionStorage.setItem(MISSES_KEY, JSON.stringify(misses));
  } catch { /* the miss is remembered for this page load only */ }
};

// One request per project and environment; a failure is remembered so a missing endpoint is not retried.
export function loadProjectAppearance(path) {
  if (!path || !/^([/~]|[a-z]:[\\/])/i.test(path) || MANAGED_CHECKOUT.test(path)) return Promise.resolve(null);
  const key = `${JSON.stringify(getEnvironmentCacheScope())}\n${path}`;
  if (!requests.has(key) && readMisses().has(key)) requests.set(key, Promise.resolve(null));
  if (!requests.has(key)) {
    requests.set(key, (async () => {
      try {
        const response = await apiFetch(`/api/workspace/project-appearance?path=${encodeURIComponent(path)}`);
        if (response?.status === 403 || response?.status === 404) rememberMiss(key);
        return response?.ok ? parseProjectAppearance(await response.json()) : null;
      } catch { return null; }
    })());
  }
  return requests.get(key);
}

export function resetProjectAppearanceCache() { requests.clear(); }

export function useProjectAppearanceInfo(path) {
  const [info, setInfo] = useState(null);
  useEffect(() => {
    let current = true;
    setInfo(null);
    loadProjectAppearance(path).then(value => { if (current) setInfo(value); });
    return () => { current = false; };
  }, [path]);
  return info;
}
