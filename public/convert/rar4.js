// JS SPEC // CONVERT - the RAR 2.9 / 3.x / 4.x decompressor (LZ with Huffman tables, PPMd
// blocks, and the standard filters), used by rar.js. Extraction only: CONVERT never writes RAR
// archives.
//
// Ported from libarchive's archive_read_support_format_rar.c, reorganised for whole files held
// in memory. Its notice:
//
//   Copyright (c) 2003-2007 Tim Kientzle
//   Copyright (c) 2011 Andres Mejia
//   All rights reserved.
//
//   Redistribution and use in source and binary forms, with or without
//   modification, are permitted provided that the following conditions
//   are met:
//   1. Redistributions of source code must retain the above copyright
//      notice, this list of conditions and the following disclaimer.
//   2. Redistributions in binary form must reproduce the above copyright
//      notice, this list of conditions and the following disclaimer in the
//      documentation and/or other materials provided with the distribution.
//
//   THIS SOFTWARE IS PROVIDED BY THE AUTHOR(S) ``AS IS'' AND ANY EXPRESS OR
//   IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
//   OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED.
//   IN NO EVENT SHALL THE AUTHOR(S) BE LIABLE FOR ANY DIRECT, INDIRECT,
//   INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT
//   NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
//   DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
//   THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
//   (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF
//   THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
//
// RAR 3 filters are small programs for a virtual machine. Like libarchive, this never runs that
// code: it recognises the standard programs WinRAR writes by their length and CRC-32 and runs
// a built-in version of each (delta, x86 E8 and E8E9, RGB, audio). Anything else is refused.
//
// Differences from libarchive: one file at a time (no solid archives, which libarchive doesn't
// read either); back-references before the start of the file are refused; filters in PPMd
// blocks are read (libarchive refuses them); filters that repeat on the same block are chained.

import { crc32 } from './deflate.js';
import { Ppmd7, RangeDecoder } from './ppmd7.js';
import { RarDataError } from './rar5.js';

const bad = (why) => new RarDataError(why);

const MAINCODE_SIZE = 299;
const OFFSETCODE_SIZE = 60;
const LOWOFFSETCODE_SIZE = 17;
const LENGTHCODE_SIZE = 28;
const HUFFMAN_TABLE_SIZE = MAINCODE_SIZE + OFFSETCODE_SIZE + LOWOFFSETCODE_SIZE + LENGTHCODE_SIZE;
const MAX_SYMBOLS = 20;
const DICTIONARY_MAX_SIZE = 0x400000;
const VM_MEMORY_SIZE = 0x40000;
const PROGRAM_WORK_SIZE = 0x3c000;
const PROGRAM_USER_GLOBAL_SIZE = 0x2000 - 0x40;
const MAX_FILTERS = 8192;
const MAX_PROGRAMS = 1024;

const LENGTH_BASES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224];
const LENGTH_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5];
const OFFSET_BASES = [
  0, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072,
  4096, 6144, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072, 196608, 262144, 327680,
  393216, 458752, 524288, 589824, 655360, 720896, 786432, 851968, 917504, 983040, 1048576, 1310720,
  1572864, 1835008, 2097152, 2359296, 2621440, 2883584, 3145728, 3407872, 3670016, 3932160,
];
const OFFSET_BITS = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14,
  15, 15, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18,
];
const SHORT_BASES = [0, 4, 8, 16, 32, 64, 128, 192];
const SHORT_BITS = [2, 2, 3, 4, 5, 6, 6, 6];

// The standard filter programs, by byte length and CRC-32 of their code.
const FILTER_DELTA = 'delta';
const FILTER_E8 = 'e8';
const FILTER_E8E9 = 'e8e9';
const FILTER_RGB = 'rgb';
const FILTER_AUDIO = 'audio';
const FILTER_ITANIUM = 'itanium';
const STANDARD = new Map([
  [`29:${0x0e06077d}`, FILTER_DELTA],
  [`53:${0xad576887}`, FILTER_E8],
  [`57:${0x3cd7e57e}`, FILTER_E8E9],
  [`149:${0x1c2c5dc8}`, FILTER_RGB],
  [`216:${0xbc85e701}`, FILTER_AUDIO],
  [`120:${0x3769893f}`, FILTER_ITANIUM],
]);

/** Thrown for a valid archive this reader can't unpack; rar.js turns it into a friendly refusal. */
export class RarUnsupported extends Error {}

// ---- bits ---------------------------------------------------------------------------------
class BitReader {
  constructor(bytes) {
    this.data = new Uint8Array(bytes.length + 8);
    this.data.set(bytes);
    this.pos = 0;
    this.end = (bytes.length + 4) * 8; // a little slack, as zeros, then it's truncated
  }

  peek(n) {
    const i = this.pos >>> 3;
    const d = this.data;
    const v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
    return (v >>> (24 - (this.pos & 7) - n)) & ((1 << n) - 1);
  }

  skip(n) {
    this.pos += n;
    if (this.pos > this.end) throw bad('truncated');
  }

  bits(n) {
    if (n === 0) return 0;
    const v = this.peek(n);
    this.skip(n);
    return v;
  }

  align() {
    this.pos = (this.pos + 7) & ~7;
  }
}

// Canonical Huffman code (shorter codes first, then by symbol), read most significant bit first.
class Huffman {
  constructor(lengths, from, n) {
    const count = new Int32Array(16);
    for (let i = 0; i < n; i++) count[lengths[from + i] & 15]++;
    count[0] = 0;
    let left = 1;
    for (let len = 1; len < 16; len++) {
      left = (left << 1) - count[len];
      if (left < 0) throw bad('over-subscribed Huffman table');
    }
    const offs = new Int32Array(16);
    for (let len = 1; len < 15; len++) offs[len + 1] = offs[len] + count[len];
    this.symbols = new Uint16Array(n);
    for (let i = 0; i < n; i++) {
      const len = lengths[from + i] & 15;
      if (len) this.symbols[offs[len]++] = i;
    }
    this.count = count;
    this.quick = new Uint32Array(1 << 10);
    let code = 0;
    let index = 0;
    for (let len = 1; len <= 10; len++) {
      for (let k = 0; k < count[len]; k++, code++, index++) {
        const at = code << (10 - len);
        this.quick.fill((len << 16) | this.symbols[index], at, at + (1 << (10 - len)));
      }
      code <<= 1;
    }
  }

  decode(br) {
    const bits = br.peek(15);
    const q = this.quick[bits >>> 5];
    if (q) {
      br.skip(q >>> 16);
      return q & 0xffff;
    }
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len < 16; len++) {
      code |= (bits >>> (15 - len)) & 1;
      const count = this.count[len];
      if (code - first < count) {
        br.skip(len);
        return this.symbols[index + code - first];
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw bad('a code that isn\'t in the table');
  }
}

// ---- filters ------------------------------------------------------------------------------
class MemBits {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
    this.eof = false;
  }

  bits(n) {
    if (this.pos + n > this.bytes.length * 8) {
      this.eof = true;
      return 0;
    }
    let v = 0;
    for (let i = 0; i < n; i++, this.pos++) v = v * 2 + ((this.bytes[this.pos >>> 3] >>> (7 - (this.pos & 7))) & 1);
    return v;
  }

  number() {
    switch (this.bits(2)) {
      case 0:
        return this.bits(4);
      case 1: {
        const v = this.bits(8);
        if (v >= 16) return v;
        return (0xffffff00 | (v << 4) | this.bits(4)) >>> 0;
      }
      case 2:
        return this.bits(16);
      default:
        return this.bits(32);
    }
  }
}

function runDelta(input, length, channels) {
  if (length > PROGRAM_WORK_SIZE / 2 || channels === 0 || channels > 128) throw bad('a delta filter that isn\'t valid');
  const out = new Uint8Array(length);
  let src = 0;
  for (let ch = 0; ch < channels; ch++) {
    let last = 0;
    for (let i = ch; i < length; i += channels) {
      last = (last - input[src++]) & 0xff;
      out[i] = last;
    }
  }
  return out;
}

function runE8(input, length, pos, e9) {
  if (length > PROGRAM_WORK_SIZE || length <= 4) throw bad('an x86 filter that isn\'t valid');
  const out = input.slice(0, length);
  const fileSize = 0x1000000;
  for (let i = 0; i <= length - 5; i++) {
    if (out[i] === 0xe8 || (e9 && out[i] === 0xe9)) {
      const currpos = (pos + i + 1) >>> 0;
      const address = out[i + 1] | (out[i + 2] << 8) | (out[i + 3] << 16) | (out[i + 4] << 24);
      let write = null;
      if (address < 0 && currpos >= ((~address + 1) >>> 0)) write = address + fileSize;
      else if (address >= 0 && address < fileSize) write = address - currpos;
      if (write !== null) {
        out[i + 1] = write & 0xff;
        out[i + 2] = (write >>> 8) & 0xff;
        out[i + 3] = (write >>> 16) & 0xff;
        out[i + 4] = (write >>> 24) & 0xff;
      }
      i += 4;
    }
  }
  return out;
}

function runRgb(input, length, stride, byteOffset) {
  if (length > PROGRAM_WORK_SIZE / 2 || stride > length || length < 3 || byteOffset > 2) throw bad('an image filter that isn\'t valid');
  const dst = new Uint8Array(length);
  let src = 0;
  for (let i = 0; i < 3; i++) {
    let byte = 0;
    for (let j = i; j < length; j += 3) {
      const prev = j - stride;
      if (prev >= 0) {
        const p0 = dst[prev];
        const p3 = dst[prev + 3];
        const d1 = Math.abs(p3 - p0);
        const d2 = Math.abs(byte - p0);
        const d3 = Math.abs(p3 - p0 + byte - p0);
        if (d1 > d2 || d1 > d3) byte = d2 <= d3 ? p3 : p0;
      }
      byte = (byte - input[src++]) & 0xff;
      dst[j] = byte;
    }
  }
  for (let i = byteOffset; i < length - 2; i += 3) {
    dst[i] = (dst[i] + dst[i + 1]) & 0xff;
    dst[i + 2] = (dst[i + 2] + dst[i + 1]) & 0xff;
  }
  return dst;
}

const int8 = (v) => ((v & 0xff) << 24) >> 24;

function runAudio(input, length, channels) {
  if (length > PROGRAM_WORK_SIZE / 2 || channels === 0 || channels > 128) throw bad('an audio filter that isn\'t valid');
  const dst = new Uint8Array(length);
  let src = 0;
  for (let ch = 0; ch < channels; ch++) {
    const weight = [0, 0, 0];
    const delta = [0, 0, 0];
    const error = [0, 0, 0, 0, 0, 0, 0];
    let lastDelta = 0;
    let lastByte = 0;
    let count = 0;
    for (let j = ch; j < length; j += channels) {
      const d = int8(input[src++]);
      delta[2] = delta[1];
      delta[1] = lastDelta - delta[0];
      delta[0] = lastDelta;
      const pred = ((8 * lastByte + weight[0] * delta[0] + weight[1] * delta[1] + weight[2] * delta[2]) >> 3) & 0xff;
      const byte = (pred - d) & 0xff;
      const e = d * 8;
      error[0] += Math.abs(e);
      error[1] += Math.abs(e - delta[0]);
      error[2] += Math.abs(e + delta[0]);
      error[3] += Math.abs(e - delta[1]);
      error[4] += Math.abs(e + delta[1]);
      error[5] += Math.abs(e - delta[2]);
      error[6] += Math.abs(e + delta[2]);
      lastDelta = int8(byte - lastByte);
      dst[j] = lastByte = byte;
      if (!(count++ & 0x1f)) {
        let idx = 0;
        for (let k = 1; k < 7; k++) if (error[k] < error[idx]) idx = k;
        error.fill(0);
        const w = (idx - 1) >> 1;
        if (idx > 0) {
          if (idx & 1) {
            if (weight[w] >= -16) weight[w]--;
          } else if (weight[w] < 16) weight[w]++;
        }
      }
    }
  }
  return dst;
}

// ---- the decoder --------------------------------------------------------------------------
export class Rar4Decoder {
  /** `maxPpmdMemory` caps the memory a PPMd block may ask for. */
  constructor({ maxPpmdMemory }) {
    this.maxPpmdMemory = maxPpmdMemory;
  }

  /** Decodes one (non-solid) file's packed data into `out`, which must end up `size` long. */
  decodeFile(packed, size, out) {
    let w = 0x10000;
    while (w < DICTIONARY_MAX_SIZE && w < 2 * (size + 0x1000)) w *= 2;
    this.window = new Uint8Array(w);
    this.mask = w - 1;
    this.half = w >>> 1;
    this.out = out;
    this.size = size;
    this.pos = 0;
    this.lastWrite = 0;
    this.br = new BitReader(packed);
    this.lengthTable = new Uint8Array(HUFFMAN_TABLE_SIZE);
    this.oldOffset = [0, 0, 0, 0];
    this.lastOffset = 0;
    this.lastLength = 0;
    this.lastLowOffset = 0;
    this.lowOffsetRepeats = 0;
    this.newTable = true;
    this.ppm = false;
    this.model = null;
    this.escape = 2;
    this.filters = [];
    this.progs = [];
    this.lastFilterNum = 0;

    for (;;) {
      if (this.pos >= size) break;
      if (this.pos - this.lastWrite > this.half) {
        this.flush();
        if (this.pos - this.lastWrite > w - 0x400) throw bad('a filter block too big for the window');
      }
      if (this.newTable) this.parseCodes();
      else if (this.ppm) {
        if (!this.ppmStep()) break;
      } else if (!this.lzStep()) break;
    }
    this.flush();
    if (this.lastWrite !== size) throw bad('less data than the header said');
  }

  // ---- window -----------------------------------------------------------------------------
  literal(b) {
    this.window[this.pos++ & this.mask] = b;
  }

  match(dist, len) {
    if (dist < 1 || dist > this.pos || dist > this.window.length) throw bad('a reference before the start of the data');
    const w = this.window;
    const mask = this.mask;
    const dst = this.pos & mask;
    const src = (this.pos - dist) & mask;
    if (dist >= len && dst + len <= w.length && src + len <= w.length) w.copyWithin(dst, src, src + len);
    else for (let i = 0; i < len; i++) w[(this.pos + i) & mask] = w[(this.pos + i - dist) & mask];
    this.pos += len;
  }

  slice(from, to) {
    const w = this.window;
    const a = from & this.mask;
    const n = to - from;
    if (a + n <= w.length) return w.subarray(a, a + n);
    const copy = new Uint8Array(n);
    copy.set(w.subarray(a));
    copy.set(w.subarray(0, n - (w.length - a)), w.length - a);
    return copy;
  }

  emit(from, to) {
    if (to > from) this.out.push(this.slice(from, to));
  }

  flush() {
    for (;;) {
      const limit = Math.min(this.pos, this.size);
      const f = this.filters[0];
      if (!f) {
        this.emit(this.lastWrite, limit);
        this.lastWrite = Math.max(this.lastWrite, limit);
        return;
      }
      if (f.start < this.lastWrite) throw bad('a filter for data already written');
      if (limit >= f.start + f.length) {
        if (this.lastWrite === f.start) {
          this.out.push(this.runFilters());
          this.lastWrite += f.length;
        } else {
          this.emit(this.lastWrite, f.start);
          this.lastWrite = f.start;
        }
        continue;
      }
      const end = Math.min(f.start, limit);
      this.emit(this.lastWrite, end);
      this.lastWrite = Math.max(this.lastWrite, end);
      return;
    }
  }

  // Runs the first pending filter, and any that follow it on the same block.
  runFilters() {
    const first = this.filters.shift();
    let data = this.execute(first, this.slice(first.start, first.start + first.length));
    while (this.filters.length && this.filters[0].start === first.start && this.filters[0].length === first.length) {
      data = this.execute(this.filters.shift(), data);
    }
    return data;
  }

  execute(f, input) {
    if (f.length > VM_MEMORY_SIZE) throw bad('a filter block that\'s too big');
    if (f.r[4] !== f.length) throw bad('a filter whose length doesn\'t match');
    switch (f.type) {
      case FILTER_DELTA:
        return runDelta(input, f.length, f.r[0]);
      case FILTER_E8:
        return runE8(input, f.length, f.start, false);
      case FILTER_E8E9:
        return runE8(input, f.length, f.start, true);
      case FILTER_RGB:
        return runRgb(input, f.length, f.r[0], f.r[1]);
      default:
        return runAudio(input, f.length, f.r[0]);
    }
  }

  // read_filter(): the filter's header and code, a byte at a time from `next`.
  readFilter(next) {
    const flags = next();
    let length = (flags & 7) + 1;
    if (length === 7) length = next() + 7;
    else if (length === 8) {
      length = next() << 8;
      length |= next();
    }
    const code = new Uint8Array(length);
    for (let i = 0; i < length; i++) code[i] = next();
    this.parseFilter(code, flags);
  }

  // parse_filter()
  parseFilter(bytes, flags) {
    const br = new MemBits(bytes);
    let num;
    if (flags & 0x80) {
      num = br.number();
      if (num === 0) {
        this.filters = [];
        this.progs = [];
      } else num--;
      if (num > this.progs.length) throw bad('a filter that isn\'t valid');
      this.lastFilterNum = num;
    } else num = this.lastFilterNum;
    let prog = this.progs[num];
    if (prog) prog.usage++;

    let start = br.number() + this.pos;
    if (flags & 0x40) start += 258;
    const length = flags & 0x20 ? br.number() : prog ? prog.oldLength : 0;
    if (length > VM_MEMORY_SIZE || length > this.window.length) throw bad('a filter block that\'s too big');

    const r = [0, 0, 0, 0, length, 0, 0, 0];
    if (flags & 0x10) {
      const mask = br.bits(7);
      for (let i = 0; i < 7; i++) if (mask & (1 << i)) r[i] = br.number();
    }
    if (!prog) {
      const len = br.number();
      if (len === 0 || len > 0x10000) throw bad('a filter that isn\'t valid');
      const code = new Uint8Array(len);
      for (let i = 0; i < len; i++) code[i] = br.bits(8);
      let xor = 0;
      for (let i = 1; i < len; i++) xor ^= code[i];
      if (xor !== code[0]) throw bad('a filter that isn\'t valid');
      const type = STANDARD.get(`${len}:${crc32(code)}`);
      if (!type) throw new RarUnsupported('custom');
      if (type === FILTER_ITANIUM) throw new RarUnsupported('itanium');
      if (this.progs.length >= MAX_PROGRAMS) throw bad('too many filters');
      prog = { type, usage: 0, oldLength: 0 };
      this.progs.push(prog);
    }
    prog.oldLength = length;
    if (flags & 0x08) {
      const globalLength = br.number();
      if (globalLength > PROGRAM_USER_GLOBAL_SIZE) throw bad('a filter that isn\'t valid');
      for (let i = 0; i < globalLength; i++) br.bits(8);
    }
    if (br.eof) throw bad('a filter that isn\'t valid');

    const last = this.filters[this.filters.length - 1];
    if (last && start < last.start) throw bad('filters out of order');
    if (start < this.lastWrite) throw bad('a filter for data already written');
    if (this.filters.length >= MAX_FILTERS) throw bad('too many filters');
    this.filters.push({ type: prog.type, start, length, r });
  }

  // ---- tables (parse_codes) ---------------------------------------------------------------
  parseCodes() {
    const br = this.br;
    br.align();
    if (br.bits(1)) {
      // PPMd block
      const flags = br.bits(7);
      let memory = 0;
      if (flags & 0x20) memory = (br.bits(8) + 1) << 20;
      this.escape = flags & 0x40 ? br.bits(8) : 2;
      if (flags & 0x20) {
        let maxOrder = (flags & 0x1f) + 1;
        if (maxOrder > 16) maxOrder = 16 + (maxOrder - 16) * 3;
        if (maxOrder === 1) throw bad('a PPMd block that isn\'t valid');
        if (memory > this.maxPpmdMemory) throw new RarUnsupported('ppmd-memory');
        if (!this.model || this.model.size !== memory) this.model = null;
        this.model = this.model || new Ppmd7(memory);
        this.rc = new RangeDecoder(() => br.bits(8));
        if (!this.rc.init()) throw bad('a PPMd block that isn\'t valid');
        this.model.init(maxOrder);
        this.ppmValid = true;
      } else {
        if (!this.ppmValid) throw bad('a PPMd block that isn\'t valid');
        if (!this.rc.init()) throw bad('a PPMd block that isn\'t valid');
      }
      if (flags & 0x40) this.model.initEsc = this.escape;
      this.ppm = true;
      this.newTable = false;
      return;
    }

    this.ppm = false;
    this.lastLowOffset = 0;
    this.lowOffsetRepeats = 0;
    if (!br.bits(1)) this.lengthTable.fill(0);
    const bitLengths = new Uint8Array(MAX_SYMBOLS);
    for (let i = 0; i < MAX_SYMBOLS; ) {
      const len = br.bits(4);
      bitLengths[i++] = len;
      if (len === 15) {
        const zeros = br.bits(4);
        if (zeros) {
          i--;
          for (let j = 0; j < zeros + 2 && i < MAX_SYMBOLS; j++) bitLengths[i++] = 0;
        }
      }
    }
    const pre = new Huffman(bitLengths, 0, MAX_SYMBOLS);
    const t = this.lengthTable;
    for (let i = 0; i < HUFFMAN_TABLE_SIZE; ) {
      const val = pre.decode(br);
      if (val < 16) {
        t[i] = (t[i] + val) & 15;
        i++;
      } else if (val < 18) {
        if (i === 0) throw bad('table repeats nothing');
        const n = val === 16 ? br.bits(3) + 3 : br.bits(7) + 11;
        for (let j = 0; j < n && i < HUFFMAN_TABLE_SIZE; j++, i++) t[i] = t[i - 1];
      } else {
        const n = val === 18 ? br.bits(3) + 3 : br.bits(7) + 11;
        for (let j = 0; j < n && i < HUFFMAN_TABLE_SIZE; j++) t[i++] = 0;
      }
    }
    this.mainCode = new Huffman(t, 0, MAINCODE_SIZE);
    this.offsetCode = new Huffman(t, MAINCODE_SIZE, OFFSETCODE_SIZE);
    this.lowOffsetCode = new Huffman(t, MAINCODE_SIZE + OFFSETCODE_SIZE, LOWOFFSETCODE_SIZE);
    this.lengthCode = new Huffman(t, MAINCODE_SIZE + OFFSETCODE_SIZE + LOWOFFSETCODE_SIZE, LENGTHCODE_SIZE);
    this.newTable = false;
  }

  // ---- PPMd -------------------------------------------------------------------------------
  ppmSymbol() {
    const s = this.model.decodeSymbol(this.rc);
    if (s < 0) throw bad('PPMd data that isn\'t valid');
    return s;
  }

  ppmStep() {
    const sym = this.ppmSymbol();
    if (sym !== this.escape) {
      this.literal(sym);
      return true;
    }
    const code = this.ppmSymbol();
    switch (code) {
      case 0:
        this.newTable = true;
        return true;
      case 2:
        return false;
      case 3:
        this.readFilter(() => this.ppmSymbol());
        return true;
      case 4: {
        let offset = 0;
        for (let i = 2; i >= 0; i--) offset |= this.ppmSymbol() << (i * 8);
        const length = this.ppmSymbol();
        this.match(offset + 2, length + 32);
        return true;
      }
      case 5:
        this.match(1, this.ppmSymbol() + 4);
        return true;
      default:
        this.literal(sym);
        return true;
    }
  }

  // ---- LZ (expand) ------------------------------------------------------------------------
  lzStep() {
    const br = this.br;
    const symbol = this.mainCode.decode(br);
    if (symbol < 256) {
      this.literal(symbol);
      return true;
    }
    let offs;
    let len;
    if (symbol === 256) {
      if (!br.bits(1)) {
        br.bits(1); // "start a new table" for the next file of a solid archive
        return false;
      }
      this.newTable = true;
      return true;
    } else if (symbol === 257) {
      this.readFilter(() => br.bits(8));
      return true;
    } else if (symbol === 258) {
      if (this.lastLength === 0) return true;
      offs = this.lastOffset;
      len = this.lastLength;
    } else if (symbol <= 262) {
      const idx = symbol - 259;
      offs = this.oldOffset[idx];
      const lensym = this.lengthCode.decode(br);
      if (lensym >= LENGTH_BASES.length) throw bad('a length that isn\'t valid');
      len = LENGTH_BASES[lensym] + 2 + br.bits(LENGTH_BITS[lensym]);
      for (let i = idx; i > 0; i--) this.oldOffset[i] = this.oldOffset[i - 1];
      this.oldOffset[0] = offs;
    } else if (symbol <= 270) {
      offs = SHORT_BASES[symbol - 263] + 1 + br.bits(SHORT_BITS[symbol - 263]);
      len = 2;
      this.pushOffset(offs);
    } else {
      if (symbol - 271 >= LENGTH_BASES.length) throw bad('a length that isn\'t valid');
      len = LENGTH_BASES[symbol - 271] + 3 + br.bits(LENGTH_BITS[symbol - 271]);
      const offsym = this.offsetCode.decode(br);
      if (offsym >= OFFSET_BASES.length) throw bad('a distance that isn\'t valid');
      offs = OFFSET_BASES[offsym] + 1;
      const nbits = OFFSET_BITS[offsym];
      if (nbits > 0) {
        if (offsym > 9) {
          if (nbits > 4) offs += br.bits(nbits - 4) << 4;
          if (this.lowOffsetRepeats > 0) {
            this.lowOffsetRepeats--;
            offs += this.lastLowOffset;
          } else {
            const low = this.lowOffsetCode.decode(br);
            if (low === 16) {
              this.lowOffsetRepeats = 15;
              offs += this.lastLowOffset;
            } else {
              offs += low;
              this.lastLowOffset = low;
            }
          }
        } else offs += br.bits(nbits);
      }
      if (offs >= 0x40000) len++;
      if (offs >= 0x2000) len++;
      this.pushOffset(offs);
    }
    this.lastOffset = offs;
    this.lastLength = len;
    this.match(offs, len);
    return true;
  }

  pushOffset(offs) {
    const o = this.oldOffset;
    o[3] = o[2];
    o[2] = o[1];
    o[1] = o[0];
    o[0] = offs;
  }
}
