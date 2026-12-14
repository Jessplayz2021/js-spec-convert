// Makes the archive test fixtures in tests/fixtures/archives/ (Windows, with WinRAR installed).
//
//   node tools/make-archive-fixtures.mjs [--rar "C:\Program Files\WinRAR\Rar.exe"] [--libarchive <libarchive checkout>]
//
// Every input is synthetic: text, pseudo-random bytes, x86-like code and sampled waves, all made
// here from fixed seeds (never anyone's real files). RAR 5 archives come from Rar.exe; RAR 4
// samples (WinRAR 7 can no longer write RAR 4) are copied from libarchive's test suite
// (BSD-2-Clause, see THIRD-PARTY-NOTICES.md) when --libarchive points at a checkout, and are
// checked with UnRAR.exe. manifest.json records the SHA-256 of every file each archive must
// unpack to, which tests/archive-rar.test.mjs checks.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'tests', 'fixtures', 'archives');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const RAR = arg('--rar', 'C:\\Program Files\\WinRAR\\Rar.exe');
const UNRAR = join(dirname(RAR), 'UnRAR.exe');
const WINRAR = join(dirname(RAR), 'WinRAR.exe'); // Rar.exe can't write zips; WinRAR.exe can
const LIBARCHIVE = arg('--libarchive', null);
const STAMP = new Date('2026-01-02T03:04:06Z');

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

// ---- synthetic inputs ---------------------------------------------------------------------
function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
}

function words(seed, count) {
  const vocab = ['ice', 'frost', 'snow', 'river', 'stone', 'quiet', 'north', 'light', 'cold', 'glass', 'winter', 'harbour', 'lantern', 'pine', 'drift', 'blue', 'morning', 'shore', 'echo', 'field'];
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < count; i++) out.push(vocab[r() % vocab.length] + ((i + 1) % 12 === 0 ? '.\n' : ' '));
  return Buffer.from(out.join(''));
}

function randomBytes(seed, n) {
  const r = rng(seed);
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = r() & 0xff;
  return b;
}

// Bytes shaped like x86 code: filler with CALL (E8) and JMP (E9) to a few targets, so RAR's
// x86 filter has something to change.
function x86Like(seed, n) {
  const r = rng(seed);
  const b = Buffer.alloc(n);
  const targets = [0x1000, 0x1840, 0x2200, 0x3c80, 0x5010];
  let i = 0;
  while (i < n - 5) {
    const k = r() % 10;
    if (k < 3) {
      b[i] = k === 0 ? 0xe9 : 0xe8;
      b.writeInt32LE(targets[r() % targets.length] - (i + 5), i + 1);
      i += 5;
    } else {
      b[i++] = [0x55, 0x89, 0xe5, 0x8b, 0x45, 0x08, 0x5d, 0xc3, 0x90][r() % 9];
    }
  }
  return b;
}

// Four interleaved 8-bit channels of slow waves: what RAR's delta filter is for.
function waves(n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    const ch = i % 4;
    const t = Math.floor(i / 4);
    b[i] = Math.round(128 + 100 * Math.sin((t * (ch + 1)) / 40)) & 0xff;
  }
  return b;
}

// Bigger than the smallest dictionary (128 KB), so the decoder's window wraps around.
function longRepeats(seed, n) {
  const block = randomBytes(seed, 1024);
  const r = rng(seed + 1);
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i += 1024) block.copy(b, i, 0, Math.min(1024, n - i));
  for (let i = 0; i < n; i += 4001) b[i] = r() & 0xff;
  return b;
}

const SETS = {
  basic: {
    'hello.txt': Buffer.from('Hello from JS SPEC // CONVERT.\nThis file is made up for tests.\n'),
    'notes/frost.txt': words(1, 500),
    'notes/deeper/random.bin': randomBytes(2, 600),
    'unicode/café ünïcödé.txt': Buffer.from('accents\n'),
    'unicode/日本語のファイル.txt': Buffer.from('日本語\n'),
    'unicode/Ελληνικά.txt': Buffer.from('ελληνικά\n'),
    'empty.txt': Buffer.alloc(0),
    'empty-folder/': null,
  },
  solid: {
    'a.txt': words(3, 900),
    'b.txt': words(3, 1000),
    'c/c.txt': words(4, 700),
    'c/d.bin': randomBytes(5, 500),
  },
  x86: { 'program.bin': x86Like(6, 6000) },
  delta: { 'samples.raw': waves(12000) },
  blake: { 'one.txt': words(9, 400), 'two/two.txt': words(10, 300), 'three.bin': randomBytes(11, 900) },
  window: { 'long.bin': longRepeats(7, 300000) },
  small: { 'hello.txt': Buffer.from('Hello from JS SPEC // CONVERT.\n') },
  volume: { 'random.bin': randomBytes(8, 4000) },
};

function writeSet(name) {
  const dir = mkdtempSync(join(tmpdir(), `convert-fixture-${name}-`));
  for (const [path, data] of Object.entries(SETS[name])) {
    const full = join(dir, ...path.split('/'));
    if (data === null) mkdirSync(full, { recursive: true });
    else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
    }
  }
  // Fixed times, files and folders alike, so the archives come out the same each time.
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const full = join(d, e);
      if (statSync(full).isDirectory()) walk(full);
      utimesSync(full, STAMP, STAMP);
    }
  };
  walk(dir);
  return dir;
}

const hashes = (name) => Object.fromEntries(Object.entries(SETS[name]).filter(([, d]) => d !== null).map(([p, d]) => [p, sha256(d)]));

// ---- archives ------------------------------------------------------------------------------
const manifest = { generated: 'tools/make-archive-fixtures.mjs', archives: {} };
mkdirSync(outDir, { recursive: true });

function rar(out, set, switches, expect = { files: hashes(set) }, exe = RAR) {
  const src = writeSet(set);
  const target = join(outDir, out);
  rmSync(target, { force: true });
  // -cfg- ignores any rar.ini or RAR environment variable.
  execFileSync(exe, ['a', '-cfg-', exe === RAR ? '-idq' : '-ibck', '-y', '-r', '-ep1', ...switches, target, `${src}\\*`], { stdio: 'inherit' });
  rmSync(src, { recursive: true, force: true });
  manifest.archives[out] = expect;
}

rar('rar5-normal.rar', 'basic', ['-m3']);
rar('rar5-stored.rar', 'basic', ['-m0']);
rar('rar5-solid.rar', 'solid', ['-m5', '-s']);
rar('rar5-blake2.rar', 'blake', ['-m3', '-htb', '-tsm1']); // and whole-second Unix times
rar('rar5-x86.rar', 'x86', ['-m3', '-mcE+']);
rar('rar5-delta.rar', 'delta', ['-m3', '-mc4D+']);
rar('rar5-window.rar', 'window', ['-m3', '-md128k']);
rar('rar5-password.rar', 'small', ['-m3', '-pconvert-test'], { refuse: 'password' });
rar('rar5-header-password.rar', 'small', ['-m3', '-hpconvert-test'], { refuse: 'password', list: 'password' });
rar('zip-winrar.zip', 'basic', ['-afzip', '-m3'], undefined, WINRAR);

// A zip from Windows' own Compress-Archive (its folder entries, its UTF-8 flag habits).
{
  const src = writeSet('basic');
  const target = join(outDir, 'zip-powershell.zip');
  rmSync(target, { force: true });
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${src}\\*' -DestinationPath '${target}'`], { stdio: 'inherit' });
  rmSync(src, { recursive: true, force: true });
  manifest.archives['zip-powershell.zip'] = { files: hashes('basic') };
}

// A set in several parts: only the first part is kept, which must be refused.
{
  const src = writeSet('volume');
  const base = join(tmpdir(), `convert-fixture-vol-${process.pid}`);
  mkdirSync(base, { recursive: true });
  execFileSync(RAR, ['a', '-cfg-', '-idq', '-y', '-ep1', '-m0', '-v2k', join(base, 'set.rar'), `${src}\\*`], { stdio: 'inherit' });
  copyFileSync(join(base, 'set.part1.rar'), join(outDir, 'rar5-multivolume.part1.rar'));
  rmSync(base, { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
  manifest.archives['rar5-multivolume.part1.rar'] = { refuse: 'parts', list: 'parts' };
}

// RAR 4 samples from libarchive's tests, checked against UnRAR.exe.
const LIBARCHIVE_SAMPLES = {
  'test_read_format_rar.rar': 'rar4-stored-links.rar',
  'test_read_format_rar_unicode.rar': 'rar4-unicode.rar',
  'test_read_format_rar3_lowdist_reset.rar': 'rar4-lowdist.rar',
  'test_read_format_rar_filter_incomplete_block.rar': 'rar4-filter.rar',
  'test_read_format_rar_encryption_data.rar': 'rar4-password.rar',
  'test_read_format_rar_encryption_header.rar': 'rar4-header-password.rar',
  'test_read_format_rar4_solid_encrypted.rar': 'rar4-solid-password.rar',
};

// UnRAR.exe writes this name (UTF-8 bytes without RAR's Unicode flag) in the console's code
// page; libarchive's own test expects the UTF-8 reading, as CONVERT gives.
const NAME_FIXES = { 'abcdefghijklmnopqrsp\u00e2\u00e5p\u00e9\u00a6p\u00e2\u00ea.txt': 'abcdefghijklmnopqrs\u30c6\u30b9\u30c8.txt' };

function uudecode(text) {
  const out = [];
  let started = false;
  for (const line of text.split(/\r?\n/)) {
    if (!started) {
      started = line.startsWith('begin ');
      continue;
    }
    if (line === 'end' || line === '`') break;
    const n = (line.charCodeAt(0) - 32) & 63;
    if (!n) continue;
    const bytes = [];
    for (let i = 1; i + 3 < line.length + 1 && bytes.length < n; i += 4) {
      const c = [0, 1, 2, 3].map((k) => ((line.charCodeAt(i + k) || 32) - 32) & 63);
      bytes.push((c[0] << 2) | (c[1] >> 4), ((c[1] & 15) << 4) | (c[2] >> 2), ((c[2] & 3) << 6) | c[3]);
    }
    out.push(...bytes.slice(0, n));
  }
  return Buffer.from(out);
}

function unrarHashes(file) {
  const dir = mkdtempSync(join(tmpdir(), 'convert-unrar-'));
  try {
    execFileSync(UNRAR, ['x', '-cfg-', '-idq', '-y', '-p-', file, `${dir}\\`], { stdio: 'pipe' });
  } catch {
    // Refused (passwords): there's nothing to hash.
  }
  const files = {};
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const full = join(d, e);
      const st = statSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files[relative(dir, full).replace(/\\/g, '/')] = sha256(readFileSync(full));
    }
  };
  walk(dir);
  rmSync(dir, { recursive: true, force: true });
  return files;
}

if (LIBARCHIVE) {
  for (const [name, out] of Object.entries(LIBARCHIVE_SAMPLES)) {
    const uu = join(LIBARCHIVE, 'libarchive', 'test', `${name}.uu`);
    if (!existsSync(uu)) throw new Error(`missing ${uu}`);
    const target = join(outDir, out);
    writeFileSync(target, uudecode(readFileSync(uu, 'latin1')));
    const files = Object.fromEntries(Object.entries(unrarHashes(target)).map(([k, v]) => [NAME_FIXES[k] ?? k, v]));
    manifest.archives[out] = /password/.test(out) ? { refuse: out.includes('header') ? 'password' : out.includes('solid') ? 'solid|password' : 'password', source: `libarchive ${name}` } : { files, source: `libarchive ${name}` };
  }
} else {
  // Keep the RAR 4 entries from the last run.
  const old = existsSync(join(outDir, 'manifest.json')) ? JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) : { archives: {} };
  for (const [k, v] of Object.entries(old.archives)) if (v.source) manifest.archives[k] = v;
}

// Every RAR 5 sample must unpack with UnRAR.exe to exactly what went in.
for (const [name, entry] of Object.entries(manifest.archives)) {
  if (!entry.files || entry.source || !name.endsWith('.rar')) continue;
  const got = unrarHashes(join(outDir, name));
  for (const [path, hash] of Object.entries(entry.files)) {
    if (got[path] !== hash) throw new Error(`${name}: UnRAR.exe gave a different ${path}`);
  }
}

writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
let total = 0;
for (const f of readdirSync(outDir)) total += statSync(join(outDir, f)).size;
console.log(`fixtures: ${readdirSync(outDir).length} files, ${(total / 1024).toFixed(1)} KB in ${relative(root, outDir)}`);
