import { useEffect } from 'react';
import './ThreadSwipe.css';

const DEFAULT_MS = 5000;

export default function ThreadNotice({ notice, onDismiss }) {
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(onDismiss, notice.ms ?? DEFAULT_MS);
    return () => clearTimeout(timer);
  }, [notice, onDismiss]);
  if (!notice) return null;
  return (
    <div className="threads-undo" role="status">
      <span>{notice.message}</span>
      {notice.actionLabel && <button type="button" onClick={() => { notice.onAction?.(); onDismiss(); }}>{notice.actionLabel}</button>}
    </div>
  );
}
