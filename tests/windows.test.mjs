import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { desktopBundle } from '../tools/build-windows.mjs';
import { STATIC, SECURITY_HEADERS, summary } from '../server.mjs';

const { files, headers } = desktopBundle('Go licence goes here');
const text = (route) => Buffer.from(files[route].body, 'base64').toString();

test('portable build uses the web allowlist, types and security headers', () => {
  assert.deepEqual(headers, SECURITY_HEADERS);
  const omitted = ['/manifest.webmanifest', '/sw.js'];
  const added = ['/health', '/api/summary', '/licenses.txt'];
  assert.deepEqual(Object.keys(files).sort(), Object.keys(STATIC).filter((key) => !omitted.includes(key)).concat(added).sort());
  for (const [route, [name, type]] of Object.entries(STATIC)) {
    if (omitted.includes(route)) continue;
    assert.equal(files[route].type, type);
    if (['/', '/index.html', '/pwa.js'].includes(route)) continue;
    assert.equal(files[route].body, readFileSync(join(import.meta.dirname, '..', name)).toString('base64'), route);
  }
  assert.deepEqual(JSON.parse(text('/api/summary')), summary());
});

test('short-lived desktop origins use a session and a one-time archive handoff, with no PWA installation', () => {
  assert.equal(text('/'), text('/index.html'));
  assert.doesNotMatch(text('/'), /manifest\.webmanifest/);
  assert.match(text('/'), /href="\/licenses.txt"/);
  assert.match(text('/licenses.txt'), /Go licence goes here/);
  assert.match(text('/licenses.txt'), /libarchive/i);
  const session = text('/pwa.js');
  assert.doesNotMatch(session, /serviceWorker/);
  assert.match(session, /EventSource\('\/desktop\/session'\)/);
  assert.match(session, /fetch\('\/desktop\/archive'/);
  assert.match(session, /Authorization: 'Bearer '/);
  assert.match(session, /history\.replaceState/);
});
