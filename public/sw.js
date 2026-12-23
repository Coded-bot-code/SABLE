// Service worker — SABLE v3.0
const CACHE = 'sable-v4';
const SHELL = ['/', '/app.html', '/app.js', '/style.css', '/manifest.json', '/icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/socket.io/')) return;
  if (e.request.method !== 'GET') return;

  // Network-first for HTML (fresh shell)
  if (e.request.headers.get('accept')?.includes('text/html')) {
    e.respondWith(
      fetch(e.request).then(res => {
        if (res.ok) caches.open(CACHE).then(c => c.put(e.request, res.clone()));
        return res;
      }).catch(() => caches.match(e.request))
    );
    return;
  }

  // Cache-first for static
  e.respondWith(
    caches.match(e.request).then(cached => {
      if (cached) return cached;
      return fetch(e.request).then(res => {
        if (res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      }).catch(() => cached);
    })
  );
});

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data.json(); } catch {}
  const opts = {
    body: data.body || 'New message',
    icon: '/icon.svg',
    badge: '/icon.svg',
    tag: data.data?.conversationId ? `conv-${data.data.conversationId}` : 'sable',
    data: data.data || {},
    renotify: true,
  };
  e.waitUntil(self.registration.showNotification(data.title || 'SABLE', opts));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const convId = e.notification.data?.conversationId;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      for (const client of clients) {
        if ('focus' in client) {
          client.focus();
          if (convId) client.postMessage({ type: 'open-conversation', conversationId: convId });
          return;
        }
      }
      const url = convId ? `/app.html#c=${convId}` : '/app.html';
      return self.clients.openWindow(url);
    })
  );
});