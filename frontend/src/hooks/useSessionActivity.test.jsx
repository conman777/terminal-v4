import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSessionActivity } from './useSessionActivity';

describe('useSessionActivity', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('marks unfocused session activity as unread attention', () => {
    const { result } = renderHook(() => useSessionActivity());

    act(() => {
      result.current.setFocusedSession('session-a');
    });

    act(() => {
      result.current.markActivity('session-b');
    });

    expect(result.current.activity['session-b']).toEqual(expect.objectContaining({
      hasUnread: true,
      needsAttention: true,
      isBusy: false
    }));
  });

  it('clears busy when setBusy(id, false) is called', () => {
    const { result } = renderHook(() => useSessionActivity());

    act(() => {
      result.current.setBusy('session-b', true);
    });
    expect(result.current.activity['session-b'].isBusy).toBe(true);

    act(() => {
      result.current.setBusy('session-b', false);
    });
    expect(result.current.activity['session-b'].isBusy).toBe(false);
  });

  it('returns a default activity snapshot for unknown sessions', () => {
    const { result } = renderHook(() => useSessionActivity());

    expect(result.current.getActivity('missing-session')).toEqual({
      hasUnread: false,
      needsAttention: false,
      lastActivity: 0,
      isBusy: false,
      busySince: 0
    });
  });

  it('remembers when a busy stretch started across heartbeats and forgets it once idle', () => {
    vi.setSystemTime(1_000_000);
    const { result } = renderHook(() => useSessionActivity());
    act(() => { result.current.setBusy('ss-a', true, { persistent: true }); });
    act(() => { vi.advanceTimersByTime(90_000); });
    act(() => { result.current.markActivity('ss-a'); result.current.setBusy('ss-a', true, { persistent: true }); });
    const during = result.current.activity['ss-a'].busySince;
    act(() => { result.current.setBusy('ss-a', false, { persistent: false }); });
    const after = result.current.activity['ss-a'].busySince;
    act(() => { result.current.setBusy('ss-a', true, { persistent: true }); });
    expect([during, after, result.current.activity['ss-a'].busySince]).toEqual([1_000_000, 0, 1_090_000]);
  });

  it('does not create activity for repeated idle snapshots without backend timestamps', () => {
    const { result } = renderHook(() => useSessionActivity());

    act(() => {
      result.current.setBusy('session-a', false);
    });

    expect(result.current.activity).toEqual({});
  });

  it('does not update focused-session activity when unread state is already clear', () => {
    const { result } = renderHook(() => useSessionActivity());

    act(() => {
      result.current.setFocusedSession('session-a');
    });

    expect(result.current.activity).toEqual({});
  });

  it('auto-clears busy after staleness timeout', () => {
    const { result } = renderHook(() => useSessionActivity());

    act(() => {
      result.current.setBusy('session-a', true);
    });
    expect(result.current.activity['session-a'].isBusy).toBe(true);

    // Advance past the 8s staleness window + 2s interval tick
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(result.current.activity['session-a'].isBusy).toBe(false);
  });

  it('keeps a structured conversation busy until its lifecycle reports completion', () => {
    const { result } = renderHook(() => useSessionActivity());
    act(() => result.current.setBusy('ss-structured', true, { persistent: true }));
    act(() => vi.advanceTimersByTime(30000));
    expect(result.current.activity['ss-structured'].isBusy).toBe(true);
    act(() => result.current.setBusy('ss-structured', false, { persistent: true }));
    expect(result.current.activity['ss-structured']).toEqual(expect.objectContaining({ isBusy: false, needsAttention: true }));
  });

  it('ignores an older idle snapshot without dropping the structured busy marker', () => {
    const { result } = renderHook(() => useSessionActivity());
    const current = Date.now();
    act(() => result.current.setBusy('ss-structured', true, { persistent: true, lastActivityAt: current }));
    act(() => result.current.setBusy('ss-structured', false, { persistent: true, lastActivityAt: current - 1000 }));
    act(() => vi.advanceTimersByTime(30000));
    expect(result.current.activity['ss-structured'].isBusy).toBe(true);
  });

  it('uses lifecycle sequence instead of server clock order for structured snapshots', () => {
    const { result } = renderHook(() => useSessionActivity());
    const now = Date.now();
    act(() => result.current.setBusy('ss-structured', true, { persistent: true, statusSeq: 7, lastActivityAt: now + 60000 }));
    act(() => result.current.setBusy('ss-structured', false, { persistent: true, statusSeq: 8, lastActivityAt: now - 60000 }));
    expect(result.current.activity['ss-structured']).toEqual(expect.objectContaining({ isBusy: false, needsAttention: true }));
  });

  it('does not let the same old lifecycle snapshot undo a newer local event', () => {
    const { result } = renderHook(() => useSessionActivity());
    const now = Date.now();
    act(() => result.current.setBusy('ss-structured', false, { persistent: true, statusSeq: 7, lastActivityAt: now }));
    act(() => result.current.setBusy('ss-structured', true, { persistent: true }));
    act(() => result.current.setBusy('ss-structured', false, { persistent: true, statusSeq: 7, lastActivityAt: now + 60000 }));
    expect(result.current.activity['ss-structured'].isBusy).toBe(true);
    act(() => result.current.setBusy('ss-structured', false, { persistent: true, statusSeq: 8, lastActivityAt: now - 60000 }));
    expect(result.current.activity['ss-structured'].isBusy).toBe(false);
  });

  it('forgets lifecycle state when a session is removed in the same update batch', () => {
    const { result } = renderHook(() => useSessionActivity());
    act(() => {
      result.current.setBusy('ss-reused', true, { persistent: true, statusSeq: 100 });
      result.current.removeSession('ss-reused');
    });
    act(() => result.current.setBusy('ss-reused', true, { persistent: true, statusSeq: 1 }));
    expect(result.current.activity['ss-reused']?.isBusy).toBe(true);
  });

  it('does not auto-clear busy if activity is refreshed', () => {
    const { result } = renderHook(() => useSessionActivity());

    act(() => {
      result.current.setBusy('session-a', true);
    });

    // Advance 6 seconds then re-assert busy (refreshes lastActivity)
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    act(() => {
      result.current.setBusy('session-a', true);
    });

    // Advance another 6 seconds (total 12s from start, but only 6s from last refresh)
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(result.current.activity['session-a'].isBusy).toBe(true);

    // Advance 4 more seconds to exceed 8s from last refresh
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(result.current.activity['session-a'].isBusy).toBe(false);
  });

  it('does not extend stale backend busy timestamps when a snapshot timestamp is provided', () => {
    const { result } = renderHook(() => useSessionActivity());
    const snapshotTs = Date.now() - 7000;

    act(() => {
      result.current.setBusy('session-a', true, { lastActivityAt: snapshotTs });
    });

    expect(result.current.activity['session-a']).toEqual(expect.objectContaining({
      isBusy: true,
      lastActivity: snapshotTs
    }));

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(result.current.activity['session-a'].isBusy).toBe(false);
  });

  it('does not restore busy from an older backend snapshot after a local idle transition', () => {
    const { result } = renderHook(() => useSessionActivity());
    const snapshotTs = Date.now() - 5000;

    act(() => {
      result.current.setBusy('session-a', true, { lastActivityAt: snapshotTs });
    });

    expect(result.current.activity['session-a']).toEqual(expect.objectContaining({
      isBusy: true,
      lastActivity: snapshotTs
    }));

    act(() => {
      vi.advanceTimersByTime(1000);
      result.current.setBusy('session-a', false);
    });

    const localIdleTs = result.current.activity['session-a'].lastActivity;
    expect(result.current.activity['session-a']).toEqual(expect.objectContaining({
      isBusy: false
    }));
    expect(localIdleTs).toBeGreaterThan(snapshotTs);

    act(() => {
      result.current.setBusy('session-a', true, { lastActivityAt: snapshotTs });
    });

    expect(result.current.activity['session-a']).toEqual(expect.objectContaining({
      isBusy: false,
      lastActivity: localIdleTs
    }));
  });

  it('marks an unfocused session as needing attention when work completes', () => {
    const { result } = renderHook(() => useSessionActivity());

    act(() => {
      result.current.setFocusedSession('session-a');
      result.current.setBusy('session-b', true);
    });

    act(() => {
      result.current.setBusy('session-b', false);
    });

    expect(result.current.activity['session-b']).toEqual(expect.objectContaining({
      isBusy: false,
      hasUnread: true,
      needsAttention: true
    }));
  });
});
