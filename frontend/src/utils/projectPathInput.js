import { normalizeProjectPath } from './projectPaths';

const MAX_SUBFOLDER_ROWS = 200;

export function cleanPastedPath(raw) {
  let text = String(raw ?? '').split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
  const quoted = text.length >= 2 && /^(["'])[\s\S]*\1$/.exec(text);
  if (quoted) {
    const inner = text.slice(1, -1);
    return quoted[1] === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner;
  }
  text = text.replace(/\\(.)/g, '$1');
  return text;
}

export function isPathLike(text) {
  return typeof text === 'string' && (text.startsWith('/') || text.startsWith('~/'));
}

export function pasteReplacement(raw) {
  const cleaned = cleanPastedPath(raw);
  return isPathLike(cleaned) ? cleaned : null;
}

export function expandHome(path, home) {
  if (path === '~' || path.startsWith('~/')) {
    if (!home) return null;
    return home.replace(/\/+$/, '') + path.slice(1);
  }
  return path;
}

export function abbreviateHome(path, home) {
  if (!home) return path;
  const base = home.replace(/\/+$/, '');
  if (path === base) return '~';
  return path.startsWith(`${base}/`) ? `~${path.slice(base.length)}` : path;
}

export function splitPath(path) {
  if (path.endsWith('/')) return { dir: path.length > 1 ? path.replace(/\/+$/, '') || '/' : '/', leaf: '' };
  const index = path.lastIndexOf('/');
  return { dir: index <= 0 ? '/' : path.slice(0, index), leaf: path.slice(index + 1) };
}

function joinPath(dir, name) {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

function folderName(path) {
  return path.split('/').filter(Boolean).pop() || '/';
}

export function classifyListError(message) {
  const text = String(message || '');
  if (text === 'Path is not a directory') return 'file';
  if (text.startsWith('Access denied')) return 'denied';
  if (text.startsWith('Cannot access directory')) return 'missing';
  return 'error';
}

function failed(kind, leaf = '') {
  return { kind, exact: null, parent: null, matches: [], leaf };
}

export async function lookupPath({ typed, home, list }) {
  const expanded = expandHome(typed, home);
  if (expanded === null) return failed('error');
  const { dir, leaf } = splitPath(expanded);
  if (!leaf) {
    const result = await list(dir);
    return result.ok ? { kind: 'folder', exact: result.data, parent: null, matches: [], leaf } : failed(result.kind, leaf);
  }
  const [exact, parent] = await Promise.all([list(expanded), list(dir)]);
  const prefix = leaf.toLowerCase();
  const matches = parent.ok
    ? parent.data.folders.filter(name => name !== leaf && name.toLowerCase().startsWith(prefix))
    : [];
  const parentData = parent.ok ? parent.data : null;
  if (exact.ok) return { kind: 'folder', exact: exact.data, parent: parentData, matches, leaf };
  if (exact.kind === 'file' && parentData) return { kind: 'file', exact: null, parent: parentData, matches: [], leaf };
  if (matches.length) return { kind: 'partial', exact: null, parent: parentData, matches, leaf };
  return { kind: exact.kind === 'file' ? 'missing' : exact.kind, exact: null, parent: parentData, matches: [], leaf };
}

export function pathCompletion(lookup) {
  if (!lookup?.leaf || (lookup.exact && !lookup.matches.length)) return null;
  const name = lookup.matches[0];
  return name ? { name, ghost: name.slice(lookup.leaf.length) } : null;
}

function findProject(projects, home, candidates) {
  const wanted = new Set(candidates.filter(Boolean).map(path => normalizeProjectPath(path)));
  return projects.find(project => wanted.has(normalizeProjectPath(expandHome(project.value, home) ?? project.value)));
}

export function buildPathRows({ lookup, typed, home, projects = [] }) {
  if (!lookup) return [];
  const { kind, exact, parent, matches, leaf } = lookup;
  const parentBase = typed.slice(0, typed.length - leaf.length);
  const exactBase = typed.endsWith('/') ? typed : `${typed}/`;
  const folderRow = (name, base, section) => ({ id: `folder:${section}:${name}`, kind: 'folder', name, nextValue: `${base}${name}/`, section });

  let top = null;
  if (kind === 'folder') top = { path: exact.path, extra: [expandHome(typed, home)] };
  else if (kind === 'file') top = { path: parent.path, fileFolder: true, extra: [] };
  else if (kind === 'partial') top = { path: joinPath(parent.path, matches[0]), extra: [] };
  if (!top) return [];

  const project = findProject(projects, home, [top.path, ...top.extra]);
  const rows = [{
    id: 'top',
    kind: project ? 'switch' : 'add',
    name: folderName(top.path),
    path: top.path,
    projectValue: project?.value,
    fileFolder: top.fileFolder === true,
  }];

  if (kind === 'partial') {
    const section = `Inside ${abbreviateHome(parent.path, home)}`;
    for (const name of matches.slice(0, MAX_SUBFOLDER_ROWS)) rows.push(folderRow(name, parentBase, section));
    return rows;
  }
  if (kind === 'folder') {
    if (matches.length) {
      const section = `Also in ${abbreviateHome(parent.path, home)}`;
      for (const name of matches.slice(0, MAX_SUBFOLDER_ROWS)) rows.push(folderRow(name, parentBase, section));
    }
    const section = `Inside ${abbreviateHome(exact.path, home)}`;
    for (const name of exact.folders.slice(0, MAX_SUBFOLDER_ROWS)) rows.push(folderRow(name, exactBase, section));
  }
  return rows;
}
