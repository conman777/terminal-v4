import { describe, expect, it, vi } from 'vitest';
import { threadSwipeEnd } from './threadSwipe';

const handlers = () => ({ onArchive: vi.fn(), onUnarchive: vi.fn(), onUpdateThreadMetadata: vi.fn() });
const lifecycle = extra => ({ supported: true, snoozed: false, requiresAttention: false, settlementSupported: true, settled: false, canSettle: true, ...extra });
const thread = (runtime, extra = {}) => ({ id: 'ss-a', runtime, thread: {}, threadLifecycle: lifecycle(), ...extra });
const view = (session, shelfKind = null) => {
  const h = handlers();
  const end = threadSwipeEnd(session, h, shelfKind);
  return { kind: end.kind, label: end.label, later: end.canLater, width: end.width, handler: end.handler === h.onUpdateThreadMetadata ? 'metadata' : end.handler === h.onArchive ? 'archive' : end.handler === h.onUnarchive ? 'unarchive' : null };
};

describe('threadSwipeEnd', () => {
  it.each(['v4', 'claude', 'codex'])('offers Later and Wrap up on a %s thread the server says can be wrapped up', runtime => {
    expect(view(thread(runtime))).toEqual({ kind: 'settle', label: 'Wrap up', later: true, width: 160, handler: 'metadata' });
  });

  it.each([
    ['the server cannot verify it', { settlementSupported: false, canSettle: false }],
    ['it is not quiet enough', { canSettle: false }],
    ['it needs attention', { requiresAttention: true }],
  ])('shows an honest Archive when %s', (_name, extra) => {
    const end = view(thread('claude', { threadLifecycle: lifecycle(extra) }));
    expect([end.kind, end.label, end.handler]).toEqual(['archive', 'Archive', 'archive']);
  });

  it('hides Later when the thread needs attention, but keeps the end action', () => {
    expect(view(thread('v4', { threadLifecycle: lifecycle({ requiresAttention: true }) }))).toMatchObject({ later: false, width: 88 });
  });

  it('does not offer Later on a plain terminal session', () => {
    expect(view({ id: 'term-1', thread: {} })).toMatchObject({ kind: 'archive', later: false, width: 88 });
  });

  it('restores an archived thread with a single button', () => {
    expect(view({ ...thread('v4'), thread: { archived: true } })).toMatchObject({ kind: 'unarchive', label: 'Unarchive', later: false, width: 88 });
  });

  it.each(['later', 'wrapped'])('brings back a %s thread that is showing in the list', kind => {
    expect(view(thread('claude'), kind)).toEqual({ kind: 'bring-back', label: 'Bring back', later: false, width: 88, handler: 'metadata' });
  });

  it('restores an archived thread that is showing in the list', () => {
    expect(view(thread('claude'), 'archived')).toMatchObject({ kind: 'unarchive', later: false });
  });

  it('offers nothing when no handler is wired', () => {
    const end = threadSwipeEnd(thread('v4'), {}, null);
    expect([end.handler, end.canLater]).toEqual([undefined, false]);
  });
});
