import { useCallback, useLayoutEffect, useRef } from 'react';

// How long after a thread's first content a plan that waits for Start still counts as "there when it opened".
const OPENING_MS = 3000;
// Room kept above the plan's top edge.
const MARGIN = 12;
const MOVED = 3;

// Opens an Orchestra thread whose plan waits for Start with the plan in view (the lead's reply, Start and
// Change plan) instead of at the bottom of the canvas, where Start is off screen. It only acts while the
// thread is opening: once the reader scrolls, or an answer streams in, the thread follows the usual
// stick-to-bottom rules and this never moves it again.
export function useOpenAtPlan({ containerRef, autoScrollRef, sessionKey, hasContent, awaitingPlan, isStreaming, content }) {
  const state = useRef({ key: undefined, phase: 'opening', openedAt: 0, top: 0 });

  useLayoutEffect(() => {
    const pin = state.current;
    if (pin.key !== sessionKey) Object.assign(pin, { key: sessionKey, phase: 'opening', openedAt: 0, top: 0 });
    if (pin.phase === 'released') return;
    if (isStreaming) { pin.phase = 'released'; return; }
    if (!hasContent) return;
    if (!pin.openedAt) pin.openedAt = Date.now();
    if (pin.phase === 'opening') {
      if (Date.now() - pin.openedAt > OPENING_MS) { pin.phase = 'released'; return; }
      if (!awaitingPlan) return;
      pin.phase = 'pinned';
    }
    if (!awaitingPlan) { pin.phase = 'released'; return; }
    const container = containerRef.current;
    const plan = container?.querySelector('[data-plan-awaiting]');
    if (!plan) return;
    autoScrollRef.current = false;
    const top = Math.max(0, plan.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - MARGIN);
    if (typeof container.scrollTo === 'function') container.scrollTo({ top, behavior: 'instant' });
    else container.scrollTop = top;
    pin.top = container.scrollTop;
  }, [containerRef, autoScrollRef, sessionKey, hasContent, awaitingPlan, isStreaming, content]);

  // Called on every scroll of the canvas: a move that was not ours means the reader took over.
  return useCallback(() => {
    const pin = state.current;
    if (pin.phase === 'pinned' && Math.abs((containerRef.current?.scrollTop ?? pin.top) - pin.top) > MOVED) pin.phase = 'released';
  }, [containerRef]);
}
