import { getServerInfo } from './serverCapabilities';

// Only the host knows whether the folder picker and the PTY use macOS path aliases.
export function projectPathIdentity(path, macPathAliases = getServerInfo().macPathAliases) {
  return macPathAliases && path ? path.replace(/^\/private(?=\/(?:tmp|var)(?:\/|$))/, '') : path;
}

export function normalizeProjectPath(path) {
  if (!path) return '';
  return projectPathIdentity(String(path).trim())
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\/unc\//i, '//')
    .replace(/^\/\/\?\/([a-z]:)/i, '$1')
    .replace(/\/+$/, '')
    .toLowerCase();
}
