const ACTIONS = {
  snapshot: 'read', screenshot: 'took a screenshot of', console: 'checked the console of', wait: 'waited on',
  tabs: 'listed tabs', navigate: 'opened', back: 'went back on', forward: 'went forward on',
};

export function lookPlace(url) {
  try { const value = new URL(url); return `${value.host}${value.pathname === '/' ? '' : value.pathname}`; } catch { return ''; }
}

export function lookSentence(look) {
  const action = ACTIONS[look?.action] || 'looked at';
  const place = lookPlace(look?.url);
  return `${look?.agent || 'Agent'} ${action}${place && look?.action !== 'tabs' ? ` ${place}` : ''}`;
}

function ago(at, now) {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
}

/** What agents looked at without asking, so looking is never invisible. */
export default function BrowserAgentLooks({ looks, now = Date.now() }) {
  const rows = (Array.isArray(looks) ? looks : []).filter(row => Number.isFinite(row?.at)).slice(-5).reverse();
  if (!rows.length) return null;
  const [latest, ...older] = rows;
  const line = <><span>{lookSentence(latest)} without asking</span><span className="workspace-browser-looks-time">{ago(latest.at, now)}</span></>;
  return <div className="workspace-browser-looks" role="status" aria-label="Agent activity">
    {older.length ? <details><summary>{line}</summary><ul>{older.map(row => <li key={`${row.at}-${row.action}-${row.url}`}>{lookSentence(row)}<span className="workspace-browser-looks-time">{ago(row.at, now)}</span></li>)}</ul></details> : <p>{line}</p>}
  </div>;
}
