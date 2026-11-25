const CACHE_NAME = 'mahiyanganaya-tv-v7';
const PRECACHE_URLS = [
  '/tv/',
  '/tv/index.html',
  '/tv/credits-slide.webp',
  '/tv/credits-slide.png',
  '/tv/logos-only.png',
  '/tv/qr-only.png',
  '/tv/manifest.webmanifest',
  '/tv/icon-192.png',
  '/tv/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (event.data && event.data.type === 'CLEAR_CACHE') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))),
    );
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Ignore non-GET and API / staff requests
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) {
    return;
  }

  // /schedule.json and /version.json must be Network-Only.
  // Never cache or serve from Service Worker cache because HTTP Date/X-Server-Time headers
  // must only reflect live network responses. Offline schedule is hydrated from localStorage.
  if (
    url.pathname.endsWith('/schedule.json') ||
    url.pathname.endsWith('/version.json') ||
    url.pathname.includes('/version.json')
  ) {
    event.respondWith(fetch(event.request));
    return;
  }

  // Navigation (HTML), scripts (.js), and stylesheets (.css):
  // Network-First with Cache Fallback so live code updates immediately upon deployment
  const isCodeOrMarkup =
    event.request.mode === 'navigate' ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css');

  if (isCodeOrMarkup) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(event.request);
          if (cached) return cached;
          if (event.request.mode === 'navigate') {
            const indexCached =
              (await caches.match('/tv/index.html')) ||
              (await caches.match('/tv/')) ||
              (await caches.match('./index.html')) ||
              (await caches.match('./'));
            if (indexCached) return indexCached;
          }
          return new Response('Network offline and asset not cached', { status: 503 });
        }),
    );
    return;
  }

  // Static TV assets (images, fonts, etc.):
  // Cache-First with Background Revalidation
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) {
        // Revalidate in background if online
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          fetch(event.request)
            .then((response) => {
              if (response && response.status === 200) {
                const clone = response.clone();
                caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
              }
            })
            .catch(() => {});
        }
        return cached;
      }
      return fetch(event.request).then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      });
    }),
  );
});

