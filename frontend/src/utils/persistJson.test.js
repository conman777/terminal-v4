import { describe, expect, it, vi } from 'vitest';
import { persistJson } from './persistJson';

describe('persistJson', () => {
  it('writes the serialized value and reports success', () => {
    const storage = { setItem: vi.fn() };
    expect([persistJson(storage, 'sessionAiTypes', { a: 'claude' }), storage.setItem.mock.calls]).toEqual([true, [['sessionAiTypes', '{"a":"claude"}']]]);
  });

  it.each(['QuotaExceededError', 'SecurityError'])('swallows a %s from storage and reports failure', name => {
    const storage = { setItem: () => { throw new DOMException('blocked', name); } };
    expect(persistJson(storage, 'customAiProviders', [])).toBe(false);
  });
});
