import { Suspense } from 'react';
import { lazyWithChunkRecovery } from '../utils/lazyWithChunkRecovery';

const DiffPane = lazyWithChunkRecovery(() => import('./DiffPane'), 'DiffPane', (module) => module.DiffPane);

export function LazyDiffPane(props) {
  return (
    <Suspense fallback={<p role="status" className="lazy-loading-note">Loading diff…</p>}>
      <DiffPane {...props} />
    </Suspense>
  );
}
