// JS SPEC // CONVERT service worker, after QUOTES's and COUNCIL's (council#6). It keeps exactly one
// thing on the device: the page itself (HTML, CSS, scripts, icons). CONVERT does all its work in
// the page, so with this copy it keeps converting when the PC can't be reached.
//
// - Files are never cached or seen here: they never go over the network at all. The worker only
//   answers for the shell files below; /api/... and /health go to the network as normal.
// - The shell goes to the network first, so a new CONVERT shows up straight away. The saved copy
//   is used only when the network fails, doesn't answer within NETWORK_TIMEOUT_MS (a PC that's
//   off over Tailscale never answers at all), or `tailscale serve` says CONVERT is down.
// - The cache is written only when this worker installs, never while it runs, so it holds one
//   complete, matching copy of the shell and nothing a later response could slip in.
// - BUILD is stamped by the server with a hash of the shell files (server.mjs), so any change
//   to them makes a new worker: it installs the new shell under a new name, takes over at once
//   (skipWaiting, clients.claim) and deletes the old copy.
// - SHELL must list every file server.mjs serves (tests/pwa.test.mjs checks it).

const BUILD = 'dev';
const PREFIX = 'convert-shell-';
const CACHE = `${PREFIX}${BUILD}`;
const SHELL = [
  '/',
  '/app.css',
  '/app.js',
  '/pwa.js',
  '/belt.js',
  '/archive-tools.js',
  '/archive-tools.css',
  '/extract-folder.js',
  '/video-view.js',
  '/video.css',
  '/convert/video.js',
  '/convert/fast-webm.js',
  '/archive-view.js',
  '/archive-worker.js',
  '/convert/core.js',
  '/convert/index.js',
  '/convert/image.js',
  '/convert/image-env.js',
  '/convert/bmp.js',
  '/convert/ico.js',
  '/convert/data.js',
  '/convert/csv.js',
  '/convert/yaml.js',
  '/convert/xlsx.js',
  '/convert/zip.js',
  '/convert/deflate.js',
  '/convert/unzip.js',
  '/convert/archive-safe.js',
  '/convert/archive.js',
  '/convert/rar.js',
  '/convert/rar5.js',
  '/convert/rar4.js',
  '/convert/ppmd7.js',
  '/convert/blake2sp.js',
  '/convert/xml.js',
  '/convert/text.js',
  '/convert/markdown.js',
  '/convert/html-text.js',
  '/convert/wrpl.js',
  '/convert/games.js',
  '/fonts/overpass-600.woff2',
  '/fonts/overpass-800.woff2',
  '/fonts/overpass-mono-700.woff2',
  '/fonts/OFL.txt',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/apple-touch-icon.png',
  '/icons/icon-180.png',
  '/icons/icon-512.png',
];
const SHELL_PATHS = new Set(SHELL);
const LIVE = /^\/(api(\/|$)|health$)/;

const NETWORK_TIMEOUT_MS = 4000;
// After one request has failed, the rest of the launch goes straight to the saved copy, so a
// dead connection costs one timeout rather than one per file.
const OFFLINE_GRACE_MS = 10_000;
// Over the tailnet, `tailscale serve` answers 502 itself when the PC is on but CONVERT isn't.
const GATEWAY_DOWN = new Set([502, 503, 504]);
let offlineUntil = 0;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // addAll fails on any non-2xx (a 403 "This app is private.", a 502), so a broken install
    // keeps the old worker and is tried again next time. 'reload' skips the HTTP cache.
    await cache.addAll(SHELL.map((p) => new Request(p, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

/** The cache key for a shell request, or null to leave the request entirely to the browser. */
function shellKey(request) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (LIVE.test(url.pathname)) return null;
  if (request.mode === 'navigate') return url.pathname === '/' || url.pathname === '/index.html' ? '/' : null;
  return SHELL_PATHS.has(url.pathname) && url.search === '' ? url.pathname : null;
}

/** Network first; the saved copy only when CONVERT can't be reached. */
async function shellResponse(key) {
  const saved = () => caches.match(key, { cacheName: CACHE });
  if (Date.now() < offlineUntil) {
    const hit = await saved();
    if (hit) return hit;
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), NETWORK_TIMEOUT_MS);
  try {
    const res = await fetch(key, { signal: abort.signal });
    if (!GATEWAY_DOWN.has(res.status)) {
      offlineUntil = 0;
      return res; // a 403 "private" included: that's CONVERT's real answer
    }
    offlineUntil = Date.now() + OFFLINE_GRACE_MS;
    return (await saved()) ?? res;
  } catch (err) {
    offlineUntil = Date.now() + OFFLINE_GRACE_MS;
    const hit = await saved();
    if (hit) return hit;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const key = shellKey(event.request);
  if (key) event.respondWith(shellResponse(key));
});
