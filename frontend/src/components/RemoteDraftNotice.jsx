import { useSyncExternalStore } from 'react';

// Shown when another device saved a newer draft while this one was being typed.
export function RemoteDraftNotice({ store }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const remote = snapshot.remoteDraft;
  if (!remote) return null;
  const preview = remote.text.length > 80 ? `${remote.text.slice(0, 80)}…` : remote.text;
  return <p role="status" className="remote-readonly-notice">
    A newer draft was saved on another device: “{preview}”
    <button type="button" className="remote-readonly-notice-action" onClick={() => store.useRemoteDraft()}>Use draft from other device</button>
    <button type="button" className="remote-readonly-notice-action" onClick={() => store.dismissRemoteDraft()}>Keep this one</button>
  </p>;
}
