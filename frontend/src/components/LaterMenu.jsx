import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { laterChoices, laterSeconds, parsePickedTime, pickedTimeBounds, toLocalInputValue } from '../utils/snoozeChoices';
import './ThreadSwipe.css';

// The small "Later" menu: a few quick times and a date-and-time picker. It reports seconds measured at click time.
export default function LaterMenu({ anchor, onChoose, onClose, touch = false }) {
  const menuRef = useRef(null);
  const [view, setView] = useState('list');
  const [picked, setPicked] = useState('');
  const [error, setError] = useState('');
  const opened = useMemo(() => new Date(), []);
  const choices = useMemo(() => laterChoices(opened), [opened]);
  const bounds = useMemo(() => pickedTimeBounds(opened), [opened]);

  useEffect(() => {
    const menu = menuRef.current;
    const rect = menu.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0;
    const top = viewport?.offsetTop || 0;
    const width = viewport?.width || window.innerWidth;
    const height = viewport?.height || window.innerHeight;
    menu.style.left = `${Math.max(left + 8, Math.min(anchor.x, left + width - rect.width - 8))}px`;
    menu.style.top = `${Math.max(top + 8, Math.min(anchor.y, top + height - rect.height - 8))}px`;
  }, [anchor, view]);

  useEffect(() => {
    menuRef.current?.querySelector('button, input')?.focus();
  }, [view]);

  useEffect(() => {
    const dismiss = event => { if (!menuRef.current?.contains(event.target)) onClose(); };
    // The row that owns the Later button scrolls a little when a click brings the button into view; that is not the user leaving.
    const dismissOnScroll = event => { if (!menuRef.current?.contains(event.target) && !event.target.closest?.('.threads-swipe')) onClose(); };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('scroll', dismissOnScroll, true);
    const dismissOnResize = () => onClose();
    window.addEventListener('resize', dismissOnResize);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('scroll', dismissOnScroll, true);
      window.removeEventListener('resize', dismissOnResize);
    };
  }, [onClose]);

  const openPicker = () => {
    setPicked(toLocalInputValue(new Date(opened.getTime() + 3 * 3600 * 1000)));
    setError('');
    setView('pick');
  };

  const submitPicked = event => {
    event.preventDefault();
    try {
      onChoose(parsePickedTime(picked, Date.now()));
    } catch (failure) {
      setError(failure.message);
    }
  };

  const onKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); return; }
    if (view !== 'list') return;
    const buttons = [...event.currentTarget.querySelectorAll('button')];
    const index = buttons.indexOf(document.activeElement);
    const next = { ArrowDown: (index + 1) % buttons.length, ArrowUp: (index + buttons.length - 1) % buttons.length, Home: 0, End: buttons.length - 1 }[event.key];
    if (next !== undefined) { event.preventDefault(); buttons[next].focus(); }
  };

  return createPortal(
    <div
      ref={menuRef}
      className={`threads-later-menu${touch ? ' threads-later-menu-touch' : ''}`}
      data-swipe-keepopen
      role={view === 'list' ? 'menu' : 'group'}
      aria-label={view === 'list' ? 'Bring it back' : 'Pick a time'}
      style={{ left: anchor.x, top: anchor.y }}
      onKeyDown={onKeyDown}
    >
      {view === 'list' ? <>
        <div className="threads-later-heading">Bring it back</div>
        {choices.map(choice => (
          <button key={choice.id} type="button" role="menuitem" onClick={() => onChoose(laterSeconds(choice, Date.now()))}>
            <span>{choice.label}</span><small>{choice.detail}</small>
          </button>
        ))}
        <button type="button" role="menuitem" onClick={openPicker}><span>Pick a time…</span></button>
      </> : (
        <form className="threads-later-picker" onSubmit={submitPicked} noValidate>
          <label htmlFor="threads-later-time">Bring it back at</label>
          <input id="threads-later-time" type="datetime-local" value={picked} min={bounds.min} max={bounds.max} required
            aria-invalid={error ? true : undefined} onChange={event => { setPicked(event.target.value); setError(''); }} />
          {error && <p role="alert">{error}</p>}
          <div className="threads-later-actions">
            <button type="button" onClick={() => { setError(''); setView('list'); }}>Back</button>
            <button type="submit" className="primary">Set</button>
          </div>
        </form>
      )}
    </div>, document.body
  );
}
