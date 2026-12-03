import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LightweightMarkdown } from './LightweightMarkdown';
import { katexRequested, loadedKatex } from '../utils/katexLoader';

// This file loads KaTeX for the first time in its own module registry, so the order of the tests matters.
describe('KaTeX is loaded only for a message that contains math', () => {
  it('does not load it for prose, code, prices, shell prompts, escaped dollars or over-long formulas', () => {
    const content = ['Costs $5 and $10 today.', '$ npm test', 'Escaped \\$x$ and unfinished $x', '`$x$`', '```tex\n$x$\n```', `Too long $${'a'.repeat(4097)}$`].join('\n\n');
    render(<LightweightMarkdown content={content} />);
    expect([katexRequested(), loadedKatex()]).toEqual([false, null]);
  });

  it('shows the formula as written, then as math once KaTeX has arrived', async () => {
    const view = render(<LightweightMarkdown content={'Energy is $E=mc^2$.\n\n$$\n\\frac{1}{2}\n$$'} />);
    expect(view.container.textContent).toContain('$E=mc^2$');
    expect(view.container.querySelector('.katex')).toBeNull();
    await waitFor(() => expect(view.container.querySelectorAll('.katex-mathml math')).toHaveLength(2));
    expect(screen.getByRole('region', { name: 'Math expression' })).toBeInTheDocument();
    expect([katexRequested(), loadedKatex() !== null]).toEqual([true, true]);
  });

  it('keeps a formula KaTeX cannot draw as the text it was written as', async () => {
    const view = render(<LightweightMarkdown content={'Broken $\\badcommand$ here and $$\\badblock$$'} />);
    await waitFor(() => expect(loadedKatex()).not.toBeNull());
    expect([view.container.querySelector('.katex'), view.container.textContent]).toEqual([null, expect.stringContaining('$\\badcommand$')]);
  });
});
