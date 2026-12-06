import { createElement, useState } from 'react';
import { lazyWithChunkRecovery } from './utils/lazyWithChunkRecovery';

// The desktop and mobile layouts each load as one chunk, so a phone never downloads the sidebar and
// split panes, and a desktop never downloads the mobile shell. main.jsx starts the right one while
// App loads. Once a chunk has loaded, its components render directly instead of suspending for a
// commit, so App's mount effects see the sidebar, panes and header in place.
export function createWorkspaceSurface(importer, chunkName) {
  let loaded = null;
  let pending = null;
  const load = () => {
    pending ??= importer().then(
      (module) => { loaded = module; return module; },
      (error) => { pending = null; throw error; }
    );
    return pending;
  };
  const component = (exportName) => {
    const LazyComponent = lazyWithChunkRecovery(load, chunkName, (module) => module[exportName]);
    function SurfaceComponent(props) {
      // Fixed for the life of the mount: switching from the lazy type to the loaded one would
      // remount the subtree and drop its terminals and drafts.
      const [Type] = useState(() => loaded?.[exportName] ?? LazyComponent);
      return createElement(Type, props);
    }
    SurfaceComponent.displayName = `WorkspaceSurface(${exportName})`;
    return SurfaceComponent;
  };
  return { load, component, isLoaded: () => loaded !== null };
}

const desktopSurface = createWorkspaceSurface(() => import('./desktopWorkspaceSurface.js'), 'DesktopWorkspaceSurface');
const mobileSurface = createWorkspaceSurface(() => import('./mobileWorkspaceSurface.js'), 'MobileWorkspaceSurface');

export function preloadWorkspaceSurface(isMobile) {
  return (isMobile ? mobileSurface : desktopSurface).load().catch(() => {});
}

export const ThreadsSidebar = desktopSurface.component('ThreadsSidebar');
export const SplitPaneContainer = desktopSurface.component('SplitPaneContainer');
export const MobileHeader = mobileSurface.component('MobileHeader');
export const MobileShell = mobileSurface.component('MobileShell');
export const MobileKeyboardDebugOverlay = mobileSurface.component('MobileKeyboardDebugOverlay');
