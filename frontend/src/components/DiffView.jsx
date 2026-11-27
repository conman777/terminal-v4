import { memo, useMemo, useState } from 'react';
import { List } from 'react-window';
import { parseUnifiedDiff, splitRows } from '../utils/unifiedDiff';
import { highlightLine, languageForPath } from '../utils/syntaxHighlight';
import './DiffView.css';

const LAYOUT_KEY = 'tv4DiffLayout';
// Above this many rows the diff renders only the rows on screen.
export const VIRTUAL_ROW_THRESHOLD = 600;
const ROW_HEIGHT = 21;

function savedLayout() { try { return localStorage.getItem(LAYOUT_KEY) === 'split' ? 'split' : 'stacked'; } catch { return 'stacked'; } }

const Code = memo(function Code({ text, language }) {
  if (!language) return text || ' ';
  const tokens = highlightLine(text, language);
  if (tokens.length === 1 && tokens[0].type === 'plain') return text || ' ';
  return tokens.map((token, index) => (token.type === 'plain' ? token.text : <span key={index} className={`syntax-${token.type}`}>{token.text}</span>));
});

function lineNumber(line, side) {
  return side === 'old' ? line.oldNumber : side === 'new' ? line.newNumber : line.newNumber ?? line.oldNumber;
}

function Cell({ line, side, language }) {
  if (!line) return <><td className="diff-number" /><td className="diff-text diff-empty" /></>;
  return <><td className="diff-number">{lineNumber(line, side) ?? ''}</td><td className={`diff-text diff-${line.kind}`}><Code text={line.text} language={language} /></td></>;
}

function VirtualCell({ line, side, language }) {
  if (!line) return <><span className="diff-number" /><span className="diff-text diff-empty" /></>;
  return <><span className="diff-number">{lineNumber(line, side) ?? ''}</span><span className={`diff-text diff-${line.kind}`} title={side === 'both' ? undefined : line.text}><Code text={line.text} language={language} /></span></>;
}

function VirtualRow({ index, style, rows, layout, language, commentButton }) {
  const row = rows[index];
  if (row.left?.kind === 'hunk') return <div style={style} className="diff-virtual-row diff-hunk-row"><span className="diff-hunk-text">{row.left.text}</span></div>;
  return <div style={style} className="diff-virtual-row">
    {layout === 'split'
      ? <><VirtualCell line={row.left} side="old" language={language} /><VirtualCell line={row.right} side="new" language={language} /><span className="diff-actions">{commentButton(row.right || row.left)}</span></>
      : <><VirtualCell line={row.left} side="both" language={language} /><span className="diff-actions">{commentButton(row.left)}</span></>}
  </div>;
}

// A readable diff: line numbers, stacked or side-by-side, syntax colours, and comments on lines that
// become notes for the agent. Long diffs render only the rows on screen.
export function DiffView({ patch, file, onComment, truncated = false, layout: controlledLayout, onLayoutChange, hideToolbar = false, fill = false }) {
  const [ownLayout, setOwnLayout] = useState(savedLayout);
  const layout = controlledLayout || ownLayout;
  const [commenting, setCommenting] = useState(null);
  const [comment, setComment] = useState('');
  const language = useMemo(() => languageForPath(file), [file]);
  const lines = useMemo(() => parseUnifiedDiff(patch), [patch]);
  const rows = useMemo(() => (layout === 'split' ? splitRows(lines) : lines.map(line => ({ left: line, right: line }))), [layout, lines]);
  const virtual = rows.length > VIRTUAL_ROW_THRESHOLD;
  const gutter = `${Math.max(3, String(lines.reduce((max, line) => Math.max(max, line.oldNumber || 0, line.newNumber || 0), 0)).length) + 2}ch`;
  const choose = next => {
    if (!controlledLayout) setOwnLayout(next);
    try { localStorage.setItem(LAYOUT_KEY, next); } catch { /* per session */ }
    onLayoutChange?.(next);
  };
  const send = () => {
    const where = commenting.kind === 'removed' ? `removed line ${commenting.oldNumber}` : `line ${commenting.newNumber}`;
    onComment?.(`In ${file} ${where} (\`${commenting.text.trim()}\`): ${comment.trim()}`);
    setCommenting(null); setComment('');
  };
  const commentButton = line => onComment && line && line.kind !== 'hunk' && (
    <button type="button" className="diff-comment-button" aria-label={`Comment on ${line.kind === 'removed' ? `removed line ${line.oldNumber}` : `line ${line.newNumber}`} of ${file}`} onClick={() => setCommenting(line)}>+</button>
  );

  return (
    <div className={`diff-view diff-view-${layout}${fill ? ' diff-view-fill' : ''}${virtual ? ' diff-view-virtual' : ''}`} style={{ '--diff-gutter': gutter }}>
      {!hideToolbar && <div className="diff-view-toolbar" role="group" aria-label="Diff layout">
        <button type="button" aria-pressed={layout === 'stacked'} onClick={() => choose('stacked')}>Stacked</button>
        <button type="button" aria-pressed={layout === 'split'} onClick={() => choose('split')}>Side by side</button>
      </div>}
      {truncated && <p role="note" className="diff-view-truncated">This diff is too large to show in full; only the start is shown.</p>}
      {virtual
        ? <List className="diff-view-scroll diff-virtual-list" tabIndex={0} aria-label={`Diff for ${file}`} rowComponent={VirtualRow} rowCount={rows.length} rowHeight={ROW_HEIGHT} overscanCount={12}
          rowProps={{ rows, layout, language, commentButton }} style={fill ? undefined : { height: 460 }} />
        : <div className="diff-view-scroll" tabIndex={0} aria-label={`Diff for ${file}`}>
          <table>
            {layout === 'split' && <colgroup><col style={{ width: gutter }} /><col /><col style={{ width: gutter }} /><col /><col style={{ width: onComment ? 34 : 0 }} /></colgroup>}
            <tbody>
              {rows.map((row, index) => row.left?.kind === 'hunk'
                ? <tr key={index} className="diff-hunk-row"><td colSpan={layout === 'split' ? 5 : 3}>{row.left.text}</td></tr>
                : <tr key={index}>
                  {layout === 'split'
                    ? <><Cell line={row.left} side="old" language={language} /><Cell line={row.right} side="new" language={language} /><td className="diff-actions">{commentButton(row.right || row.left)}</td></>
                    : <><Cell line={row.left} side="both" language={language} /><td className="diff-actions">{commentButton(row.left)}</td></>}
                </tr>)}
            </tbody>
          </table>
        </div>}
      {commenting && <div className="diff-comment">
        <p>Line {commenting.newNumber ?? commenting.oldNumber}: <code>{commenting.text.trim()}</code></p>
        <textarea aria-label="Comment" rows={2} value={comment} onChange={event => setComment(event.target.value)} autoFocus />
        <div>
          <button type="button" onClick={() => { setCommenting(null); setComment(''); }}>Cancel</button>
          <button type="button" className="diff-comment-send" disabled={!comment.trim()} onClick={send}>Add to message</button>
        </div>
      </div>}
    </div>
  );
}
