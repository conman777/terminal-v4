import './KeyboardShortcutsSetting.css';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { subscribeEnvironment, getEnvironmentCacheScope } from '../utils/remoteEnvironments';
import { apiGet } from '../utils/api';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const tokens = value => Number(value || 0).toLocaleString('en-US');

function total(rows) {
  const count = rows.reduce((sum, row) => sum + (row.inputTokens || 0) + (row.outputTokens || 0), 0);
  const priced = rows.filter(row => Number.isFinite(row.costUsd));
  const cost = priced.reduce((sum, row) => sum + row.costUsd, 0);
  return `${tokens(count)} tokens${priced.length ? ` · $${cost.toFixed(2)}` : ''}`;
}

function AnnualUsage({ threads, now }) {
  const [selection, setSelection] = useState('');
  const currentYear = String(new Date(now).getUTCFullYear());
  const years = [...new Set(threads.flatMap(row => Object.keys(row.annualTokens || {})))]
    .filter(year => /^\d{4}$/.test(year) && year <= currentYear).sort().reverse();
  if (!years.length) return null;
  const year = years.includes(selection) ? selection : years[0];
  const models = new Map();
  let count = 0;
  let threadCount = 0;
  for (const row of threads) {
    const amount = row.annualTokens?.[year];
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const name = row.model || 'Unknown model';
    models.set(name, (models.get(name) || 0) + amount);
    count += amount;
    threadCount++;
  }
  const headline = `${tokens(count)} tokens across ${tokens(threadCount)} thread${threadCount === 1 ? '' : 's'}`;
  const report = `Terminal V4 · ${year} UTC\n${headline}\nBased on retained usage reports on one environment.\n`;
  return <section className="usage-year" aria-label="Annual usage">
    <header>
      <strong>Annual usage</strong>
      <label>Report year (UTC)
        <select value={year} onChange={event => setSelection(event.target.value)}>
          {years.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>
    </header>
    <strong aria-live="polite">{headline}</strong>
    <small>Retained reports on this environment, grouped by each thread’s current model. Model changes can affect attribution.</small>
    <ol>{[...models].sort((a, b) => b[1] - a[1]).map(([model, amount]) =>
      <li key={model}><span>{model}</span><span>{tokens(amount)} tokens</span></li>)}</ol>
    <a href={'data:text/plain;charset=utf-8,' + encodeURIComponent(report)} download={`v4-usage-${year}.txt`}>Download summary</a>
    <small>Includes the year and totals only. Excludes titles, model names, account details and costs.</small>
  </section>;
}

// Token use and cost per thread, as reported by each agent (Codex does not report cost).
const usageScope = () => JSON.stringify(getEnvironmentCacheScope());

export function UsageSummary({ now = Date.now() }) {
  const scope = useSyncExternalStore(subscribeEnvironment, usageScope);
  return <EnvironmentUsage key={scope} now={now} />;
}

function EnvironmentUsage({ now }) {
  const [threads, setThreads] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    apiGet('/api/structured/usage').then(data => setThreads(Array.isArray(data?.threads) ? data.threads : []))
      .catch(failure => setError(failure?.message || 'Usage could not be loaded.'));
  }, []);
  if (error) return <p role="alert">{error}</p>;
  if (!threads) return <p role="status">Loading usage…</p>;
  const recent = threads.filter(row => now - Date.parse(row.updatedAt) <= WEEK_MS);
  const sorted = [...threads].sort((a, b) => ((b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)));
  return (
    <div className="form-group session-settings-field usage-summary">
      <label>Usage</label>
      <div className="usage-summary-totals">
        <div><small>Last 7 days</small><strong>{total(recent)}</strong></div>
        <div><small>All time</small><strong>{total(threads)}</strong></div>
      </div>
      <small>Last 7 days includes lifetime totals of threads updated in that period.</small>
      <AnnualUsage threads={threads} now={now} />
      {threads.length === 0 ? <small>No usage reported yet. Claude Code and Codex report it after each reply.</small> : <table className="keyboard-shortcuts-table">
        <thead><tr><th scope="col">Thread</th><th scope="col">Tokens</th><th scope="col">Cost</th></tr></thead>
        <tbody>{sorted.map(row => <tr key={row.id}>
          <th scope="row">{row.title || 'Untitled'} <small>{row.provider}</small></th>
          <td>{tokens(row.inputTokens + row.outputTokens)}</td>
          <td>{Number.isFinite(row.costUsd) ? `$${row.costUsd.toFixed(2)}` : '—'}</td>
        </tr>)}</tbody>
      </table>}
      <small>Costs are the estimates Claude Code reports; Codex usage is billed through your OpenAI plan.</small>
    </div>
  );
}
