// Test helpers: CONVERT on a port in 5560-5589 and raw HTTP requests (fetch can't set Host).
// No network anywhere but loopback.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.mjs';
import { parseRemote, REMOTE_OFF } from '../lib/remote.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const quietLog = { info() {}, warn() {}, error() {} };
export const TAILNET = 'pc.tailnet.ts.net';
export const LOGIN = 'jess@example.com';
export const REMOTE = parseRemote({ hosts: [TAILNET], allowedLogins: [LOGIN] });

/** Listens on the first free port in 5560-5589. */
export async function listen(t, server) {
  for (let port = 5560; port <= 5589; port++) {
    const ok = await new Promise((resolve, reject) => {
      const onError = (err) => (err.code === 'EADDRINUSE' ? resolve(false) : reject(err));
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => { server.off('error', onError); resolve(true); });
    });
    if (ok) {
      t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
      return port;
    }
  }
  throw new Error('No free port in 5560-5589.');
}

/** CONVERT's server on a test port. -> { port, server } */
export async function startApp(t, { remote = REMOTE_OFF, demo = false, log = quietLog } = {}) {
  const server = createServer({ remote, demo, log });
  const port = await listen(t, server);
  return { port, server };
}

/** A raw HTTP request. The Host is 127.0.0.1:<port> unless given. -> { status, headers, json, text, body } */
export function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const all = { host: `127.0.0.1:${port}`, ...headers, ...(data !== null ? { 'content-length': Buffer.byteLength(data) } : {}) };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: all, setHost: false }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text, body: buf });
      });
    });
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

/** What Tailscale Serve adds for a signed-in tailnet user. */
export const viaServe = (port, login = LOGIN) => ({ host: `${TAILNET}:${port}`, 'x-forwarded-for': '100.101.102.103', 'x-forwarded-host': `${TAILNET}:${port}`, 'x-forwarded-proto': 'https', 'tailscale-user-login': login, 'tailscale-user-name': 'Jess' });
