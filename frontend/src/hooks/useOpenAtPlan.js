import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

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

  const holdPlan = useCallback(() => {
    const pin = state.current;
    const container = containerRef.current;
    const plan = container?.querySelector('[data-plan-awaiting]');
    if (!plan) return;
    autoScrollRef.current = false;
    const top = Math.max(0, plan.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - MARGIN);
    if (typeof container.scrollTo === 'function') container.scrollTo({ top, behavior: 'instant' });
    else container.scrollTop = top;
    pin.top = container.scrollTop;
  }, [containerRef, autoScrollRef]);

  useLayoutEffect(() => {
    const pin = state.current;
    if (pin.key !== sessionKey) Object.assign(pin, { key: sessionKey, phase: 'opening', openedAt: 0, top: 0 });
    if (pin.phase === 'released') return;
    // A thread can report itself busy for a moment while it loads; only a stream that starts after the plan
    // was put in view lets go of it.
    if (isStreaming) { if (pin.phase === 'pinned') pin.phase = 'released'; return; }
    if (!hasContent) return;
    if (!pin.openedAt) pin.openedAt = Date.now();
    if (pin.phase === 'opening') {
      if (Date.now() - pin.openedAt > OPENING_MS) { pin.phase = 'released'; return; }
      if (!awaitingPlan) return;
      pin.phase = 'pinned';
    }
    if (!awaitingPlan) { pin.phase = 'released'; return; }
    holdPlan();
  }, [holdPlan, sessionKey, hasContent, awaitingPlan, isStreaming, content]);

  // Parts of the canvas (team cards, the rest of the history) can grow after the steps render. While the plan is
  // held, keep it in view as the content settles instead of letting the canvas drift to the bottom.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(() => {
      const pin = state.current;
      if (pin.phase !== 'pinned') return;
      if (Date.now() - pin.openedAt > OPENING_MS) return;
      holdPlan();
    });
    for (const child of container.children) observer.observe(child);
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef, holdPlan, sessionKey, hasContent]);

  // Called on every scroll of the canvas. Returns true while the plan is still held, so the caller can skip its
  // stick-to-bottom bookkeeping for our own moves; a move that was not ours means the reader took over.
  return useCallback(() => {
    const pin = state.current;
    if (pin.phase !== 'pinned') return false;
    if (Math.abs((containerRef.current?.scrollTop ?? pin.top) - pin.top) > MOVED) {
      pin.phase = 'released';
      return false;
    }
    return true;
  }, [containerRef]);
}
