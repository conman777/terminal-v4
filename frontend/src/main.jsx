import './utils/abortCompatibility';
import { applyAppearance, loadAppearance } from './utils/appearance';
import ReactDOM from 'react-dom/client';
import { isWebContainerRoute } from './utils/webcontainerWindow';
import { installBuildFreshnessReloader } from './utils/buildFreshness';
import { enableComposerDraftSync } from './utils/composerDraftSync';
import { installDesktopVisibility } from './utils/desktopVisibility';
import { installProblemCapture } from './utils/problemCapture';
import { restoreBroadcastMode } from './utils/broadcastMode';
import './broadcastMode.css';
import './styles.css';
import './WorkspaceUI.css';

restoreBroadcastMode();
applyAppearance(loadAppearance());
const root = ReactDOM.createRoot(document.getElementById('root'));

if (isWebContainerRoute(window.location.pathname)) {
  import('./components/WebContainerWindow.jsx').then(({ default: WebContainerWindow }) => {
    root.render(<WebContainerWindow />);
  }).catch(() => root.render(<main className="startup-recovery" role="alert"><h2>Unable to open the preview workspace</h2><p>Reload this window to try again, or return to your workspace.</p><button type="button" className="btn-primary" onClick={() => window.location.reload()}>Reload</button><a href="/">Return to workspace</a></main>));
} else {
  installProblemCapture();
  enableComposerDraftSync();
  installDesktopVisibility();
  if (!import.meta.env.DEV) {
    installBuildFreshnessReloader();
    // Push notifications and home-screen install; the worker never caches.
    import('./utils/pushNotifications').then(({ registerServiceWorker }) => registerServiceWorker()).catch(() => {});
  }
  Promise.all([import('./App.jsx'), import('./WorkspaceShell.css')]).then(([{ default: App }]) => {
    root.render(<App />);
  }).catch(() => root.render(<main className="startup-recovery" role="alert"><h2>Unable to load the workspace</h2><p>Reload to reconnect to the latest application.</p><button type="button" className="btn-primary" onClick={() => window.location.reload()}>Reload</button></main>));
}
