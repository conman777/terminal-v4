// A swiped thread keeps its swiped look, sinks back, and glides up under the list into its tab (Later or Done).
// Undo plays the same path backwards. Only transform, opacity and filter move, so it stays smooth on a phone.

export const GLIDE = 'cubic-bezier(.32,.72,0,1)';
export const SETTLE = 'cubic-bezier(.22,1,.36,1)';
export const MAX_TRAVEL_PX = 160;
export const COLLAPSE_AT_MS = 90;
export const COLLAPSE_MS = 240;
export const RETURN_MS = 300;
const LAND_AT = 0.82;
const RETURN_TTL_MS = 6000;
const LAYER = '[data-thread-flight-layer]';

// slot, tab and bar are rectangles ({ left, top, width, height }) in one coordinate space.
// A row far down the list glides at most MAX_TRAVEL_PX toward the tab and fades out on the way.
export function flightPath(slot, tab, bar) {
  const scale = Math.min(0.5, (tab.width / Math.max(1, slot.width)) * 1.1);
  const fullDy = (bar.top + bar.height / 2) - (slot.top + slot.height / 2);
  const dy = Math.max(fullDy, -MAX_TRAVEL_PX);
  const reaches = dy === fullDy;
  const share = fullDy === 0 ? 1 : dy / fullDy;
  const dx = ((tab.left + tab.width / 2) - (slot.left + slot.width - (slot.width * scale) / 2)) * share;
  const at = (x, y, s) => `translate3d(${round(x)}px, ${round(y)}px, 0) scale(${round(s, 3)})`;
  return {
    reaches,
    ms: Math.min(420, Math.max(280, 240 + Math.abs(dy) * 0.35)) + 100,
    frames: [
      { transform: at(0, 0, 1), filter: 'blur(0px)', opacity: 1, offset: 0 },
      { transform: at(0, dy * 0.06, 0.95), filter: 'blur(1.5px)', opacity: 1, offset: 0.2 },
      { transform: at(dx * 0.25, dy * 0.7, (scale + 0.95) / 2), filter: 'blur(1.5px)', opacity: 1, offset: 0.6 },
      { transform: at(dx * 0.8, dy * 0.97, scale * 1.1), filter: 'blur(1.5px)', opacity: reaches ? 0.85 : 0, offset: 0.8 },
      { transform: at(dx, dy, scale), filter: 'blur(1.5px)', opacity: 0, offset: 1 },
    ],
  };
}

// The same keyframes, played from the tab back to the slot, ending sharp.
export function reversePath(frames) {
  const back = frames.map(frame => ({ ...frame, offset: round(1 - frame.offset, 3) })).reverse();
  back[back.length - 1] = { ...back[back.length - 1], filter: 'blur(0px)' };
  return back;
}

function round(value, places = 1) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

export function canFly(win = typeof window === 'undefined' ? undefined : window) {
  return Boolean(win && typeof win.Element?.prototype?.animate === 'function'
    && !win.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

const relativeTo = (el, layer) => {
  const a = el.getBoundingClientRect();
  const b = layer.getBoundingClientRect();
  return { left: a.left - b.left - layer.clientLeft, top: a.top - b.top - layer.clientTop, width: a.width, height: a.height };
};

function opaqueBackground(el) {
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (color && color !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(color)) return color;
  }
  return '';
}

// The clone leaves its card, so it carries the class chain (and inline variables) between the layer and the row:
// row styles that depend on an ancestor still apply. The shims themselves are flattened in CSS.
function buildGhost(shell, layer) {
  const ghost = document.createElement('div');
  ghost.className = 'thread-flight';
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  const chain = [];
  for (let node = shell.parentElement; node && node !== layer; node = node.parentElement) chain.unshift(node);
  let host = ghost;
  for (const node of chain) {
    const shim = document.createElement('div');
    shim.className = `${typeof node.className === 'string' ? node.className : ''} thread-flight-shim`;
    const style = node.getAttribute('style');
    if (style) shim.setAttribute('style', style);
    host.appendChild(shim);
    host = shim;
  }
  const clone = shell.cloneNode(true);
  // The ghost must never be mistaken for the real row, by people, assistive tech or lookups by id.
  for (const node of [clone, ...clone.querySelectorAll('[id], [data-thread-id], [data-reorder-id]')]) {
    for (const name of ['id', 'data-thread-id', 'data-reorder-id']) node.removeAttribute(name);
  }
  clone.classList.add('thread-flight-shell');
  clone.style.cssText = '';
  const row = clone.firstElementChild;
  if (row) { row.classList.add('thread-flight-row'); row.style.transition = 'none'; row.style.opacity = ''; }
  host.appendChild(clone);
  const scrim = document.createElement('div');
  scrim.className = 'thread-flight-scrim';
  ghost.appendChild(scrim);
  ghost.style.background = opaqueBackground(shell);
  return ghost;
}

function place(ghost, slot) {
  Object.assign(ghost.style, { left: `${slot.left}px`, top: `${slot.top}px`, width: `${slot.width}px`, height: `${slot.height}px` });
}

const flyingCount = new WeakMap();
function frost(layer, on) {
  const count = (flyingCount.get(layer) || 0) + (on ? 1 : -1);
  flyingCount.set(layer, Math.max(0, count));
  if (count > 0) layer.setAttribute('data-flying', '');
  else layer.removeAttribute('data-flying');
}

export function pulseTab(tab) {
  if (!tab) return;
  tab.classList.remove('is-receiving');
  void tab.offsetWidth;
  tab.classList.add('is-receiving');
  tab.addEventListener('animationend', () => tab.classList.remove('is-receiving'), { once: true });
}

const visible = rect => rect.width > 0 && rect.height > 0;

// Finds where a row would fly to. Null when there is nowhere to go, so the caller uses its plain exit.
export function findFlightTarget(shell, destination) {
  if (!shell || !destination || !canFly()) return null;
  const layer = shell.closest(LAYER);
  const tab = layer?.querySelector(`[data-thread-tab="${destination}"]`);
  const bar = tab?.closest('[role="tablist"]');
  if (!layer || !tab || !bar || !visible(shell.getBoundingClientRect()) || !visible(tab.getBoundingClientRect())) return null;
  return { layer, tab, bar };
}

const lastGhost = new Map();

// Starts the flight from the row as it looks now. The original row hides; the caller collapses its slot.
export function launchFlight(shell, { layer, tab, bar }, flightId = null) {
  const slot = relativeTo(shell, layer);
  const ghost = buildGhost(shell, layer);
  place(ghost, slot);
  layer.appendChild(ghost);
  shell.style.opacity = '0';
  frost(layer, true);
  const path = flightPath(slot, relativeTo(tab, layer), relativeTo(bar, layer));
  const scrim = ghost.querySelector('.thread-flight-scrim');
  scrim.animate([{ opacity: 0 }, { opacity: 0.12 }], { duration: 100, fill: 'forwards' });
  const fly = ghost.animate(path.frames, { duration: path.ms, easing: GLIDE, fill: 'forwards' });
  // Only the latest flight can be undone from the notice, so only its ghost is kept.
  lastGhost.clear();
  if (flightId) lastGhost.set(flightId, ghost.cloneNode(true));
  let done = false;
  const pulse = setTimeout(() => pulseTab(tab), path.ms * LAND_AT);
  const end = ({ failed = false } = {}) => {
    if (done) return;
    done = true;
    if (failed && flightId) lastGhost.delete(flightId);
    clearTimeout(pulse);
    clearTimeout(fallback);
    fly.cancel();
    ghost.remove();
    frost(layer, false);
  };
  const fallback = setTimeout(end, path.ms + 100);
  fly.finished.then(() => end(), () => end());
  return { cancel: () => end({ failed: true }) };
}

const pendingReturns = new Map();

// Undo calls this before the request, so the row can fly back the moment it mounts again.
export function expectThreadReturn(id, destination) {
  if (!id || !lastGhost.has(id)) return;
  pendingReturns.set(id, { destination, at: Date.now() });
}

export function takeThreadReturn(id, now = Date.now()) {
  const pending = pendingReturns.get(id);
  if (!pending) return null;
  pendingReturns.delete(id);
  const ghost = lastGhost.get(id);
  lastGhost.delete(id);
  return now - pending.at <= RETURN_TTL_MS && ghost ? { ...pending, ghost } : null;
}

// The row has just mounted after Undo: open its slot, bring the ghost back out of the tab, and close the row over its action.
export function landThreadReturn(shell, { destination, ghost }) {
  const target = findFlightTarget(shell, destination);
  if (!target) return;
  const { layer, tab, bar } = target;
  const slot = relativeTo(shell, layer);
  const height = slot.height;
  shell.style.opacity = '0';
  shell.animate([{ height: '0px' }, { height: `${height}px` }], { duration: COLLAPSE_MS, delay: 40, easing: GLIDE, fill: 'backwards' });
  place(ghost, slot);
  ghost.style.transform = '';
  layer.appendChild(ghost);
  frost(layer, true);
  const path = flightPath(slot, relativeTo(tab, layer), relativeTo(bar, layer));
  const scrim = ghost.querySelector('.thread-flight-scrim');
  if (scrim) scrim.style.opacity = '0.12';
  const back = ghost.animate(reversePath(path.frames), { duration: RETURN_MS, easing: GLIDE, fill: 'forwards' });
  const closing = setTimeout(() => {
    scrim?.animate([{ opacity: 0.12 }, { opacity: 0 }], { duration: 120, fill: 'forwards' });
    ghost.querySelector('.threads-swipe-action')?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, delay: 60, fill: 'forwards' });
    const row = ghost.querySelector('.thread-flight-row');
    row?.animate([{ transform: row.style.transform || 'none' }, { transform: 'translate3d(0,0,0)' }], { duration: 240, easing: SETTLE, fill: 'forwards' });
  }, RETURN_MS * 0.7);
  // Once it is back in its slot it sits above the list, so the row closing over the action reads clearly.
  back.finished.then(() => { ghost.style.zIndex = '3'; }, () => {});
  setTimeout(() => {
    clearTimeout(closing);
    shell.style.opacity = '';
    ghost.remove();
    frost(layer, false);
  }, RETURN_MS * 0.7 + 250);
}
