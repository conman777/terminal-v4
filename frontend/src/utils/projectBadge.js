function nameParts(name) {
  return String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

export const ORCHESTRA_WORKTREE_LABEL = 'Orchestra worktree';

const UUID_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidFolderName(name) {
  return UUID_FOLDER.test(String(name || ''));
}

// Orchestra workers run in `<data>/workspace-git/<a>/<b>/checkouts/<id>`; the folder name is only an id.
export function isOrchestraCheckoutPath(path) {
  const parts = String(path || '').split(/[\\/]/).filter(Boolean);
  return parts.some((part, index) => part === 'workspace-git' && parts[index + 3] === 'checkouts' && parts.length > index + 4);
}

export function projectNameFromPath(path) {
  if (isOrchestraCheckoutPath(path)) return ORCHESTRA_WORKTREE_LABEL;
  return String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';
}

export function getProjectBadge(name) {
  const parts = nameParts(name);
  const initials = parts.length === 0 ? '?'
    : parts.length === 1 ? parts[0].slice(0, 2)
      : parts[0][0] + parts[1][0];
  let hash = 0;
  for (const char of String(name || '')) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return { initials: initials.toUpperCase(), hue: hash % 360 };
}
