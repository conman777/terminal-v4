const key = 'tv4.broadcast';

export function restoreBroadcastMode() {
  try {
    document.documentElement.toggleAttribute('data-broadcast', sessionStorage.getItem(key) === 'on');
  } catch { /* Tab storage may be disabled. */ }
}

export function setBroadcastMode(enabled) {
  document.documentElement.toggleAttribute('data-broadcast', enabled);
  try {
    if (enabled) sessionStorage.setItem(key, 'on');
    else sessionStorage.removeItem(key);
  } catch { /* Visual masking still applies until reload. */ }
}
