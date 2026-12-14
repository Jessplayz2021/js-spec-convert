// public/convert/archive.js and rar.js on real archives: every fixture in tests/fixtures/archives/
// (RAR 5 from WinRAR's Rar.exe, RAR 4 from libarchive's tests, zips from WinRAR and PowerShell)
// must unpack to exactly the bytes that went in (their SHA-256 is in manifest.json), and every
// archive CONVERT can't open must be refused with a message a person can act on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveFormat, extractArchive, listArchive } from '../public/convert/archive.js';
import { blake2sp } from '../public/convert/blake2sp.js';
import { MANIFEST, fixture, refusesQuickly, sha256 } from './archive-helpers.mjs';

const REFUSALS = {
  password: /locked with a password, and password-protected archives aren't supported yet/,
  parts: /one part of a set .*several parts aren't supported yet/,
  'solid|password': /solid RAR 4 archive, which isn't supported yet|password/,
};
// Archives that unpack with UnRAR.exe but use something CONVERT doesn't read yet.
const NOT_YET = { 'rar4-filter.rar': /"f2500\.bin" in the RAR archive was packed with RAR's "best for text" method \(PPMd\), which isn't supported yet/ };

for (const [name, want] of Object.entries(MANIFEST)) {
  if (NOT_YET[name]) {
    test(`${name}: refused for now, with a clear message`, async () => {
      await refusesQuickly(assert, () => extractArchive(fixture(name)), NOT_YET[name]);
      assert.ok((await listArchive(fixture(name))).entries.length > 0);
    });
  } else if (want.files) {
    test(`${name}: every file unpacks to exactly what went in`, async () => {
      const bytes = fixture(name);
      const { format, files } = await extractArchive(bytes);
      assert.equal(format, archiveFormat(bytes));
      const got = Object.fromEntries(files.map((f) => [f.name, sha256(f.bytes)]));
      assert.deepEqual(got, want.files);
      for (const f of files) assert.ok(f.mtime === null || f.mtime instanceof Date);
    });
  } else {
    test(`${name}: refused with a clear message`, async () => {
      await refusesQuickly(assert, () => extractArchive(fixture(name)), REFUSALS[want.refuse]);
      if (want.list) await refusesQuickly(assert, () => listArchive(fixture(name)), REFUSALS[want.list]);
    });
  }
}

test('formats are told apart by their first bytes', () => {
  assert.equal(archiveFormat(fixture('rar5-normal.rar')), 'rar5');
  assert.equal(archiveFormat(fixture('rar4-unicode.rar')), 'rar4');
  assert.equal(archiveFormat(fixture('zip-winrar.zip')), 'zip');
  assert.equal(archiveFormat(new TextEncoder().encode('plain text')), null);
  assert.equal(archiveFormat(new Uint8Array()), null);
  assert.equal(archiveFormat('Rar!'), null);
});

test('listing a RAR 5 archive: names, sizes, folders, method and times, without unpacking', async () => {
  const { format, entries } = await listArchive(fixture('rar5-normal.rar'));
  assert.equal(format, 'rar5');
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  assert.ok(byName['empty-folder'].dir);
  assert.ok(byName.notes.dir);
  assert.equal(byName['hello.txt'].size, 63);
  assert.equal(byName['notes/frost.txt'].method, 'normal');
  assert.equal(byName['empty.txt'].size, 0);
  assert.ok(byName['unicode/日本語のファイル.txt']);
  assert.ok(byName['unicode/café ünïcödé.txt']);
  assert.equal(byName['hello.txt'].mtime.toISOString(), '2026-01-02T03:04:06.000Z');
  for (const e of entries) assert.equal(e.encrypted, false);
  const stored = await listArchive(fixture('rar5-stored.rar'));
  assert.ok(stored.entries.filter((e) => !e.dir).every((e) => e.method === 'stored' && e.packedSize === e.size));
});

test('listing a RAR 4 archive: links are marked, and Unicode names read', async () => {
  const { format, entries } = await listArchive(fixture('rar4-stored-links.rar'));
  assert.equal(format, 'rar4');
  assert.ok(entries.some((e) => e.link));
  assert.ok(entries.some((e) => e.dir));
  const uni = await listArchive(fixture('rar4-unicode.rar'));
  assert.ok(uni.entries.some((e) => e.name === '表だよ/漢字長いファイル名long-filename-in-漢字.txt'));
});

test('listing shows encrypted RAR files (the names are readable) but they are refused on unpacking', async () => {
  const { entries } = await listArchive(fixture('rar5-password.rar'));
  assert.deepEqual(entries.map((e) => [e.name, e.encrypted]), [['hello.txt', true]]);
  const old = await listArchive(fixture('rar4-password.rar'));
  assert.ok(old.entries.every((e) => e.encrypted));
});

test('a solid RAR 5 archive: one file from the middle comes out right (the ones before are unpacked and dropped)', async () => {
  const want = MANIFEST['rar5-solid.rar'].files;
  for (const name of Object.keys(want)) {
    const { files } = await extractArchive(fixture('rar5-solid.rar'), { only: [name] });
    assert.deepEqual(files.map((f) => [f.name, sha256(f.bytes)]), [[name, want[name]]]);
  }
});

test('only: a function choosing entries, and progress after each file', async () => {
  const seen = [];
  const { files } = await extractArchive(fixture('rar5-normal.rar'), {
    only: (e) => e.name.startsWith('unicode/'),
    onProgress: (p) => seen.push(p),
  });
  assert.equal(files.length, 3);
  assert.deepEqual(seen.map((p) => [p.done, p.total]), [[1, 3], [2, 3], [3, 3]]);
  assert.equal(seen.at(-1).bytes, files.reduce((n, f) => n + f.bytes.length, 0));
  const none = await extractArchive(fixture('rar5-normal.rar'), { only: [] });
  assert.equal(none.files.length, 0);
});

test('RAR 5 checksums: BLAKE2sp archives are checked with BLAKE2sp', async () => {
  const { files } = await extractArchive(fixture('rar5-blake2.rar'));
  assert.equal(files.length, 3);
  // Different inputs, different hashes, always 32 bytes (the fixture is the real check: its
  // hashes were written by WinRAR).
  const a = blake2sp(new Uint8Array(1000));
  const b = blake2sp(new Uint8Array(1001));
  assert.equal(a.length, 32);
  assert.notDeepEqual(a, b);
});

test('RAR 5 damage is caught by the checksum', async () => {
  const bytes = fixture('rar5-stored.rar');
  const at = Buffer.from(bytes).indexOf('Hello from JS SPEC');
  const broken = bytes.slice();
  broken[at] ^= 1;
  await refusesQuickly(assert, () => extractArchive(broken, { only: ['hello.txt'] }), /"hello\.txt" in the RAR archive is damaged \(its checksum doesn't match\)/);
  const blake = fixture('rar5-blake2.rar').slice();
  blake[blake.length - 40] ^= 0x10; // inside the last file's packed data
  await assert.rejects(extractArchive(blake), /damaged/);
});

test('notes say what was left out: links and empty folders', async () => {
  const { notes } = await extractArchive(fixture('rar4-stored-links.rar'));
  assert.ok(notes.some((n) => /1 link .* left out/.test(n)));
  assert.ok(notes.some((n) => /1 empty folder isn't included/.test(n)));
});

test('things that aren\'t RAR or zip, and RAR 1.4, are refused', async () => {
  await refusesQuickly(assert, () => extractArchive(new TextEncoder().encode('just text')), /isn't a zip or RAR archive/);
  await refusesQuickly(assert, () => extractArchive(new Uint8Array()), /isn't a zip or RAR archive/);
  await refusesQuickly(assert, () => listArchive(null), /no archive/);
  const old = new Uint8Array([0x52, 0x45, 0x7e, 0x5e, 7, 0, 0, 0, 0, 0]);
  await refusesQuickly(assert, () => listArchive(old), /RAR 1\.4 or older/);
});
