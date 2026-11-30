import './EffortBars.css';

export function effortLevelState(levels, value) {
  if (!Array.isArray(levels) || levels.length === 0) return null;
  return { count: levels.length, lit: levels.indexOf(value) + 1 };
}

const SHORTEST = 0.25;
const TALLEST = 0.73;

export function effortBarHeight(index, count) {
  return count < 2 ? TALLEST : SHORTEST + ((TALLEST - SHORTEST) * index) / (count - 1);
}

export function EffortBars({ levels, value, className = 'effort-bars' }) {
  const state = effortLevelState(levels, value);
  if (!state) return null;
  return <span className={className} aria-hidden="true">
    {Array.from({ length: state.count }, (_, index) => <i key={index} data-lit={String(index < state.lit)}
      style={{ height: `${Number(effortBarHeight(index, state.count).toFixed(3))}em` }} />)}
  </span>;
}
