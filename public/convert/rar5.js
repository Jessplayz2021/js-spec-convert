// JS SPEC // CONVERT - the RAR 5 decompressor (LZ with Huffman tables, and the delta, x86 and ARM
// filters), used by rar.js. Extraction only: CONVERT never writes RAR archives.
//
// Ported from libarchive's archive_read_support_format_rar5.c, reorganised for whole files held
// in memory. Its notice:
//
//   Copyright (c) 2018 Grzegorz Antoniak (http://antoniak.org)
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
// Safety, beyond libarchive's checks: every read is bounded by its block, output never passes
// the size the header claimed, back-references can't reach before the start of the data, and
// the window is only as big as the data needs (never more than the archive's dictionary).

const HUFF_BC = 20;
const HUFF_NC = 306;
const HUFF_DC = 64;
const HUFF_LDC = 16;
const HUFF_RC = 44;
const HUFF_TABLE_SIZE = HUFF_NC + HUFF_DC + HUFF_LDC + HUFF_RC;
const MAX_FILTERS = 8192;
const FILTER_DELTA = 0;
const FILTER_E8 = 1;
const FILTER_E8E9 = 2;
const FILTER_ARM = 3;

/** Thrown for damaged data; rar.js turns it into a message naming the file. */
export class RarDataError extends Error {}
const bad = (why) => new RarDataError(why);

class DecodeTable {
  constructor() {
    this.size = 0;
    this.decodeLen = new Int32Array(16);
    this.decodePos = new Uint32Array(16);
    this.quickBits = 0;
    this.quickLen = new Uint8Array(1 << 10);
    this.quickNum = new Uint16Array(1 << 10);
    this.decodeNum = new Uint16Array(HUFF_NC);
  }

  // create_decode_tables()
  build(bitLength, from, size) {
    const lc = new Int32Array(16);
    for (let i = 0; i < size; i++) lc[bitLength[from + i] & 15]++;
    lc[0] = 0;
    let upper = 0;
    for (let i = 1; i < 16; i++) upper = (upper + lc[i]) << 1;
    if (upper > 65536) throw bad('over-subscribed Huffman table');
    upper = 0;
    this.decodeNum.fill(0);
    this.size = size;
    this.quickBits = size === HUFF_NC ? 10 : 7;
    this.decodePos[0] = 0;
    this.decodeLen[0] = 0;
    for (let i = 1; i < 16; i++) {
      upper += lc[i];
      this.decodeLen[i] = upper << (16 - i);
      this.decodePos[i] = this.decodePos[i - 1] + lc[i - 1];
      upper <<= 1;
    }
    const pos = Uint32Array.from(this.decodePos);
    for (let i = 0; i < size; i++) {
      const clen = bitLength[from + i] & 15;
      if (clen > 0) this.decodeNum[pos[clen]++] = i;
    }
    const quickSize = 1 << this.quickBits;
    let curLen = 1;
    for (let code = 0; code < quickSize; code++) {
      const bitField = code << (16 - this.quickBits);
      while (curLen < 16 && bitField >= this.decodeLen[curLen]) curLen++;
      this.quickLen[code] = curLen;
      let dist = bitField - this.decodeLen[curLen - 1];
      dist >>= 16 - curLen;
      const p = this.decodePos[curLen & 15] + dist;
      this.quickNum[code] = curLen < 16 && p < size ? this.decodeNum[p] : 0;
    }
  }
}

/**
 * One RAR 5 decompression stream. A solid archive keeps one for all its files, so the window,
 * tables and recent distances carry over from file to file; otherwise `reset()` between files.
 */
export class Rar5Decoder {
  /**
   * `windowSize` is a power of two at least as big as the dictionary the files need, or at
   * least as big as all the data the stream will produce (then nothing ever wraps). The window
   * starts small and doubles as data really arrives, so a header's claims cost nothing.
   */
  constructor(windowSize, noWrap) {
    this.target = windowSize;
    this.window = new Uint8Array(Math.min(windowSize, 0x40000));
    this.mask = this.window.length - 1;
    this.noWrap = noWrap;
    this.pos = 0; // bytes produced by this stream so far, all files together
    this.bd = new DecodeTable();
    this.ld = new DecodeTable();
    this.dd = new DecodeTable();
    this.ldd = new DecodeTable();
    this.rd = new DecodeTable();
    this.reset();
  }

  /** Forgets everything but the window's memory (a new, non-solid file). */
  reset() {
    this.tablesRead = false;
    this.distCache = [0, 0, 0, 0];
    this.lastLen = 0;
    this.streamStart = this.pos;
  }

  // ---- bits -------------------------------------------------------------------------------
  bits16() {
    if (this.in >= this.blockEnd) throw bad('read past the end of a block');
    const d = this.data;
    const i = this.in;
    return (((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]) >>> (8 - this.bit)) & 0xffff;
  }

  bits32() {
    if (this.in >= this.blockEnd) throw bad('read past the end of a block');
    const d = this.data;
    const i = this.in;
    return ((((d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3]) << this.bit) | (d[i + 4] >>> (8 - this.bit))) >>> 0;
  }

  skip(n) {
    const b = this.bit + n;
    this.in += b >> 3;
    this.bit = b & 7;
  }

  take(n) {
    const v = this.bits16() >>> (16 - n);
    this.skip(n);
    return v;
  }

  decodeNumber(t) {
    const bitField = this.bits16() & 0xfffe;
    if (bitField < t.decodeLen[t.quickBits]) {
      const code = bitField >>> (16 - t.quickBits);
      this.skip(t.quickLen[code]);
      return t.quickNum[code];
    }
    let bits = 15;
    for (let i = t.quickBits + 1; i < 15; i++) {
      if (bitField < t.decodeLen[i]) {
        bits = i;
        break;
      }
    }
    this.skip(bits);
    let dist = bitField - t.decodeLen[bits - 1];
    dist >>>= 16 - bits;
    let pos = t.decodePos[bits] + dist;
    if (pos >= t.size) pos = 0;
    return t.decodeNum[pos];
  }

  // ---- tables -----------------------------------------------------------------------------
  parseTables(start) {
    const d = this.data;
    const bitLength = new Uint8Array(HUFF_BC);
    let n = 0; // nibble index from `start`
    const nibble = () => {
      const at = start + (n >> 1);
      if (at >= this.blockEnd) throw bad('truncated Huffman tables');
      const v = n & 1 ? d[at] & 15 : d[at] >> 4;
      n++;
      return v;
    };
    for (let w = 0; w < HUFF_BC; ) {
      const value = nibble();
      if (value === 15) {
        const zeros = nibble();
        if (zeros === 0) bitLength[w++] = 15;
        else for (let k = 0; k < zeros + 2 && w < HUFF_BC; k++) bitLength[w++] = 0;
      } else bitLength[w++] = value;
    }
    this.in = start + (n >> 1);
    this.bit = n & 1 ? 4 : 0;
    this.bd.build(bitLength, 0, HUFF_BC);

    const table = new Uint8Array(HUFF_TABLE_SIZE);
    for (let i = 0; i < HUFF_TABLE_SIZE; ) {
      const num = this.decodeNumber(this.bd);
      if (num < 16) table[i++] = num;
      else if (num < 18) {
        if (i === 0) throw bad('table repeats nothing');
        let count = num === 16 ? (this.bits16() >>> 13) + 3 : (this.bits16() >>> 9) + 11;
        this.skip(num === 16 ? 3 : 7);
        while (count-- > 0 && i < HUFF_TABLE_SIZE) {
          table[i] = table[i - 1];
          i++;
        }
      } else {
        let count = num === 18 ? (this.bits16() >>> 13) + 3 : (this.bits16() >>> 9) + 11;
        this.skip(num === 18 ? 3 : 7);
        while (count-- > 0 && i < HUFF_TABLE_SIZE) table[i++] = 0;
      }
    }
    this.ld.build(table, 0, HUFF_NC);
    this.dd.build(table, HUFF_NC, HUFF_DC);
    this.ldd.build(table, HUFF_NC + HUFF_DC, HUFF_LDC);
    this.rd.build(table, HUFF_NC + HUFF_DC + HUFF_LDC, HUFF_RC);
    this.tablesRead = true;
  }

  // ---- output -----------------------------------------------------------------------------
  codeLength(code) {
    if (code < 8) return 2 + code;
    const lbits = (code >> 2) - 1;
    return 2 + ((4 | (code & 3)) << lbits) + this.take(lbits);
  }

  copyString(len, dist) {
    if (len > this.size - this.writePtr) throw bad('more data than the header said');
    const abs = this.base + this.writePtr;
    if (dist < 1 || dist > abs - this.streamStart || dist > this.target) throw bad('a reference before the start of the data');
    const w = this.window;
    const mask = this.mask;
    const dst = abs & mask;
    const src = (abs - dist) & mask;
    if (dist >= len && dst + len <= w.length && src + len <= w.length) w.copyWithin(dst, src, src + len);
    else for (let i = 0; i < len; i++) w[(abs + i) & mask] = w[(abs + i - dist) & mask];
    this.writePtr += len;
  }

  parseFilter() {
    const start = this.readFilterNumber();
    const length = this.readFilterNumber();
    const type = this.take(3);
    const blockStart = this.writePtr + start;
    if (length < 4 || length > 0x400000 || length > this.dict / 2 || type > FILTER_ARM) throw bad('a filter that isn\'t valid');
    if (this.lastFilterEnd > 0 && blockStart < this.lastFilterEnd) throw bad('filters out of order');
    if (this.filters.length >= MAX_FILTERS) throw bad('too many filters');
    const f = { type, start: blockStart, length, channels: 0 };
    if (type === FILTER_DELTA) f.channels = this.take(5) + 1;
    this.filters.push(f);
    this.lastFilterEnd = blockStart + length;
  }

  readFilterNumber() {
    const bytes = this.take(2) + 1;
    let data = 0;
    for (let i = 0; i < bytes; i++) {
      data += (this.bits16() >>> 8) * 2 ** (i * 8);
      this.skip(8);
    }
    return data;
  }

  // Copies window bytes [from, to) (positions within this file) to the output.
  emit(from, to) {
    if (to <= from) return;
    const w = this.window;
    const a = (this.base + from) & this.mask;
    const n = to - from;
    if (a + n <= w.length) this.out.push(w.subarray(a, a + n));
    else {
      this.out.push(w.subarray(a));
      this.out.push(w.subarray(0, n - (w.length - a)));
    }
  }

  runFilter(f) {
    const w = this.window;
    const mask = this.mask;
    const at = this.base + f.start;
    const len = f.length;
    const out = new Uint8Array(len);
    if (f.type === FILTER_DELTA) {
      let src = 0;
      for (let ch = 0; ch < f.channels; ch++) {
        let prev = 0;
        for (let dest = ch; dest < len; dest += f.channels) {
          prev = (prev - w[(at + src++) & mask]) & 0xff;
          out[dest] = prev;
        }
      }
      return out;
    }
    for (let i = 0; i < len; i++) out[i] = w[(at + i) & mask];
    const read32 = (i) => (w[(at + i) & mask] | (w[(at + i + 1) & mask] << 8) | (w[(at + i + 2) & mask] << 16) | (w[(at + i + 3) & mask] << 24)) >>> 0;
    const write32 = (i, v) => {
      out[i] = v & 0xff;
      out[i + 1] = (v >>> 8) & 0xff;
      out[i + 2] = (v >>> 16) & 0xff;
      out[i + 3] = (v >>> 24) & 0xff;
    };
    if (f.type === FILTER_E8 || f.type === FILTER_E8E9) {
      const fileSize = 0x1000000;
      for (let i = 0; i < len - 4; ) {
        const b = w[(at + i++) & mask];
        if (b === 0xe8 || (f.type === FILTER_E8E9 && b === 0xe9)) {
          const offset = (i + f.start) % fileSize;
          const addr = read32(i);
          if (addr & 0x80000000) {
            if ((((addr + offset) >>> 0) & 0x80000000) === 0) write32(i, (addr + fileSize) >>> 0);
          } else if ((((addr - fileSize) >>> 0) & 0x80000000) !== 0) {
            write32(i, (addr - offset) >>> 0);
          }
          i += 4;
        }
      }
      return out;
    }
    // ARM: BL instructions.
    for (let i = 0; i < len - 3; i += 4) {
      if (w[(at + i + 3) & mask] === 0xeb) {
        let offset = read32(i) & 0x00ffffff;
        offset = (offset - Math.floor((i + f.start) / 4)) >>> 0;
        write32(i, ((offset & 0x00ffffff) | 0xeb000000) >>> 0);
      }
    }
    return out;
  }

  // Sends out everything that's ready: plain data up to the next filter, and each filter's
  // block once all of it has been decoded.
  flush() {
    for (;;) {
      const f = this.filters[0];
      if (!f) {
        this.emit(this.lastWrite, this.writePtr);
        this.lastWrite = this.writePtr;
        return;
      }
      if (f.start < this.lastWrite) throw bad('a filter for data already written');
      if (this.writePtr >= f.start + f.length) {
        if (this.lastWrite === f.start) {
          this.out.push(this.runFilter(f));
          this.lastWrite += f.length;
          this.filters.shift();
        } else {
          this.emit(this.lastWrite, f.start);
          this.lastWrite = f.start;
        }
        continue;
      }
      const end = Math.min(f.start, this.writePtr);
      if (end > this.lastWrite) {
        this.emit(this.lastWrite, end);
        this.lastWrite = end;
      }
      return;
    }
  }

  // Doubles the window (up to its full size) before the data reaches its end. Until it's full
  // nothing has wrapped, so every position keeps its place.
  grow() {
    const bigger = new Uint8Array(Math.min(this.target, this.window.length * 2));
    bigger.set(this.window);
    this.window = bigger;
    this.mask = bigger.length - 1;
  }

  decodeBlock(bitSize) {
    let w = this.window;
    let mask = this.mask;
    const flushAt = this.noWrap ? Infinity : this.target >>> 1;
    const last = this.blockEnd - 1;
    for (;;) {
      if (this.writePtr - this.lastWrite > flushAt) {
        this.flush();
        if (this.writePtr - this.lastWrite > this.target - 0x4000) throw bad('the window would overflow');
      }
      if (this.base + this.writePtr + 0x2000 > w.length && w.length < this.target) {
        this.grow();
        w = this.window;
        mask = this.mask;
      }
      if (this.in > last || (this.in === last && this.bit >= bitSize)) return;
      const num = this.decodeNumber(this.ld);
      if (num < 256) {
        if (this.writePtr >= this.size) throw bad('more data than the header said');
        w[(this.base + this.writePtr++) & mask] = num;
      } else if (num >= 262) {
        let len = this.codeLength(num - 262);
        const slot = this.decodeNumber(this.dd);
        let dist = 1;
        let dbits = 0;
        if (slot < 4) dist += slot;
        else {
          dbits = (slot >> 1) - 1;
          dist += (2 | (slot & 1)) * 2 ** dbits;
        }
        if (dbits > 0) {
          if (dbits >= 4) {
            if (dbits > 4) {
              const add = this.bits32();
              this.skip(dbits - 4);
              dist += (add >>> (36 - dbits)) * 16;
            }
            const low = this.decodeNumber(this.ldd);
            if (dist >= 0x7fffffff - low - 1) throw bad('a distance too far back');
            dist += low;
          } else dist += this.take(dbits);
        }
        if (dist > 0x100) {
          len++;
          if (dist > 0x2000) {
            len++;
            if (dist > 0x40000) len++;
          }
        }
        const q = this.distCache;
        q[3] = q[2];
        q[2] = q[1];
        q[1] = q[0];
        q[0] = dist;
        this.lastLen = len;
        this.copyString(len, dist);
      } else if (num === 256) {
        this.parseFilter();
      } else if (num === 257) {
        if (this.lastLen !== 0) this.copyString(this.lastLen, this.distCache[0]);
      } else {
        const q = this.distCache;
        const idx = num - 258;
        const dist = q[idx];
        for (let i = idx; i > 0; i--) q[i] = q[i - 1];
        q[0] = dist;
        const len = this.codeLength(this.decodeNumber(this.rd));
        this.lastLen = len;
        this.copyString(len, dist);
      }
    }
  }

  /**
   * Decodes one file's packed data into `out` (an Output from archive-safe.js), which must end
   * up exactly `size` bytes long. `dict` is the dictionary size the file's header declares.
   */
  decodeFile(packed, size, dict, out) {
    this.data = new Uint8Array(packed.length + 8);
    this.data.set(packed);
    this.out = out;
    this.size = size;
    this.dict = dict;
    this.base = this.pos;
    this.writePtr = 0;
    this.lastWrite = 0;
    this.filters = [];
    this.lastFilterEnd = 0;
    let at = 0;
    for (let lastBlock = false; !lastBlock; ) {
      if (at + 3 > packed.length) throw bad('truncated');
      const flags = this.data[at];
      const byteCount = ((flags >> 3) & 7) + 1;
      if (byteCount > 3) throw bad('a block header that isn\'t valid');
      let blockSize = this.data[at + 2];
      if (byteCount > 1) blockSize |= this.data[at + 3] << 8;
      if (byteCount > 2) blockSize |= this.data[at + 4] << 16;
      const sum = (0x5a ^ flags ^ blockSize ^ (blockSize >>> 8) ^ (blockSize >>> 16)) & 0xff;
      if (sum !== this.data[at + 1]) throw bad('block checksum');
      const start = at + 2 + byteCount;
      this.blockEnd = start + blockSize;
      if (this.blockEnd > packed.length) throw bad('truncated');
      lastBlock = (flags & 0x40) !== 0;
      this.in = start;
      this.bit = 0;
      if (flags & 0x80) this.parseTables(start);
      else if (!this.tablesRead) throw bad('no Huffman tables');
      this.decodeBlock((flags & 7) + 1);
      at = this.blockEnd;
    }
    this.flush();
    this.pos = this.base + this.writePtr;
    if (this.lastWrite !== size || this.writePtr !== size) throw bad('less data than the header said');
  }
}
