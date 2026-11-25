import { apiFetch } from './api';

const SUBSCRIBED_KEY = 'tv4PushSubscribed';
const PRESENCE_INTERVAL_MS = 20000;
const OPEN_THREAD_MESSAGE = 'v4-open-thread';

function browser() {
  return {
    window: typeof window === 'undefined' ? undefined : window,
    navigator: typeof navigator === 'undefined' ? undefined : navigator,
    Notification: typeof Notification === 'undefined' ? undefined : Notification,
  };
}

function isIOS(nav) {
  const ua = nav?.userAgent || '';
  return /iPad|iPhone|iPod/i.test(ua) || (nav?.platform === 'MacIntel' && (nav?.maxTouchPoints || 0) > 1);
}

function isStandalone(win, nav) {
  return Boolean(nav?.standalone) || Boolean(win?.matchMedia?.('(display-mode: standalone)').matches);
}

// What stands between this browser and push notifications, in the order the user must fix it.
export function pushSupport(env = browser()) {
  const { window: win, navigator: nav, Notification: notification } = env;
  if (!win?.isSecureContext) return 'insecure';
  if (!nav?.serviceWorker || !win.PushManager || !notification) {
    return isIOS(nav) && !isStandalone(win, nav) ? 'ios-install' : 'unsupported';
  }
  if (notification.permission === 'denied') return 'denied';
  return 'ready';
}

export function urlBase64ToUint8Array(value) {
  const base64 = (value + '='.repeat((4 - (value.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from(raw, character => character.charCodeAt(0));
}

export function pushSubscribedHere() {
  try { return localStorage.getItem(SUBSCRIBED_KEY) === 'on'; } catch { return false; }
}

function rememberSubscribed(on) {
  try { if (on) localStorage.setItem(SUBSCRIBED_KEY, 'on'); else localStorage.removeItem(SUBSCRIBED_KEY); } catch { /* best effort */ }
}

async function pushRequest(path, options = {}) {
  const response = await apiFetch(path, { ...options, home: true });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || 'Notification settings could not be saved.');
  return data;
}

export function registerServiceWorker(env = browser()) {
  if (pushSupport(env) === 'insecure' || !env.navigator?.serviceWorker) return Promise.resolve(null);
  return env.navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => null);
}

async function registration(env) {
  return (await env.navigator.serviceWorker.getRegistration('/')) || env.navigator.serviceWorker.register('/sw.js', { scope: '/' });
}

export async function currentPushSubscription(env = browser()) {
  if (pushSupport(env) !== 'ready') return null;
  const existing = await env.navigator.serviceWorker.getRegistration('/');
  return existing ? existing.pushManager.getSubscription() : null;
}

// Returns 'subscribed' or the reason it could not be.
export async function enablePush(env = browser()) {
  const support = pushSupport(env);
  if (support !== 'ready') return support;
  const permission = env.Notification.permission === 'granted' ? 'granted' : await env.Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'dismissed';
  const { publicKey } = await pushRequest('/api/push');
  const worker = await registration(env);
  let subscription = await worker.pushManager.getSubscription();
  if (subscription && !sameKey(subscription, publicKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ||= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
  const { endpoint, keys } = subscription.toJSON();
  await pushRequest('/api/push/subscription', { method: 'PUT', body: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } } });
  rememberSubscribed(true);
  reportPresence(true, env);
  return 'subscribed';
}

function sameKey(subscription, publicKey) {
  const current = subscription.options?.applicationServerKey;
  if (!current) return true;
  const expected = urlBase64ToUint8Array(publicKey);
  const actual = new Uint8Array(current);
  return actual.length === expected.length && actual.every((byte, index) => byte === expected[index]);
}

export async function disablePush(env = browser()) {
  const subscription = await currentPushSubscription(env).catch(() => null);
  if (subscription) {
    await pushRequest('/api/push/subscription', { method: 'DELETE', body: { endpoint: subscription.endpoint } }).catch(() => {});
    await subscription.unsubscribe().catch(() => {});
  }
  rememberSubscribed(false);
}

export async function sendTestPush(env = browser()) {
  const subscription = await currentPushSubscription(env);
  if (!subscription) throw new Error('Turn notifications on for this device first.');
  return pushRequest('/api/push/test', { method: 'POST', body: { endpoint: subscription.endpoint } });
}

// Tells the server this device is on screen, so it is not notified about what it already shows.
export async function reportPresence(visible, env = browser()) {
  if (!pushSubscribedHere()) return;
  const subscription = await currentPushSubscription(env).catch(() => null);
  if (!subscription) return;
  await pushRequest('/api/push/presence', { method: 'POST', body: { endpoint: subscription.endpoint, visible } }).catch(() => {});
}

// Keeps this device's flag and the server's copy in step with the browser's real subscription:
// a lapsed one clears the flag (so in-page notices return), a live one is re-sent in case the
// server dropped it.
export async function syncPushSubscription(env = browser()) {
  if (!pushSubscribedHere()) return;
  const subscription = await currentPushSubscription(env).catch(() => null);
  if (!subscription) { rememberSubscribed(false); return; }
  const { endpoint, keys } = subscription.toJSON();
  await pushRequest('/api/push/subscription', { method: 'PUT', body: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } } }).catch(() => {});
}

export function startPresenceReporting(env = browser()) {
  const doc = env.window?.document;
  if (!doc) return () => {};
  const report = () => reportPresence(doc.visibilityState === 'visible', env);
  syncPushSubscription(env).then(report, report);
  const timer = env.window.setInterval(() => { if (doc.visibilityState === 'visible') report(); }, PRESENCE_INTERVAL_MS);
  doc.addEventListener('visibilitychange', report);
  env.window.addEventListener('pagehide', report);
  return () => {
    env.window.clearInterval(timer);
    doc.removeEventListener('visibilitychange', report);
    env.window.removeEventListener('pagehide', report);
  };
}

// A thread to open from a notification: the ?thread= launch parameter, removed once read.
export function takeLaunchThread(win = browser().window) {
  if (!win?.location) return null;
  const url = new URL(win.location.href);
  const thread = url.searchParams.get('thread');
  if (!thread) return null;
  url.searchParams.delete('thread');
  win.history?.replaceState?.(win.history.state, '', url.pathname + url.search + url.hash);
  return thread;
}

export function onNotificationThread(handler, env = browser()) {
  const worker = env.navigator?.serviceWorker;
  if (!worker?.addEventListener) return () => {};
  const listener = event => {
    if (event.data?.type === OPEN_THREAD_MESSAGE && typeof event.data.sessionId === 'string') handler(event.data.sessionId);
  };
  worker.addEventListener('message', listener);
  return () => worker.removeEventListener('message', listener);
}
