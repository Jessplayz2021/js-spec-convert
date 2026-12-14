// JS SPEC // CONVERT - CRC-32 and raw deflate, shared by the zip writer (zip.js) and reader
// (unzip.js). Compression uses the platform's CompressionStream / DecompressionStream
// ('deflate-raw', in browsers and Node 18+); the CRC-32 is our own.

import { ConvertError } from './core.js';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** The CRC-32 of some bytes (as zip, PNG and RAR use it), an unsigned 32-bit number. */
export function crc32(bytes, start = 0) {
  let c = ~start;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** Joins chunks into one array (the chunk itself when there's only one). */
export function concat(chunks, total = chunks.reduce((n, c) => n + c.length, 0)) {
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

/**
 * Raw inflate; refuses to produce more than `limit` bytes. `label` names the file and `where`
 * the archive in messages: '"a.txt" in the zip is damaged...'.
 */
export async function inflateRaw(bytes, limit, label = 'A file', where = 'the zip') {
  try {
    return await pump(bytes, new DecompressionStream('deflate-raw'), limit, () => new ConvertError(`${label} in ${where} unpacks to more than it should, so it wasn't opened.`));
  } catch (err) {
    if (err instanceof ConvertError) throw err;
    throw new ConvertError(`${label} in ${where} is damaged and can't be unpacked.`);
  }
}
