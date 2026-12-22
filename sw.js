const CACHE = 'subdesk-v123';
const CACHE_PREFIX = 'subdesk-';
const ASSETS = ['./', 'index.html', 'style.css', 'app.js', 'state.js', 'storage.js', 'notices.js', 'sync.js', 'export.js', 'vertical-pdf.js', 'cmyk.js', 'JapanColor2001Coated.icc', 'USWebCoatedSWOP.icc', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'GenEiKoburiMin6-R.ttf'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(ASSETS.map((a) => c.add(a)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy)));
    }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
