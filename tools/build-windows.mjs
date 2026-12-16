// Build a single, console-free Windows app. The server's allowlist is the source of truth.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { draw } from './make-icons.mjs';
import { makeIco } from '../public/convert/ico.js';
import { APP, VERSION, SECURITY_HEADERS, STATIC, summary } from '../server.mjs';

const root = join(import.meta.dirname, '..');
const desktop = join(root, 'desktop');
const read = (name) => readFileSync(join(root, name));

export function desktopBundle(goLicense) {
  const files = {};
  const put = (path, type, data) => { files[path] = { type, body: Buffer.from(data).toString('base64') }; };
  const json = (path, data) => put(path, 'application/json; charset=utf-8', JSON.stringify(data));
  for (const [path, [file, type]] of Object.entries(STATIC)) {
    // Each run gets its own temporary origin. Don't install a worker or cache anything there.
    if (path === '/sw.js' || path === '/manifest.webmanifest') continue;
    let bytes = read(path === '/pwa.js' ? 'desktop/session.js' : file);
    if (file === 'public/index.html') {
      bytes = bytes.toString().replace(/ *<link rel="manifest"[^>]+>\n/, '')
        .replace('Works offline once opened ·', '<a href="/licenses.txt" target="_blank" rel="noopener">Licences</a> ·');
    }
    put(path, type, bytes);
  }
  json('/health', { ok: true, app: APP, version: VERSION, demo: false });
  json('/api/summary', summary());
  put('/licenses.txt', 'text/plain; charset=utf-8',
    [read('LICENSE'), read('THIRD-PARTY-NOTICES.md'), 'Go runtime', goLicense].join('\n\n'));
  return { files, headers: SECURITY_HEADERS };
}

function build() {
  const go = (args, env = {}) => execFileSync('go', args, { cwd: desktop, env: { ...process.env, ...env } });
  const goRoot = go(['env', 'GOROOT']).toString().trim();
  const bundle = desktopBundle(readFileSync(join(goRoot, 'LICENSE')));
  writeFileSync(join(desktop, 'bundle.json'), JSON.stringify(bundle));
  const icon = makeIco([16, 24, 32, 48, 64, 128, 256].map((size) => ({ width: size, height: size, png: draw(size) })));
  writeFileSync(join(desktop, 'convert.ico'), icon);
  go(['tool', 'rsrc', '-arch', 'amd64', '-ico', 'convert.ico', '-o', 'icon_windows_amd64.syso']);
  const output = join(root, 'dist');
  mkdirSync(output, { recursive: true });
  const name = 'JS-SPEC-Convert.exe';
  const target = join(output, name);
  go(['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -H=windowsgui', '-o', target, '.'],
    { GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' });
  const hash = createHash('sha256').update(readFileSync(target)).digest('hex');
  writeFileSync(target + '.sha256', hash + '  ' + name + '\n');
  writeFileSync(join(output, 'Licences.txt'), Buffer.from(bundle.files['/licenses.txt'].body, 'base64'));
  console.log('Built', target, 'SHA-256', hash);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) build();
