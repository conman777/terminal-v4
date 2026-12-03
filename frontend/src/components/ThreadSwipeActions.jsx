import './ThreadSwipe.css';
const ICON_PROPS = { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };

const ICONS = {
  Archive: <svg {...ICON_PROPS}><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" /></svg>,
  Unarchive: <svg {...ICON_PROPS}><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M12 16v-5m-2.5 2.5L12 11l2.5 2.5" /></svg>,
  'Wrap up': <svg {...ICON_PROPS}><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.8 2.8L16 9.5" /></svg>,
  'Bring back': <svg {...ICON_PROPS}><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></svg>,
  Later: <svg {...ICON_PROPS}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>,
  Pin: <svg {...ICON_PROPS}><path d="m16 3 5 5-4 1-3 5v4l-3-3-6 6 6-6-3-3h4l5-3z" /></svg>,
  Unpin: <svg {...ICON_PROPS}><path d="m16 3 5 5-4 1-3 5v4l-3-3-6 6 6-6-3-3h4l5-3z" /><path d="M3 3l18 18" /></svg>,
};

const slug = label => label.toLowerCase().replace(/\s+/g, '-');

// Swiping left shows an optional "Later" button and the end action; swiping right shows Pin. `onLater` gets the button's rectangle.
export default function ThreadSwipeActions({ side, endLabel, startLabel, onActivate, onLater }) {
  const label = side === 'end' ? endLabel : startLabel;
  if (!label) return null;
  const pair = side === 'end' && Boolean(onLater);
  return (
    <div className={`threads-swipe-action threads-swipe-action-${side}${pair ? ' threads-swipe-action-pair' : ''}`} data-action={slug(label)}>
      {pair && (
        <button type="button" data-action-id="later" onClick={event => onLater(event.currentTarget.getBoundingClientRect())}>
          <span className="threads-swipe-face">{ICONS.Later}<span>Later</span></span>
        </button>
      )}
      <button type="button" data-action-id={slug(label)} onClick={() => onActivate(side)}>
        <span className="threads-swipe-face">{ICONS[label]}<span>{label}</span></span>
      </button>
    </div>
  );
}
