import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { openDiffPane } from '../utils/diffPane';
import { ErrorBoundary } from './ErrorBoundary';
import { LazyDiffPane } from './LazyDiffPane';
import { WorkspacePanel } from './WorkspacePanel';
import './OrchestraResultsWall.css';

const DOT = { changes: 'done', report: 'done', look: 'done', running: 'running', failed: 'failed', skipped: 'waiting', waiting: 'waiting' };
const REPORT_FOOT = { none: 'No file changes recorded', unavailable: 'Couldn\u2019t read its changes', '': 'Finished' };
const SUM_UP_TEXT = 'Sum up what the team did, in a few lines.';

const Delta = ({ added, removed }) => <><span className="orw-add">+{added.toLocaleString()}</span><span className="orw-del">−{removed.toLocaleString()}</span></>;
const filesText = count => (count === 1 ? '1 file' : `${count} files`);

function WhereItChanged({ blocks }) {
  return (
    <div className="orw-map" role="img" aria-label={`Where it changed: ${blocks.map(block => block.label).join(', ')}`}>
      {blocks.map(block => (
        <div key={block.path || block.label} className={`orw-block is-${block.tone}`} title={block.path || block.label}
          style={{ left: `${block.x}%`, top: `${block.y}%`, width: `${block.w}%`, height: `${block.h}%` }}><span>{block.label}</span></div>
      ))}
      <span className="orw-tag">where it changed</span>
    </div>
  );
}

function KeyLines({ tile }) {
  return (
    <div className="orw-diff" role="img" aria-label={`Key lines changed, ${tile.lines.length} shown`}>
      {tile.lines.map((line, index) => <span key={index} className={`is-${line.kind}`}>{line.kind === 'add' ? '+' : '−'} {line.text}</span>)}
      {tile.moreLines > 0 && <span className="orw-more">+{tile.moreLines} more changed {tile.moreLines === 1 ? 'line' : 'lines'}</span>}
      <span className="orw-tag">key lines</span>
    </div>
  );
}

function Picture({ tile }) {
  if (tile.kind === 'running') {
    return (
      <div className="orw-lines is-live">
        <span>{tile.note || 'Starting…'}</span>
        {tile.steps > 0 && <span className="orw-muted">{tile.steps} {tile.steps === 1 ? 'step' : 'steps'} so far</span>}
      </div>
    );
  }
  if (tile.kind === 'failed' || tile.kind === 'skipped') {
    return (
      <div className="orw-lines">
        <span className="is-bad">{tile.error || (tile.kind === 'skipped' ? 'Skipped' : 'Stopped')}</span>
        {tile.kept && <span className="orw-muted">{tile.kept}</span>}
      </div>
    );
  }
  if (tile.kind === 'look') {
    return (
      <div className="orw-lines is-findings">
        {tile.findings.items.length ? tile.findings.items.map((item, index) => <span key={index}>● {item}</span>) : <span className="orw-muted">No report yet</span>}
        <span className="orw-tag">look-only</span>
      </div>
    );
  }
  if (tile.kind === 'report') return <div className="orw-lines"><span>{tile.headline || 'Finished with no report'}</span></div>;
  if (tile.kind === 'waiting') return <div className="orw-lines"><span className="orw-muted">Up next</span></div>;
  if (tile.view === 'loading') return <div className="orw-lines"><span className="orw-muted">Loading changes…</span></div>;
  return tile.view === 'diff' ? <KeyLines tile={tile} /> : <WhereItChanged blocks={tile.blocks} />;
}

function mergeText(tile) {
  if (tile.merge === 'merged') return { text: '✓ merged', tone: 'ok' };
  if (tile.merge === 'notMerged') return { text: 'Not merged', tone: 'warn' };
  return { text: 'Merge pending', tone: '' };
}

function Foot({ tile }) {
  if (tile.kind === 'changes' && tile.view !== 'loading') {
    const merge = mergeText(tile);
    return <div className="orw-foot"><Delta added={tile.added} removed={tile.removed} /><span>· {filesText(tile.fileCount)}</span><span className={`orw-merge ${merge.tone ? `is-${merge.tone}` : ''}`}>{merge.text}</span></div>;
  }
  if (tile.kind === 'changes') return <div className="orw-foot"><span>Reading the changes…</span></div>;
  if (tile.kind === 'look') {
    const { count, listed } = tile.findings;
    return <div className="orw-foot"><span>{listed ? `${count} ${count === 1 ? 'finding' : 'findings'}` : 'Report'} · 0 edits</span></div>;
  }
  if (tile.kind === 'report') return <div className="orw-foot"><span>{REPORT_FOOT[tile.changes]}</span></div>;
  if (tile.kind === 'running') return <div className="orw-foot"><span>Working</span></div>;
  if (tile.kind === 'failed') return <div className="orw-foot"><span className="orw-bad">Failed</span></div>;
  if (tile.kind === 'skipped') return <div className="orw-foot"><span>Skipped</span></div>;
  return <div className="orw-foot"><span>Not started</span></div>;
}

function TesterReports({ tiles }) {
  const counts = { PASS: 0, ISSUE: 0, BLOCKED: 0 };
  const issues = new Map();
  for (const { report, number } of tiles) {
    if (!report) continue;
    counts[report.status] += 1;
    if (report.status !== 'ISSUE') continue;
    const key = report.summary.toLowerCase();
    if (!issues.has(key)) issues.set(key, { summary: report.summary, tasks: [] });
    issues.get(key).tasks.push(number);
  }
  const classified = counts.PASS + counts.ISSUE + counts.BLOCKED;
  if (!classified) return null;
  return <section className="orw-reports" aria-label="Tester reports">
    <strong>Tester reports</strong>
    <div>{counts.PASS} passed · {counts.ISSUE} flagged · {counts.BLOCKED} blocked · {tiles.length - classified} unclassified</div>
    {[...issues.values()].map(({ summary, tasks }) => <div key={summary}>{summary} · {tasks.length > 1 ? 'Tasks' : 'Task'} {tasks.join(', ')}</div>)}
  </section>;
}

function Tile({ tile, selected, busy, workspacePath, onChoose, onOpenThread, onOpenDiff, onRetry, onMerge }) {
  const canDiff = tile.kind === 'changes' && tile.range && workspacePath;
  const actions = [
    tile.canMerge && onMerge && { label: 'Merge again', name: `Merge task ${tile.number} again`, run: () => onMerge(tile.index), solid: true },
    tile.canRetry && onRetry && { label: 'Retry', name: `Retry task ${tile.number}`, run: () => onRetry(tile.index), solid: true },
    canDiff && { label: 'Open diff', name: `Open the diff of task ${tile.number}`, run: () => onOpenDiff(tile.range), enabled: true },
    tile.sessionId && onOpenThread && { label: 'Open thread', name: `Open thread for task ${tile.number}`, run: () => onOpenThread(tile.sessionId), enabled: true },
  ].filter(Boolean);
  return (
    <li className={`orw-tile is-${tile.kind}${selected ? ' is-selected' : ''}`} data-kind={tile.kind}>
      <button type="button" className="orw-hit" aria-pressed={selected} aria-label={`Results of task ${tile.number}: ${tile.title}`} onClick={() => onChoose(tile)} />
      <div className="orw-head">
        <span className={`orc-dot is-${DOT[tile.kind]}`} aria-hidden="true" />
        <b className="orw-title">{tile.title}</b>
        {(tile.agent || tile.elapsed) && <span className="orw-who">
          {tile.agent && <span className="orw-agent">{tile.agent}</span>}
          {tile.elapsed && <span className="orw-time">{tile.agent ? '· ' : ''}{tile.elapsed}{tile.kind === 'running' ? '…' : ''}</span>}
        </span>}
      </div>
      <div className="orw-vis"><Picture tile={tile} /></div>
      <Foot tile={tile} />
      {actions.length > 0 && <div className="orw-actions">
        {actions.map(action => (
          <button key={action.label} type="button" aria-label={action.name} className={action.solid ? 'orc-btn' : 'orc-link-btn'} disabled={action.solid && busy} onClick={action.run}>{action.label}</button>
        ))}
      </div>}
    </li>
  );
}

// Under the board: one tile per task that turns into a picture of the task's work as it finishes, and the
// total of what has merged so far. Clicking a tile opens that task's detail, like clicking its panel.
export function OrchestraResultsWall({ tiles, totals, selectedKey, onSelect, workspacePath, busy = false, onOpenThread, onRetry, onMerge, onSumUp }) {
  const root = useRef(null);
  const [sheet, setSheet] = useState(null);
  const [sumUp, setSumUp] = useState({ sending: false, error: '' });
  const choose = tile => {
    onSelect?.(selectedKey === tile.key ? null : { key: tile.key, label: `Task ${tile.number} · ${tile.title}` });
    // The detail opens in the tree above the wall (or in the docked pane), so bring it into view.
    requestAnimationFrame(() => root.current?.closest('.orc-shell')?.querySelector(`[aria-label="Task ${tile.number} details"]`)?.scrollIntoView?.({ block: 'nearest' }));
  };
  const openDiff = range => { if (!openDiffPane({ workspacePath, turnRange: range })) setSheet(range); };
  const sendSumUp = async () => {
    setSumUp({ sending: true, error: '' });
    try { await onSumUp(SUM_UP_TEXT); setSumUp({ sending: false, error: '' }); } catch (error) { setSumUp({ sending: false, error: error?.message || 'That did not send. Try again.' }); }
  };
  const showBar = totals.taskCount > 0 || Boolean(onSumUp);
  return (
    <section className="orw" ref={root} aria-label="Task results">
      <TesterReports tiles={tiles} />
      <ul className="orw-grid">
        {tiles.map(tile => (
          <Tile key={tile.key} tile={tile} selected={selectedKey === tile.key} busy={busy} workspacePath={workspacePath} onChoose={choose}
            onOpenThread={onOpenThread} onOpenDiff={openDiff} onRetry={onRetry} onMerge={onMerge} />
        ))}
      </ul>
      {showBar && (
        <div className="orw-summary" role="group" aria-label="Merged so far">
          {totals.taskCount > 0 && <>
            <b>All merged so far</b>
            <span className="orw-totals"><Delta added={totals.added} removed={totals.removed} /><span>· {filesText(totals.fileCount)}</span></span>
          </>}
          {onSumUp && <button type="button" className="orc-btn" disabled={sumUp.sending} onClick={sendSumUp}>Ask lead to sum up</button>}
          {sumUp.error && <span className="orc-error" role="alert">{sumUp.error}</span>}
        </div>
      )}
      {sheet && createPortal(
        <WorkspacePanel kind="tools" forceSheet expanded label="Diff" onClose={() => setSheet(null)}>
          <ErrorBoundary name="diff"><LazyDiffPane workspacePath={workspacePath} turnRange={sheet} onClose={() => setSheet(null)} /></ErrorBoundary>
        </WorkspacePanel>,
        document.body,
      )}
    </section>
  );
}
