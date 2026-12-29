import './KeyboardShortcutsSetting.css';
import './StorageSummary.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, apiPost } from '../utils/api';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(bytes) {
  let value = Math.max(0, Number(bytes) || 0);
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) { value /= 1000; unit += 1; }
  const text = unit === 0 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
  return `${text} ${UNITS[unit]}`;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function CleanupPreview({ items }) {
  const eligible = items.reduce((sum, item) => sum + item.bytes, 0);
  const count = items.reduce((sum, item) => sum + item.files, 0);
  return (
    <div className="storage-preview">
      <small>Estimated cleanup</small>
      <strong>{count ? `${formatBytes(eligible)} in ${plural(count, 'file')}` : 'No old files eligible'}</strong>
      {count > 0 && <ul>{items.map(item => (
        <li key={item.id}><span>{item.label}</span><span>{plural(item.files, 'file')} · {formatBytes(item.bytes)}</span></li>
      ))}</ul>}
      <small>Cleanup checks all accounts again when it runs. Old task history and merged worktrees are checked separately and excluded from this estimate.</small>
    </div>
  );
}

// How much disk space the server's saved data uses, and a button to trim what is safe to trim.
export function StorageSummary() {
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [outcome, setOutcome] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(async () => {
    try {
      const data = await apiGet('/api/system/storage');
      if (!Array.isArray(data?.categories)) throw new Error('Storage sizes could not be loaded.');
      if (mounted.current) { setReport(data); setError(''); }
    } catch (failure) {
      if (mounted.current) setError(failure?.message || 'Storage sizes could not be loaded.');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const cleanUp = async () => {
    setCleaning(true);
    setError('');
    setOutcome('');
    try {
      const result = await apiPost('/api/system/storage/cleanup');
      if (!mounted.current) return;
      setOutcome(result?.removedFiles > 0
        ? `Freed ${formatBytes(result.freedBytes)} (${plural(result.removedFiles, 'file')}).`
        : 'Nothing to clean up.');
      await load();
    } catch (failure) {
      if (mounted.current) setError(failure?.message || 'Cleanup failed.');
    } finally {
      if (mounted.current) setCleaning(false);
    }
  };

  if (!report) return error ? <p role="alert">{error}</p> : <p role="status">Measuring storage…</p>;
  const rows = report.categories.filter(row => row.bytes > 0).sort((a, b) => b.bytes - a.bytes);
  const { disk, teamWorktrees, cleanupPreview } = report;
  const lowSpace = disk?.totalBytes > 0 && (disk.availableBytes < 5_000_000_000 || disk.availableBytes / disk.totalBytes < 0.05);
  return (
    <div className="form-group session-settings-field storage-summary">
      <label>Storage</label>
      <div className="storage-overview">
        <div><small>Total used</small><strong>{formatBytes(report.totalBytes)}</strong></div>
        {disk?.totalBytes > 0 && <div>
          <small>Server data drive</small>
          <strong>{formatBytes(disk.availableBytes)} of {formatBytes(disk.totalBytes)} available</strong>
        </div>}
      </div>
      {lowSpace && <p role="alert">Low disk space. Free up space on the server before starting large jobs.</p>}
      <table className="keyboard-shortcuts-table">
        <thead><tr><th scope="col">Kind of data</th><th scope="col">Size</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>
          <th scope="row">{row.label}</th>
          <td>{formatBytes(row.bytes)}</td>
        </tr>)}</tbody>
      </table>
      {teamWorktrees?.length > 0 && <details className="storage-team">
        <summary>Your largest team worktrees</summary>
        <ul>{teamWorktrees.map((tree, index) => (
          <li key={index}><span>{tree.project} · Task {tree.task} · {tree.title}</span><span>{formatBytes(tree.bytes)}</span></li>
        ))}</ul>
        <small>These working copies are included in Git worktrees and checkpoints.</small>
      </details>}
      {Array.isArray(cleanupPreview) && <CleanupPreview items={cleanupPreview} />}
      <div className="storage-summary-actions">
        <button type="button" onClick={cleanUp} disabled={cleaning}>{cleaning ? 'Cleaning up…' : 'Clean up now'}</button>
        {outcome && <span role="status">{outcome}</span>}
      </div>
      {error && <p role="alert">{error}</p>}
      <small>Clean up now applies the automatic retention rules immediately. Conversations, terminal history, accounts and unmerged team work are kept.</small>
    </div>
  );
}
