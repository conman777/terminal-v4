import { lazyWithChunkRecovery } from '../utils/lazyWithChunkRecovery';
import { LazyPanel } from './LazyPanel';
import { MountOnFirstOpen } from './MountOnFirstOpen';

const OrchestraIdeasPanel = lazyWithChunkRecovery(() => import('./OrchestraIdeasPanel'), 'OrchestraIdeasPanel', (module) => module.OrchestraIdeasPanel);

export function LazyOrchestraIdeasPanel(props) {
  return (
    <MountOnFirstOpen isOpen={Boolean(props.open)}>
      <LazyPanel name="the ideas pad" resetKey={props.open}>
        <OrchestraIdeasPanel {...props} />
      </LazyPanel>
    </MountOnFirstOpen>
  );
}
