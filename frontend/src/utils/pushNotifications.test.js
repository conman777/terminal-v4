import { afterEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.fn();
vi.mock('./api', () => ({ apiFetch: (...args) => apiFetch(...args) }));

const {
  disablePush, enablePush, onNotificationThread, pushSubscribedHere, pushSupport, syncPushSubscription, takeLaunchThread, urlBase64ToUint8Array,
} = await import('./pushNotifications');

const PUBLIC_KEY = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', platform: 'iPhone' };

function json(body, status = 200) {
  return Promise.resolve({ ok: status < 400, status, json: async () => body });
}

function environment({ secure = true, push = true, permission = 'default', nav = {}, standalone = false, existing = null } = {}) {
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/device',
    options: { applicationServerKey: urlBase64ToUint8Array(PUBLIC_KEY).buffer },
    toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn(async () => true),
  };
  const pushManager = { getSubscription: vi.fn(async () => existing), subscribe: vi.fn(async () => subscription) };
  const worker = { pushManager };
  const env = {
    window: { isSecureContext: secure, matchMedia: () => ({ matches: standalone }), ...(push ? { PushManager: function PushManager() {} } : {}) },
    navigator: { ...nav, ...(push ? { serviceWorker: { register: vi.fn(async () => worker), getRegistration: vi.fn(async () => worker) } } : {}) },
    Notification: push ? { permission, requestPermission: vi.fn(async () => 'granted') } : undefined,
  };
  return { env, pushManager, subscription };
}

afterEach(() => { apiFetch.mockReset(); localStorage.clear(); });

describe('pushSupport', () => {
  it('names what blocks push in the order the user must fix it', () => {
    expect([
      pushSupport(environment({ secure: false }).env),
      pushSupport(environment({ push: false, nav: iphone }).env),
      pushSupport(environment({ push: false, nav: { userAgent: 'Firefox' } }).env),
      pushSupport(environment({ permission: 'denied' }).env),
      pushSupport(environment({ nav: iphone, standalone: true }).env),
    ]).toEqual(['insecure', 'ios-install', 'unsupported', 'denied', 'ready']);
  });
});

describe('enablePush', () => {
  it('asks permission, subscribes with the server key and registers the device on the home server', async () => {
    apiFetch.mockImplementation(url => json(url === '/api/push' ? { publicKey: PUBLIC_KEY, subscriptions: 0 } : { subscriptions: 1 }));
    const { env, pushManager } = environment();
    await expect(enablePush(env)).resolves.toBe('subscribed');
    expect(env.Notification.requestPermission).toHaveBeenCalled();
    expect(pushManager.subscribe.mock.calls[0][0]).toEqual({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(PUBLIC_KEY) });
    expect(apiFetch.mock.calls.slice(0, 2)).toEqual([
      ['/api/push', { home: true }],
      ['/api/push/subscription', { method: 'PUT', home: true, body: { endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: { p256dh: 'p', auth: 'a' } } }],
    ]);
    expect(pushSubscribedHere()).toBe(true);
  });

  it('stops without subscribing when the user declines', async () => {
    const { env, pushManager } = environment();
    env.Notification.requestPermission = vi.fn(async () => 'denied');
    await expect(enablePush(env)).resolves.toBe('denied');
    expect([pushManager.subscribe.mock.calls.length, apiFetch.mock.calls.length, pushSubscribedHere()]).toEqual([0, 0, false]);
  });
});

describe('disablePush', () => {
  it('removes the device on the server and unsubscribes the browser', async () => {
    apiFetch.mockImplementation(() => json({ subscriptions: 0 }));
    const { env, subscription } = environment({ permission: 'granted' });
    env.navigator.serviceWorker.getRegistration = vi.fn(async () => ({ pushManager: { getSubscription: async () => subscription } }));
    localStorage.setItem('tv4PushSubscribed', 'on');
    await disablePush(env);
    expect([apiFetch.mock.calls[0], subscription.unsubscribe.mock.calls.length, pushSubscribedHere()]).toEqual([
      ['/api/push/subscription', { method: 'DELETE', home: true, body: { endpoint: subscription.endpoint } }], 1, false,
    ]);
  });
});

describe('takeLaunchThread', () => {
  it('reads the thread a notification opened and removes it from the address bar', () => {
    const replaceState = vi.fn();
    const win = { location: { href: 'https://mac.tail.ts.net:8443/?thread=abc%2F1&x=1#h' }, history: { state: null, replaceState } };
    expect([takeLaunchThread(win), replaceState.mock.calls[0][2]]).toEqual(['abc/1', '/?x=1#h']);
    expect(takeLaunchThread({ location: { href: 'https://mac.tail.ts.net:8443/' } })).toBe(null);
  });
});

describe('onNotificationThread', () => {
  it('opens only well-formed thread messages from the service worker', () => {
    let listener;
    const serviceWorker = { addEventListener: (_, value) => { listener = value; }, removeEventListener: vi.fn() };
    const opened = [];
    const stop = onNotificationThread(id => opened.push(id), { navigator: { serviceWorker } });
    listener({ data: { type: 'v4-open-thread', sessionId: 's1' } });
    listener({ data: { type: 'other', sessionId: 's2' } });
    listener({ data: { type: 'v4-open-thread', sessionId: 3 } });
    stop();
    expect([opened, serviceWorker.removeEventListener.mock.calls.length]).toEqual([['s1'], 1]);
  });
});

describe('syncPushSubscription', () => {
  it('clears the flag when the browser subscription has lapsed', async () => {
    const { env } = environment({ permission: 'granted' });
    localStorage.setItem('tv4PushSubscribed', 'on');
    await syncPushSubscription(env);
    expect([pushSubscribedHere(), apiFetch.mock.calls.length]).toEqual([false, 0]);
  });

  it('re-sends a live subscription so a server that dropped it hears it again', async () => {
    apiFetch.mockImplementation(() => json({ subscriptions: 1 }));
    const { env, subscription } = environment({ permission: 'granted' });
    env.navigator.serviceWorker.getRegistration = vi.fn(async () => ({ pushManager: { getSubscription: async () => subscription } }));
    localStorage.setItem('tv4PushSubscribed', 'on');
    await syncPushSubscription(env);
    expect([pushSubscribedHere(), apiFetch.mock.calls]).toEqual([true, [
      ['/api/push/subscription', { method: 'PUT', home: true, body: { endpoint: subscription.endpoint, keys: { p256dh: 'p', auth: 'a' } } }],
    ]]);
  });
});
