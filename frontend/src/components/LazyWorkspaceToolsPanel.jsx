import { Suspense } from 'react';
import { lazyWithChunkRecovery } from '../utils/lazyWithChunkRecovery';

const WorkspaceToolsPanel = lazyWithChunkRecovery(() => import('./WorkspaceToolsPanels'), 'WorkspaceToolsPanels', (module) => module.WorkspaceToolsPanel);

export function LazyWorkspaceToolsPanel(props) {
  return (
    <Suspense fallback={<p role="status" className="lazy-loading-note">Loading tools…</p>}>
      <WorkspaceToolsPanel {...props} />
    </Suspense>
  );
}
