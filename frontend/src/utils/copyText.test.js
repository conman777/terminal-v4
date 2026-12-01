import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from './copyText';

afterEach(() => {
  vi.restoreAllMocks();
  delete navigator.clipboard;
  delete document.execCommand;
});

describe('copyText', () => {
  it('writes through the async clipboard when it exists', async () => {
    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await copyText('hello');
    expect(writeText.mock.calls).toEqual([['hello']]);
  });

  it('falls back to selecting and copying when the clipboard API is missing (plain http)', async () => {
    document.execCommand = vi.fn(() => true);
    await copyText('hello');
    expect(document.execCommand.mock.calls).toEqual([['copy']]);
  });

  it('falls back when the clipboard API rejects', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    document.execCommand = vi.fn(() => true);
    await copyText('hello');
    expect(document.execCommand.mock.calls).toEqual([['copy']]);
  });

  it('rejects when nothing can copy', async () => {
    document.execCommand = vi.fn(() => false);
    await expect(copyText('hello')).rejects.toThrow('Clipboard access was unavailable.');
  });
});
