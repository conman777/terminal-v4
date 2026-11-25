// A small single-line tokenizer for diff views: keywords, types, strings, numbers, comments and
// function names for common languages. It never drops characters, and unknown languages or very
// long lines come back as one plain token. No highlighter package ships with the app, so this
// stays dependency-free.
export const MAX_HIGHLIGHT_LENGTH = 1000;

const words = text => new Set(text.split(' '));

const JS_KEYWORDS = words('async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of package private protected public readonly return set static super switch this throw true try type typeof undefined var void while with yield as satisfies declare namespace keyof');
const JS_TYPES = words('string number boolean any unknown never object symbol bigint');
const CLIKE_KEYWORDS = words('abstract auto break case catch char class const continue default delete do double else enum explicit extern false final finally float for friend goto if implements import inline int interface long namespace new null nullptr operator override package private protected public register return short signed sizeof static struct super switch template this throw true try typedef typename union unsigned using var virtual void volatile while val fun when is object init guard let func defer extension protocol self Self nil');

const SPECS = {
  js: { line: ['//'], block: true, quotes: '"\'`', keywords: JS_KEYWORDS, types: JS_TYPES, pascalTypes: true },
  rust: {
    line: ['//'], block: true, quotes: '"', charQuotes: true, pascalTypes: true,
    keywords: words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while'),
    types: words('bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64 String Vec Option Result Box Some None Ok Err'),
  },
  python: {
    line: ['#'], quotes: '"\'', pascalTypes: true,
    keywords: words('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return self True try while with yield match case'),
    types: words('int float str bool list dict set tuple bytes object'),
  },
  go: {
    line: ['//'], block: true, quotes: '"`\'', pascalTypes: true,
    keywords: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota'),
    types: words('bool byte error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any'),
  },
  clike: { line: ['//'], block: true, quotes: '"\'', keywords: CLIKE_KEYWORDS, types: words('bool int long float double char string String void'), pascalTypes: true },
  css: { block: true, quotes: '"\'', keywords: words('important inherit initial unset none auto') },
  shell: {
    line: ['#'], quotes: '"\'',
    keywords: words('if then else elif fi for while until do done case esac function return in export local readonly set unset shift exit break continue source alias'),
    types: new Set(),
  },
  json: { quotes: '"', keywords: words('true false null') },
  toml: { line: ['#'], quotes: '"\'', keywords: words('true false') },
  ruby: { line: ['#'], quotes: '"\'', pascalTypes: true, keywords: words('alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require attr_reader attr_accessor') },
  sql: { line: ['--'], block: true, quotes: '"\'', caseInsensitive: true, keywords: words('select from where and or not insert into values update set delete create table index drop alter add join left right inner outer on group by order having limit offset as null is in exists distinct union all primary key references default returning with case when then else end begin commit') },
  yaml: { line: ['#'], quotes: '"\'', keywords: words('true false null yes no on off') },
};

const EXTENSIONS = {
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', mts: 'js', cts: 'js', vue: 'js', svelte: 'js',
  rs: 'rust', py: 'python', pyi: 'python', go: 'go',
  c: 'clike', h: 'clike', cc: 'clike', cpp: 'clike', hpp: 'clike', cs: 'clike', java: 'clike', kt: 'clike', kts: 'clike', swift: 'clike', scala: 'clike', dart: 'clike', m: 'clike', mm: 'clike', php: 'clike',
  css: 'css', scss: 'css', less: 'css',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ps1: 'shell',
  json: 'json', jsonc: 'json', json5: 'json',
  toml: 'toml', yml: 'yaml', yaml: 'yaml', rb: 'ruby', sql: 'sql',
};
const FILE_NAMES = { dockerfile: 'shell', makefile: 'shell', '.bashrc': 'shell', '.zshrc': 'shell', '.env': 'shell', gemfile: 'ruby', rakefile: 'ruby' };

export function languageForPath(path) {
  const name = String(path || '').split('/').pop().toLowerCase();
  if (FILE_NAMES[name]) return FILE_NAMES[name];
  const dot = name.lastIndexOf('.');
  return dot > 0 ? EXTENSIONS[name.slice(dot + 1)] || null : null;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
const NUMBER = /(?:0[xob][\da-f_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:e[+-]?\d+)?)[a-z%]*/iy;
const CHAR_LITERAL = /'(?:\\.|[^\\'])'/y;
const BLOCK_CONTINUATION = /^\s*\*(?:\s|\/|$)/;

function match(pattern, text, index) {
  pattern.lastIndex = index;
  const found = pattern.exec(text);
  return found ? found[0] : null;
}

function stringEnd(text, start) {
  const quote = text[start];
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === '\\') index += 1;
    else if (text[index] === quote) return index + 1;
  }
  return text.length;
}

function wordType(word, spec, text, end) {
  const key = spec.caseInsensitive ? word.toLowerCase() : word;
  if (spec.keywords?.has(key)) return 'keyword';
  if (spec.types?.has(word)) return 'type';
  if (/^\s*\(/.test(text.slice(end, end + 8))) return 'function';
  if (spec.pascalTypes && /^[A-Z][a-z0-9]\w*$/.test(word)) return 'type';
  return 'plain';
}

export function highlightLine(text, language) {
  const spec = SPECS[language];
  const line = String(text ?? '');
  if (!spec || !line || line.length > MAX_HIGHLIGHT_LENGTH) return [{ type: 'plain', text: line }];
  if (spec.block && BLOCK_CONTINUATION.test(line)) return [{ type: 'comment', text: line }];
  const tokens = [];
  const push = (type, value) => {
    const last = tokens.at(-1);
    if (last && last.type === type && type === 'plain') last.text += value;
    else tokens.push({ type, text: value });
  };
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    const rest = line.slice(index);
    const lineMarker = spec.line?.find(marker => rest.startsWith(marker));
    if (lineMarker && (lineMarker !== '#' || index === 0 || /\s/.test(line[index - 1]))) { push('comment', rest); break; }
    if (spec.block && rest.startsWith('/*')) {
      const close = line.indexOf('*/', index + 2);
      const end = close < 0 ? line.length : close + 2;
      push('comment', line.slice(index, end));
      index = end;
      continue;
    }
    if (spec.charQuotes && char === "'") {
      const literal = match(CHAR_LITERAL, line, index);
      if (literal) { push('string', literal); index += literal.length; } else { push('plain', char); index += 1; }
      continue;
    }
    if (spec.quotes.includes(char)) {
      const end = stringEnd(line, index);
      push('string', line.slice(index, end));
      index = end;
      continue;
    }
    const word = match(IDENTIFIER, line, index);
    if (word) {
      push(wordType(word, spec, line, index + word.length), word);
      index += word.length;
      continue;
    }
    const number = /\d/.test(char) || (char === '.' && /\d/.test(line[index + 1] || '')) ? match(NUMBER, line, index) : null;
    if (number) { push('number', number); index += number.length; continue; }
    push('plain', char);
    index += 1;
  }
  return tokens;
}
