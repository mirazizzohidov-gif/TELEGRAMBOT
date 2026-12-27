// Sahifa va rasmlar telefonda saqlanadi: internet bo'lmasa ham ilova ochiladi va ishlaydi.
const SHELL = 'sanash-__VER__';
const IMG = 'sanash-img';
const FILES = ['/api/sanash', '/api/sanash?f=app.js', '/api/sanash?f=zxing.js', '/api/sanash?f=zxing.wasm'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES.map((u) => new Request(u, { cache: 'no-cache' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((all) => Promise.all(all.filter((k) => k.startsWith('sanash-') && k !== SHELL && k !== IMG).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname !== '/api/sanash') return;
  const path = u.pathname + u.search;
  if (FILES.includes(path)) e.respondWith(caches.open(SHELL).then((c) => c.match(path)).then((r) => r || fetch(e.request)));
  else if (u.searchParams.has('img')) e.respondWith(caches.open(IMG).then((c) => c.match(path)).then((r) => r || fetch(e.request)));
});
