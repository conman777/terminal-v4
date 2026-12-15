import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppAppearance } from '../utils/appCardPreferences';
import { APP_COLORS, APP_GLYPH_KEYS, APP_GLYPH_LABELS, glyphPath, resolveAppAppearance } from '../utils/appCards';
import { normalizeProjectPath } from '../utils/projectPaths';
import { useProjectAppearanceInfo } from '../utils/projectIcon';
import { projectSwipePlan } from '../utils/projectSwipe';
import { shelfTimeBadge } from '../utils/threadShelf';
import { useSwipeRow } from '../hooks/useSwipeRow';
import LaterMenu from './LaterMenu';
import ThreadSwipeActions from './ThreadSwipeActions';
import './AppCards.css';

export function useAppCardLook(card) {
  const { appearance, setAppearance } = useAppAppearance();
  const info = useProjectAppearanceInfo(card.noProject ? '' : card.projectPath);
  const override = appearance[normalizeProjectPath(card.projectPath)];
  const look = resolveAppAppearance({ path: card.projectPath || card.key, name: card.projectName, override, kind: info?.kind });
  return { ...look, override, iconUrl: override?.glyph ? '' : info?.iconUrl || '', setAppearance };
}

function Glyph({ name }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: glyphPath(name) }} />;
}

export function AppGlyph({ glyph, iconUrl = '', noProject = false, size = 24 }) {
  return <span className={`app-tile${noProject ? ' app-tile-empty' : ''}`} style={{ width: size, height: size }} aria-hidden="true">
    {iconUrl && !noProject ? <img src={iconUrl} alt="" draggable={false} /> : <Glyph name={noProject ? 'generic' : glyph} />}
  </span>;
}

const spinner = <svg className="app-spinner" width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" opacity=".25" />
  <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
</svg>;

export function AppCounters({ needs = 0, working = 0 }) {
  if (!needs && !working) return null;
  return <span className="app-counters">
    {needs > 0 && <span className="app-counter app-counter-need" role="img" aria-label={`${needs} waiting on you`} title={`${needs} waiting on you`}>
      <span className="app-counter-dot" aria-hidden="true" /><span aria-hidden="true">{needs}</span>
    </span>}
    {working > 0 && <span className="app-counter app-counter-work" role="img" aria-label={`${working} working`} title={`${working} working`}>
      {spinner}<span aria-hidden="true">{working}</span>
    </span>}
  </span>;
}

const MONITOR = <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>;

// Plain text for this device; a coloured pill when the thread lives on another computer.
export function MachineTag({ name, color = '' }) {
  if (!color) return <span className="app-machine app-machine-home" title={name}>{name}</span>;
  return <span className="app-machine app-machine-remote" style={{ '--machine-c': color }} title={`Runs on ${name}`}>{MONITOR}<span>{name}</span></span>;
}

function CustomizeMenu({ name, look, anchor, onClose, onRemove }) {
  const ref = useRef(null);
  const { override, setAppearance } = look;
  const path = look.path;
  useLayoutEffect(() => {
    const menu = ref.current;
    const rect = anchor.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.right - box.width, window.innerWidth - box.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - box.height - 8))}px`;
    menu.querySelector('button')?.focus();
  }, [anchor]);
  useEffect(() => {
    const dismiss = event => { if (!ref.current?.contains(event.target) && !anchor.contains(event.target)) onClose(false); };
    const scroll = event => { if (!ref.current?.contains(event.target)) onClose(false); };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', () => onClose(true), { once: true });
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('scroll', scroll, true); };
  }, [anchor, onClose]);
  return createPortal(
    <div ref={ref} className="app-customize" role="dialog" aria-label={`Customize ${name}`}
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); } }}>
      <div className="app-customize-title">Colour</div>
      <div className="app-customize-swatches">
        {APP_COLORS.map(color => <button key={color} type="button" className="app-swatch" style={{ '--swatch': color }} aria-label={`Colour ${color}`}
          aria-pressed={look.color.toLowerCase() === color} onClick={() => setAppearance(path, { ...override, color })} />)}
      </div>
      <div className="app-customize-title">Icon</div>
      <div className="app-customize-glyphs">
        {APP_GLYPH_KEYS.map(key => <button key={key} type="button" className="app-glyph-choice" aria-label={APP_GLYPH_LABELS[key]} title={APP_GLYPH_LABELS[key]}
          aria-pressed={look.glyph === key && !look.iconUrl} onClick={() => setAppearance(path, { ...override, glyph: key })}>
          <Glyph name={key} />
        </button>)}
      </div>
      <button type="button" className="app-customize-reset" disabled={!override} onClick={() => { setAppearance(path, null); onClose(true); }}>Use automatic colour and icon</button>
      {onRemove && <button type="button" className="app-customize-reset app-customize-remove" aria-label={`Remove ${name} from sidebar`} onClick={() => { onClose(false); onRemove(); }}>Remove from sidebar</button>}
    </div>, document.body);
}

export function AppCardHeading({ card, look, expanded, onToggle, onAdd, onRemove, variant = 'sidebar', toggleRef, children }) {
  const [menuAnchor, setMenuAnchor] = useState(null);
  const moreRef = useRef(null);
  const closeMenu = useCallback(restoreFocus => {
    setMenuAnchor(null);
    if (restoreFocus) moreRef.current?.focus();
  }, []);
  const name = card.projectName;
  const canCustomize = !card.noProject && Boolean(card.projectPath);
  return (
    <div className={`app-card-heading app-card-heading-${variant}`}
      onClick={event => { if (!event.target.closest('button')) onToggle(); }}>
      <button type="button" className="app-card-toggle" ref={toggleRef} aria-expanded={expanded} aria-label={name} onClick={onToggle}>
        <AppGlyph glyph={look.glyph} iconUrl={look.iconUrl} noProject={card.noProject} size={variant === 'drawer' ? 28 : 24} />
        <span className="app-card-name" title={card.projectPath || name}>{name}</span>
      </button>
      <AppCounters needs={card.needs} working={card.working} />
      {!expanded && <span className="app-card-count" role="img" aria-label={`${card.threadCount} ${card.threadCount === 1 ? 'thread' : 'threads'}`}><span aria-hidden="true">{card.threadCount}</span></span>}
      <span className="app-card-actions">
        {onAdd && <button type="button" className="app-card-action app-card-add" aria-label={`Start thread in ${name}`} title={`New thread in ${name}`} onClick={onAdd}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
        </button>}
        {canCustomize && <button type="button" ref={moreRef} className="app-card-action app-card-more" aria-label={`Customize ${name}`} title={onRemove ? 'Colour, icon and remove' : 'Colour and icon'}
        aria-haspopup="dialog" aria-expanded={Boolean(menuAnchor)} onClick={() => setMenuAnchor(menuAnchor ? null : moreRef.current)}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg>
        </button>}
      </span>
      {menuAnchor && <CustomizeMenu name={name} look={{ ...look, path: card.projectPath }} anchor={menuAnchor} onClose={closeMenu} onRemove={onRemove} />}
      {children}
    </div>
  );
}

const threadCount = count => `${count} ${count === 1 ? 'thread' : 'threads'}`;

// Runs one change on several threads at once and returns the ids it worked for.
async function updateThreads(ids, change, onUpdateThreadMetadata) {
  const results = await Promise.allSettled(ids.map(id => onUpdateThreadMetadata(id, change)));
  return ids.filter((_, index) => results[index].status === 'fulfilled' && results[index].value !== false);
}

// The heading of a project card swipes like a thread row: Later snoozes, and Wrap up (also a full swipe) settles, every
// thread in the project that could be swiped that way on its own. One Undo puts them all back.
function SwipeableAppCardHeading({ card, sessions, onUpdateThreadMetadata, onNotice, variant, ...heading }) {
  const plan = useMemo(() => projectSwipePlan(sessions, onUpdateThreadMetadata), [sessions, onUpdateThreadMetadata]);
  const [laterAnchor, setLaterAnchor] = useState(null);
  const [pending, setPending] = useState(false);
  const left = done => sessions.length - done.length;
  const apply = async (ids, change, describe, undoChange) => {
    setPending(true);
    let done = [];
    try { done = await updateThreads(ids, change, onUpdateThreadMetadata); } finally { setPending(false); }
    if (done.length === 0) {
      onNotice?.({ message: `Could not change the threads in ${card.projectName}. Try again.`, ms: 8000 });
      return false;
    }
    const rest = left(done);
    onNotice?.({ message: `${describe(done.length)}${rest > 0 ? ` · ${rest} still active` : ''}`, actionLabel: 'Undo', ms: 5000,
      onAction: () => updateThreads(done, undoChange, onUpdateThreadMetadata) });
    return true;
  };
  const wrapUp = () => apply(plan.settle, { settled: true }, count => `Wrapped up ${threadCount(count)}`, { settled: false });
  const sendLater = seconds => apply(plan.later, { snoozeForSeconds: seconds },
    count => `${threadCount(count)} back later · ${shelfTimeBadge(Date.now() + seconds * 1000)}`, { wakeSnooze: true });
  const swipe = useSwipeRow({
    enabled: !pending && !laterAnchor,
    mouse: true,
    canEnd: plan.settle.length > 0,
    canStart: false,
    endWidth: plan.width,
    resetKey: `${card.key}|${plan.settle.join(',')}|${plan.later.join(',')}`,
    endDestination: 'done',
    onCommit: side => (side === 'end' ? wrapUp() : false),
  });
  const chooseLater = seconds => {
    setLaterAnchor(null);
    if (swipe.phase === 'open') swipe.activate('end', () => sendLater(seconds), 'later');
    else sendLater(seconds);
  };
  return (
    <div ref={swipe.shellRef} className="threads-swipe app-card-swipe" data-swipeable={plan.settle.length > 0 || undefined} data-phase={swipe.phase} data-armed={swipe.armed || undefined} data-shake={swipe.shake || undefined}>
      <AppCardHeading card={card} variant={variant} {...heading}>
        {swipe.phase !== 'idle' && swipe.side && <ThreadSwipeActions side={swipe.side} endLabel="Wrap up" startLabel={null} onActivate={swipe.activate}
          onLater={plan.later.length > 0 ? rect => setLaterAnchor({ x: rect.left, y: rect.bottom + 4 }) : undefined} />}
      </AppCardHeading>
      {laterAnchor && <LaterMenu anchor={laterAnchor} touch={variant === 'drawer'} onChoose={chooseLater} onClose={() => setLaterAnchor(null)} />}
    </div>
  );
}

// One card per app: coloured edge, heading with counters, and the thread rows (children) when open.
// Pass `sessions` and `onUpdateThreadMetadata` to let the heading be swiped like a thread row.
export function AppCard({ card, expanded, onToggle, onAdd, onRemove, variant = 'sidebar', toggleRef, sessions, onUpdateThreadMetadata, onNotice, children }) {
  const look = useAppCardLook(card);
  const heading = { card, look, expanded, onToggle, onAdd, onRemove, variant, toggleRef };
  return <section className={`app-card app-card-${variant}${card.noProject ? ' app-card-no-project' : ''}`} style={{ '--app-c': card.noProject ? 'var(--text-muted)' : look.color }} aria-label={card.projectName}>
    {sessions && onUpdateThreadMetadata
      ? <SwipeableAppCardHeading {...heading} sessions={sessions} onUpdateThreadMetadata={onUpdateThreadMetadata} onNotice={onNotice} />
      : <AppCardHeading {...heading} />}
    {expanded && children}
  </section>;
}
