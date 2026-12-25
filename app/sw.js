// Makes the app work offline, and adds the two headers that let the speech engine use several CPU cores.
const VERSION = 'voicelog-app-15'; // the number must match APP in app.js; bump both on every change
const SHELL = ['./', 'styles.css', 'app.js', 'mic.js', 'store.js', 'worker.js', 'mic-worklet.js', 'manifest.webmanifest', 'licenses.txt',
  'engine/fbank.js', 'engine/models.js', 'engine/parakeet.js', 'engine/pipeline.js', 'engine/resample.js', 'engine/speakers.js', 'engine/text.js',
  'vendor/ort.wasm.min.mjs', 'vendor/ort-wasm-simd-threaded.mjs', 'vendor/ort-wasm-simd-threaded.wasm',
  'fonts/atkinson.woff2', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => e.waitUntil((async () => {
  // Copies before version 11 have no update button and could stay on an old version for days. They get this one the next time
  // they load, without having to be closed completely first.
  const active = Math.min(...(await caches.keys()).map((k) => +(/^voicelog-app-(\d+)$/.exec(k)?.[1] ?? Infinity)));
  await (await caches.open(VERSION)).addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })));
  if (active < 11) await self.skipWaiting();
})()));
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('voicelog-app-') && k !== VERSION) await caches.delete(k);
  await self.clients.claim();
})()));

// A new version waits until every window is closed, unless the person taps Update.
self.addEventListener('message', (e) => { if (e.data === 'update') self.skipWaiting(); });

const isolate = (r) => {
  if (!r || r.type === 'opaque' || r.status === 0) return r;
  const headers = new Headers(r.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
};
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Model files are large and the engine saves them itself, with progress.
  if (url.pathname.includes('/models/')) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const hit = await cache.match(e.request.mode === 'navigate' ? './' : e.request, { ignoreSearch: true });
    return isolate(hit ?? await fetch(e.request));
  })());
});
