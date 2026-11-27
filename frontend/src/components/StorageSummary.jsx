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
  return (
    <div className="form-group session-settings-field storage-summary">
      <label>Storage</label>
      <div className="storage-summary-total"><small>Total used</small><strong>{formatBytes(report.totalBytes)}</strong></div>
      <table className="keyboard-shortcuts-table">
        <thead><tr><th scope="col">Kind of data</th><th scope="col">Size</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>
          <th scope="row">{row.label}</th>
          <td>{formatBytes(row.bytes)}</td>
        </tr>)}</tbody>
      </table>
      <div className="storage-summary-actions">
        <button type="button" onClick={cleanUp} disabled={cleaning}>{cleaning ? 'Cleaning up…' : 'Clean up now'}</button>
        {outcome && <span role="status">{outcome}</span>}
      </div>
      {error && <p role="alert">{error}</p>}
      <small>Old finished task runs, screenshots and recordings, abandoned transfers and leftovers from crashes are removed automatically, and Clean up now does it right away. Conversations, terminal history, accounts and unmerged team work are never removed.</small>
    </div>
  );
}
