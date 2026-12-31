// JS SPEC // CONVERT - a file converter that runs in your browser. Plain Node, no dependencies.
//   node server.mjs          then open http://127.0.0.1:4194
//   node server.mjs --demo   the same page on http://127.0.0.1:4204 (CONVERT keeps nothing, so
//                            the demo only differs in its port and banner)
//
// Every conversion happens in the page itself: files are read, converted and saved by the
// browser and never sent anywhere, not even to this server. This server only hands out the
// page's own files, /health for the hub and /api/summary for the hub's widget. It has no upload
// route, reads no request bodies and stores nothing. See the README's "How it's kept safe".

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadRemote, remoteConfigPath, remoteGate, remoteBanner, PRIVATE_MESSAGE, REMOTE_OFF } from './lib/remote.mjs';
import { CONVERTERS } from './public/convert/index.js';
import { GROUPS } from './public/convert/core.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const APP = 'JS SPEC // CONVERT';
export const VERSION = '1.0';
export const DEFAULT_PORT = 4194;
export const DEMO_PORT = 4204;

const HTML = 'text/html; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';
const PNG = 'image/png';
const WOFF2 = 'font/woff2';
const SW_FILE = 'public/sw.js';
const js = (name) => [`/${name}`, [`public/${name}`, JS]];

// Only these files are served - nothing else on disk is reachable. tests/server.test.mjs checks
// that every file in public/ is listed here and every file listed here exists.
export const STATIC = Object.freeze(Object.fromEntries([
  ['/', ['public/index.html', HTML]],
  ['/index.html', ['public/index.html', HTML]],
  ['/app.css', ['public/app.css', 'text/css; charset=utf-8']],
  js('app.js'),
  js('pwa.js'),
  js('belt.js'),
  js('archive-tools.js'),
  ['/archive-tools.css', ['public/archive-tools.css', 'text/css; charset=utf-8']],
  js('extract-folder.js'),
  js('video-view.js'),
  ['/video.css', ['public/video.css', 'text/css; charset=utf-8']],
  js('convert/video.js'),
  js('convert/fast-webm.js'),
  js('archive-view.js'),
  js('archive-worker.js'),
  js('sw.js'),
  js('convert/core.js'),
  js('convert/index.js'),
  js('convert/image.js'),
  js('convert/image-env.js'),
  js('convert/bmp.js'),
  js('convert/ico.js'),
  js('convert/data.js'),
  js('convert/csv.js'),
  js('convert/yaml.js'),
  js('convert/xlsx.js'),
  js('convert/zip.js'),
  js('convert/deflate.js'),
  js('convert/unzip.js'),
  js('convert/archive-safe.js'),
  js('convert/archive.js'),
  js('convert/rar.js'),
  js('convert/rar5.js'),
  js('convert/rar4.js'),
  js('convert/ppmd7.js'),
  js('convert/blake2sp.js'),
  js('convert/xml.js'),
  js('convert/text.js'),
  js('convert/markdown.js'),
  js('convert/html-text.js'),
  js('convert/wrpl.js'),
  js('convert/games.js'),
  ['/fonts/overpass-600.woff2', ['public/fonts/overpass-600.woff2', WOFF2]],
  ['/fonts/overpass-800.woff2', ['public/fonts/overpass-800.woff2', WOFF2]],
  ['/fonts/overpass-mono-700.woff2', ['public/fonts/overpass-mono-700.woff2', WOFF2]],
  ['/fonts/OFL.txt', ['public/fonts/OFL.txt', 'text/plain; charset=utf-8']],
  ['/favicon.svg', ['public/favicon.svg', 'image/svg+xml']],
  ['/manifest.webmanifest', ['public/manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/apple-touch-icon.png', ['public/icons/icon-180.png', PNG]],
  ['/icons/icon-180.png', ['public/icons/icon-180.png', PNG]],
  ['/icons/icon-512.png', ['public/icons/icon-512.png', PNG]],
]));

// img-src blob: lets the page show previews of converted images and lets the SVG reader draw an
// SVG from the file's bytes. Nothing is ever fetched from anywhere but this server.
export const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost']);
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** CONVERT only ever listens on 127.0.0.1. -> null if fine, else the message to print. */
export function bindProblem(host) {
  if (String(host) === '127.0.0.1') return null;
  return `Refusing to listen on HOST=${String(host).slice(0, 60)}: CONVERT only listens on 127.0.0.1. For your phone, use Tailscale Serve (see the README), never a LAN address.`;
}

// The service worker's cache name follows the files it caches: its BUILD line is stamped with a
// hash of every file served from STATIC, so any change to the page gives the browser a new worker
// and a fresh cache, with no version number to remember to bump.
const SW_BUILD_LINE = "const BUILD = 'dev';";
export async function serviceWorkerSource(root = ROOT) {
  const hash = crypto.createHash('sha256');
  for (const file of [...new Set(Object.values(STATIC).map(([f]) => f))].sort()) {
    hash.update(`${file}\0`).update(await fs.readFile(path.join(root, file)));
  }
  const src = await fs.readFile(path.join(root, SW_FILE), 'utf8');
  if (!src.includes(SW_BUILD_LINE)) throw new Error(`${SW_FILE} has no BUILD line to stamp.`);
  return src.replace(SW_BUILD_LINE, `const BUILD = '${hash.digest('hex').slice(0, 12)}';`);
}

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra });
  res.end(payload);
}

/**
 * The door. On the PC: Host exactly 127.0.0.1:<port> or localhost:<port>, from a loopback
 * connection, with no proxy headers. From the phone: Tailscale Serve, a host from remote.json and
 * an allowed Tailscale-User-Login (lib/remote.mjs, shared with the family).
 */
export function hostGate(req, port, remote = REMOTE_OFF) {
  if (!LOOPBACK_PEERS.has(req.socket?.remoteAddress)) return { ok: false, status: 421 };
  const host = String(req.headers.host ?? '').toLowerCase();
  const name = host.replace(/:\d+$/, '');
  const loopbackOk = LOOPBACK_NAMES.has(name) && host === `${name}:${port}`;
  return remoteGate({ loopbackOk, headers: req.headers, port, remote });
}

/** Origins that may read /health cross-origin: the hub on another local port, or the tailnet name. */
export function healthCorsAllowed(origin, remote = REMOTE_OFF) {
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return true;
  const m = /^https:\/\/([^/:]+)(:\d+)?$/.exec(origin);
  return Boolean(m && remote?.enabled && remote.hosts.includes(m[1].toLowerCase()));
}

/** What the hub's widget shows: how many conversions there are, per group. Nothing about files. */
export function summary(converters = CONVERTERS) {
  const count = (g) => converters.filter((c) => c.group === g).length;
  const label = { image: 'Images', data: 'Data', text: 'Text' };
  return {
    app: APP,
    headline: `${converters.length} conversions, all done in your browser`,
    conversions: converters.length,
    items: GROUPS.map((g) => ({ label: label[g], value: String(count(g)) })),
  };
}

export function createServer({ remote = REMOTE_OFF, demo = false, log = console } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      // Only origin-form targets ("/path"): an absolute-form one or "*" names no page of ours,
      // whatever the Host says; nor does "//..." (or "/\"), which a URL parser reads as another host.
      if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//') || req.url.startsWith('/\\')) return send(res, 421, { error: 'Unknown host.' });
      const url = new URL(req.url, 'http://local');
      if (url.host !== 'local') return send(res, 421, { error: 'Unknown host.' });
      const gate = hostGate(req, server.address()?.port, remote);
      if (gate.status === 403) return send(res, 403, PRIVATE_MESSAGE, 'text/plain; charset=utf-8');
      if (!gate.ok) return send(res, 421, { error: 'Unknown host.' });
      const read = req.method === 'GET' || req.method === 'HEAD';
      if (!read) return send(res, 405, { error: 'CONVERT takes no uploads: files are converted in your browser.' }, undefined, { Allow: 'GET, HEAD', Connection: 'close' });

      if (url.pathname === '/health') {
        const origin = String(req.headers.origin ?? '');
        const cors = healthCorsAllowed(origin, remote) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
        return send(res, 200, req.method === 'HEAD' ? '' : { ok: true, app: APP, version: VERSION, demo }, undefined, cors);
      }
      if (url.pathname === '/api/summary') return send(res, 200, req.method === 'HEAD' ? '' : summary());
      if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'No such API route.' });

      const entry = STATIC[url.pathname];
      if (!entry) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
      const body = entry[0] === SW_FILE ? await serviceWorkerSource() : await fs.readFile(path.join(ROOT, entry[0]));
      return send(res, 200, req.method === 'HEAD' ? '' : body, entry[1]);
    } catch (err) {
      log.error?.(err?.stack ?? err);
      if (!res.headersSent && !res.destroyed) send(res, 500, { error: 'Something broke on the server - check the window CONVERT runs in.' });
    }
  });
  return server;
}

/** Starts CONVERT. Used by the command line and the startup tests. -> { server, port } */
export async function start({ HOST = '127.0.0.1', PORT = DEFAULT_PORT, demo = false, remote = null, env = process.env, log = console } = {}) {
  const bad = bindProblem(HOST);
  if (bad) throw new Error(bad);
  // ~/.jsspec/remote.json, shared by the family (JSSPEC_REMOTE points elsewhere). Never in the demo.
  const rem = demo ? REMOTE_OFF : (remote ?? loadRemote(remoteConfigPath(env)));
  const server = createServer({ remote: rem, demo, log });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, () => { server.off('error', reject); resolve(); });
  });
  const port = server.address().port;
  log.info?.(`\n  JS SPEC // CONVERT${demo ? ' - DEMO MODE' : ''}`);
  log.info?.(`  Page:        http://127.0.0.1:${port}`);
  log.info?.(`  Converts:    ${CONVERTERS.length} ways, in the browser. Files never reach this server.`);
  log.info?.(`  ${remoteBanner(port, rem)}`);
  log.info?.('  Ctrl+C to stop.\n');
  return { server, port };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2);
  const demo = argv.includes('--demo') || process.env.CONVERT_DEMO === '1';
  const HOST = process.env.HOST ?? '127.0.0.1';
  if (bindProblem(HOST)) {
    console.error(`\n  ${bindProblem(HOST)}\n`);
    process.exit(1);
  }
  const PORT = Number(process.env.PORT ?? (demo ? DEMO_PORT : DEFAULT_PORT));
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  try {
    await start({ HOST, PORT, demo });
  } catch (err) {
    if (err.code === 'EADDRINUSE') console.error(`\n  Port ${PORT} is busy - CONVERT is probably already running. Try http://127.0.0.1:${PORT}\n`);
    else console.error(`\n  ${err.message}\n`);
    process.exit(1);
  }
}
