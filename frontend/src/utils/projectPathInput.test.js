import { describe, expect, it, vi } from 'vitest';
import {
  abbreviateHome,
  buildPathRows,
  classifyListError,
  cleanPastedPath,
  expandHome,
  isPathLike,
  lookupPath,
  pasteReplacement,
  splitPath,
} from './projectPathInput';

const HOME = '/Users/ada';

describe('cleanPastedPath', () => {
  it.each([
    ['plain path', '/Users/ada/code', '/Users/ada/code'],
    ['surrounding whitespace', '  /Users/ada/code \n', '/Users/ada/code'],
    ['double quotes', '"/Users/ada/My Code"', '/Users/ada/My Code'],
    ['single quotes', "'/Users/ada/My Code'", '/Users/ada/My Code'],
    ['backslash-escaped spaces', '/Users/ada/my\\ code', '/Users/ada/my code'],
    ['escaped parentheses', '/Users/ada/app\\ \\(old\\)', '/Users/ada/app (old)'],
    ['trailing slash is kept', '/Users/ada/code/', '/Users/ada/code/'],
    ['home path', '~/code', '~/code'],
    ['first line of a multi-line paste', '/Users/ada/code\n/Users/ada/other', '/Users/ada/code'],
    ['backslashes inside single quotes stay literal', "'/Users/ada/a\\ b'", '/Users/ada/a\\ b'],
    ['escaped quote inside double quotes', '"/Users/ada/a\\"b"', '/Users/ada/a"b'],
    ['empty', '', ''],
    ['nullish', undefined, ''],
  ])('%s', (_name, raw, expected) => {
    expect(cleanPastedPath(raw)).toBe(expected);
  });
});

describe('isPathLike', () => {
  it.each([
    ['/', true],
    ['/Users/ada', true],
    ['~/', true],
    ['~/code', true],
    ['~', false],
    ['code', false],
    ['', false],
    ['my/project', false],
    ['~ada/code', false],
  ])('%s -> %s', (text, expected) => {
    expect(isPathLike(text)).toBe(expected);
  });
});

describe('pasteReplacement', () => {
  it('replaces the whole box with a pasted absolute path, even when the box holds ~/', () => {
    expect(pasteReplacement("'/Users/ada/My Code'")).toBe('/Users/ada/My Code');
  });

  it('replaces the box with a pasted ~/ path', () => {
    expect(pasteReplacement('~/code/')).toBe('~/code/');
  });

  it('leaves plain text to the browser', () => {
    expect(pasteReplacement('terminal')).toBeNull();
  });

  it('leaves relative fragments to the browser', () => {
    expect(pasteReplacement('code/app')).toBeNull();
  });
});

describe('expandHome', () => {
  it.each([
    ['~/code', HOME, '/Users/ada/code'],
    ['~/', HOME, '/Users/ada/'],
    ['~', HOME, '/Users/ada'],
    ['/abs/path', HOME, '/abs/path'],
    ['~/code', null, null],
    ['/abs/path', null, '/abs/path'],
    ['~/code', '/Users/ada/', '/Users/ada/code'],
  ])('%s with home %s -> %s', (path, home, expected) => {
    expect(expandHome(path, home)).toBe(expected);
  });
});

describe('abbreviateHome', () => {
  it('shortens paths inside the home folder', () => {
    expect(abbreviateHome('/Users/ada/code', HOME)).toBe('~/code');
    expect(abbreviateHome('/Users/ada', HOME)).toBe('~');
  });

  it('leaves other paths alone', () => {
    expect(abbreviateHome('/Users/adam/code', HOME)).toBe('/Users/adam/code');
    expect(abbreviateHome('/srv/code', null)).toBe('/srv/code');
  });
});

describe('splitPath', () => {
  it.each([
    ['/Users/ada/code', { dir: '/Users/ada', leaf: 'code' }],
    ['/Users/ada/code/', { dir: '/Users/ada/code', leaf: '' }],
    ['/Users', { dir: '/', leaf: 'Users' }],
    ['/', { dir: '/', leaf: '' }],
  ])('%s', (path, expected) => {
    expect(splitPath(path)).toEqual(expected);
  });
});

describe('classifyListError', () => {
  it.each([
    ['Path is not a directory', 'file'],
    ['Cannot access directory: No such file or directory (os error 2)', 'missing'],
    ['Access denied: path is outside allowed roots.', 'denied'],
    ['Something else', 'error'],
  ])('%s -> %s', (message, kind) => {
    expect(classifyListError(message)).toBe(kind);
  });
});

function fakeList(tree) {
  return vi.fn(async path => {
    const key = path.length > 1 ? path.replace(/\/+$/, '') : path;
    const entry = tree[key];
    if (!entry) return { ok: false, kind: 'missing' };
    if (entry === 'file') return { ok: false, kind: 'file' };
    if (entry === 'denied') return { ok: false, kind: 'denied' };
    return { ok: true, data: { path: key, folders: entry } };
  });
}

const TREE = {
  '/': ['Users'],
  '/Users': ['ada'],
  '/Users/ada': ['Developer', 'notes.d'],
  '/Users/ada/Developer': ['roomscanner', 'rune-beast', 'rune-lab', 'terminal-v4'],
  '/Users/ada/Developer/rune-beast': ['src'],
  '/Users/ada/Developer/readme.md': 'file',
  '/Users/ada/Secret': 'denied',
};

describe('lookupPath', () => {
  it('reports an existing folder with its subfolders', async () => {
    const list = fakeList(TREE);
    const result = await lookupPath({ typed: '/Users/ada/Developer/rune-beast', home: HOME, list });
    expect(result).toEqual({
      kind: 'folder',
      exact: { path: '/Users/ada/Developer/rune-beast', folders: ['src'] },
      parent: { path: '/Users/ada/Developer', folders: TREE['/Users/ada/Developer'] },
      matches: [],
      leaf: 'rune-beast',
    });
  });

  it('lists only the folder when the path ends with a slash', async () => {
    const list = fakeList(TREE);
    const result = await lookupPath({ typed: '~/Developer/', home: HOME, list });
    expect(result).toEqual({
      kind: 'folder',
      exact: { path: '/Users/ada/Developer', folders: TREE['/Users/ada/Developer'] },
      parent: null,
      matches: [],
      leaf: '',
    });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('treats a partly typed last part as a prefix of the parent folders', async () => {
    const list = fakeList(TREE);
    const result = await lookupPath({ typed: '~/Developer/RUNE', home: HOME, list });
    expect(result).toEqual({
      kind: 'partial',
      exact: null,
      parent: { path: '/Users/ada/Developer', folders: TREE['/Users/ada/Developer'] },
      matches: ['rune-beast', 'rune-lab'],
      leaf: 'RUNE',
    });
  });

  it('flags a file path and keeps its parent', async () => {
    const list = fakeList(TREE);
    const result = await lookupPath({ typed: '/Users/ada/Developer/readme.md', home: HOME, list });
    expect(result).toEqual({
      kind: 'file',
      exact: null,
      parent: { path: '/Users/ada/Developer', folders: TREE['/Users/ada/Developer'] },
      matches: [],
      leaf: 'readme.md',
    });
  });

  it('says missing when nothing matches', async () => {
    const result = await lookupPath({ typed: '/Users/ada/nope', home: HOME, list: fakeList(TREE) });
    expect(result).toEqual({ kind: 'missing', exact: null, parent: { path: '/Users/ada', folders: TREE['/Users/ada'] }, matches: [], leaf: 'nope' });
  });

  it('keeps a denied folder separate from a missing one', async () => {
    const result = await lookupPath({ typed: '/Users/ada/Secret', home: HOME, list: fakeList(TREE) });
    expect(result.kind).toBe('denied');
  });

  it('needs home to expand ~', async () => {
    const result = await lookupPath({ typed: '~/code', home: null, list: fakeList(TREE) });
    expect(result.kind).toBe('error');
  });
});

describe('buildPathRows', () => {
  const projects = [
    { value: '/Users/ada/Developer/terminal-v4', label: 'terminal-v4' },
    { value: '/Users/ada/Developer/rune-beast/', label: 'rune-beast' },
  ];

  async function rowsFor(typed, extra = {}) {
    const lookup = await lookupPath({ typed, home: HOME, list: fakeList(TREE) });
    return buildPathRows({ lookup, typed, home: HOME, projects, ...extra });
  }

  it('offers Switch to for a folder that is already a project, ignoring a trailing slash and ~', async () => {
    const rows = await rowsFor('~/Developer/rune-beast/');
    expect(rows[0]).toEqual(expect.objectContaining({ kind: 'switch', name: 'rune-beast', path: '/Users/ada/Developer/rune-beast', projectValue: '/Users/ada/Developer/rune-beast/' }));
  });

  it('offers Add for a new folder, then its subfolders that move the box into them', async () => {
    const rows = await rowsFor('~/Developer/');
    expect(rows.map(row => [row.kind, row.name])).toEqual([
      ['add', 'Developer'],
      ['folder', 'roomscanner'],
      ['folder', 'rune-beast'],
      ['folder', 'rune-lab'],
      ['folder', 'terminal-v4'],
    ]);
    expect(rows[1]).toEqual(expect.objectContaining({ nextValue: '~/Developer/roomscanner/', section: 'Inside ~/Developer' }));
  });

  it('adds the first prefix match when the folder is only partly typed', async () => {
    const rows = await rowsFor('~/Developer/rune-l');
    expect(rows.map(row => [row.kind, row.name])).toEqual([
      ['add', 'rune-lab'],
      ['folder', 'rune-lab'],
    ]);
    expect(rows[0].path).toBe('/Users/ada/Developer/rune-lab');
    expect(rows[1]).toEqual(expect.objectContaining({ nextValue: '~/Developer/rune-lab/', section: 'Inside ~/Developer' }));
  });

  it('switches to the first prefix match when it is already a project', async () => {
    const rows = await rowsFor('~/Developer/rune');
    expect(rows.map(row => [row.kind, row.name])).toEqual([
      ['switch', 'rune-beast'],
      ['folder', 'rune-beast'],
      ['folder', 'rune-lab'],
    ]);
  });

  it('offers the file’s folder for a file path', async () => {
    const rows = await rowsFor('/Users/ada/Developer/readme.md');
    expect(rows).toEqual([expect.objectContaining({ kind: 'add', name: 'Developer', path: '/Users/ada/Developer', fileFolder: true })]);
  });

  it('returns no rows for a missing folder', async () => {
    expect(await rowsFor('/Users/ada/nope')).toEqual([]);
  });
});
