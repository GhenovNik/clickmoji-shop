// v3: the precached manifest and offline page changed. An installed v2 worker still holds both,
// manifest cache-first and offline HTML, in 'clickmoji-cache-v2', and a byte-identical worker file
// never starts a new install. Installing v3 fetches both again into the new cache; activating v3
// deletes v2, so nothing is cleared by hand.
// v2: v1 also cached server-rendered responses (React Server Component payloads, `?_rsc=`), so a
// page refresh after a language switch or a data change could replay a stale copy forever.
// Activating v2 deletes the v1 cache.
// v4 isolates installation from an already controlling v3 worker. A successful
// reload fetch obtains the current network response even if HTTP cache is fresh;
// addAll commits the precache only on success, and activation removes older caches.
const CACHE_NAME = 'clickmoji-cache-v4';
const OFFLINE_URL = '/offline.html';
const MANIFEST_URL = '/manifest.json';
const STATIC_ASSETS = [MANIFEST_URL, '/icon.svg', OFFLINE_URL];

// Only immutable, content-hashed build output and the precached files are served from the cache;
// every page and every server-rendered payload depends on the cookies and goes to the network.
function isCacheable(url) {
  return (
    url.origin === self.location.origin &&
    (url.pathname.startsWith('/_next/static/') || STATIC_ASSETS.includes(url.pathname))
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(
          STATIC_ASSETS.map((url) =>
            url === MANIFEST_URL ? new Request(url, { cache: 'reload' }) : url
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.map((key) => (key === CACHE_NAME ? null : caches.delete(key))))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE_URL)));
    return;
  }

  if (!isCacheable(url)) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;

      return fetch(event.request).then((response) => {
        if (response && response.ok) {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone));
        }
        return response;
      });
    })
  );
});
