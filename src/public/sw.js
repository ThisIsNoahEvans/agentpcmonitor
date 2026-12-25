const CACHE = 'apm-shell-v11';
const ASSETS = new Set([
  '/pcs.js', '/mona-sans.woff2', '/geist-mono.woff2', '/style.css', '/app.js', '/fmt.js', '/prefs.js', '/charts.js', '/alerts.js',
  '/worktrees.js', '/timeline.js', '/history.js', '/forecast.js', '/actions.js',
  '/usage.js', '/tabs.js', '/customize.js', '/icon.svg',
  '/fleet-history.js', '/fleet-agents.js', '/fleet-analytics.js', '/fleet-health.js', '/fleet-management.js',
]);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

// HTML document (`/`): network-first (Cloudflare Access redirects pass straight through).
// Static shell assets (JS/CSS/icon): stale-while-revalidate for instant loads on mobile.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (url.pathname === '/') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch(event.request);
        if (res.ok && !res.redirected) await cache.put('/', res.clone());
        return res;
      } catch (err) {
        const cached = await cache.match('/');
        if (cached) return cached;
        throw err;
      }
    })());
    return;
  }

  if (ASSETS.has(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cacheKey = url.pathname + url.search;
      const cached = await cache.match(cacheKey);
      const network = fetch(event.request)
        .then((res) => {
          if (res.ok && !res.redirected) cache.put(cacheKey, res.clone());
          return res;
        })
        .catch(() => null);
      if (cached) {
        event.waitUntil(network);
        return cached;
      }
      const res = await network;
      if (res) return res;
      const fallback = await cache.match(url.pathname);
      if (fallback) return fallback;
      throw new Error('Offline');
    })());
  }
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
