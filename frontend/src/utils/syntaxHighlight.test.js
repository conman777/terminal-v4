import { describe, expect, it } from 'vitest';
import { highlightLine, languageForPath, MAX_HIGHLIGHT_LENGTH } from './syntaxHighlight';

const kinds = tokens => tokens.filter(token => token.type !== 'plain').map(token => [token.type, token.text]);
const joined = tokens => tokens.map(token => token.text).join('');

describe('languageForPath', () => {
  it('maps common extensions and file names and knows nothing else', () => {
    expect(['src/App.jsx', 'lib.rs', 'a/b/tool.py', 'styles.css', 'Cargo.toml', 'run.sh', 'Dockerfile', 'data.json', 'notes.md', 'image.png', 'LICENSE']
      .map(languageForPath)).toEqual(['js', 'rust', 'python', 'css', 'toml', 'shell', 'shell', 'json', null, null, null]);
  });
});

describe('highlightLine', () => {
  it('marks keywords, strings, numbers and line comments in JavaScript', () => {
    const tokens = highlightLine("const total = add(1, 'two'); // sum", 'js');
    expect(kinds(tokens)).toEqual([['keyword', 'const'], ['function', 'add'], ['number', '1'], ['string', "'two'"], ['comment', '// sum']]);
  });

  it('marks Rust and Python keywords with their own comment markers', () => {
    expect([kinds(highlightLine('pub fn run() -> u32 { 42 } // done', 'rust')), kinds(highlightLine('def go(self): return None  # skip', 'python'))]).toEqual([
      [['keyword', 'pub'], ['keyword', 'fn'], ['function', 'run'], ['type', 'u32'], ['number', '42'], ['comment', '// done']],
      [['keyword', 'def'], ['function', 'go'], ['keyword', 'self'], ['keyword', 'return'], ['keyword', 'None'], ['comment', '# skip']],
    ]);
  });

  it('keeps escaped quotes inside a string and treats an unclosed string as running to the end', () => {
    expect([kinds(highlightLine('say("a \\" b") + `open', 'js'))]).toEqual([[['function', 'say'], ['string', '"a \\" b"'], ['string', '`open']]]);
  });

  it('reads a line that continues a block comment as a comment', () => {
    expect([kinds(highlightLine(' * Explains the thing', 'js')), kinds(highlightLine('/* start */ let x', 'js'))]).toEqual([
      [['comment', ' * Explains the thing']],
      [['comment', '/* start */'], ['keyword', 'let']],
    ]);
  });

  it('falls back to plain text for unknown languages and very long lines', () => {
    const long = `const x = '${'y'.repeat(MAX_HIGHLIGHT_LENGTH)}'`;
    expect([highlightLine('const a = 1', null), highlightLine(long, 'js')]).toEqual([
      [{ type: 'plain', text: 'const a = 1' }],
      [{ type: 'plain', text: long }],
    ]);
  });

  it('never loses or reorders characters', () => {
    const lines = [
      ['js', "export default function App({ a = 1e3 }) { return <div className=\"x\">{a /* c */}</div>; }"],
      ['rust', 'let s = r#"raw"#; let c = \'c\'; let life: &\'a str = "x\\n";'],
      ['python', "f'{x!r}' if a else b'bytes' # tail"],
      ['css', '.diff-view { color: #fff; margin: 0 2px; } /* note */'],
      ['shell', 'echo "$HOME" && ls -la # list'],
      ['json', '{"key": [1, true, null, "v"]}'],
      ['toml', 'name = "terminal" # crate'],
      ['go', 'func main() { fmt.Println(`hi`) }'],
    ];
    expect(lines.map(([language, text]) => joined(highlightLine(text, language)))).toEqual(lines.map(([, text]) => text));
  });
});
