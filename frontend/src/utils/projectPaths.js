export function normalizeProjectPath(path) {
  if (!path) return '';
  return String(path)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\/unc\//i, '//')
    .replace(/^\/\/\?\/([a-z]:)/i, '$1')
    .replace(/\/+$/, '')
    .toLowerCase();
}
