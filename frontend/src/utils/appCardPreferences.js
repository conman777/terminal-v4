import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { apiFetch } from './api';
import { APP_GLYPH_KEYS } from './appCards';
import { normalizeProjectPath } from './projectPaths';
import { getActiveEnvironment, getEnvironmentCacheScope, getEnvironmentStorage } from './remoteEnvironments';

const COLLAPSED_KEY = 'appCardsCollapsed';
const APPEARANCE_KEY = 'projectAppearance';
const MAX_ENTRIES = 200;

let cache = null;
const listeners = new Set();

function readJson(key, fallback) {
  try { return JSON.parse(getEnvironmentStorage().getItem(key)) ?? fallback; } catch { return fallback; }
}

function writeJson(key, value) {
  try { getEnvironmentStorage().setItem(key, JSON.stringify(value)); } catch { /* kept in memory for this tab */ }
}

export function sanitizeAppearance(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const clean = {};
  for (const [path, entry] of Object.entries(value).slice(0, MAX_ENTRIES)) {
    const key = normalizeProjectPath(path);
    if (!key || key.length > 1024 || !entry || typeof entry !== 'object') continue;
    const color = /^#[0-9a-f]{6}$/i.test(entry.color || '') ? entry.color.toLowerCase() : undefined;
    const glyph = APP_GLYPH_KEYS.includes(entry.glyph) ? entry.glyph : undefined;
    if (color || glyph) clean[key] = { ...(color && { color }), ...(glyph && { glyph }) };
  }
  return clean;
}

function current() {
  const scope = JSON.stringify(getEnvironmentCacheScope());
  if (cache?.scope !== scope) {
    const saved = readJson(COLLAPSED_KEY, []);
    cache = {
      scope,
      collapsed: new Set(Array.isArray(saved) ? saved.filter(item => typeof item === 'string') : []),
      appearance: sanitizeAppearance(readJson(APPEARANCE_KEY, {})),
      hydrated: false,
    };
  }
  return cache;
}

function publish(patch) {
  cache = { ...current(), ...patch };
  listeners.forEach(listener => listener());
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetAppCardPreferences() {
  cache = null;
  listeners.forEach(listener => listener());
}

// Which app cards are folded away. Same shape as a `useState` pair of a Set, but remembered per environment.
export function useCollapsedApps() {
  const collapsed = useSyncExternalStore(subscribe, () => current().collapsed, () => current().collapsed);
  const update = useCallback(next => {
    const previous = current().collapsed;
    const value = typeof next === 'function' ? next(previous) : next;
    if (value === previous) return;
    writeJson(COLLAPSED_KEY, [...value]);
    publish({ collapsed: value });
  }, []);
  return [collapsed, update];
}

// Colour and glyph overrides per project. They live with the user's settings on the home server, with a
// per-environment local copy so they paint at once (and are the only copy while a paired device is open).
export function useAppAppearance() {
  const appearance = useSyncExternalStore(subscribe, () => current().appearance, () => current().appearance);
  useEffect(() => {
    const state = current();
    if (state.hydrated || getActiveEnvironment()) return undefined;
    publish({ hydrated: true });
    const scope = state.scope;
    (async () => {
      try {
        const response = await apiFetch('/api/settings');
        const settings = response?.ok ? await response.json() : null;
        if (!settings || !('projectAppearance' in settings) || current().scope !== scope) return;
        const next = sanitizeAppearance(settings.projectAppearance);
        writeJson(APPEARANCE_KEY, next);
        publish({ appearance: next });
      } catch { /* the local copy stays in effect */ }
    })();
    return undefined;
  }, []);
  const setAppearance = useCallback((path, value) => {
    const key = normalizeProjectPath(path);
    if (!key) return;
    const next = { ...current().appearance };
    const clean = sanitizeAppearance({ [key]: value })[key];
    if (clean) next[key] = clean; else delete next[key];
    writeJson(APPEARANCE_KEY, next);
    publish({ appearance: next });
    if (getActiveEnvironment()) return;
    try { Promise.resolve(apiFetch('/api/settings', { method: 'PATCH', body: { projectAppearance: next } })).catch(() => {}); } catch { /* local copy still applies */ }
  }, []);
  return { appearance, setAppearance };
}
