// JS SPEC // CONVERT - reading zip files, in the browser and in Node 18+, with no dependencies.
//
//   listZip(bytes, options)    -> { format: 'zip', entries: [{ name, size, packedSize, dir, encrypted, method, mtime, link, renamed }] }
//   extractZip(bytes, options) -> Promise<{ format: 'zip', files: [{ name, bytes, mtime }], notes }>
//   readZip(bytes, { maxTotal, maxEntries }) -> Promise<[{ name, bytes }]>   (strict: for .xlsx and the like)
//
// What it reads: the central directory (and ZIP64 for archives over 4 GB or 65,535 entries),
// stored and deflated entries (the platform's DecompressionStream('deflate-raw')), names in
// UTF-8 (flag bit 11, or the Info-ZIP Unicode path field) or code page 437, data descriptors
// (the central directory's sizes and CRC are used, so they don't matter), a self-extractor's
// prefix. Every entry's CRC-32 is checked.
//
// What it refuses, with a message: passwords, other compression methods (Deflate64, bzip2,
// LZMA...), split zips (.z01), more than the limits in archive-safe.js, entries whose data
// overlap (the "overlapping files" zip bomb), entries that unpack to more than they claim.

import { crc32, inflateRaw } from './deflate.js';
import { ARCHIVE_LIMITS, Budget, assignSafeNames, checkClaims, decodeName, extractionNotes, isUnsafeName, plainErrors, readLimits, refuse, short } from './archive-safe.js';

/** The most readZip unpacks by default, in all: 200 MB. */
export const ZIP_MAX_TOTAL = 200 * 1024 * 1024;
/** The most entries readZip accepts by default. */
export const ZIP_MAX_ENTRIES = 10000;

const METHODS = { 0: 'stored', 8: 'deflate', 9: 'Deflate64', 12: 'bzip2', 14: 'LZMA', 19: 'LZ77', 93: 'Zstandard', 95: 'XZ', 96: 'JPEG', 97: 'WavPack', 98: 'PPMd', 99: 'AES' };
const LARGE = "This zip uses the format for very large archives, but that part of it is damaged, so it can't be opened.";
const WHAT = 'This zip';

/** True when the bytes start like a zip (a local file, or an empty zip's end record). */
export function isZip(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && ((bytes[2] === 3 && bytes[3] === 4) || (bytes[2] === 5 && bytes[3] === 6) || (bytes[2] === 7 && bytes[3] === 8));
}

function dosDate(date, time) {
  if (!date) return null;
  const d = new Date(1980 + (date >>> 9), ((date >>> 5) & 15) - 1, date & 31, time >>> 11, (time >>> 5) & 63, (time & 31) * 2);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Reads the central directory: every entry's name, sizes, method and where its data is.
function readDirectory(bytes, limits, strict) {
  const damaged = () => refuse("This zip is damaged, so it can't be opened.");
  const len = bytes.length;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (p) => dv.getUint16(p, true);
  const u32 = (p) => dv.getUint32(p, true);
  const u64 = (p) => {
    const hi = u32(p + 4);
    if (hi > 0x1fffff) throw refuse(LARGE);
    return hi * 0x100000000 + u32(p);
  };

  let eocd = -1;
  for (let p = len - 22; p >= 0 && p >= len - 22 - 0xffff; p--) {
    if (u32(p) === 0x06054b50 && p + 22 + u16(p + 20) <= len) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) throw refuse("This isn't a zip file, or it is damaged.");
  if (u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0) throw refuse("This is one part of a split zip (.z01, .z02...), and split zips aren't supported.");
  let count = u16(eocd + 10);
  let cdSize = u32(eocd + 12);
  let cdOffset = u32(eocd + 16);
  let cdEnd = eocd;

  // ZIP64: the locator sits right before the end record and points at the ZIP64 end record.
  if (eocd >= 20 && u32(eocd - 20) === 0x07064b50) {
    if (u32(eocd - 16) !== 0 || u32(eocd - 4) > 1) throw refuse("This is one part of a split zip (.z01, .z02...), and split zips aren't supported.");
    const at = u64(eocd - 12);
    if (at + 56 > eocd - 20 || u32(at) !== 0x06064b50) throw refuse(LARGE);
    if (u32(at + 16) !== 0 || u32(at + 20) !== 0) throw refuse("This is one part of a split zip (.z01, .z02...), and split zips aren't supported.");
    count = u64(at + 32);
    cdSize = u64(at + 40);
    cdOffset = u64(at + 48);
    cdEnd = at;
  } else if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw refuse(LARGE);
  }
  if (count > limits.maxEntries) throw refuse(`This zip holds ${count.toLocaleString('en-GB')} entries; the most that can be opened is ${limits.maxEntries.toLocaleString('en-GB')}.`);
  if (cdOffset + cdSize > cdEnd) throw damaged();

  // A self-extracting zip (or one with something stuck on the front) has every offset short
  // by the size of the prefix.
  let shift = 0;
  const gap = cdEnd - (cdOffset + cdSize);
  if (count > 0 && gap > 0 && u32(cdOffset) !== 0x02014b50 && cdOffset + gap + 4 <= len && u32(cdOffset + gap) === 0x02014b50) shift = gap;

  const entries = [];
  let q = cdOffset + shift;
  const end = cdOffset + shift + cdSize;
  for (let k = 0; k < count; k++) {
    if (q + 46 > end || u32(q) !== 0x02014b50) throw damaged();
    const madeBy = u16(q + 4);
    const flags = u16(q + 8);
    const method = u16(q + 10);
    const time = u16(q + 12);
    const date = u16(q + 14);
    const crc = u32(q + 16);
    let csize = u32(q + 20);
    let usize = u32(q + 24);
    const nlen = u16(q + 28);
    const xlen = u16(q + 30);
    const clen = u16(q + 32);
    const disk = u16(q + 34);
    const extAttr = u32(q + 38);
    let lho = u32(q + 42);
    if (q + 46 + nlen + xlen + clen > end) throw damaged();
    if (nlen > limits.maxNameBytes) throw refuse(`This zip holds a name ${nlen.toLocaleString('en-GB')} bytes long, which is too long to be real.`);
    const nameBytes = bytes.subarray(q + 46, q + 46 + nlen);
    let rawName = decodeName(nameBytes, (flags & 0x800) !== 0);
    let mtime = dosDate(date, time);

    // Extra fields: ZIP64 sizes, the Unicode path, the Unix modification time.
    for (let x = q + 46 + nlen, xEnd = x + xlen; x + 4 <= xEnd; ) {
      const id = u16(x);
      const size = u16(x + 2);
      const d = x + 4;
      if (d + size > xEnd) break;
      if (id === 0x0001) {
        let f = d;
        const need = (usize === 0xffffffff) + (csize === 0xffffffff) + (lho === 0xffffffff);
        if (size < need * 8) throw refuse(LARGE);
        if (usize === 0xffffffff) { usize = u64(f); f += 8; }
        if (csize === 0xffffffff) { csize = u64(f); f += 8; }
        if (lho === 0xffffffff) { lho = u64(f); f += 8; }
      } else if (id === 0x7075 && size >= 5 && bytes[d] === 1 && u32(d + 1) === crc32(nameBytes)) {
        rawName = decodeName(bytes.subarray(d + 5, d + size), true);
      } else if (id === 0x5455 && size >= 5 && bytes[d] & 1) {
        mtime = new Date(u32(d + 1) * 1000);
      }
      x = d + size;
    }
    q += 46 + nlen + xlen + clen;

    if (strict && isUnsafeName(rawName)) throw refuse(`The zip holds a file with an unsafe name ("${short(rawName)}"), so it wasn't opened.`);
    if (usize === 0xffffffff || csize === 0xffffffff || lho === 0xffffffff) throw refuse(LARGE);
    if (disk !== 0 && disk !== 0xffff) throw refuse("This is one part of a split zip (.z01, .z02...), and split zips aren't supported.");
    const dir = rawName.endsWith('/') || rawName.endsWith('\\');
    const unix = madeBy >>> 8 === 3;
    entries.push({
      rawName,
      name: rawName,
      dir,
      size: dir ? 0 : usize,
      packedSize: csize,
      method: METHODS[method] ?? `method ${method}`,
      methodId: method,
      encrypted: (flags & 1) !== 0 || method === 99,
      link: unix && ((extAttr >>> 16) & 0o170000) === 0o120000,
      mtime,
      crc,
      offset: lho + shift,
      dataStart: -1,
    });
  }
  return { entries, dataEnd: cdOffset + shift };
}

// Finds where each entry's data starts (after its local header) and refuses entries whose
// data run into each other or past the central directory.
function locateData(bytes, entries, dataEnd) {
  const damaged = () => refuse("This zip is damaged, so it can't be opened.");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const withData = [];
  for (const e of entries) {
    if (e.dir && e.packedSize === 0) continue;
    if (e.offset + 30 > dataEnd || dv.getUint32(e.offset, true) !== 0x04034b50) throw damaged();
    e.dataStart = e.offset + 30 + dv.getUint16(e.offset + 26, true) + dv.getUint16(e.offset + 28, true);
    if (e.dataStart + e.packedSize > dataEnd) throw damaged();
    withData.push(e);
  }
  withData.sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < withData.length; i++) {
    if (withData[i].offset < withData[i - 1].dataStart + withData[i - 1].packedSize) {
      throw refuse("This zip's files overlap each other, a trick zip bombs use, so it wasn't opened.");
    }
  }
}

const publicEntry = (e) => ({ name: e.name, size: e.size, packedSize: e.packedSize, dir: e.dir, encrypted: e.encrypted, method: e.method, mtime: e.mtime, link: e.link, renamed: e.renamed });

function open(bytes, options, strict) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('needs a Uint8Array');
  const limits = readLimits(options);
  const { entries, dataEnd } = readDirectory(bytes, limits, strict);
  if (!strict) assignSafeNames(entries);
  return { limits, entries, dataEnd };
}

/** What a zip holds, without unpacking anything. Names are made safe (see archive-safe.js). */
export async function listZip(bytes, options = {}) {
  return plainErrors(() => {
    const { limits, entries, dataEnd } = open(bytes, options, false);
    checkClaims(entries, bytes.length, limits, WHAT);
    locateData(bytes, entries, dataEnd);
    return { format: 'zip', entries: entries.map(publicEntry) };
  }, "This zip is damaged, so it can't be opened.");
}

function selector(only) {
  if (typeof only === 'function') return only;
  if (Array.isArray(only) || only instanceof Set) {
    const set = new Set(only);
    return (e) => set.has(e.name);
  }
  return () => true;
}

// Unpacks the chosen entries, checking each one's size and CRC.
async function unpack(bytes, entries, limits, { onProgress, what = 'the zip' } = {}) {
  const budget = new Budget(limits, WHAT);
  const out = [];
  let done = 0;
  for (const e of entries) {
    const label = `"${short(e.name)}"`;
    const packed = bytes.subarray(e.dataStart, e.dataStart + e.packedSize);
    let data;
    if (e.methodId === 0) {
      if (e.packedSize !== e.size) throw refuse(`${label} in ${what} is damaged and can't be unpacked.`);
      data = packed.slice();
    } else {
      data = await inflateRaw(packed, e.size, label, what);
      if (data.length !== e.size) throw refuse(`${label} in ${what} is damaged and can't be unpacked.`);
    }
    if (crc32(data) !== e.crc) throw refuse(`${label} in ${what} is damaged (its checksum doesn't match).`);
    budget.take(data.length);
    out.push({ e, data });
    done++;
    onProgress?.({ done, total: entries.length, name: e.name, bytes: budget.used });
  }
  return out;
}

function checkReadable(e) {
  if (e.encrypted) throw refuse(`"${short(e.name)}" in the zip is locked with a password, and password-protected zips aren't supported yet.`);
  if (e.methodId !== 0 && e.methodId !== 8) throw refuse(`"${short(e.name)}" in the zip is compressed in a way that isn't supported (${e.method}).`);
}

/**
 * Unpacks a zip: every file, or those `only` picks (a list of names as listZip gives them, or a
 * function given each entry). Folders and links aren't returned; notes say what was left out.
 * Options: only, onProgress({ done, total, name, bytes }), and the limits in archive-safe.js.
 */
export async function extractZip(bytes, options = {}) {
  return plainErrors(async () => {
    const { limits, entries, dataEnd } = open(bytes, options, false);
    checkClaims(entries, bytes.length, limits, WHAT);
    locateData(bytes, entries, dataEnd);
    const pick = selector(options.only);
    const chosen = entries.filter((e) => !e.dir && !e.link && pick(publicEntry(e)));
    for (const e of chosen) checkReadable(e);
    const unpacked = await unpack(bytes, chosen, limits, options);
    const files = unpacked.map(({ e, data }) => ({ name: e.name, bytes: data, mtime: e.mtime }));
    const all = entries.filter((e) => pick(publicEntry(e)));
    const notes = extractionNotes({
      renamed: all.filter((e) => e.renamed && !e.dir).length,
      links: all.filter((e) => e.link).length,
      folders: emptyFolders(all, files),
    });
    return { format: 'zip', files, notes };
  }, "This zip is damaged, so it can't be opened.");
}

/** Folders that no returned file sits in (they'd be lost). */
export function emptyFolders(entries, files) {
  const holding = new Set();
  for (const f of files) {
    const parts = f.name.split('/');
    for (let i = 1; i < parts.length; i++) holding.add(parts.slice(0, i).join('/').toLowerCase());
  }
  return entries.filter((e) => e.dir && !holding.has(e.name.toLowerCase())).length;
}

/**
 * The files in a zip (folders left out), in the order the zip lists them, with their names as
 * stored. Strict, for formats built on zip (.xlsx): refuses unsafe names outright, passwords,
 * unknown compression, more than `maxEntries` entries and more than `maxTotal` bytes once
 * unpacked (checked against the sizes the zip claims and while unpacking).
 */
export async function readZip(bytes, { maxTotal = ZIP_MAX_TOTAL, maxEntries = ZIP_MAX_ENTRIES } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('readZip needs a Uint8Array');
  return plainErrors(async () => {
    const limits = { ...ARCHIVE_LIMITS, maxTotal, maxEntry: maxTotal, maxEntries, maxRatio: Infinity };
    const { entries, dataEnd } = readDirectory(bytes, limits, true);
    const files = entries.filter((e) => !e.dir);
    for (const e of files) checkReadable(e);
    checkClaims(files, bytes.length, limits, WHAT);
    locateData(bytes, entries, dataEnd);
    const unpacked = await unpack(bytes, files, limits);
    return unpacked.map(({ e, data }) => ({ name: e.rawName, bytes: data }));
  }, "This zip is damaged, so it can't be opened.");
}

