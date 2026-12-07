const CACHE = 'apm-shell-v1';
const SHELL = ['/', '/style.css', '/app.js', '/alerts.js', '/icon.svg'];

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

// Network first: the cache only lets the app open when the PC is unreachable.
// Cloudflare Access redirects pass straight through and are never cached.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !SHELL.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(event.request);
      if (res.ok && !res.redirected) await cache.put(url.pathname, res.clone());
      return res;
    } catch (err) {
      const cached = await cache.match(url.pathname);
      if (cached) return cached;
      throw err;
    }
  })());
});

// iOS revokes push permission if a push arrives without a visible notification.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data.json();
  } catch {}
  event.waitUntil((async () => {
    await self.registration.showNotification(data.title || 'Agent PC Monitor', {
      body: data.body || '',
      tag: data.tag,
      icon: '/icons/icon-192.png',
    });
    for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage({ type: 'alerts-changed' });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const [client] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!client) return self.clients.openWindow('/#alerts');
    await client.focus();
    client.postMessage({ type: 'open-alerts' });
  })());
});
