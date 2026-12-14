// Zaw Marn Voice - sw.js : app shell + CDN libraries offline.
// (Model files are cached by worker.js / transformers.js in Cache API and are NOT touched here.)
const SHELL = 'zmv-shell-v1';
const FILES = ['./', './index.html', './main.js', './worker.js'];
const CDN = ['cdn.tailwindcss.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  const same = u.origin === self.location.origin;
  if (!same && !CDN.includes(u.hostname)) return;     // Hugging Face etc. => not handled here
  e.respondWith((async () => {
    const cache = await caches.open(SHELL);
    if (same) {                                       // network-first so updates arrive; cache when offline
      try {
        const net = await fetch(req);
        if (net.ok) cache.put(req, net.clone());
        return net;
      } catch (_) {
        return (await cache.match(req, { ignoreSearch: true })) || (await cache.match('./index.html')) || Response.error();
      }
    }
    const hit = await cache.match(req);               // CDN: cache-first
    if (hit) return hit;
    const net = await fetch(req);
    if (net.ok || net.type === 'opaque') cache.put(req, net.clone());
    return net;
  })());
});
