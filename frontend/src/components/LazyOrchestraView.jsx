import { Suspense } from 'react';
import { lazyWithChunkRecovery } from '../utils/lazyWithChunkRecovery';

const OrchestraView = lazyWithChunkRecovery(() => import('./OrchestraView'), 'OrchestraView', (module) => module.OrchestraView);

export function LazyOrchestraView(props) {
  return (
    <Suspense fallback={<p role="status" className="lazy-loading-note">Loading Orchestra…</p>}>
      <OrchestraView {...props} />
    </Suspense>
  );
}
