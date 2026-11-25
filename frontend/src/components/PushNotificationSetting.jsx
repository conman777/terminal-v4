import { useEffect, useState } from 'react';
import { currentPushSubscription, disablePush, enablePush, pushSupport, sendTestPush } from '../utils/pushNotifications';

const BLOCKED = {
  insecure: 'Push notifications need the secure address. Open V4 at its https:// address to turn them on.',
  'ios-install': 'On iPhone and iPad, add V4 to your Home Screen first (Share, then Add to Home Screen), then open it from there and turn this on.',
  unsupported: 'This browser cannot receive push notifications.',
  denied: 'Notifications are blocked for this site. Allow them in your browser settings (on iPhone: Settings, Notifications, V4).',
  dismissed: 'Notifications were not allowed. Try again and choose Allow.',
};

export function PushNotificationSetting({ env }) {
  const [support] = useState(() => pushSupport(env));
  const [enabled, setEnabled] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    if (support !== 'ready') { setEnabled(false); return undefined; }
    currentPushSubscription(env).then(subscription => { if (current) setEnabled(Boolean(subscription)); })
      .catch(() => { if (current) setEnabled(false); });
    return () => { current = false; };
  }, [env, support]);

  const run = async action => {
    setBusy(true); setError(''); setNote('');
    try { await action(); } catch (failure) { setError(failure?.message || 'Notification settings could not be saved.'); } finally { setBusy(false); }
  };
  const turnOn = () => run(async () => {
    const result = await enablePush(env);
    setEnabled(result === 'subscribed');
    if (result !== 'subscribed') setNote(BLOCKED[result] || BLOCKED.unsupported);
  });
  const turnOff = () => run(async () => { await disablePush(env); setEnabled(false); });
  const test = () => run(async () => { await sendTestPush(env); setNote('Test notification sent.'); });

  return (
    <div className="form-group session-settings-field">
      <label>Push notifications on this device</label>
      {support !== 'ready' ? <small>{BLOCKED[support]}</small> : enabled === null ? <small role="status">Checking…</small> : <>
        <div className="mode-toggle" role="group" aria-label="Push notifications on this device">
          <button type="button" className={`mode-btn ${enabled ? 'active' : ''}`} aria-pressed={enabled} disabled={busy} onClick={turnOn}>On</button>
          <button type="button" className={`mode-btn ${!enabled ? 'active' : ''}`} aria-pressed={!enabled} disabled={busy} onClick={turnOff}>Off</button>
        </div>
        {enabled && <div className="telegram-actions"><button type="button" className="btn-secondary" disabled={busy} onClick={test}>Send a test</button></div>}
        <small>{note || 'Get a notification on this device when a thread needs your approval or an answer, has a plan ready, or finishes, even when V4 is closed.'}</small>
      </>}
      {error && <p role="alert" className="workspace-profile-error">{error}</p>}
    </div>
  );
}
