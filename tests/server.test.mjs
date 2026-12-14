// The server: who may talk to it, what it serves, and that it takes nothing in.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, REMOTE, TAILNET, startApp, request, viaServe } from './helpers.mjs';
import { STATIC, SECURITY_HEADERS, DEFAULT_PORT, DEMO_PORT, APP, bindProblem, healthCorsAllowed, summary, serviceWorkerSource, start } from '../server.mjs';
import { CONVERTERS } from '../public/convert/index.js';

const quiet = { info() {}, warn() {}, error() {} };

test('ports: 4194 for the app and 4204 for the demo, both outside the other apps\' ports', () => {
  assert.equal(DEFAULT_PORT, 4194);
  assert.equal(DEMO_PORT, 4204);
});

test('only ever listens on 127.0.0.1', () => {
  assert.equal(bindProblem('127.0.0.1'), null);
  for (const h of ['0.0.0.0', '::', 'localhost', '192.168.1.5', '100.64.1.1', '']) assert.match(bindProblem(h), /only listens on 127\.0\.0\.1/);
});

test('the page and every file it needs are served, with the security headers', async (t) => {
  const { port } = await startApp(t);
  for (const route of Object.keys(STATIC)) {
    const r = await request(port, { path: route });
    assert.equal(r.status, 200, route);
    assert.equal(r.headers['content-type'], STATIC[route][1], route);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(r.headers[k.toLowerCase()], v, `${route} ${k}`);
    assert.equal(r.headers['cache-control'], 'no-store');
  }
  const page = await request(port, { path: '/' });
  assert.match(page.text, /<title>JS SPEC \/\/ CONVERT<\/title>/);
});

test('every file in public/ is in STATIC, and every STATIC file exists', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
  const onDisk = walk(path.join(ROOT, 'public')).map((f) => path.relative(ROOT, f).split(path.sep).join('/')).sort();
  const served = [...new Set(Object.values(STATIC).map(([f]) => f))].sort();
  assert.deepEqual(served, onDisk);
});

test('CSP: scripts and styles only from CONVERT itself, nothing fetched from anywhere else', () => {
  const csp = SECURITY_HEADERS['Content-Security-Policy'];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /connect-src 'self';/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:|\*/);
});

test('nothing else on disk is reachable', async (t) => {
  const { port } = await startApp(t);
  for (const p of ['/server.mjs', '/package.json', '/lib/remote.mjs', '/public/app.js', '/../server.mjs', '/%2e%2e/server.mjs', '/convert/', '/convert/../../server.mjs', '/tests/helpers.mjs', '/.git/config', '/app.js?x=1#y']) {
    const r = await request(port, { path: p });
    if (p === '/app.js?x=1#y') assert.equal(r.status, 200, p); // a query string doesn't change which file
    else assert.equal(r.status, 404, p);
  }
});

test('takes no uploads: every method but GET and HEAD is refused, and no body is read', async (t) => {
  const { port } = await startApp(t);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    for (const p of ['/', '/api/convert', '/api/summary', '/health']) {
      const r = await request(port, { method, path: p, body: method === 'OPTIONS' ? undefined : 'x'.repeat(1000) });
      assert.equal(r.status, 405, `${method} ${p}`);
      assert.equal(r.headers.allow, 'GET, HEAD');
      assert.match(r.json.error, /no uploads/);
    }
  }
  const head = await request(port, { method: 'HEAD', path: '/' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('the door: loopback Host on the right port only (DNS-rebinding guard)', async (t) => {
  const { port } = await startApp(t);
  assert.equal((await request(port, { headers: { host: `localhost:${port}` } })).status, 200);
  for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', `127.0.0.1.nip.io:${port}`, '', `[::1]:${port}`]) {
    assert.equal((await request(port, { headers: { host } })).status, 421, host);
  }
  // Absolute-form and scheme-relative targets name no page of ours.
  for (const p of [`http://127.0.0.1:${port}/`, '//evil.example/', '/\\evil.example/', '*']) assert.equal((await request(port, { path: p })).status, 421, p);
});

test('a loopback Host that came through a proxy is refused', async (t) => {
  const { port } = await startApp(t, { remote: REMOTE });
  for (const extra of [{ 'x-forwarded-for': '1.2.3.4' }, { 'tailscale-user-login': 'jess@example.com' }, { via: '1.1 proxy' }, { forwarded: 'for=1.2.3.4' }]) {
    assert.equal((await request(port, { headers: extra })).status, 421, JSON.stringify(extra));
  }
});

test('the phone over Tailscale: allowed logins only; remote off means no tailnet host at all', async (t) => {
  const { port } = await startApp(t, { remote: REMOTE });
  assert.equal((await request(port, { headers: viaServe(port) })).status, 200);
  const stranger = await request(port, { headers: viaServe(port, 'someone@else.com') });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.text, 'This app is private.');
  assert.equal((await request(port, { headers: { ...viaServe(port), host: `${TAILNET}:${port + 1}` } })).status, 421);
  const off = await startApp(t);
  assert.equal((await request(off.port, { headers: viaServe(off.port) })).status, 421);
});

test('/health: for the hub, readable cross-origin from local pages only', async (t) => {
  const { port } = await startApp(t);
  const r = await request(port, { path: '/health', headers: { origin: 'http://127.0.0.1:4180' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, app: APP, version: '1.0', demo: false });
  assert.equal(r.headers['access-control-allow-origin'], 'http://127.0.0.1:4180');
  const evil = await request(port, { path: '/health', headers: { origin: 'https://evil.example' } });
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
  assert.ok(healthCorsAllowed('http://localhost:4180'));
  assert.ok(!healthCorsAllowed('http://127.0.0.1.evil.example'));
  assert.ok(healthCorsAllowed(`https://${TAILNET}:4194`, REMOTE));
  assert.ok(!healthCorsAllowed(`https://${TAILNET}:4194`));
});

test('/api/summary: counts for the hub widget and nothing about any file', async (t) => {
  const { port } = await startApp(t);
  const r = await request(port, { path: '/api/summary' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, summary());
  assert.equal(r.json.conversions, CONVERTERS.length);
  assert.deepEqual(r.json.items.map((i) => i.label), ['Images', 'Data', 'Text']);
  assert.equal(r.json.items.reduce((n, i) => n + Number(i.value), 0), CONVERTERS.length);
  assert.equal((await request(port, { path: '/api/anything' })).status, 404);
});

test('the service worker is stamped with a hash of the files it caches', async () => {
  const a = await serviceWorkerSource();
  assert.match(a, /const BUILD = '[0-9a-f]{12}';/);
  assert.doesNotMatch(a, /const BUILD = 'dev'/);
  assert.equal(await serviceWorkerSource(), a, 'same files, same stamp');
});

test('start(): refuses a non-loopback HOST, then listens and prints where', async (t) => {
  await assert.rejects(start({ HOST: '0.0.0.0', PORT: 0, log: quiet }), /only listens on 127\.0\.0\.1/);
  const lines = [];
  const { server, port } = await start({ PORT: 0, demo: true, log: { info: (l) => lines.push(l), warn() {}, error() {} } });
  t.after(() => new Promise((r) => server.close(r)));
  assert.ok(port > 0);
  assert.ok(lines.some((l) => l.includes('DEMO MODE')));
  assert.ok(lines.some((l) => l.includes('Files never reach this server')));
});
