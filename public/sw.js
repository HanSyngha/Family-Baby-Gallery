// v5 - 해시 붙은 /assets/*만 cache-first, index.html·API는 네트워크 그대로
const CACHE_VERSION = 'v5';
const CACHE_NAME = `peanut-share-assets-${CACHE_VERSION}`;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

// 빌드 해시가 붙은 /assets/* 앱 코드만 cache-first.
// index.html·API(사진 목록·미디어 등)는 가로채지 않고 브라우저가 서버 헤더를 그대로 따른다.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith('/assets/')) return;

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            cache.put(request, response.clone());
          }
          return response;
        });
      })
    )
  );
});

// Service Worker for Push Notifications
self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : {};
  const title = data.title || '땅콩땅콩땅콩콩땅';
  const options = {
    body: data.body || '새로운 사진이 올라왔어요! 🥜',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: data.tag || 'new-media',
    data: { url: data.url || '/' },
    actions: [
      { action: 'open', title: '보러가기 🥜' },
    ],
    vibrate: [100, 50, 100],
    renotify: true,
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      return clients.openWindow(url);
    })
  );
});
