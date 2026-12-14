// JS SPEC // CONVERT - reading RAR archives (RAR 5, and RAR 1.5 to 4.x), in the browser and in
// Node 18+, with no dependencies. Extraction only: RAR's licence forbids writing a RAR-compatible
// archiver, so CONVERT makes zips instead (zip.js).
//
//   rarVersion(bytes)          -> 'rar5' | 'rar4' | 'rar-old' | null
//   listRar(bytes, options)    -> { format: 'rar4' | 'rar5', entries: [{ name, size, packedSize, dir, encrypted, method, mtime, link, renamed }] }
//   extractRar(bytes, options) -> Promise<{ format, files: [{ name, bytes, mtime }], notes }>
//
// What it reads:
//   RAR 5: stored and compressed files, solid archives, the delta, x86 (E8, E8E9) and ARM
//          filters; checks CRC-32 or BLAKE2sp, whichever the archive has.
//   RAR 4: (and 2.9 / 3.x) stored and compressed files, PPMd ("best for text") blocks, the
//          standard filters (delta, x86 E8 and E8E9, RGB, audio); checks CRC-32. Files packed by
//          RAR 1.5 to 2.x can be listed, and unpacked when they were stored.
// What it refuses, with a message: passwords (files or the whole file list), archives in
// several parts, solid RAR 4 archives, RAR 1.4 and older, RAR 5 archives that need WinRAR 7's
// larger dictionaries, Itanium and custom (non-standard) RAR 4 filters, the limits in
// archive-safe.js. Links are left out with a note.
//
// The decompressors (rar5.js, rar4.js, ppmd7.js) are ported from libarchive (BSD-2-Clause);
// see THIRD-PARTY-NOTICES.md. Nothing here comes from RARLAB's unrar source.

import { crc32 } from './deflate.js';
import { blake2sp } from './blake2sp.js';
import { Rar5Decoder, RarDataError } from './rar5.js';
import { Rar4Decoder, RarUnsupported } from './rar4.js';
import { Budget, Output, assignSafeNames, checkClaims, decodeName, extractionNotes, plainErrors, readLimits, refuse, short } from './archive-safe.js';
import { emptyFolders } from './unzip.js';
import { formatBytes } from './core.js';

const WHAT = 'This RAR archive';
const DAMAGED = "This RAR archive is damaged, so it can't be opened.";
const METHODS = ['stored', 'fastest', 'fast', 'normal', 'good', 'best'];
const SIG4 = [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00];
const SIG5 = [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00];

const startsWith = (bytes, sig) => bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b);

/** Which kind of RAR the bytes start with, if any. */
export function rarVersion(bytes) {
  if (startsWith(bytes, SIG5)) return 'rar5';
  if (startsWith(bytes, SIG4)) return 'rar4';
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x45 && bytes[2] === 0x7e && bytes[3] === 0x5e) return 'rar-old';
  return null;
}

const damaged = () => refuse(DAMAGED);
const multiPart = () => refuse(`${WHAT} is one part of a set (.part1.rar, .part2.rar...), and archives in several parts aren't supported yet.`);
const lockedList = () => refuse(`${WHAT}'s file list is locked with a password, and password-protected archives aren't supported yet.`);
const fileError = (e, what) => refuse(`"${short(e.name)}" in the RAR archive ${what}`);

function dosDate(v) {
  const date = v >>> 16;
  const time = v & 0xffff;
  if (!date) return null;
  const d = new Date(1980 + (date >>> 9), ((date >>> 5) & 15) - 1, date & 31, time >>> 11, (time >>> 5) & 63, (time & 31) * 2);
  return Number.isNaN(d.getTime()) ? null : d;
}

function unixDate(seconds) {
  const d = new Date(seconds * 1000);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ---- RAR 5 headers ------------------------------------------------------------------------
function readRar5(bytes, limits) {
  const len = bytes.length;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 0;
  let end = 0;
  const vint = () => {
    let v = 0;
    for (let i = 0, mul = 1; i < 10; i++, mul *= 128) {
      if (p >= end) throw damaged();
      const b = bytes[p++];
      v += (b & 0x7f) * mul;
      if (!(b & 0x80)) {
        if (v > Number.MAX_SAFE_INTEGER) throw damaged();
        return v;
      }
    }
    throw damaged();
  };
  const u32 = () => {
    if (p + 4 > end) throw damaged();
    const v = dv.getUint32(p, true);
    p += 4;
    return v;
  };

  const entries = [];
  let solid = false;
  let pos = 8;
  let ended = false;
  while (pos < len && !ended) {
    if (pos + 7 > len) throw damaged();
    const crc = dv.getUint32(pos, true);
    p = pos + 4;
    end = Math.min(len, p + 3);
    const size = vint();
    const headerStart = p;
    if (size < 2 || size > 2 * 1024 * 1024 || headerStart + size > len) throw damaged();
    if (crc32(bytes.subarray(pos + 4, headerStart + size)) !== crc) throw damaged();
    end = headerStart + size;
    const type = vint();
    const flags = vint();
    const extraSize = flags & 1 ? vint() : 0;
    const dataSize = flags & 2 ? vint() : 0;
    const dataStart = end;
    const next = dataStart + dataSize;
    if (next > len || extraSize > end - p) throw damaged();
    if (flags & 0x18) throw multiPart();

    if (type === 4) throw lockedList();
    if (type === 1) {
      const archiveFlags = p < end ? vint() : 0;
      if (archiveFlags & 1) throw multiPart();
      solid = (archiveFlags & 4) !== 0;
    } else if (type === 2) {
      const fileFlags = vint();
      const unpSize = vint();
      vint(); // attributes
      let mtime = null;
      if (fileFlags & 2) mtime = unixDate(u32());
      const fileCrc = fileFlags & 4 ? u32() : null;
      const compInfo = vint();
      vint(); // host OS
      const nameLen = vint();
      if (nameLen > limits.maxNameBytes) throw refuse(`${WHAT} holds a name longer than ${limits.maxNameBytes.toLocaleString('en-GB')} bytes, so it wasn't opened.`);
      if (p + nameLen > end) throw damaged();
      const rawName = decodeName(bytes.subarray(p, p + nameLen), true);
      p += nameLen;
      const e = {
        rawName,
        dir: (fileFlags & 1) !== 0,
        size: unpSize,
        packedSize: dataSize,
        encrypted: false,
        link: false,
        mtime,
        crc: fileCrc,
        blake: null,
        dataStart,
        version: compInfo & 0x3f,
        solid: (compInfo & 0x40) !== 0,
        methodId: (compInfo >>> 7) & 7,
        dict: 0x20000 * 2 ** ((compInfo >>> 10) & 15),
        unknownSize: (fileFlags & 8) !== 0,
      };
      e.method = METHODS[e.methodId] ?? 'unknown';
      // The extra area: encryption, hashes, times, links.
      p = end - extraSize;
      while (p < end) {
        const recSize = vint();
        const recEnd = p + recSize;
        if (recSize < 1 || recEnd > end) throw damaged();
        const saved = end;
        end = recEnd;
        const recType = vint();
        if (recType === 1) e.encrypted = true;
        else if (recType === 2) {
          if (vint() === 0 && p + 32 <= end) e.blake = bytes.slice(p, p + 32);
        } else if (recType === 3) {
          const tf = vint();
          if (tf & 2) {
            if (tf & 1) e.mtime = unixDate(u32());
            else {
              const lo = u32();
              const hi = u32();
              const d = new Date((hi * 4294967296 + lo) / 10000 - 11644473600000);
              e.mtime = Number.isNaN(d.getTime()) ? e.mtime : d;
            }
          }
        } else if (recType === 5) e.link = true;
        p = recEnd;
        end = saved;
      }
      entries.push(e);
      if (entries.length > limits.maxEntries) checkClaims(entries, len, limits, WHAT);
    } else if (type === 5) {
      if (p < end && vint() & 1) throw multiPart();
      ended = true;
    }
    pos = next;
  }
  return { format: 'rar5', entries, solid };
}

// ---- RAR 4 headers ------------------------------------------------------------------------
// RAR 4's Unicode names: the plain name, a zero, then the Unicode form packed against it.
function rar4UnicodeName(raw) {
  const zero = raw.indexOf(0);
  if (zero < 0) return decodeName(raw, true);
  const end = raw.length;
  const units = [];
  let offset = zero + 1;
  const high = offset < end ? raw[offset++] : 0;
  let flagBits = 0;
  let flagByte = 0;
  while (offset < end && units.length < end) {
    if (!flagBits) {
      flagByte = raw[offset++];
      flagBits = 8;
    }
    flagBits -= 2;
    switch ((flagByte >> flagBits) & 3) {
      case 0:
        if (offset < end) units.push(raw[offset++]);
        break;
      case 1:
        if (offset < end) units.push((high << 8) | raw[offset++]);
        break;
      case 2:
        if (offset < end - 1) {
          units.push(raw[offset] | (raw[offset + 1] << 8));
          offset += 2;
        } else offset = end;
        break;
      default: {
        if (offset >= end) break;
        let length = raw[offset++];
        let extra = 0;
        let hi = 0;
        if (length & 0x80) {
          if (offset >= end) break;
          extra = raw[offset++];
          hi = high;
        }
        for (length = (length & 0x7f) + 2; length > 0 && units.length < end; length--) {
          units.push((hi << 8) | ((raw[units.length] + extra) & 0xff));
        }
      }
    }
  }
  const stop = units.indexOf(0);
  return String.fromCharCode(...(stop < 0 ? units : units.slice(0, stop)));
}

function readRar4(bytes, limits) {
  const len = bytes.length;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = [];
  let solid = false;
  let pos = 7;
  while (pos < len) {
    if (pos + 7 > len) throw damaged();
    const headCrc = dv.getUint16(pos, true);
    const type = bytes[pos + 2];
    const flags = dv.getUint16(pos + 3, true);
    const size = dv.getUint16(pos + 5, true);
    if (size < 7 || pos + size > len) throw damaged();
    const check = () => {
      if ((crc32(bytes.subarray(pos + 2, pos + size)) & 0xffff) !== headCrc) throw damaged();
    };
    let next = pos + size;
    if (type === 0x73) {
      if (size < 13) throw damaged();
      if (flags & 0x80) throw lockedList();
      check();
      if (flags & 1) throw multiPart();
      solid = (flags & 8) !== 0;
    } else if (type === 0x74 || type === 0x7a) {
      if (size < 32) throw damaged();
      check();
      let packSize = dv.getUint32(pos + 7, true);
      let unpSize = dv.getUint32(pos + 11, true);
      let at = pos + 32;
      if (flags & 0x100) {
        if (size < 40) throw damaged();
        packSize += dv.getUint32(pos + 32, true) * 4294967296;
        unpSize += dv.getUint32(pos + 36, true) * 4294967296;
        at = pos + 40;
      }
      next = pos + size + packSize;
      if (next > len) throw damaged();
      if (flags & 3) throw multiPart();
      if (type === 0x74) {
        const nameSize = dv.getUint16(pos + 26, true);
        if (nameSize > limits.maxNameBytes) throw refuse(`${WHAT} holds a name longer than ${limits.maxNameBytes.toLocaleString('en-GB')} bytes, so it wasn't opened.`);
        if (at + nameSize > pos + size) throw damaged();
        const raw = bytes.subarray(at, at + nameSize);
        const hostOS = bytes[pos + 15];
        const attr = dv.getUint32(pos + 28, true);
        const unix = hostOS === 3;
        const methodId = bytes[pos + 25] - 0x30;
        const e = {
          rawName: flags & 0x200 ? rar4UnicodeName(raw) : decodeName(raw),
          dir: (flags & 0xe0) === 0xe0 || (unix ? (attr & 0xf000) === 0x4000 : (attr & 0x10) !== 0),
          size: unpSize,
          packedSize: packSize,
          encrypted: (flags & 4) !== 0,
          link: unix && (attr & 0xf000) === 0xa000,
          mtime: dosDate(dv.getUint32(pos + 20, true)),
          crc: dv.getUint32(pos + 16, true),
          blake: null,
          dataStart: pos + size,
          version: bytes[pos + 24],
          solid: (flags & 0x10) !== 0,
          methodId,
          method: METHODS[methodId] ?? 'unknown',
        };
        entries.push(e);
        if (entries.length > limits.maxEntries) checkClaims(entries, len, limits, WHAT);
      }
    } else if (type === 0x7b) {
      if (flags & 1) throw multiPart();
      break;
    } else if (type === 0x72) {
      if (size !== 7) throw damaged();
    } else if (type >= 0x75 && type <= 0x79) {
      if (flags & 0x8000) {
        if (size < 11) throw damaged();
        next += dv.getUint32(pos + 7, true);
      }
      if (next > len) throw damaged();
    } else throw damaged();
    pos = next;
  }
  return { format: 'rar4', entries, solid };
}

// ---- opening ------------------------------------------------------------------------------
function open(bytes, options) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('needs a Uint8Array');
  const limits = readLimits(options);
  const kind = rarVersion(bytes);
  if (kind === 'rar-old') throw refuse(`${WHAT} was made by RAR 1.4 or older, which isn't supported.`);
  if (!kind) throw refuse("This isn't a RAR archive.");
  const archive = kind === 'rar5' ? readRar5(bytes, limits) : readRar4(bytes, limits);
  assignSafeNames(archive.entries);
  checkClaims(archive.entries, bytes.length, limits, WHAT);
  return { limits, ...archive };
}

const publicEntry = (e) => ({ name: e.name, size: e.size, packedSize: e.packedSize, dir: e.dir, encrypted: e.encrypted, method: e.method, mtime: e.mtime, link: e.link, renamed: e.renamed });

/** What a RAR archive holds, without unpacking anything. Names are made safe. */
export async function listRar(bytes, options = {}) {
  return plainErrors(() => {
    const { format, entries } = open(bytes, options);
    return { format, entries: entries.map(publicEntry) };
  }, DAMAGED);
}

function selector(only) {
  if (typeof only === 'function') return only;
  if (Array.isArray(only) || only instanceof Set) {
    const set = new Set(only);
    return (e) => set.has(e.name);
  }
  return () => true;
}

// Why a file can't be unpacked, or null.
function problem(e, format) {
  if (e.encrypted) return 'is locked with a password, and password-protected archives aren\'t supported yet.';
  if (e.methodId < 0 || e.methodId > 5) return 'is compressed in a way that isn\'t supported.';
  if (format === 'rar5') {
    if (e.unknownSize) return 'doesn\'t say how big it is, which isn\'t supported.';
    if (e.methodId !== 0 && e.version !== 0) return 'was packed with a newer RAR method (WinRAR 7\'s larger dictionaries) that isn\'t supported yet.';
  } else if (e.methodId !== 0) {
    if (e.version >= 15 && e.version < 29) return 'was packed by RAR 1.5 to 2.x, whose compression isn\'t supported yet.';
    if (e.version !== 29 && e.version !== 36) return 'was packed by a RAR version that isn\'t supported.';
  }
  return null;
}

function unsupportedMessage(err, limits) {
  switch (err.message) {
    case 'itanium':
      return 'uses RAR\'s filter for Itanium programs, which isn\'t supported.';
    case 'ppmd-memory':
      return `needs more than ${formatBytes(limits.maxPpmdMemory)} of memory to unpack, which is more than allowed.`;
    default:
      return 'uses a RAR filter that isn\'t one of the standard ones, so it can\'t be unpacked.';
  }
}

const nextPow2 = (n) => {
  let v = 256;
  while (v < n) v *= 2;
  return v;
};

// Unpacks one entry's data into `out`, with `decoder` for RAR 5 solid streams.
function decode(e, format, bytes, out, limits, decoder) {
  const packed = bytes.subarray(e.dataStart, e.dataStart + e.packedSize);
  try {
    if (e.methodId === 0) {
      if (e.packedSize !== e.size) throw new RarDataError('stored size');
      out.push(packed);
    } else if (format === 'rar5') {
      let d = decoder;
      if (!d) {
        const want = nextPow2(e.size);
        d = new Rar5Decoder(Math.min(e.dict, want), want <= e.dict);
      } else if (!e.solid) d.reset();
      d.decodeFile(packed, e.size, e.dict, out);
    } else {
      new Rar4Decoder(limits).decodeFile(packed, e.size, out);
    }
  } catch (err) {
    if (err instanceof RarDataError) throw fileError(e, 'is damaged and can\'t be unpacked.');
    if (err instanceof RarUnsupported) throw fileError(e, unsupportedMessage(err, limits));
    throw err;
  }
}

const sink = { push() {} };

/**
 * Unpacks a RAR archive: every file, or those `only` picks (a list of names as listRar gives
 * them, or a function given each entry). Folders and links aren't returned; notes say what was
 * left out. Options: only, onProgress({ done, total, name, bytes }), and the limits in
 * archive-safe.js.
 */
export async function extractRar(bytes, options = {}) {
  return plainErrors(async () => {
    const { limits, format, entries, solid } = open(bytes, options);
    const pick = selector(options.only);
    const isFile = (e) => !e.dir && !e.link;
    const chosen = new Set(entries.filter((e) => isFile(e) && pick(publicEntry(e))));
    const last = entries.findLastIndex((e) => chosen.has(e));
    // A solid archive is one stream: everything before the last chosen file is unpacked too.
    const needed = entries.filter((e, i) => isFile(e) && (chosen.has(e) || (solid && i < last)));
    if (format === 'rar4' && chosen.size && (solid || needed.some((e) => e.solid))) throw refuse(`${WHAT} is a solid RAR 4 archive, which isn't supported yet (solid RAR 5 archives are).`);
    for (const e of needed) {
      const why = problem(e, format);
      if (why) throw fileError(e, why);
    }

    let decoder = null;
    if (solid && format === 'rar5') {
      const packedOnes = needed.filter((e) => e.methodId !== 0);
      const total = packedOnes.reduce((n, e) => n + e.size, 0);
      const dict = packedOnes.reduce((n, e) => Math.max(n, e.dict), 0x20000);
      const want = nextPow2(total);
      decoder = new Rar5Decoder(Math.min(dict, want), want <= dict);
    }

    const budget = new Budget(limits, WHAT);
    const files = [];
    let unverified = 0;
    let done = 0;
    for (const e of needed) {
      const keep = chosen.has(e);
      const label = `"${short(e.name)}"`;
      const out = keep ? new Output(e.size, () => fileError(e, 'is damaged and can\'t be unpacked.')) : sink;
      decode(e, format, bytes, out, limits, e.methodId === 0 ? null : decoder);
      if (!keep) continue;
      const data = out.result();
      if (data.length !== e.size) throw fileError(e, 'is damaged and can\'t be unpacked.');
      if (e.blake) {
        const got = blake2sp(data);
        if (!got.every((b, i) => b === e.blake[i])) throw refuse(`${label} in the RAR archive is damaged (its checksum doesn't match).`);
      } else if (e.crc !== null) {
        if (crc32(data) !== e.crc) throw refuse(`${label} in the RAR archive is damaged (its checksum doesn't match).`);
      } else unverified++;
      budget.take(data.length);
      files.push({ name: e.name, bytes: data, mtime: e.mtime });
      done++;
      options.onProgress?.({ done, total: chosen.size, name: e.name, bytes: budget.used });
    }
    const all = entries.filter((e) => pick(publicEntry(e)));
    const notes = extractionNotes({
      renamed: all.filter((e) => e.renamed && !e.dir).length,
      links: all.filter((e) => e.link).length,
      folders: emptyFolders(all, files),
      unverified,
    });
    return { format, files, notes };
  }, DAMAGED);
}
