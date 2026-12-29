import { useSyncExternalStore } from 'react';
import { getUser, subscribeAuth } from './auth';
import { getActiveEnvironment, subscribeEnvironment } from './remoteEnvironments';

const event = 'terminal-github-account-changed';

function subscribe(listener) {
  const stops = [subscribeAuth(listener), subscribeEnvironment(listener)];
  window.addEventListener(event, listener);
  window.addEventListener('storage', listener);
  return () => {
    stops.forEach(stop => stop());
    window.removeEventListener(event, listener);
    window.removeEventListener('storage', listener);
  };
}

export function useGithubAccount(cwd) {
  const key = () => 'terminal-github-account:' + JSON.stringify([getUser()?.id, getActiveEnvironment()?.id, cwd]);
  const account = useSyncExternalStore(subscribe, () => {
    try { return localStorage.getItem(key()) || ''; } catch { return ''; }
  });
  const select = value => {
    if (value) localStorage.setItem(key(), value);
    else localStorage.removeItem(key());
    window.dispatchEvent(new Event(event));
  };
  return [account, select];
}
