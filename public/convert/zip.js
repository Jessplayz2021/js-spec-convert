// JS SPEC // CONVERT - zip files, in the browser and in Node 18+, with no dependencies.
//
//   makeZip([{ name, bytes }], { compress = true }) -> Promise<Uint8Array>
//   readZip(bytes, { maxTotal, maxEntries }) -> Promise<[{ name, bytes }]>
//
// Compression uses the platform's CompressionStream / DecompressionStream('deflate-raw'); the
// CRC-32 is our own. No Zip64, no encryption: readZip refuses those, and refuses zip bombs (too
// many entries, too much once unpacked) and unsafe names (.. or absolute paths) before unpacking.

import { ConvertError, formatBytes } from './core.js';

const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8');

/** The most readZip unpacks by default, in all: 200 MB. */
export const ZIP_MAX_TOTAL = 200 * 1024 * 1024;
/** The most entries readZip accepts by default. */
export const ZIP_MAX_ENTRIES = 10000;

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** The CRC-32 of some bytes (as zip and PNG use it), an unsigned 32-bit number. */
export function crc32(bytes, start = 0) {
  let c = ~start;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

function concat(chunks, total = chunks.reduce((n, c) => n + c.length, 0)) {
  if (chunks.length === 1 && chunks[0].length === total) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

const SLICE = 16 * 1024;

// Pushes bytes through a (de)compression stream a slice at a time, reading as it goes, and stops
// as soon as the output passes `limit` (a slice of deflate can only grow ~1000-fold, so memory
// stays bounded even for a bomb).
async function pump(bytes, stream, limit, tooBig) {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let stopped = false;
  const feeding = (async () => {
    for (let at = 0; at < bytes.length && !stopped; at += SLICE) {
      await writer.ready;
      await writer.write(bytes.subarray(at, Math.min(bytes.length, at + SLICE)));
    }
    if (!stopped) await writer.close();
  })();
  feeding.catch(() => {});
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        stopped = true;
        reader.cancel().catch(() => {});
        throw tooBig();
      }
      chunks.push(value);
    }
    await feeding;
  } catch (err) {
    stopped = true;
    writer.abort?.().catch?.(() => {});
    throw err;
  }
  return concat(chunks, total);
}

/** Raw deflate (no zlib header), as zip stores it. */
export async function deflateRaw(bytes) {
  return pump(bytes, new CompressionStream('deflate-raw'), Infinity, () => new Error('unreachable'));
}

/** Raw inflate; refuses to produce more than `limit` bytes. */
export async function inflateRaw(bytes, limit = ZIP_MAX_TOTAL, label = 'A file') {
  try {
    return await pump(bytes, new DecompressionStream('deflate-raw'), limit, () => new ConvertError(`${label} in the zip unpacks to more than it should, so it wasn't opened.`));
  } catch (err) {
    if (err instanceof ConvertError) throw err;
    throw new ConvertError(`${label} in the zip is damaged and can't be unpacked.`);
  }
}

// A name for inside the zip: forward slashes, no leading slash or drive, no .. or . parts, no
// control characters.
function cleanName(name) {
  const parts = String(name ?? '')
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '')
    .split('/')
    .map((p) => p.replace(/[\u0000-\u001f\u007f]/g, '_'))
    .filter((p) => p && p !== '.' && p !== '..');
  return parts.join('/') || 'file';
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
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * A zip of the given files. `bytes` is a Uint8Array (a string is taken as UTF-8 text). Repeated
 * names get " (2)", " (3)" added. Each file is deflated when that makes it smaller, else stored.
 */
export async function makeZip(entries, { compress = true } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('makeZip needs a list of { name, bytes }');
  if (entries.length > 0xfffe) throw new ConvertError('That is too many files for one zip (the most is 65,534).');
  const { time, date } = dosDateTime(new Date());
  const used = new Set();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = uniqueName(cleanName(entry?.name), used);
    const nameBytes = encoder.encode(name);
    const data = entry?.bytes instanceof Uint8Array ? entry.bytes : encoder.encode(String(entry?.bytes ?? ''));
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
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed: 2.0
    lv.setUint16(6, 0x0800, true); // names are UTF-8
    lv.setUint16(8, method, true);
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, stored.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    parts.push(local, stored);
    central.push({ nameBytes, method, crc, csize: stored.length, usize: data.length, offset });
    offset += local.length + stored.length;
    if (offset > 0xffffffff) throw new ConvertError('That is too much for one zip file (the most is 4 GB).');
  }
  const cdStart = offset;
  for (const e of central) {
    const rec = new Uint8Array(46 + e.nameBytes.length);
    const v = new DataView(rec.buffer);
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(4, 20, true); // made by: 2.0, MS-DOS attributes
    v.setUint16(6, 20, true);
    v.setUint16(8, 0x0800, true);
    v.setUint16(10, e.method, true);
    v.setUint16(12, time, true);
    v.setUint16(14, date, true);
    v.setUint32(16, e.crc, true);
    v.setUint32(20, e.csize, true);
    v.setUint32(24, e.usize, true);
    v.setUint16(28, e.nameBytes.length, true);
    // extra length, comment length, disk number, internal and external attributes: all 0
    v.setUint32(42, e.offset, true);
    rec.set(e.nameBytes, 46);
    parts.push(rec);
    offset += rec.length;
  }
  if (offset > 0xffffffff) throw new ConvertError('That is too much for one zip file (the most is 4 GB).');
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, offset - cdStart, true);
  ev.setUint32(16, cdStart, true);
  parts.push(end);
  return concat(parts, offset + 22);
}

const short = (s) => (s.length > 60 ? `${s.slice(0, 57)}...` : s);

function checkEntryName(name) {
  const n = name.replace(/\\/g, '/');
  if (name.includes('\0') || n.startsWith('/') || /^[a-zA-Z]:/.test(n) || n.split('/').includes('..')) {
    throw new ConvertError(`The zip holds a file with an unsafe name ("${short(name)}"), so it wasn't opened.`);
  }
}

/**
 * The files in a zip (folders left out), in the order the zip lists them. Refuses Zip64,
 * passwords, unknown compression, unsafe names, more than `maxEntries` entries and more than
 * `maxTotal` bytes once unpacked (checked against the sizes the zip claims and while unpacking).
 */
export async function readZip(bytes, { maxTotal = ZIP_MAX_TOTAL, maxEntries = ZIP_MAX_ENTRIES } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('readZip needs a Uint8Array');
  const damaged = () => new ConvertError("This zip is damaged, so it can't be opened.");
  const len = bytes.length;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let p = len - 22; p >= 0 && p >= len - 22 - 0xffff; p--) {
    if (dv.getUint32(p, true) === 0x06054b50 && p + 22 + dv.getUint16(p + 20, true) <= len) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) throw new ConvertError("This isn't a zip file, or it is damaged.");
  const count = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  const zip64 = (eocd >= 20 && dv.getUint32(eocd - 20, true) === 0x07064b50) || count === 0xffff || cdOffset === 0xffffffff;
  if (zip64) throw new ConvertError("This zip uses the format for very large archives, which isn't supported.");
  if (count > maxEntries) throw new ConvertError(`This zip holds ${count.toLocaleString('en-GB')} entries; the most that can be opened is ${maxEntries.toLocaleString('en-GB')}.`);
  if (cdOffset + cdSize > eocd) throw damaged();

  const found = [];
  let declared = 0;
  let q = cdOffset;
  for (let k = 0; k < count; k++) {
    if (q + 46 > eocd || dv.getUint32(q, true) !== 0x02014b50) throw damaged();
    const flags = dv.getUint16(q + 8, true);
    const method = dv.getUint16(q + 10, true);
    const crc = dv.getUint32(q + 16, true);
    const csize = dv.getUint32(q + 20, true);
    const usize = dv.getUint32(q + 24, true);
    const nlen = dv.getUint16(q + 28, true);
    const xlen = dv.getUint16(q + 30, true);
    const clen = dv.getUint16(q + 32, true);
    const lho = dv.getUint32(q + 42, true);
    if (q + 46 + nlen > eocd) throw damaged();
    const name = utf8.decode(bytes.subarray(q + 46, q + 46 + nlen));
    q += 46 + nlen + xlen + clen;
    checkEntryName(name);
    if (name.endsWith('/') || name.endsWith('\\')) continue;
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) throw new ConvertError("This zip uses the format for very large archives, which isn't supported.");
    if (flags & 1) throw new ConvertError(`"${short(name)}" in the zip is locked with a password, so it can't be opened.`);
    if (method !== 0 && method !== 8) throw new ConvertError(`"${short(name)}" in the zip is compressed in a way that isn't supported.`);
    declared += usize;
    if (declared > maxTotal) throw new ConvertError(`This zip would unpack to more than ${formatBytes(maxTotal)}, which is too much to open.`);
    if (lho + 30 > len || dv.getUint32(lho, true) !== 0x04034b50) throw damaged();
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    if (start + csize > len) throw damaged();
    found.push({ name, method, crc, csize, usize, start });
  }

  const out = [];
  for (const e of found) {
    const packed = bytes.subarray(e.start, e.start + e.csize);
    const label = `"${short(e.name)}"`;
    let data;
    if (e.method === 0) {
      if (e.csize !== e.usize) throw damaged();
      data = packed.slice();
    } else {
      data = await inflateRaw(packed, e.usize, label);
      if (data.length !== e.usize) throw new ConvertError(`${label} in the zip is damaged and can't be unpacked.`);
    }
    if (crc32(data) !== e.crc) throw new ConvertError(`${label} in the zip is damaged (its checksum doesn't match).`);
    out.push({ name: e.name, bytes: data });
  }
  return out;
}
