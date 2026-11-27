import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { List } from 'react-window';
import { apiGet } from '../utils/api';
import { DiffView } from './DiffView';
import './DiffPane.css';

const LAYOUT_KEY = 'tv4DiffLayout';
const NARROW_LAYOUT_KEY = 'tv4DiffLayoutNarrow';
const NARROW_PANE_WIDTH = 760;
const VIRTUAL_FILE_THRESHOLD = 200;
const FILE_ROW_HEIGHT = 34;
const STATUS_WORDS = { M: 'modified', A: 'added', D: 'deleted', '?': 'new', R: 'renamed', T: 'type changed', C: 'copied', U: 'unmerged' };

function savedLayout(key) { try { return localStorage.getItem(key) === 'split' ? 'split' : 'stacked'; } catch { return 'stacked'; } }

export function sourceQuery(source) {
  if (source.kind === 'turn') return { mode: 'turn', from: source.from, to: source.to };
  if (source.kind === 'base') return { mode: 'base', base: source.base };
  if (source.kind === 'commit') return { mode: 'commit', commit: source.commit };
  return { mode: 'uncommitted' };
}

function emptyMessage(source) {
  if (source.kind === 'turn') return 'This turn changed no files.';
  if (source.kind === 'base') return `No changes on this branch compared with ${source.base}.`;
  if (source.kind === 'commit') return 'This commit changed no files.';
  return 'No uncommitted changes.';
}

function fileLabel(file) {
  const status = STATUS_WORDS[file.status] || 'changed';
  return file.binary ? `${file.path}, ${status}, binary` : `${file.path}, ${status}, ${file.added ?? 0} added, ${file.removed ?? 0} removed`;
}

const typing = target => target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

function FileRow({ file, selected, onSelect, style }) {
  const slash = file.path.lastIndexOf('/');
  return <button type="button" style={style} className="diff-pane-file" aria-label={fileLabel(file)} aria-current={selected ? 'true' : undefined} title={file.path} onClick={() => onSelect(file.path)}>
    <span className={`diff-pane-status diff-pane-status-${file.status === '?' ? 'new' : String(file.status).toLowerCase()}`} aria-hidden="true">{file.status === '?' ? 'A' : file.status}</span>
    <span className="diff-pane-path"><span className="diff-pane-name">{file.path.slice(slash + 1)}</span>{slash > 0 && <span className="diff-pane-dir">{file.path.slice(0, slash)}</span>}</span>
    <span className="diff-pane-delta" aria-hidden="true">{file.binary ? 'bin' : <><span className="diff-pane-added">+{file.added ?? 0}</span><span className="diff-pane-removed">−{file.removed ?? 0}</span></>}</span>
  </button>;
}

function VirtualFileRow({ index, style, files, selected, onSelect }) {
  const file = files[index];
  return <div style={style} role="listitem"><FileRow file={file} selected={file.path === selected} onSelect={onSelect} /></div>;
}

// The diff pane beside the chat: choose what to compare, pick a file, read it highlighted, stacked or
// side by side, and step through files with ] and [.
export function DiffPane({ workspacePath, turnRange = null, initialSource, initialFile = '', onComment, onClose }) {
  const [source, setSource] = useState(() => initialSource || (turnRange ? { kind: 'turn', ...turnRange } : { kind: 'uncommitted' }));
  const [history, setHistory] = useState({ commits: [], defaultBase: '', branch: '' });
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState('');
  const [selected, setSelected] = useState(initialFile);
  const [diff, setDiff] = useState(null);
  const [diffError, setDiffError] = useState('');
  const [layouts, setLayouts] = useState(() => ({ wide: savedLayout(LAYOUT_KEY), narrow: savedLayout(NARROW_LAYOUT_KEY) }));
  const [paneWidth, setPaneWidth] = useState(0);
  const paneRef = useRef(null);
  const cache = useRef(new Map());
  const wanted = useRef(initialFile);
  const titleId = useId();
  const files = useMemo(() => status?.files || [], [status]);
  const index = files.findIndex(file => file.path === selected);
  const file = index >= 0 ? files[index] : null;
  const narrow = paneWidth > 0 && paneWidth < NARROW_PANE_WIDTH;
  const layout = narrow ? layouts.narrow : layouts.wide;
  const sourceKey = JSON.stringify(sourceQuery(source));
  const folderName = (workspacePath || '').split(/[\\/]/).filter(Boolean).pop() || 'Workspace';
  const base = history.defaultBase || 'main';

  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (!pane) return undefined;
    setPaneWidth(pane.getBoundingClientRect().width);
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(([entry]) => setPaneWidth(entry.contentRect.width));
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    apiGet(`/api/workspace/git/commits?${new URLSearchParams({ path: workspacePath, limit: '50' })}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted && value) setHistory({ commits: value.commits || [], defaultBase: value.defaultBase || '', branch: value.branch || '' }); })
      .catch(() => {});
    return () => controller.abort();
  }, [workspacePath]);

  useEffect(() => {
    const controller = new AbortController();
    cache.current = new Map();
    setStatus(null); setStatusError(''); setDiff(null); setDiffError('');
    apiGet(`/api/workspace/git/status?${new URLSearchParams({ path: workspacePath, ...JSON.parse(sourceKey) })}`, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return;
        const next = value?.files || [];
        setStatus({ files: next, truncated: Boolean(value?.truncated) });
        const keep = next.some(entry => entry.path === wanted.current);
        setSelected(keep ? wanted.current : next[0]?.path || '');
      })
      .catch(failure => { if (!controller.signal.aborted) setStatusError(failure?.message || 'Changes unavailable'); });
    return () => controller.abort();
  }, [workspacePath, sourceKey]);

  useEffect(() => {
    if (!file) { setDiff(null); setDiffError(''); return undefined; }
    wanted.current = file.path;
    if (file.binary) { setDiff({ binary: true }); setDiffError(''); return undefined; }
    const cached = cache.current.get(file.path);
    if (cached) { setDiff(cached); setDiffError(''); return undefined; }
    const controller = new AbortController();
    setDiff(null); setDiffError('');
    apiGet(`/api/workspace/git/diff?${new URLSearchParams({ path: workspacePath, ...JSON.parse(sourceKey), file: file.path })}`, { signal: controller.signal })
      .then(value => { if (controller.signal.aborted) return; cache.current.set(file.path, value); setDiff(value); })
      .catch(failure => { if (!controller.signal.aborted) setDiffError(failure?.message || 'Diff unavailable'); });
    return () => controller.abort();
  }, [file, workspacePath, sourceKey]);

  const step = offset => {
    const next = files[index + offset];
    if (next) setSelected(next.path);
  };
  const chooseSource = kind => {
    if (kind === 'turn') setSource({ kind, ...turnRange });
    else if (kind === 'base') setSource({ kind, base });
    else if (kind === 'commit') setSource({ kind, commit: history.commits[0]?.sha || 'HEAD' });
    else setSource({ kind: 'uncommitted' });
  };
  const chooseLayout = next => {
    setLayouts(current => ({ ...current, [narrow ? 'narrow' : 'wide']: next }));
    try { localStorage.setItem(narrow ? NARROW_LAYOUT_KEY : LAYOUT_KEY, next); } catch { /* per session */ }
  };
  const onKeyDown = event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || typing(event.target)) return;
    if (event.key === ']' || event.key === 'j') step(1);
    else if (event.key === '[' || event.key === 'k') step(-1);
    else if (event.key === 'Escape' && onClose) onClose();
    else return;
    event.preventDefault();
  };

  return (
    <section ref={paneRef} className="diff-pane" aria-label="Diff" aria-describedby={`${titleId}-keys`} tabIndex={-1} onKeyDown={onKeyDown}>
      <header className="diff-pane-header">
        <div className="diff-pane-heading">
          <h2>Diff</h2>
          <span className="diff-pane-folder" title={workspacePath}>{folderName}{history.branch ? ` · ${history.branch}` : ''}</span>
        </div>
        {onClose && <button type="button" className="diff-pane-close" aria-label="Close diff" onClick={onClose}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6" /></svg>
        </button>}
      </header>
      <div className="diff-pane-toolbar">
        <select aria-label="Diff source" value={source.kind} onChange={event => chooseSource(event.target.value)}>
          {turnRange && <option value="turn">This turn</option>}
          <option value="uncommitted">Uncommitted changes</option>
          <option value="base">Branch vs {base}</option>
          <option value="commit">A commit</option>
        </select>
        {source.kind === 'commit' && <select aria-label="Commit" className="diff-pane-commit" value={source.commit} onChange={event => setSource({ kind: 'commit', commit: event.target.value })}>
          {history.commits.length === 0 && <option value={source.commit}>{source.commit}</option>}
          {history.commits.map(commit => <option key={commit.sha} value={commit.sha}>{commit.shortSha} {commit.subject}</option>)}
        </select>}
        <div className="diff-pane-layout" role="group" aria-label="Diff layout">
          <button type="button" aria-pressed={layout === 'stacked'} onClick={() => chooseLayout('stacked')}>Unified</button>
          <button type="button" aria-pressed={layout === 'split'} onClick={() => chooseLayout('split')}>Split</button>
        </div>
      </div>
      <p id={`${titleId}-keys`} className="diff-pane-keys">Press ] or [ to move between files.</p>
      <div className="diff-pane-body">
        <nav className="diff-pane-files" aria-label="Files">
          {statusError && <p role="alert" className="diff-pane-note diff-pane-error">{statusError}</p>}
          {!status && !statusError && <p role="status" className="diff-pane-note">Loading changes…</p>}
          {status && files.length === 0 && <p className="diff-pane-note">{emptyMessage(source)}</p>}
          {status && files.length > 0 && <p className="diff-pane-count">{files.length === 1 ? '1 file' : `${files.length.toLocaleString()} files`}{status.truncated ? ' (list cut short)' : ''}</p>}
          {files.length > VIRTUAL_FILE_THRESHOLD
            ? <List className="diff-pane-file-list" role="list" aria-label="Changed files" rowComponent={VirtualFileRow} rowCount={files.length} rowHeight={FILE_ROW_HEIGHT} overscanCount={6}
              rowProps={{ files, selected, onSelect: setSelected }} />
            : files.length > 0 && <ul className="diff-pane-file-list" aria-label="Changed files">
              {files.map(entry => <li key={entry.path}><FileRow file={entry} selected={entry.path === selected} onSelect={setSelected} /></li>)}
            </ul>}
        </nav>
        <div className="diff-pane-main">
          {file && <div className="diff-pane-file-head">
            <span className="diff-pane-current" title={file.path}>{file.path}</span>
            <span className="diff-pane-position">{index + 1} / {files.length}</span>
            <button type="button" aria-label="Previous file" disabled={index <= 0} onClick={() => step(-1)}>‹</button>
            <button type="button" aria-label="Next file" disabled={index >= files.length - 1} onClick={() => step(1)}>›</button>
          </div>}
          {file && !diff && !diffError && <p role="status" className="diff-pane-note">Loading diff…</p>}
          {diffError && <p role="alert" className="diff-pane-note diff-pane-error">{diffError}</p>}
          {diff?.binary && <p className="diff-pane-note">Binary file: text diff unavailable.</p>}
          {diff && !diff.binary && (diff.patch
            ? <DiffView key={`${sourceKey}:${file.path}`} patch={diff.patch} file={file.path} truncated={diff.truncated} onComment={onComment} layout={layout} onLayoutChange={chooseLayout} hideToolbar fill />
            : <p className="diff-pane-note">No text changes.</p>)}
        </div>
      </div>
    </section>
  );
}
