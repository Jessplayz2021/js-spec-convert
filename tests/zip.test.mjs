// public/convert/zip.js as the page uses it for "Download all": the files come back out of the
// .zip exactly, checked against Node's own inflate and CRC. (tests/data-zip.test.mjs goes much
// further: hostile zips, zip bombs, and Excel workbooks.)
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { makeZip, readZip } from '../public/convert/zip.js';

/** The entries of a zip, read with Node's zlib rather than zip.js. */
function entriesByNode(zip) {
  const buf = Buffer.from(zip);
  const out = [];
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8);
    const crc = buf.readUInt32LE(at + 14);
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extraLen = buf.readUInt16LE(at + 28);
    const name = buf.toString('utf8', at + 30, at + 30 + nameLen);
    const start = at + 30 + nameLen + extraLen;
    const data = buf.subarray(start, start + size);
    const bytes = method === 8 ? zlib.inflateRawSync(data) : data;
    out.push({ name, bytes, crcOk: zlib.crc32(bytes) === crc });
    at = start + size;
  }
  return out;
}

test('Download all: every file comes back out exactly, compressed or not', async () => {
  const text = new TextEncoder().encode('hello '.repeat(500));
  const random = new Uint8Array(4096).map((_, i) => (i * 2654435761) >>> 24);
  const zip = await makeZip([{ name: 'a.txt', bytes: text }, { name: 'b.bin', bytes: random }, { name: 'A.txt', bytes: text }]);
  const node = entriesByNode(zip);
  assert.deepEqual(node.map((e) => e.name), ['a.txt', 'b.bin', 'A (2).txt']);
  assert.ok(node.every((e) => e.crcOk));
  assert.deepEqual(new Uint8Array(node[0].bytes), text);
  assert.deepEqual(new Uint8Array(node[1].bytes), random);
  const back = await readZip(zip);
  assert.deepEqual(back.map((e) => e.name), ['a.txt', 'b.bin', 'A (2).txt']);
  assert.deepEqual(back[1].bytes, random);
});

test('Download all: names can\'t climb out of the folder they\'re unzipped into', async () => {
  const zip = await makeZip([{ name: '../../evil.txt', bytes: new Uint8Array([1]) }, { name: 'C:\\x\\y.txt', bytes: new Uint8Array([2]) }]);
  for (const { name } of entriesByNode(zip)) {
    assert.ok(!name.includes('..') && !name.startsWith('/') && !/^[a-z]:/i.test(name), name);
  }
});
