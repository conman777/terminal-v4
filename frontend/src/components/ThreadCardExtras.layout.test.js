import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/components/ThreadCardExtras.css', 'utf8');
const card = readFileSync('src/components/ThreadDetailsCard.css', 'utf8');

describe('thread card extras layout contract', () => {
  it('sizes nothing wider than the card and lets action rows wrap', () => {
    const cardRule = card.match(/\.thread-details-card\s*\{([^}]+)\}/)?.[1] ?? '';
    const width = Number(cardRule.match(/;\s*width:\s*(\d+)px/)?.[1]);
    const padding = Number(cardRule.match(/;\s*padding:\s*(\d+)px/)?.[1]);
    const border = Number(cardRule.match(/;\s*border:\s*(\d+)px/)?.[1]);
    const contentWidth = width - 2 * (padding + border);
    const widths = [...css.matchAll(/(?<!min-|max-)width:\s*(\d+)px/g)].map(match => Number(match[1]));
    expect(Math.max(0, ...widths)).toBeLessThanOrEqual(contentWidth);
    expect(css).toMatch(/\.thread-pr-actions[^{]*\{[^}]*flex-wrap: wrap/);
    expect(css).toContain('min-width: 0');
  });

  it('keeps touch targets at 44px on coarse pointers', () => {
    expect(/pointer: coarse[^{]*\{[^]*min-height: 44px/.test(css)).toBe(true);
  });
});
