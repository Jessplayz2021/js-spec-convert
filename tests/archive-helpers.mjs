// Helpers for the archive tests: the fixtures in tests/fixtures/archives/ (made by
// tools/make-archive-fixtures.mjs), and small edits to RAR 5 headers (a field changed, the
// header's CRC fixed) to make damaged and hostile variants of real archives. Nothing here
// writes a RAR archive from scratch.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { ConvertError } from '../public/convert/core.js';

export const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'archives');
export const MANIFEST = JSON.parse(readFileSync(path.join(FIXTURES, 'manifest.json'), 'utf8')).archives;
export const fixture = (name) => new Uint8Array(readFileSync(path.join(FIXTURES, name)));
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Runs `fn`, expecting a ConvertError whose message matches `re`, in under `ms`. */
export async function refusesQuickly(assert, fn, re, ms = 1000) {
  const t = performance.now();
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof ConvertError, `a ConvertError, not ${err?.constructor?.name}: ${err?.message}`);
    assert.match(err.message, re);
    return true;
  });
  const took = performance.now() - t;
  assert.ok(took < ms, `refused in ${took.toFixed(0)} ms (limit ${ms})`);
}

// ---- RAR 5 header editing --------------------------------------------------------------------
function vint(bytes, p) {
  let v = 0;
  for (let mul = 1; ; mul *= 128) {
    const b = bytes[p++];
    v += (b & 0x7f) * mul;
    if (!(b & 0x80)) return [v, p];
  }
}

export function encodeVint(v) {
  const out = [];
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Uint8Array.from(out);
}

/** The headers of a RAR 5 archive, with where their fields are. */
export function rar5Headers(bytes) {
  const out = [];
  let pos = 8;
  while (pos < bytes.length) {
    const [size, start] = vint(bytes, pos + 4);
    const end = start + size;
    let [type, q] = vint(bytes, start);
    let flags;
    [flags, q] = vint(bytes, q);
    let extra = 0;
    let data = 0;
    if (flags & 1) [extra, q] = vint(bytes, q);
    if (flags & 2) [data, q] = vint(bytes, q);
    const h = { pos, start, end, type, flags, extra, data, fieldsAt: q };
    if (type === 2) {
      let r = q;
      let fileFlags;
      [fileFlags, r] = vint(bytes, r);
      h.unpSizeAt = r;
      [h.unpSize, r] = vint(bytes, r);
      h.unpSizeEnd = r;
      [, r] = vint(bytes, r); // attributes
      if (fileFlags & 2) r += 4;
      if (fileFlags & 4) r += 4;
      h.compInfoAt = r;
      [h.compInfo, r] = vint(bytes, r);
      h.compInfoEnd = r;
      [, r] = vint(bytes, r); // host OS
      h.nameLenAt = r;
      let nameLen;
      [nameLen, r] = vint(bytes, r);
      h.nameAt = r;
      h.nameEnd = r + nameLen;
      h.name = dec.decode(bytes.subarray(r, r + nameLen));
    }
    out.push(h);
    pos = end + data;
    if (type === 5) break;
  }
  return out;
}

/** Replaces bytes [at, at + removeLen) inside header `h` and fixes the header's size and CRC. */
export function rar5Splice(bytes, h, at, removeLen, insert) {
  const oldSize = h.end - h.start;
  const newSize = oldSize - removeLen + insert.length;
  const oldSizeBytes = h.start - (h.pos + 4);
  const sizeBytes = encodeVint(newSize);
  if (sizeBytes.length !== oldSizeBytes) throw new Error('header size field would change length');
  const out = new Uint8Array(bytes.length - removeLen + insert.length);
  out.set(bytes.subarray(0, at));
  out.set(insert, at);
  out.set(bytes.subarray(at + removeLen), at + insert.length);
  out.set(sizeBytes, h.pos + 4);
  const crc = zlib.crc32(out.subarray(h.pos + 4, h.start + newSize)) >>> 0;
  new DataView(out.buffer).setUint32(h.pos, crc, true);
  return out;
}

/** The RAR 5 archive with one file header's name changed. */
export function rar5Rename(bytes, from, to) {
  const h = rar5Headers(bytes).find((x) => x.name === from);
  if (!h) throw new Error(`no ${from}`);
  const name = enc.encode(to);
  const both = new Uint8Array([...encodeVint(name.length), ...name]);
  return rar5Splice(bytes, h, h.nameLenAt, h.nameEnd - h.nameLenAt, both);
}

/** The RAR 5 archive with one file's unpacked size claimed as `size`. */
export function rar5ClaimSize(bytes, name, size) {
  const h = rar5Headers(bytes).find((x) => x.name === name);
  return rar5Splice(bytes, h, h.unpSizeAt, h.unpSizeEnd - h.unpSizeAt, encodeVint(size));
}

/** The RAR 5 archive with one file's compression info replaced. */
export function rar5CompInfo(bytes, name, fn) {
  const h = rar5Headers(bytes).find((x) => x.name === name);
  return rar5Splice(bytes, h, h.compInfoAt, h.compInfoEnd - h.compInfoAt, encodeVint(fn(h.compInfo)));
}

// ---- RAR 4 -------------------------------------------------------------------------------------
/** The RAR 4 archive with the header at `pos` changed by `fn(bytes)` and its CRC fixed. */
export function rar4Patch(bytes, pos, fn) {
  const out = bytes.slice();
  fn(out);
  const size = out[pos + 5] | (out[pos + 6] << 8);
  const crc = zlib.crc32(out.subarray(pos + 2, pos + size)) & 0xffff;
  out[pos] = crc & 0xff;
  out[pos + 1] = crc >>> 8;
  return out;
}

/** A small deterministic random source. */
export function rng(seed) {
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
