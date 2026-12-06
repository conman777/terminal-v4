import { expect, it, vi } from 'vitest';
import { getComposerDraftStore } from './composerDraftStore';

it('retains the current draft after an oversized paste', () => {
  vi.useFakeTimers();
  try {
    const store = getComposerDraftStore('oversized-paste-review-repro');
    const pastedDraft = 'x'.repeat(1_000_000);
    store.setText('first edit');
    store.setText('second edit');
    store.setText(pastedDraft);
    expect(store.getSnapshot().text).toBe(pastedDraft);
    expect(Boolean(store.getSnapshot().error)).toBe(true);

    vi.advanceTimersByTime(250);

    expect({
      length: store.getSnapshot().text.length,
      hasError: Boolean(store.getSnapshot().error),
    }).toEqual({ length: pastedDraft.length, hasError: true });
  } finally {
    vi.useRealTimers();
  }
});
