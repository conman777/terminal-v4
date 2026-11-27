import './OrchestraIdeasButton.css';

export function IdeasBulbIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <path d="M8 1.8a4.3 4.3 0 0 0-2.6 7.7c.5.4.8 1 .8 1.6v.4h3.6v-.4c0-.6.3-1.2.8-1.6A4.3 4.3 0 0 0 8 1.8ZM6.4 13.6h3.2" />
    </svg>
  );
}

export function OrchestraIdeasButton({ count = 0, open = false, onClick, compact = false, className = '' }) {
  return (
    <button
      type="button"
      className={`orc-ideas-trigger${open ? ' is-open' : ''}${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      aria-pressed={open}
      aria-label={count > 0 ? `Ideas (${count})` : 'Ideas'}
      title="Project ideas pad"
      onClick={onClick}
    >
      <IdeasBulbIcon size={14} />
      <span>Ideas</span>
      {count > 0 && <span className="orc-ideas-trigger-badge">{count}</span>}
    </button>
  );
}
