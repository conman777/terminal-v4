import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { EffortBars, effortBarHeight, effortLevelState } from './EffortBars';

describe('effortLevelState', () => {
  it('draws one bar per level the model offers and lights bars up to the chosen level', () => {
    const three = ['low', 'medium', 'high'];
    const five = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect([
      effortLevelState(three, 'high'),
      effortLevelState(five, 'xhigh'),
      effortLevelState(five, 'max'),
      effortLevelState(five, 'low'),
    ]).toEqual([{ count: 3, lit: 3 }, { count: 5, lit: 4 }, { count: 5, lit: 5 }, { count: 5, lit: 1 }]);
  });

  it('shows nothing when a model has no effort levels, and no lit bars for an unknown level', () => {
    expect([
      effortLevelState(null, 'high'),
      effortLevelState([], 'high'),
      effortLevelState(['low', 'high'], 'medium'),
      effortLevelState(['low', 'high'], ''),
    ]).toEqual([null, null, { count: 2, lit: 0 }, { count: 2, lit: 0 }]);
  });
});

describe('effortBarHeight', () => {
  it('rises from 0.25em to the 0.73em height of a lowercase l, matching the spec at four levels', () => {
    expect([1, 2, 3, 4, 5].map(count => Array.from({ length: count }, (_, index) => Number(effortBarHeight(index, count).toFixed(2)))))
      .toEqual([[0.73], [0.25, 0.73], [0.25, 0.49, 0.73], [0.25, 0.41, 0.57, 0.73], [0.25, 0.37, 0.49, 0.61, 0.73]]);
  });
});

describe('EffortBars', () => {
  it('renders a bar per level with the chosen ones lit, and nothing without levels', () => {
    const { container, rerender } = render(<EffortBars levels={['low', 'medium', 'high', 'xhigh']} value="high" />);
    const bars = [...container.querySelectorAll('i')].map(bar => [bar.getAttribute('data-lit'), bar.style.height]);
    rerender(<EffortBars levels={[]} value="high" />);
    expect([bars, container.innerHTML]).toEqual([[['true', '0.25em'], ['true', '0.41em'], ['true', '0.57em'], ['false', '0.73em']], '']);
  });
});
