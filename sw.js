// Offline support.
// 1) The app itself is cached, so it opens without internet.
// 2) Map pieces you have already looked at are kept, so those areas still show offline.
// City search always needs internet.
const SHELL_CACHE = 'cc-shell-v3';
const MAP_CACHE = 'cc-map-v1';
const MAP_LIMIT = 6000; // map pieces kept; the oldest are dropped first
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest',
  'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-180.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL_CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  const keep = [SHELL_CACHE, MAP_CACHE];
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => !keep.includes(k)).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

let puts = 0;
async function trim() {
  const c = await caches.open(MAP_CACHE);
  const keys = await c.keys();
  if (keys.length > MAP_LIMIT) await Promise.all(keys.slice(0, keys.length - MAP_LIMIT).map(k => c.delete(k)));
}
async function networkFirst(req, cacheName) {
  try {
    const r = await fetch(req);
    if (r.ok) { const copy = r.clone(); caches.open(cacheName).then(c => c.put(req, copy)); }
    return r;
  } catch (err) {
    const hit = await caches.match(req, { ignoreSearch: cacheName === SHELL_CACHE });
    if (hit) return hit;
    if (cacheName === SHELL_CACHE && req.mode === 'navigate') return caches.match('index.html');
    throw err;
  }
}
async function cacheFirst(req) {
  const hit = await caches.match(req);
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok) {
    const copy = r.clone();
    caches.open(MAP_CACHE).then(c => c.put(req, copy)).then(() => { if (++puts % 200 === 0) trim(); });
  }
  return r;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === location.origin) { e.respondWith(networkFirst(req, SHELL_CACHE)); return; }
  if (u.hostname === 'tiles.openfreemap.org') {
    // Styles and the tile index change now and then: try the network first.
    // Tiles, fonts and icons never change at a given address: serve them from the cache.
    const fresh = u.pathname.startsWith('/styles') || /^\/planet\/?$/.test(u.pathname);
    e.respondWith(fresh ? networkFirst(req, MAP_CACHE) : cacheFirst(req));
  }
});
