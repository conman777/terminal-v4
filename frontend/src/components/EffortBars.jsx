export function effortLevelState(levels, value) {
  if (!Array.isArray(levels) || levels.length === 0) return null;
  return { count: levels.length, lit: levels.indexOf(value) + 1 };
}

const HEIGHT = 12;

export function EffortBars({ levels, value, className = 'effort-bars' }) {
  const state = effortLevelState(levels, value);
  if (!state) return null;
  const gap = state.count > 3 ? 1 : 1.5;
  const width = state.count > 3 ? 16 : 12;
  const barWidth = (width - gap * (state.count - 1)) / state.count;
  return <svg className={className} width={width} height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} aria-hidden="true">
    {Array.from({ length: state.count }, (_, index) => {
      const height = 4 + ((HEIGHT - 4) * index) / Math.max(state.count - 1, 1);
      const lit = index < state.lit;
      return <rect key={index} data-lit={String(lit)} x={index * (barWidth + gap)} y={HEIGHT - height} width={barWidth} height={height}
        rx={Math.min(1, barWidth / 2)} fill="currentColor" opacity={lit ? 1 : 0.28} />;
    })}
  </svg>;
}
