import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOpenAtPlan } from './useOpenAtPlan';

// A canvas 600 high, 2000 of content, with the plan 900 down.
function canvas() {
  const plan = { getBoundingClientRect: () => ({ top: 900 - container.scrollTop }) };
  const container = {
    scrollTop: 1400,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: selector => (selector === '[data-plan-awaiting]' ? plan : null),
    scrollTo: ({ top }) => { container.scrollTop = top; },
  };
  return container;
}

const start = (overrides = {}) => {
  const container = canvas();
  const autoScrollRef = { current: true };
  const first = { containerRef: { current: container }, autoScrollRef, sessionKey: 'ss-1', hasContent: true, awaitingPlan: true, isStreaming: false, content: 1 };
  const hook = renderHook(props => useOpenAtPlan(props), { initialProps: { ...first, ...overrides } });
  return { container, autoScrollRef, hook, props: { ...first, ...overrides } };
};

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-01-01T00:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('useOpenAtPlan', () => {
  it('scrolls a plan that waits for Start into view when the thread opens, and stops following the bottom', () => {
    const { container, autoScrollRef } = start();
    expect([container.scrollTop, autoScrollRef.current]).toEqual([888, false]);
  });

  it('leaves a thread alone when no plan is waiting for Start', () => {
    const { container, autoScrollRef } = start({ awaitingPlan: false });
    expect([container.scrollTop, autoScrollRef.current]).toEqual([1400, true]);
  });

  it('waits for the history to load, then scrolls to the plan', () => {
    const { container, hook, props } = start({ hasContent: false, awaitingPlan: false });
    expect(container.scrollTop).toBe(1400);
    hook.rerender({ ...props, hasContent: true, awaitingPlan: true });
    expect(container.scrollTop).toBe(888);
  });

  it('does not move a thread that is streaming, or whose plan arrives after the reader has been there a while', () => {
    const streaming = start({ isStreaming: true, awaitingPlan: false });
    expect(streaming.container.scrollTop).toBe(1400);
    const pinned = start();
    pinned.container.scrollTop = 1400;
    pinned.hook.rerender({ ...pinned.props, isStreaming: true, awaitingPlan: false, content: 2 });
    pinned.hook.rerender({ ...pinned.props, content: 3 });
    expect(pinned.container.scrollTop).toBe(1400);
    const late = start({ awaitingPlan: false });
    vi.setSystemTime(new Date('2026-01-01T00:00:10Z'));
    late.hook.rerender({ ...late.props, awaitingPlan: true, content: 2 });
    expect(late.container.scrollTop).toBe(1400);
  });

  it('holds the plan in view while the content above it settles, until the reader scrolls', () => {
    const { container, hook, props } = start();
    container.scrollTop = 0;
    hook.rerender({ ...props, content: 2 });
    expect(container.scrollTop).toBe(888);
    container.scrollTop = 1100;
    act(() => { hook.result.current(); });
    container.scrollTop = 0;
    hook.rerender({ ...props, content: 3 });
    expect(container.scrollTop).toBe(0);
  });

  it('ignores a scroll event from its own move', () => {
    const { container, hook, props } = start();
    act(() => { hook.result.current(); });
    container.scrollTop = 0;
    hook.rerender({ ...props, content: 2 });
    expect(container.scrollTop).toBe(888);
  });

  it('opens each thread on its own', () => {
    const { container, hook, props } = start({ awaitingPlan: false });
    container.scrollTop = 1400;
    hook.rerender({ ...props, sessionKey: 'ss-2', awaitingPlan: true });
    expect(container.scrollTop).toBe(888);
  });

  it('lets go once the plan is answered', () => {
    const { container, hook, props } = start();
    hook.rerender({ ...props, awaitingPlan: false });
    container.scrollTop = 0;
    hook.rerender({ ...props, awaitingPlan: true, content: 5 });
    expect(container.scrollTop).toBe(0);
  });
  it('tells the canvas its own move is not the reader, so stick-to-bottom stays off', () => {
    const { container, hook, autoScrollRef } = start();
    let held;
    act(() => { held = hook.result.current(); });
    expect([held, autoScrollRef.current, container.scrollTop]).toEqual([true, false, 888]);
  });

  it('hands scrolling back once the reader moves', () => {
    const { container, hook } = start();
    container.scrollTop = 1200;
    let held;
    act(() => { held = hook.result.current(); });
    expect(held).toBe(false);
  });

  it('keeps the plan in view when the canvas grows after the steps render', () => {
    const observers = [];
    const Original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class { constructor(callback) { this.callback = callback; observers.push(this); } observe() {} disconnect() {} };
    try {
      const container = canvas();
      container.children = [];
      const autoScrollRef = { current: true };
      renderHook(props => useOpenAtPlan(props), { initialProps: { containerRef: { current: container }, autoScrollRef, sessionKey: 'ss-1', hasContent: true, awaitingPlan: true, isStreaming: false, content: 1 } });
      container.scrollTop = 1400;
      act(() => { observers.forEach(observer => observer.callback([])); });
      expect([container.scrollTop, autoScrollRef.current]).toEqual([888, false]);
    } finally {
      globalThis.ResizeObserver = Original;
    }
  });
  it('still opens at the plan when the thread looks busy for a moment while it loads', () => {
    const { container, hook, props } = start({ isStreaming: true, awaitingPlan: false });
    expect(container.scrollTop).toBe(1400);
    hook.rerender({ ...props, isStreaming: false, awaitingPlan: true, content: 2 });
    expect(container.scrollTop).toBe(888);
  });
});
