import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import './WorkspacePanel.css';

const RAIL_WIDTH = 40;
const SETTLE_MS = 280;
const glide = t => 1 - (1 - t) ** 3;

function reducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) || typeof window.requestAnimationFrame !== 'function';
}

// Navigation always keeps its 40px rail. Dragging its edge past the narrowest width, or toggling it, moves the edge
// frame by frame between open and the rail; below the narrowest width the contents keep that layout and
// --workspace-panel-closedness (0 open, 1 on the rail) says how far they have slid under the rail.
// onMorphChange(true) keeps the contents mounted while the panel is between the two.
export const WorkspacePanel = forwardRef(function WorkspacePanel({ kind, collapsed = false, expanded = false, forceSheet = false, covered = false, reserveSpace, label, onClose, onResize, onToggleCollapsed, onMorphChange, children }, ref) {
  const tools = kind === 'tools';
  const storageKey = `terminal-workspace-${kind}-width`;
  const defaultWidth = tools ? 540 : 304;
  const [preferredWidth, setPreferredWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(storageKey));
      return Number.isFinite(saved) && saved >= 208 ? saved : defaultWidth;
    } catch { return defaultWidth; }
  });
  const [availableWidth, setAvailableWidth] = useState(window.innerWidth);
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 980px)').matches);
  const [resizing, setResizing] = useState(false);
  const [motion, setMotion] = useState(null);
  const root = useRef(null), drag = useRef(null), tween = useRef(null), live = useRef({});
  const sheet = tools && (forceSheet || narrow);
  const closable = !tools && typeof onToggleCollapsed === 'function';
  const minimum = tools ? 360 : RAIL_WIDTH + 224;
  const maximum = Math.max(minimum, Math.min(Math.floor(availableWidth * .7), availableWidth - (reserveSpace ?? (tools ? 360 : 640))));
  const width = Math.min(maximum, Math.max(minimum, preferredWidth));
  const shown = motion ? motion.width : collapsed ? RAIL_WIDTH : width;
  // While moving, the contents keep one layout (`full` wide) and slide under the rail instead of reflowing.
  const full = motion?.full ?? minimum;
  const morphing = closable && Boolean(motion) && shown < full;
  const closedness = Math.max(0, Math.min(1, (full - shown) / (full - RAIL_WIDTH)));
  live.current = { minimum, maximum, width, collapsed, closable, onToggleCollapsed, onMorphChange };
  const panelLabel = label || 'Browser panel';
  const resizerLabel = label ? `Resize ${label}` : (tools ? 'Resize browser panel' : 'Resize navigation');
  const backdropLabel = label ? `Close ${label} backdrop` : 'Close browser backdrop';

  // Glides the edge from `from` to `target` (the rail or an open width), then flips collapsed if that changed and lets the
  // contents go back to a single layout.
  const settle = useRef(null);
  settle.current = (from, target, { fromRail, mounted, full: layout }) => {
    const { onToggleCollapsed: toggle, onMorphChange: morph } = live.current;
    const finish = () => {
      tween.current = null;
      if ((target === RAIL_WIDTH) !== fromRail) toggle?.();
      if (mounted) morph?.(false);
      setMotion(null);
    };
    if (from === target || reducedMotion()) { finish(); return; }
    let started = null;
    const step = now => {
      started ??= now;
      const t = Math.min(1, (now - started) / SETTLE_MS);
      setMotion({ width: from + (target - from) * glide(t), settling: true, full: layout });
      if (t < 1) tween.current = requestAnimationFrame(step);
      else finish();
    };
    tween.current = requestAnimationFrame(step);
  };

  // Opens or closes navigation with the same glide as letting go of a drag. Returns false when the caller should just
  // flip the state itself (no rail, or reduced motion).
  const glideToggle = useRef(null);
  glideToggle.current = () => {
    const { closable: canClose, collapsed: closed, width: open, onMorphChange: morph } = live.current;
    if (!canClose || reducedMotion()) return false;
    if (drag.current || tween.current) return true;
    morph?.(true);
    const from = closed ? RAIL_WIDTH : open;
    setMotion({ width: from, settling: true, full: open });
    settle.current(from, closed ? open : RAIL_WIDTH, { fromRail: closed, mounted: true, full: open });
    return true;
  };
  useImperativeHandle(ref, () => ({ toggleCollapsed: () => glideToggle.current() }), []);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 980px)');
    const measure = () => {
      setAvailableWidth(root.current?.parentElement?.getBoundingClientRect().width || window.innerWidth);
      setNarrow(query.matches);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (root.current?.parentElement) observer?.observe(root.current.parentElement);
    query.addEventListener?.('change', measure);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); query.removeEventListener?.('change', measure); window.removeEventListener('resize', measure); };
  }, []);

  useEffect(() => {
    try { localStorage.setItem(storageKey, String(preferredWidth)); } catch { /* Layout remains usable without preference storage. */ }
  }, [preferredWidth, storageKey]);
  const moving = Boolean(motion);
  useEffect(() => { onResize?.(); }, [shown, moving, expanded, collapsed, sheet, onResize]);

  useEffect(() => {
    const move = event => {
      const current = drag.current;
      if (!current) return;
      event.preventDefault();
      const { minimum: least, maximum: most, onMorphChange: morph } = live.current;
      const delta = (event.clientX - current.x) * (tools ? -1 : 1);
      const next = Math.min(most, Math.max(current.closable ? RAIL_WIDTH : least, current.width + delta));
      if (!current.closable) { setPreferredWidth(next); return; }
      current.last = next;
      if (!current.mounted && (current.fromRail ? next > RAIL_WIDTH + 4 : next < least)) { current.mounted = true; morph?.(true); }
      setMotion({ width: next });
    };
    const end = () => {
      const current = drag.current;
      if (!current) return;
      drag.current = null;
      setResizing(false);
      if (!current.closable) return;
      const { minimum: least } = live.current;
      const released = current.last ?? current.width;
      const target = released >= least ? released : released >= (least + RAIL_WIDTH) / 2 ? least : RAIL_WIDTH;
      if (target !== RAIL_WIDTH) setPreferredWidth(target);
      settle.current(released, target, current);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
    return () => {
      if (tween.current || drag.current?.mounted) live.current.onMorphChange?.(false);
      cancelAnimationFrame(tween.current); document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', end); document.removeEventListener('pointercancel', end); };
  }, [tools]);

  useEffect(() => {
    if (!sheet || covered || !root.current) return;
    const previous = [];
    for (let branch = root.current; branch?.parentElement; branch = branch.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling === branch || sibling.classList.contains('workspace-panel-backdrop') || !(sibling instanceof HTMLElement)) continue;
        previous.push([sibling, sibling.hasAttribute('inert')]);
        sibling.setAttribute('inert', '');
      }
      if (branch.parentElement === document.body) break;
    }
    const focus = () => {
      if (root.current && (!root.current.contains(document.activeElement) || document.activeElement === root.current)) {
        const control = [...root.current.querySelectorAll('button:not(:disabled), input:not(:disabled), summary')].find(element => element.getClientRects().length);
        (control || root.current).focus();
      }
    };
    focus();
    const observer = new MutationObserver(focus);
    observer.observe(root.current, { childList: true, subtree: true });
    return () => { observer.disconnect(); for (const [element, wasInert] of previous) if (!wasInert) element.removeAttribute('inert'); };
  }, [sheet, covered]);

  function key(event) {
    if (!sheet || covered) return;
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose?.(); }
    if (event.key !== 'Tab') return;
    const elements = [...root.current.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]')]
      .filter(element => element.getClientRects().length && !element.closest('[inert]'));
    const first = elements[0], last = elements.at(-1);
    if (!first) { event.preventDefault(); root.current.focus(); }
    else if (document.activeElement === root.current) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }

  return <>
    {sheet && !covered && <button className="workspace-panel-backdrop" type="button" tabIndex={-1} aria-label={backdropLabel} onClick={onClose} />}
    <div ref={root} className={`workspace-panel workspace-panel-${kind}${collapsed ? ' collapsed' : ''}${expanded ? ' expanded' : ''}${sheet ? ' sheet' : ''}${morphing ? ' is-morphing' : ''}`}
      style={{
        '--workspace-panel-width': `${shown}px`,
        ...(morphing && { '--workspace-panel-full': `${full}px`, '--workspace-panel-closedness': closedness, '--workspace-panel-reveal': Math.max(0, Math.min(1, (shown - RAIL_WIDTH) / 48)) }),
      }} role={sheet && !covered ? 'dialog' : undefined} tabIndex={sheet && !covered ? -1 : undefined} aria-modal={sheet && !covered ? true : undefined} aria-label={sheet && !covered ? panelLabel : undefined} onKeyDown={key}>
      {(!collapsed || closable) && !expanded && !sheet && <div className={`workspace-panel-resizer${resizing ? ' is-resizing' : ''}`} role="separator" tabIndex={0} aria-label={resizerLabel} aria-orientation="vertical" aria-valuemin={closable ? RAIL_WIDTH : minimum} aria-valuemax={maximum} aria-valuenow={Math.round(shown)}
        onPointerDown={event => {
          if (tween.current || event.button > 0) return;
          event.preventDefault();
          drag.current = { x: event.clientX, width: shown, closable, fromRail: closable && collapsed };
          setResizing(true);
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onDoubleClick={() => { if (!collapsed) setPreferredWidth(defaultWidth); }}
        onKeyDown={event => {
          if (closable && collapsed) {
            if (['ArrowRight', 'Enter', ' '].includes(event.key)) { event.preventDefault(); if (!glideToggle.current()) onToggleCollapsed(); }
            return;
          }
          if (closable && event.key === 'ArrowLeft' && width <= minimum) { event.preventDefault(); if (!glideToggle.current()) onToggleCollapsed(); return; }
          const delta = event.key === 'ArrowRight' ? (tools ? -24 : 24) : event.key === 'ArrowLeft' ? (tools ? 24 : -24) : 0;
          if (!delta && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          setPreferredWidth(event.key === 'Home' ? minimum : event.key === 'End' ? maximum : Math.min(maximum, Math.max(minimum, width + delta)));
        }} />}
      <div className="workspace-panel-content">{children}</div>
    </div>
  </>;
});
