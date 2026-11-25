// V4 service worker: push notifications and home-screen install only.
// There is deliberately no fetch handler, so nothing (app shell or API) is ever cached
// and every reload shows the latest deploy.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

function readPush(event) {
  try { return event.data ? event.data.json() : {}; } catch { return {}; }
}

self.addEventListener('push', event => {
  const data = readPush(event);
  // Browsers penalise pushes that show nothing, so every push shows a notification.
  event.waitUntil(self.registration.showNotification(data.title || 'V4', {
    body: data.body || 'A thread needs you.',
    tag: data.tag || 'v4',
    renotify: Boolean(data.tag),
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: data.url || '/', sessionId: data.sessionId || null },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const { url = '/', sessionId = null } = event.notification.data || {};
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (open) {
      if (sessionId) open.postMessage({ type: 'v4-open-thread', sessionId });
      return open.focus();
    }
    return self.clients.openWindow(new URL(url, self.location.origin).href);
  })());
});
