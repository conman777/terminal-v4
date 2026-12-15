import { useId, useLayoutEffect, useRef } from 'react';
import { SETTLE, canFly } from '../utils/threadFlight';
import './ThreadsShelf.css';

export const THREAD_TABS = [
  { key: 'active', label: 'Active' },
  { key: 'later', label: 'Later' },
  { key: 'done', label: 'Done' },
];

// A number that rolls up or down when it changes. Fixed-width digits, so the tab never shifts.
export function RollingCount({ value }) {
  const wasRef = useRef(null);
  const nowRef = useRef(null);
  const previous = useRef(value);
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = value;
    const was = wasRef.current;
    if (from === value || !was || !nowRef.current || !canFly()) return;
    const direction = value > from ? 1 : -1;
    was.textContent = String(from);
    was.animate([{ transform: 'translateY(0)', opacity: 1 }, { transform: `translateY(${-75 * direction}%)`, opacity: 0 }], { duration: 200, easing: SETTLE, fill: 'forwards' })
      .finished.then(() => { was.textContent = ''; }, () => {});
    nowRef.current.animate([{ transform: `translateY(${75 * direction}%)`, opacity: 0 }, { transform: 'translateY(0)', opacity: 1 }], { duration: 200, easing: SETTLE });
  }, [value]);
  return (
    <span className="rolling-count" aria-hidden="true">
      <span ref={nowRef}>{value}</span>
      <span ref={wasRef} className="rolling-count-was" />
    </span>
  );
}

// Active · Later · Done. Stays put at the top of the thread list; arrow keys move between tabs.
export default function ThreadTabs({ tab, onChange, counts, dueSoon = false, panelId }) {
  const baseId = useId();
  const listRef = useRef(null);
  const onKeyDown = event => {
    const index = THREAD_TABS.findIndex(item => item.key === tab);
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: THREAD_TABS.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = THREAD_TABS[(next + THREAD_TABS.length) % THREAD_TABS.length];
    onChange(target.key);
    listRef.current?.querySelector(`[data-thread-tab="${target.key}"]`)?.focus();
  };
  return (
    <div ref={listRef} className="thread-tabs" role="tablist" aria-label="Thread lists" onKeyDown={onKeyDown}>
      {THREAD_TABS.map(({ key, label }) => {
        const selected = tab === key;
        const count = counts[key] ?? 0;
        return (
          <button key={key} type="button" role="tab" id={`${baseId}-${key}`} className="thread-tab" data-thread-tab={key}
            aria-selected={selected} aria-controls={selected ? panelId : undefined} tabIndex={selected ? 0 : -1}
            aria-label={`${label}, ${count} ${count === 1 ? 'thread' : 'threads'}${key === 'later' && dueSoon ? ', one is due back within the hour' : ''}`}
            onClick={() => onChange(key)}>
            <span className="thread-tab-label">{label}</span>
            <RollingCount value={count} />
            {key === 'later' && dueSoon && <span className="thread-tab-due" aria-hidden="true" />}
          </button>
        );
      })}
    </div>
  );
}
