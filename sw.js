/* Caches the app shell and CDN libraries so the page opens offline. Models are cached by worker.js. */
const SHELL = 'zmv-shell-v3';
const FILES = ['./', 'index.html', 'main.js', 'worker.js'];
const CDN = ['cdn.tailwindcss.com', 'cdn.jsdelivr.net'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await cache.addAll(FILES);
    // The first page load happens before this worker controls it, so fetch Tailwind here.
    const tw = 'https://cdn.tailwindcss.com/';
    await fetch(tw, { mode: 'no-cors', credentials: 'omit' }).then((r) => cache.put(tw, r)).catch(() => {});
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => e.waitUntil((async () => {
  await caches.delete('zmv-shell-v1');
  await caches.delete('zmv-shell-v2');
  await self.clients.claim();
})()));

/* Cross-origin isolation lets ONNX Runtime use several threads, even on static hosts. */
function isolate(res) {
  if (res.type === 'opaque') return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  const local = url.origin === location.origin;
  if (e.request.method !== 'GET' || (!local && !CDN.includes(url.hostname))) return;
  e.respondWith((async () => {
    const cache = await caches.open(SHELL);
    const hit = await cache.match(e.request);
    if (hit && !local) return hit; // CDN files: cache first
    try {
      // own files: network first, and revalidate so the browser's HTTP cache cannot serve an old worker.js/main.js
      const res = await (local && e.request.mode !== 'navigate' ? fetch(e.request, { cache: 'no-cache' }) : fetch(e.request));
      if (res.ok || res.type === 'opaque') cache.put(e.request, res.clone());
      return local ? isolate(res) : res;
    } catch (err) {
      if (hit) return local ? isolate(hit) : hit;
      throw err;
    }
  })());
});
