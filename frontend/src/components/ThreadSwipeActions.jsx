import './ThreadSwipe.css';
const ICON_PROPS = { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };

const ICONS = {
  Archive: <svg {...ICON_PROPS}><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" /></svg>,
  Unarchive: <svg {...ICON_PROPS}><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M12 16v-5m-2.5 2.5L12 11l2.5 2.5" /></svg>,
  Settle: <svg {...ICON_PROPS}><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.8 2.8L16 9.5" /></svg>,
  Pin: <svg {...ICON_PROPS}><path d="m16 3 5 5-4 1-3 5v4l-3-3-6 6 6-6-3-3h4l5-3z" /></svg>,
  Unpin: <svg {...ICON_PROPS}><path d="m16 3 5 5-4 1-3 5v4l-3-3-6 6 6-6-3-3h4l5-3z" /><path d="M3 3l18 18" /></svg>,
};

export default function ThreadSwipeActions({ side, endLabel, startLabel, onActivate }) {
  const label = side === 'end' ? endLabel : startLabel;
  if (!label) return null;
  return (
    <div className={`threads-swipe-action threads-swipe-action-${side}`} data-action={label.toLowerCase()}>
      <button type="button" onClick={() => onActivate(side)}>
        {ICONS[label]}
        <span>{label}</span>
      </button>
    </div>
  );
}
