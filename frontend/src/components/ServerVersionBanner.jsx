import { useEffect, useState } from 'react';
import { dismissBanner, installServerLevelChecks, isBannerDismissed, isServerOlderThanScreen, useServerInfo } from '../utils/serverCapabilities';
import './ServerVersionBanner.css';

function builtOn(builtAt) {
  const date = new Date(builtAt);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// Shown once when the server answers with a lower API level than this screen needs (or none at
// all, as servers built before the handshake do). It floats over the app, so nothing moves.
export default function ServerVersionBanner() {
  const info = useServerInfo();
  const [dismissed, setDismissed] = useState(() => isBannerDismissed());
  useEffect(() => installServerLevelChecks(), []);
  if (dismissed || !isServerOlderThanScreen(info)) return null;
  const date = builtOn(info.builtAt);
  return (
    <div className="server-version-banner" role="status">
      <p>
        The server is older than this screen, so some features won&apos;t work. Restart the server to update.
        {date && <span className="server-version-banner-built"> Server built {date}.</span>}
      </p>
      <button type="button" aria-label="Dismiss this notice" onClick={() => { dismissBanner(); setDismissed(true); }}>Dismiss</button>
    </div>
  );
}
