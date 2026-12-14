// Zips through the format-neutral API (public/convert/archive.js): "files -> one .zip" with
// makeArchive, and listArchive / extractArchive reading zips from other tools - ZIP64, data
// descriptors, Unicode and code page 437 names, passwords. (tests/zip.test.mjs and
// tests/data-zip.test.mjs cover the strict reader .xlsx uses.)
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { extractArchive, listArchive, makeArchive } from '../public/convert/archive.js';
import { makeZip } from '../public/convert/zip.js';
import { refusesQuickly, rng } from './archive-helpers.mjs';

const enc = new TextEncoder();
const crc32 = (b) => zlib.crc32(b) >>> 0;

// A zip built field by field, for the cases makeZip never writes.
function handZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = e.nameBytes ?? enc.encode(e.name);
    const raw = e.data ?? new Uint8Array();
    const packed = e.method === 8 ? new Uint8Array(zlib.deflateRawSync(raw)) : raw;
    const flags = e.flags ?? 0x800;
    const extra = e.extra ?? new Uint8Array();
    const descriptor = (flags & 8) !== 0;
    const crc = e.crc ?? crc32(raw);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, flags, true);
    local.setUint16(8, e.method ?? 0, true);
    local.setUint16(12, 0x5c22, true); // 2026-01-02
    local.setUint32(14, descriptor ? 0 : crc, true);
    local.setUint32(18, descriptor ? 0 : packed.length, true);
    local.setUint32(22, descriptor ? 0 : raw.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, extra.length, true);
    parts.push(new Uint8Array(local.buffer), name, extra, packed);
    let size = 30 + name.length + extra.length + packed.length;
    if (descriptor) {
      const d = new DataView(new ArrayBuffer(16));
      d.setUint32(0, 0x08074b50, true);
      d.setUint32(4, crc, true);
      d.setUint32(8, packed.length, true);
      d.setUint32(12, raw.length, true);
      parts.push(new Uint8Array(d.buffer));
      size += 16;
    }
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, flags, true);
    c.setUint16(10, e.method ?? 0, true);
    c.setUint16(14, 0x5c22, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, packed.length, true);
    c.setUint32(24, e.usize ?? raw.length, true);
    c.setUint16(28, name.length, true);
    c.setUint16(30, extra.length, true);
    c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name, extra);
    offset += size;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Uint8Array(Buffer.concat([...parts, ...central, new Uint8Array(end.buffer)]));
}

test('makeArchive -> extractArchive: folders, Unicode names, times, empty folders', async () => {
  const when = new Date(2026, 4, 6, 7, 8, 10);
  const text = enc.encode('snow '.repeat(2000));
  const r = rng(3);
  const noise = new Uint8Array(4096).map(() => r() & 0xff);
  const zip = await makeArchive([
    { name: 'docs/readme.txt', bytes: text, mtime: when },
    { name: 'docs/日本語.txt', bytes: enc.encode('こんにちは') },
    { name: 'noise.bin', bytes: noise },
    { name: 'empty/', dir: true },
    { name: 'also-empty', dir: true },
  ]);
  const { format, entries } = await listArchive(zip);
  assert.equal(format, 'zip');
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  assert.equal(byName['docs/readme.txt'].method, 'deflate');
  assert.ok(byName['docs/readme.txt'].packedSize < text.length / 10);
  assert.equal(byName['noise.bin'].method, 'stored'); // deflate wouldn't make it smaller
  assert.ok(byName.empty.dir && byName['also-empty'].dir);
  assert.equal(byName['docs/readme.txt'].mtime.getTime(), when.getTime());

  const { files, notes } = await extractArchive(zip);
  assert.deepEqual(files.map((f) => f.name), ['docs/readme.txt', 'docs/日本語.txt', 'noise.bin']);
  assert.deepEqual(files[0].bytes, text);
  assert.equal(new TextDecoder().decode(files[1].bytes), 'こんにちは');
  assert.deepEqual(files[2].bytes, noise);
  assert.ok(notes.some((n) => /2 empty folders aren't included/.test(n)));
});

test('makeArchive: stored when asked, and Node reads what it writes', async () => {
  const zip = await makeArchive([{ name: 'a.txt', bytes: enc.encode('a'.repeat(1000)) }], { compress: false });
  const { entries } = await listArchive(zip);
  assert.equal(entries[0].method, 'stored');
  const buf = Buffer.from(zip);
  assert.equal(buf.readUInt16LE(8), 0);
  assert.equal(zlib.crc32(buf.subarray(35, 1035)) >>> 0, buf.readUInt32LE(14));
});

test('ZIP64: forced records read back, and Node finds the ZIP64 end record', async () => {
  const zip = await makeZip([{ name: 'a.txt', bytes: enc.encode('hello') }, { name: 'b/', dir: true }], { zip64: true });
  const buf = Buffer.from(zip);
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 6, 6])));
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 6, 7])));
  const { files } = await extractArchive(zip);
  assert.equal(new TextDecoder().decode(files[0].bytes), 'hello');
});

test('ZIP64: more than 65,534 entries switch it on by themselves', async () => {
  const many = Array.from({ length: 65540 }, (_, i) => ({ name: `f/${i}.txt`, bytes: new Uint8Array() }));
  const zip = await makeZip(many, { compress: false });
  const buf = Buffer.from(zip);
  assert.equal(buf.readUInt16LE(buf.length - 22 + 10), 0xffff);
  const { entries } = await listArchive(zip, { maxEntries: 70000 });
  assert.equal(entries.filter((e) => !e.dir).length, 65540);
});

test('reading: data descriptors, the Info-ZIP Unicode name field, and code page 437 names', async () => {
  const unicodeName = enc.encode('déjà vu.txt');
  const up = new Uint8Array(9 + unicodeName.length);
  const v = new DataView(up.buffer);
  v.setUint16(0, 0x7075, true);
  v.setUint16(2, 5 + unicodeName.length, true);
  up[4] = 1;
  v.setUint32(5, crc32(enc.encode('deja vu.txt')), true);
  up.set(unicodeName, 9);
  const zip = handZip([
    { name: 'streamed.txt', data: enc.encode('written in one pass '.repeat(50)), method: 8, flags: 0x808 },
    { name: 'deja vu.txt', flags: 0, extra: up, data: enc.encode('x') },
    { nameBytes: new Uint8Array([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]), flags: 0, data: enc.encode('y') }, // "caf\x82.txt" in CP437
  ]);
  const { files } = await extractArchive(zip);
  assert.deepEqual(files.map((f) => f.name), ['streamed.txt', 'déjà vu.txt', 'café.txt']);
  assert.equal(files[0].bytes.length, 1000);
});

test('reading: passwords, unknown methods and wrong checksums are refused clearly', async () => {
  const locked = handZip([{ name: 'secret.txt', data: enc.encode('x'), flags: 0x801 }]);
  await refusesQuickly(assert, () => extractArchive(locked), /"secret\.txt" in the zip is locked with a password, and password-protected zips aren't supported yet/);
  const { entries } = await listArchive(locked);
  assert.equal(entries[0].encrypted, true);
  const bzip = handZip([{ name: 'b.txt', data: enc.encode('x'), method: 12 }]);
  await refusesQuickly(assert, () => extractArchive(bzip), /compressed in a way that isn't supported \(bzip2\)/);
  const wrong = handZip([{ name: 'c.txt', data: enc.encode('x'), crc: 1234 }]);
  await refusesQuickly(assert, () => extractArchive(wrong), /checksum/);
});

test('reading: a file that inflates past its stated size is stopped, and overlapping files are refused', async () => {
  const liar = handZip([{ name: 'big.txt', data: enc.encode('z'.repeat(100000)), method: 8, usize: 10 }]);
  await refusesQuickly(assert, () => extractArchive(liar), /unpacks to more than it should/);
  const twice = handZip([{ name: 'a.txt', data: enc.encode('data') }, { name: 'b.txt', data: enc.encode('data') }]);
  const tb = Buffer.from(twice);
  const second = tb.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  tb.writeUInt32LE(0, second + 42); // b.txt's data points at a.txt's
  await refusesQuickly(assert, () => listArchive(new Uint8Array(tb)), /overlap each other/);
});

test('extract: duplicate names get " (2)", and only picks by the listed names', async () => {
  const zip = handZip([
    { name: 'Same.txt', data: enc.encode('1') },
    { name: 'same.TXT', data: enc.encode('2') },
    { name: 'other.txt', data: enc.encode('3') },
  ]);
  const { entries } = await listArchive(zip);
  assert.deepEqual(entries.map((e) => e.name), ['Same.txt', 'same (2).TXT', 'other.txt']);
  const { files } = await extractArchive(zip, { only: new Set(['same (2).TXT']) });
  assert.deepEqual(files.map((f) => [f.name, new TextDecoder().decode(f.bytes)]), [['same (2).TXT', '2']]);
});
