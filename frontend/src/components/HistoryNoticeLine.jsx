import { useHistoryNotice } from '../contexts/TerminalSessionContext';

export function HistoryNoticeLine({ className = 'pro-empty-state' }) {
  const text = useHistoryNotice();
  return text ? <div className={className} role="status">{text}</div> : null;
}
