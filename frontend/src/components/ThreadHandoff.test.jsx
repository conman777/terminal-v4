import { it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ThreadHandoff } from './ThreadHandoff';

it('reviews and edits a redacted text handoff before copying across machines', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<ThreadHandoff sourceLabel="Codex" messages={[
      { role: 'tool', content: 'invisible' },
      { role: 'user', content: 'Terminal excerpt: API_KEY=privateValue' },
      { role: 'assistant', content: 'Review line 54' },
    ]} />);
    fireEvent.click(screen.getByText('Prepare handoff'));
    const field = screen.getByLabelText('Review text before copying');
    expect(field.value).toContain('Review line 54');
    expect(field.value).toContain('Terminal excerpt');
    expect(field.value).not.toMatch(/invisible|privateValue/);
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'Only my edited note' } });
    fireEvent.click(screen.getByText('Copy handoff'));
    await waitFor(() => expect(writeText.mock.calls).toEqual([['Only my edited note']]));
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
    else delete navigator.clipboard;
  }
});
