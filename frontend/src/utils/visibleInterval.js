// Like setInterval, but paused while the page is hidden (a background tab or the desktop app's
// hidden window, see desktopVisibility.js). Becoming visible again runs the callback once and
// restarts the interval. Returns a stop function.
export function setVisibleInterval(callback, delay, doc = typeof document === 'undefined' ? null : document) {
  let timer = null;
  const hidden = () => Boolean(doc) && (doc.hidden === true || doc.visibilityState === 'hidden');
  const start = () => { if (timer === null) timer = setInterval(callback, delay); };
  const pause = () => { if (timer !== null) { clearInterval(timer); timer = null; } };
  const onVisibilityChange = () => {
    if (hidden()) pause();
    else if (timer === null) { callback(); start(); }
  };
  if (!hidden()) start();
  doc?.addEventListener('visibilitychange', onVisibilityChange);
  return () => { pause(); doc?.removeEventListener('visibilitychange', onVisibilityChange); };
}
