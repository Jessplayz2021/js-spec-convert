// The archive engine against hostile and damaged input: every name comes back safe, every limit
// holds, header sizes are never trusted, and broken archives are refused quickly with a
// ConvertError (never a hang, a crash or a stack overflow). Each test is a regression guard for
// one of those promises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ConvertError } from '../public/convert/core.js';
import { extractArchive, listArchive, makeArchive } from '../public/convert/archive.js';
import { safeEntryPath } from '../public/convert/archive-safe.js';
import { makeZip } from '../public/convert/zip.js';
import { MANIFEST, fixture, rar4Patch, rar5ClaimSize, rar5CompInfo, rar5Headers, rar5Rename, refusesQuickly, rng, sha256 } from './archive-helpers.mjs';

const enc = new TextEncoder();

test('names: every hostile form becomes a safe relative path', () => {
  const cases = [
    ['../../evil.txt', 'evil.txt'],
    ['a/../../b.txt', 'a/b.txt'],
    ['/etc/passwd', 'etc/passwd'],
    ['C:\\Windows\\system32\\x.dll', 'Windows/system32/x.dll'],
    ['C:relative.txt', 'relative.txt'],
    ['\\\\?\\C:\\x.txt', 'x.txt'],
    ['\\\\server\\share\\x.txt', 'server/share/x.txt'],
    ['..\\..\\x.txt', 'x.txt'],
    ['./a/./b.txt', 'a/b.txt'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['dir/aux/x.txt', 'dir/_aux/x.txt'],
    ['COM1.log', '_COM1.log'],
    ['tab\there.txt', 'tab_here.txt'],
    ['nul\u0000byte.txt', 'nul_byte.txt'],
    ['bell\u0007.txt', 'bell_.txt'],
    ['gpj\u202Eexe.txt', 'gpj_exe.txt'],
    ['name:stream.txt', 'name_stream.txt'],
    ['what?.txt', 'what_.txt'],
    ['trailing. . ', 'trailing'],
    ['folder./x.txt', 'folder/x.txt'],
    ['ok/name.txt', 'ok/name.txt'],
    ['日本語/ファイル.txt', '日本語/ファイル.txt'],
  ];
  for (const [raw, want] of cases) assert.equal(safeEntryPath(raw).name, want, raw);
  assert.equal(safeEntryPath('x'.repeat(300)).name.length, 255);
  assert.equal(safeEntryPath('../..').name, '');
  assert.equal(safeEntryPath('dir/').dir, true);
});

test('names: long runs of dots, spaces and slashes are cleaned in linear time', () => {
  const t = performance.now();
  safeEntryPath(`${'. '.repeat(200000)}x`);
  safeEntryPath(`a${' .'.repeat(200000)}`);
  safeEntryPath(`${'/'.repeat(400000)}a${'/'.repeat(400000)}`);
  assert.ok(performance.now() - t < 1000);
});

test('names: a RAR 5 archive with hostile names unpacks to safe, unique names', async () => {
  let bytes = fixture('rar5-stored.rar');
  const renames = {
    'hello.txt': '../../../../outside.txt',
    'empty.txt': 'C:\\Windows\\win.ini',
    'notes/frost.txt': '/etc/CON',
    'notes/deeper/random.bin': 'UNICODE/CAFÉ ÜNÏCÖDÉ.TXT',
  };
  for (const [from, to] of Object.entries(renames)) bytes = rar5Rename(bytes, from, to);
  const { files, notes } = await extractArchive(bytes);
  const names = files.map((f) => f.name).sort();
  assert.ok(names.includes('outside.txt'));
  assert.ok(names.includes('Windows/win.ini'));
  assert.ok(names.includes('etc/_CON'));
  // The renamed file collides (ignoring case) with one already there, so it gets " (2)".
  assert.ok(names.includes('UNICODE/CAFÉ ÜNÏCÖDÉ (2).TXT') || names.includes('unicode/café ünïcödé (2).txt'));
  for (const n of names) assert.ok(!n.includes('..') && !n.startsWith('/') && !/^[a-z]:/i.test(n), n);
  assert.ok(notes.some((n) => /names were changed to be safe/.test(n)));
  const listed = await listArchive(bytes);
  assert.ok(listed.entries.every((e) => !e.name.includes('..')));
});

test('names: a RAR 4 archive with a "..\\" name unpacks inside the folder', async () => {
  const bytes = fixture('rar4-stored-links.rar');
  const at = Buffer.from(bytes).indexOf('test.txt');
  const pos = at - 32;
  assert.equal(bytes[pos + 2], 0x74);
  const evil = rar4Patch(bytes, pos, (b) => b.set(enc.encode('..\\x.txt'), at));
  const { entries } = await listArchive(evil);
  assert.ok(entries.some((e) => e.name === 'x.txt' && e.renamed));
  const { files } = await extractArchive(evil);
  assert.ok(files.some((f) => f.name === 'x.txt'));
});

test('limits: total, per file, entry count and name length are all enforced before unpacking', async () => {
  const rar = fixture('rar5-normal.rar');
  await refusesQuickly(assert, () => extractArchive(rar, { maxTotal: 1000 }), /would unpack to more than 1,000 bytes|more than 1000|too much to open/);
  await refusesQuickly(assert, () => extractArchive(rar, { maxEntry: 100 }), /the most for one file is/);
  await refusesQuickly(assert, () => listArchive(rar, { maxEntries: 3 }), /holds \d+ entries; the most that can be opened is 3/);
  await refusesQuickly(assert, () => listArchive(rar, { maxNameBytes: 10 }), /name longer than 10 bytes/);
  const old = fixture('rar4-unicode.rar');
  await refusesQuickly(assert, () => extractArchive(old, { maxTotal: 10 }), /too much to open/);
  await refusesQuickly(assert, () => listArchive(old, { maxEntries: 2 }), /the most that can be opened is 2/);
  const zip = fixture('zip-winrar.zip');
  await refusesQuickly(assert, () => extractArchive(zip, { maxTotal: 1000 }), /too much to open/);
  await refusesQuickly(assert, () => listArchive(zip, { maxEntries: 3 }), /the most that can be opened is 3/);
});

test('limits: the default caps are 1 GB in all and 10,000 entries', async () => {
  const many = await makeZip(Array.from({ length: 10001 }, (_, i) => ({ name: `f${i}`, bytes: new Uint8Array() })), { compress: false });
  await refusesQuickly(assert, () => listArchive(many), /10,001 entries; the most that can be opened is 10,000/);
  const huge = rar5ClaimSize(fixture('rar5-stored.rar'), 'hello.txt', 2 ** 40);
  await refusesQuickly(assert, () => extractArchive(huge), /more than 1 GB/);
});

test('bombs: an archive claiming far more than its size allows is refused before unpacking', async () => {
  const rar = rar5ClaimSize(fixture('rar5-normal.rar'), 'notes/frost.txt', 200 * 1024 * 1024);
  await refusesQuickly(assert, () => listArchive(rar), /claims to unpack to 200 MB from only .*zip bombs/);
  const zip = await makeZip([{ name: 'a.txt', bytes: enc.encode('hi') }]);
  const at = Buffer.from(zip).indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  new DataView(zip.buffer).setUint32(at + 24, 0xfffffff0, true);
  await refusesQuickly(assert, () => listArchive(zip), /from only|too much to open/);
});

test('header sizes are never trusted: liars are caught while unpacking, without big allocations', async () => {
  const name = 'notes/frost.txt';
  const real = MANIFEST['rar5-normal.rar'];
  assert.ok(real.files[name]);
  const size = rar5Headers(fixture('rar5-normal.rar')).find((h) => h.name === name).unpSize;
  // Claims less than the data: decoding stops at the claimed size.
  await refusesQuickly(assert, () => extractArchive(rar5ClaimSize(fixture('rar5-normal.rar'), name, size - 100), { only: [name] }), /damaged/);
  // Claims more: the data runs out.
  await refusesQuickly(assert, () => extractArchive(rar5ClaimSize(fixture('rar5-normal.rar'), name, size + 100), { only: [name] }), /damaged/);
  // Stored, with the wrong size.
  await refusesQuickly(assert, () => extractArchive(rar5ClaimSize(fixture('rar5-stored.rar'), 'hello.txt', 10), { only: ['hello.txt'] }), /damaged/);
  // A 4 GB dictionary on a small file: the window follows the data, not the header.
  const bigDict = rar5CompInfo(fixture('rar5-normal.rar'), name, (ci) => (ci & ~(15 << 10)) | (15 << 10));
  const t = performance.now();
  const { files } = await extractArchive(bigDict, { only: [name] });
  assert.equal(sha256(files[0].bytes), real.files[name]);
  assert.ok(performance.now() - t < 1000);
});

test('memory: a RAR 4 PPMd block may not ask for more than allowed', async () => {
  await refusesQuickly(assert, () => extractArchive(fixture('rar4-filter.rar'), { maxPpmdMemory: 1024 }), /needs more than 1 KB of memory/);
});

test('newer RAR 5 methods (WinRAR 7 large dictionaries) are refused clearly', async () => {
  const v7 = rar5CompInfo(fixture('rar5-normal.rar'), 'notes/frost.txt', (ci) => (ci & ~0x3f) | 1);
  await refusesQuickly(assert, () => extractArchive(v7, { only: ['notes/frost.txt'] }), /newer RAR method/);
});

// Fuzzing: thousands of damaged archives, each must be refused (or, rarely, still read) fast,
// and only ever with a ConvertError.
async function survives(bytes, label) {
  const t = performance.now();
  for (const fn of [listArchive, extractArchive]) {
    try {
      await fn(bytes);
    } catch (err) {
      assert.ok(err instanceof ConvertError, `${label}: ${err?.constructor?.name}: ${err?.message}`);
      assert.ok(err.message.length > 10 && !/undefined|NaN|\[object/.test(err.message), `${label}: ${err.message}`);
    }
  }
  const took = performance.now() - t;
  assert.ok(took < 2000, `${label} took ${took.toFixed(0)} ms`);
}

test('fuzz: random damage to every fixture never hangs or throws anything but a ConvertError', async () => {
  const r = rng(2026);
  for (const name of Object.keys(MANIFEST)) {
    const good = fixture(name);
    for (let i = 0; i < 120; i++) {
      const bad = good.slice();
      const flips = 1 + (r() % 8);
      for (let k = 0; k < flips; k++) bad[r() % bad.length] ^= 1 << (r() % 8);
      await survives(bad, `${name} flip #${i}`);
    }
    for (let i = 0; i < 20; i++) await survives(good.subarray(0, r() % good.length), `${name} cut #${i}`);
  }
});

test('fuzz: compressed data replaced by noise (headers intact) is refused, not trusted', async () => {
  const r = rng(7);
  for (const name of ['rar5-normal.rar', 'rar5-solid.rar', 'rar5-x86.rar', 'rar5-delta.rar', 'rar5-window.rar', 'rar4-unicode.rar', 'rar4-filter.rar', 'rar4-lowdist.rar']) {
    const good = fixture(name);
    for (let i = 0; i < 60; i++) {
      const bad = good.slice();
      // Noise over a stretch past the first headers, where packed data lives.
      const start = 64 + (r() % Math.max(1, bad.length - 128));
      const len = 1 + (r() % 512);
      for (let k = start; k < Math.min(bad.length, start + len); k++) bad[k] = r() & 0xff;
      await survives(bad, `${name} noise #${i}`);
    }
  }
});

test('making zips: hostile names going in are cleaned, never refused', async () => {
  const zip = await makeArchive([
    { name: '../../up.txt', bytes: enc.encode('a') },
    { name: 'C:\\abs\\x.txt', bytes: enc.encode('b') },
    { name: '', bytes: enc.encode('c') },
  ]);
  const { files } = await extractArchive(zip);
  assert.deepEqual(files.map((f) => f.name), ['up.txt', 'abs/x.txt', 'file']);
});
