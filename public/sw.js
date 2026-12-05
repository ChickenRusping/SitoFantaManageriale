const CACHE = 'fcm-shell-v2';
const OFFLINE_PAGE = '/offline.html';
const PRECACHE = [
  OFFLINE_PAGE, '/fcm-status.css', '/fcm-mark.png', '/fcm-wordmark.png',
  '/manifest.json', '/fcm-icon-192-v2.png', '/fcm-icon-512-v2.png',
  '/fcm-maskable-512-v2.png', '/fcm-apple-touch-180-v2.png', '/fcm-favicon-48-v2.png',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE.map(path => new Request(path, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key === 'fantam-v1' || (key.startsWith('fcm-shell-') && key !== CACHE))
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function navigate(request) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(request, { signal: controller.signal });
    if (response.status < 500) return response;
  } catch {
    // Serve the last installed service page on network failure.
  } finally {
    clearTimeout(timeout);
  }
  const offline = await caches.open(CACHE).then(cache => cache.match(OFFLINE_PAGE));
  if (offline) {
    return new Response(offline.body, {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  return new Response('FCM non è raggiungibile. Riprova e, se continua, scrivi agli admin nel gruppo WhatsApp della lega.', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(navigate(request));
  } else if (PRECACHE.includes(url.pathname) && !url.search) {
    event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(request)) || fetch(request)));
  }
});
