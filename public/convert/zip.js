// JS SPEC // CONVERT - zip files, in the browser and in Node 18+, with no dependencies.
//
//   makeZip([{ name, bytes, mtime?, dir? }], { compress = true, zip64 = 'auto' }) -> Promise<Uint8Array>
//   readZip(bytes, { maxTotal, maxEntries }) -> Promise<[{ name, bytes }]>   (from unzip.js)
//
// makeZip writes "these files -> one .zip": folder paths kept ("photos/2026/a.jpg"), names in
// UTF-8, each file deflated (CompressionStream('deflate-raw')) when that makes it smaller, else
// stored, and ZIP64 records when the zip passes 4 GB or 65,534 entries. Reading lives in
// unzip.js (which refuses zip bombs, unsafe names and passwords); CRC-32 and deflate live in
// deflate.js. Both are re-exported here for the code that already imports them from zip.js.

import { crc32, deflateRaw } from './deflate.js';

export { crc32, deflateRaw, inflateRaw } from './deflate.js';
export { readZip, ZIP_MAX_TOTAL, ZIP_MAX_ENTRIES } from './unzip.js';

const encoder = new TextEncoder();
const MAX32 = 0xffffffff;

// A name for inside the zip: forward slashes, no leading slash or drive, no .. or . parts, no
// control characters.
function cleanName(name) {
  const parts = String(name ?? '')
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '')
    .split('/')
    .map((p) => p.replace(/[\u0000-\u001f\u007f]/g, '_'))
    .filter((p) => p && p !== '.' && p !== '..');
  return parts.join('/');
}

// "a.png", "a.png" -> "a.png", "a (2).png" (case-insensitive, as Windows sees names).
function uniqueName(name, used) {
  let candidate = name;
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  const cut = dot > slash + 1 ? dot : name.length;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${name.slice(0, cut)} (${n})${name.slice(cut)}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

function dosDateTime(d) {
  const t = d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date();
  const year = Math.min(2107, Math.max(1980, t.getFullYear()));
  return {
    time: (t.getHours() << 11) | (t.getMinutes() << 5) | Math.floor(t.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((t.getMonth() + 1) << 5) | t.getDate(),
  };
}

function setU64(view, at, n) {
  view.setUint32(at, n % 0x100000000, true);
  view.setUint32(at + 4, Math.floor(n / 0x100000000), true);
}

/**
 * A zip of the given files. `bytes` is a Uint8Array (a string is taken as UTF-8 text); `mtime`
 * a Date (default now); `dir: true` (or a name ending in "/") makes a folder entry. Repeated
 * names get " (2)", " (3)" added. Each file is deflated when that makes it smaller, else stored
 * (`compress: false` stores everything). ZIP64 is used only when needed (`zip64: true` forces it).
 */
export async function makeZip(entries, { compress = true, zip64 = 'auto' } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('makeZip needs a list of { name, bytes }');
  const force64 = zip64 === true;
  const now = new Date();
  const used = new Set();
  const folders = new Set();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = String(entry?.name ?? '');
    const isDir = entry?.dir === true || /[\\/]$/.test(raw);
    let name = cleanName(raw);
    if (isDir) {
      if (!name || folders.has(name.toLowerCase())) continue;
      folders.add(name.toLowerCase());
      name += '/';
    } else {
      name = uniqueName(name || 'file', used);
    }
    const nameBytes = encoder.encode(name);
    const data = isDir ? new Uint8Array(0) : entry?.bytes instanceof Uint8Array ? entry.bytes : encoder.encode(String(entry?.bytes ?? ''));
    const crc = crc32(data);
    let method = 0;
    let stored = data;
    if (compress && data.length > 0) {
      const z = await deflateRaw(data);
      if (z.length < data.length) {
        method = 8;
        stored = z;
      }
    }
    const { time, date } = dosDateTime(entry?.mtime ?? now);
    const big = force64 || data.length >= MAX32 || stored.length >= MAX32;
    const local = new Uint8Array(30 + nameBytes.length + (big ? 20 : 0));
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, big ? 45 : 20, true); // version needed: 2.0, or 4.5 for ZIP64
    lv.setUint16(6, 0x0800, true); // names are UTF-8
    lv.setUint16(8, method, true);
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, big ? MAX32 : stored.length, true);
    lv.setUint32(22, big ? MAX32 : data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, big ? 20 : 0, true);
    local.set(nameBytes, 30);
    if (big) {
      const x = 30 + nameBytes.length;
      lv.setUint16(x, 0x0001, true);
      lv.setUint16(x + 2, 16, true);
      setU64(lv, x + 4, data.length);
      setU64(lv, x + 12, stored.length);
    }
    parts.push(local, stored);
    central.push({ nameBytes, method, crc, csize: stored.length, usize: data.length, offset, time, date, isDir });
    offset += local.length + stored.length;
  }

  const cdStart = offset;
  for (const e of central) {
    const fields = [];
    if (force64 || e.usize >= MAX32 || e.csize >= MAX32) fields.push(e.usize, e.csize);
    if (force64 || e.offset >= MAX32) fields.push(e.offset);
    const xlen = fields.length ? 4 + 8 * fields.length : 0;
    const rec = new Uint8Array(46 + e.nameBytes.length + xlen);
    const v = new DataView(rec.buffer);
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(4, fields.length ? 45 : 20, true); // made by: MS-DOS attributes
    v.setUint16(6, fields.length ? 45 : 20, true);
    v.setUint16(8, 0x0800, true);
    v.setUint16(10, e.method, true);
    v.setUint16(12, e.time, true);
    v.setUint16(14, e.date, true);
    v.setUint32(16, e.crc, true);
    const sizes64 = force64 || e.usize >= MAX32 || e.csize >= MAX32;
    v.setUint32(20, sizes64 ? MAX32 : e.csize, true);
    v.setUint32(24, sizes64 ? MAX32 : e.usize, true);
    v.setUint16(28, e.nameBytes.length, true);
    v.setUint16(30, xlen, true);
    // comment length, disk number, internal attributes: 0
    v.setUint32(38, e.isDir ? 0x10 : 0, true); // MS-DOS directory attribute
    v.setUint32(42, force64 || e.offset >= MAX32 ? MAX32 : e.offset, true);
    rec.set(e.nameBytes, 46);
    if (xlen) {
      const x = 46 + e.nameBytes.length;
      v.setUint16(x, 0x0001, true);
      v.setUint16(x + 2, 8 * fields.length, true);
      fields.forEach((n, i) => setU64(v, x + 4 + 8 * i, n));
    }
    parts.push(rec);
    offset += rec.length;
  }

  const cdSize = offset - cdStart;
  const count = central.length;
  const need64 = force64 || count > 0xfffe || cdSize >= MAX32 || cdStart >= MAX32;
  if (need64) {
    const rec = new Uint8Array(56 + 20);
    const v = new DataView(rec.buffer);
    v.setUint32(0, 0x06064b50, true);
    setU64(v, 4, 44); // size of the rest of this record
    v.setUint16(12, 45, true);
    v.setUint16(14, 45, true);
    // this disk, the disk the central directory starts on: 0
    setU64(v, 24, count);
    setU64(v, 32, count);
    setU64(v, 40, cdSize);
    setU64(v, 48, cdStart);
    // The locator: where the record above is.
    v.setUint32(56, 0x07064b50, true);
    setU64(v, 64, offset);
    v.setUint32(72, 1, true); // one disk in all
    parts.push(rec);
    offset += rec.length;
  }
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, need64 && (force64 || count > 0xfffe) ? 0xffff : count, true);
  ev.setUint16(10, need64 && (force64 || count > 0xfffe) ? 0xffff : count, true);
  ev.setUint32(12, need64 && (force64 || cdSize >= MAX32) ? MAX32 : cdSize, true);
  ev.setUint32(16, need64 && (force64 || cdStart >= MAX32) ? MAX32 : cdStart, true);
  parts.push(end);
  offset += 22;

  const out = new Uint8Array(offset);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
