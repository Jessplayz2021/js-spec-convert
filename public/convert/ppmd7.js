// JS SPEC // CONVERT - the PPMd variant H model (decoding only) and RAR's range decoder, for
// RAR 4 archives compressed with "best for text".
//
// Ported from libarchive's archive_ppmd7.c, which says:
//   Ppmd7.c -- PPMdH codec
//   2010-03-12 : Igor Pavlov : Public domain
//   This code is based on PPMd var.H (2001): Dmitry Shkarin : Public domain
// The model lives in one Uint8Array, addressed by offsets exactly as the C code's 32-bit
// references are, so every structure has the same layout:
//   context (12 bytes): NumStats u16, SummFreq u16, Stats u32, Suffix u32
//   state   (6 bytes):  Symbol u8, Freq u8, Successor u32 (a context's only state is at +2)
//   node    (12 bytes): Stamp u16, NU u16, Next u32, Prev u32   (free blocks)

const UNIT_SIZE = 12;
const MAX_FREQ = 124;
const TOP = 1 << 24;
const PERIOD_BITS = 7;
const BIN_SCALE = 1 << 14;
const NUM_INDEXES = 4 + 4 + 4 + 26;
const MAX_ORDER = 64;
const INIT_BIN_ESC = [0x3cdd, 0x1f3f, 0x59bf, 0x48f3, 0x64a1, 0x5abc, 0x6632, 0x6051];
const EXP_ESCAPE = [25, 14, 9, 7, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2, 2];
const DUMMY_SEE = 25 * 16;

class Broken extends Error {}

/** RAR's flavour of the PPMd range decoder; `readByte()` gives the next input byte. */
export class RangeDecoder {
  constructor(readByte) {
    this.readByte = readByte;
    this.range = 0xffffffff;
    this.code = 0;
    this.low = 0;
    this.bottom = 0x8000;
  }

  /** Starts decoding a block (reads 4 bytes). */
  init() {
    this.low = 0;
    this.range = 0xffffffff;
    this.code = 0;
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | this.readByte()) >>> 0;
    this.bottom = 0x8000;
    return this.code < 0xffffffff;
  }

  getThreshold(total) {
    if (!(total > 0)) throw new Broken();
    this.range = Math.floor(this.range / total);
    if (this.range === 0) throw new Broken();
    return Math.floor(((this.code - this.low) >>> 0) / this.range);
  }

  decode(start, size) {
    this.low = (this.low + start * this.range) >>> 0;
    this.range = (this.range * size) >>> 0;
    this.normalize();
  }

  decodeBit(size0) {
    const value = this.getThreshold(BIN_SCALE);
    if (value < size0) {
      this.decode(0, size0);
      return 0;
    }
    this.decode(size0, BIN_SCALE - size0);
    return 1;
  }

  normalize() {
    for (;;) {
      if (((this.low ^ ((this.low + this.range) >>> 0)) >>> 0) >= TOP) {
        if (this.range >= this.bottom) break;
        this.range = (-this.low >>> 0) & (this.bottom - 1);
        if (this.range === 0) throw new Broken();
      }
      this.code = ((this.code << 8) | this.readByte()) >>> 0;
      this.range = (this.range << 8) >>> 0;
      this.low = (this.low << 8) >>> 0;
    }
  }
}

/** A PPMd variant H model with `size` bytes of memory. */
export class Ppmd7 {
  constructor(size) {
    this.indx2Units = new Uint8Array(NUM_INDEXES);
    this.units2Indx = new Uint8Array(128);
    this.ns2Indx = new Uint8Array(256);
    this.ns2BSIndx = new Uint8Array(256);
    this.hb2Flag = new Uint8Array(256);
    this.freeList = new Uint32Array(NUM_INDEXES);
    this.seeSumm = new Uint16Array(25 * 16 + 1);
    this.seeShift = new Uint8Array(25 * 16 + 1);
    this.seeCount = new Uint8Array(25 * 16 + 1);
    this.binSumm = new Uint16Array(128 * 64);
    this.charMask = new Int8Array(256);
    this.ps = new Int32Array(256);
    this.psCreate = new Int32Array(MAX_ORDER + 1);

    for (let i = 0, k = 0; i < NUM_INDEXES; i++) {
      let step = i >= 12 ? 4 : (i >> 2) + 1;
      do this.units2Indx[k++] = i; while (--step);
      this.indx2Units[i] = k;
    }
    this.ns2BSIndx[0] = 0 << 1;
    this.ns2BSIndx[1] = 1 << 1;
    this.ns2BSIndx.fill(2 << 1, 2, 11);
    this.ns2BSIndx.fill(3 << 1, 11, 256);
    let i = 0;
    for (; i < 3; i++) this.ns2Indx[i] = i;
    for (let m = i, k = 1; i < 256; i++) {
      this.ns2Indx[i] = m;
      if (--k === 0) k = ++m - 2;
    }
    this.hb2Flag.fill(0, 0, 0x40);
    this.hb2Flag.fill(8, 0x40, 0x100);

    if (size < UNIT_SIZE) throw new Broken();
    this.size = size;
    this.alignOffset = 4 - (size & 3);
    this.heap = new Uint8Array(this.alignOffset + size + UNIT_SIZE);
  }

  // ---- memory access ------------------------------------------------------------------------
  u16(o) { const h = this.heap; return h[o] | (h[o + 1] << 8); }
  w16(o, v) { const h = this.heap; h[o] = v & 0xff; h[o + 1] = (v >>> 8) & 0xff; }
  u32(o) { const h = this.heap; return (h[o] | (h[o + 1] << 8) | (h[o + 2] << 16) | (h[o + 3] << 24)) >>> 0; }
  w32(o, v) { const h = this.heap; h[o] = v & 0xff; h[o + 1] = (v >>> 8) & 0xff; h[o + 2] = (v >>> 16) & 0xff; h[o + 3] = (v >>> 24) & 0xff; }

  // context fields
  numStats(c) { return this.u16(c); }
  summFreq(c) { return this.u16(c + 2); }
  stats(c) { return this.u32(c + 4); }
  suffix(c) { return this.u32(c + 8); }
  // state fields
  sym(s) { return this.heap[s]; }
  freq(s) { return this.heap[s + 1]; }
  setFreq(s, f) { this.heap[s + 1] = f; }
  successor(s) { return this.u32(s + 2); }
  setSuccessor(s, v) { this.w32(s + 2, v); }
  copyState(dst, src) { this.heap.copyWithin(dst, src, src + 6); }

  u2i(nu) { return this.units2Indx[nu - 1]; }
  i2u(i) { return this.indx2Units[i]; }

  // ---- allocator ----------------------------------------------------------------------------
  insertNode(node, indx) {
    this.w32(node, this.freeList[indx]);
    this.freeList[indx] = node;
  }

  removeNode(indx) {
    const node = this.freeList[indx];
    this.freeList[indx] = this.u32(node);
    return node;
  }

  splitBlock(ptr, oldIndx, newIndx) {
    const nu = this.i2u(oldIndx) - this.i2u(newIndx);
    ptr += this.i2u(newIndx) * UNIT_SIZE;
    let i = this.u2i(nu);
    if (this.i2u(i) !== nu) {
      const k = this.i2u(--i);
      this.insertNode(ptr + k * UNIT_SIZE, nu - k - 1);
    }
    this.insertNode(ptr, i);
  }

  glueFreeBlocks() {
    const head = this.alignOffset + this.size;
    let n = head;
    this.glueCount = 255;
    // A doubly-linked list of every free block.
    for (let i = 0; i < NUM_INDEXES; i++) {
      const nu = this.i2u(i);
      let next = this.freeList[i];
      this.freeList[i] = 0;
      while (next !== 0) {
        const node = next;
        this.w32(node + 4, n); // node.Next = n
        this.w32(n + 8, next); // NODE(n).Prev = next
        n = next;
        next = this.u32(node);
        this.w16(node, 0); // Stamp
        this.w16(node + 2, nu); // NU
      }
    }
    this.w16(head, 1);
    this.w32(head + 4, n);
    this.w32(n + 8, head);
    if (this.loUnit !== this.hiUnit) this.w16(this.loUnit, 1);

    // Glue neighbours together.
    while (n !== head) {
      const node = n;
      let nu = this.u16(node + 2);
      for (;;) {
        const node2 = node + nu * UNIT_SIZE;
        nu += this.u16(node2 + 2);
        if (this.u16(node2) !== 0 || nu >= 0x10000) break;
        const prev2 = this.u32(node2 + 8);
        const next2 = this.u32(node2 + 4);
        this.w32(prev2 + 4, next2);
        this.w32(next2 + 8, prev2);
        this.w16(node + 2, nu);
      }
      n = this.u32(node + 4);
    }

    // Back into the free lists.
    for (n = this.u32(head + 4); n !== head; ) {
      let node = n;
      const next = this.u32(node + 4);
      let nu = this.u16(node + 2);
      for (; nu > 128; nu -= 128, node += 128 * UNIT_SIZE) this.insertNode(node, NUM_INDEXES - 1);
      let i = this.u2i(nu);
      if (this.i2u(i) !== nu) {
        const k = this.i2u(--i);
        this.insertNode(node + k * UNIT_SIZE, nu - k - 1);
      }
      this.insertNode(node, i);
      n = next;
    }
  }

  allocUnitsRare(indx) {
    if (this.glueCount === 0) {
      this.glueFreeBlocks();
      if (this.freeList[indx] !== 0) return this.removeNode(indx);
    }
    let i = indx;
    do {
      if (++i === NUM_INDEXES) {
        const numBytes = this.i2u(indx) * UNIT_SIZE;
        this.glueCount--;
        if (this.unitsStart - this.text > numBytes) {
          this.unitsStart -= numBytes;
          return this.unitsStart;
        }
        return 0;
      }
    } while (this.freeList[i] === 0);
    const retVal = this.removeNode(i);
    this.splitBlock(retVal, i, indx);
    return retVal;
  }

  allocUnits(indx) {
    if (this.freeList[indx] !== 0) return this.removeNode(indx);
    const numBytes = this.i2u(indx) * UNIT_SIZE;
    if (numBytes <= this.hiUnit - this.loUnit) {
      const r = this.loUnit;
      this.loUnit += numBytes;
      return r;
    }
    return this.allocUnitsRare(indx);
  }

  shrinkUnits(oldPtr, oldNU, newNU) {
    const i0 = this.u2i(oldNU);
    const i1 = this.u2i(newNU);
    if (i0 === i1) return oldPtr;
    if (this.freeList[i1] !== 0) {
      const ptr = this.removeNode(i1);
      this.heap.copyWithin(ptr, oldPtr, oldPtr + newNU * UNIT_SIZE);
      this.insertNode(oldPtr, i0);
      return ptr;
    }
    this.splitBlock(oldPtr, i0, i1);
    return oldPtr;
  }

  // ---- model --------------------------------------------------------------------------------
  restartModel() {
    this.freeList.fill(0);
    this.text = this.alignOffset;
    this.hiUnit = this.text + this.size;
    this.loUnit = this.unitsStart = this.hiUnit - Math.floor(Math.floor(this.size / 8) / UNIT_SIZE) * 7 * UNIT_SIZE;
    this.glueCount = 0;

    this.orderFall = this.maxOrder;
    this.runLength = this.initRL = -(this.maxOrder < 12 ? this.maxOrder : 12) - 1;
    this.prevSuccess = 0;

    this.hiUnit -= UNIT_SIZE;
    this.minContext = this.maxContext = this.hiUnit;
    this.w32(this.minContext + 8, 0);
    this.w16(this.minContext, 256);
    this.w16(this.minContext + 2, 256 + 1);
    this.foundState = this.loUnit;
    this.w32(this.minContext + 4, this.foundState);
    this.loUnit += (256 / 2) * UNIT_SIZE;
    for (let i = 0; i < 256; i++) {
      const s = this.foundState + i * 6;
      this.heap[s] = i;
      this.heap[s + 1] = 1;
      this.setSuccessor(s, 0);
    }
    for (let i = 0; i < 128; i++) {
      for (let k = 0; k < 8; k++) {
        const val = BIN_SCALE - Math.floor(INIT_BIN_ESC[k] / (i + 2));
        for (let m = 0; m < 64; m += 8) this.binSumm[i * 64 + k + m] = val;
      }
    }
    for (let i = 0; i < 25; i++) {
      for (let k = 0; k < 16; k++) {
        const s = i * 16 + k;
        this.seeShift[s] = PERIOD_BITS - 4;
        this.seeSumm[s] = (5 * i + 10) << this.seeShift[s];
        this.seeCount[s] = 4;
      }
    }
  }

  /** Starts a fresh model of the given order (2 to 64). */
  init(maxOrder) {
    this.maxOrder = maxOrder;
    this.restartModel();
    this.seeShift[DUMMY_SEE] = PERIOD_BITS;
    this.seeSumm[DUMMY_SEE] = 0;
    this.seeCount[DUMMY_SEE] = 64;
  }

  // Finds the state for `symbol` in context c (which must have more than one).
  findState(c, symbol) {
    let s = this.stats(c);
    for (let n = this.numStats(c); this.heap[s] !== symbol; s += 6) if (--n <= 0) throw new Broken();
    return s;
  }

  createSuccessors(skip) {
    let c = this.minContext;
    const upBranch = this.successor(this.foundState);
    const ps = this.psCreate;
    let numPs = 0;
    if (!skip) ps[numPs++] = this.foundState;
    const fsSymbol = this.sym(this.foundState);
    while (this.suffix(c)) {
      c = this.suffix(c);
      const s = this.numStats(c) !== 1 ? this.findState(c, fsSymbol) : c + 2;
      const successor = this.successor(s);
      if (successor !== upBranch) {
        c = successor;
        if (numPs === 0) return c;
        break;
      }
      if (numPs >= MAX_ORDER) throw new Broken();
      ps[numPs++] = s;
    }
    const upSymbol = this.heap[upBranch];
    const upSuccessor = upBranch + 1;
    let upFreq;
    if (this.numStats(c) === 1) upFreq = this.freq(c + 2);
    else {
      const s = this.findState(c, upSymbol);
      const cf = this.freq(s) - 1;
      const s0 = this.summFreq(c) - this.numStats(c) - cf;
      upFreq = 1 + (2 * cf <= s0 ? (5 * cf > s0 ? 1 : 0) : Math.floor((2 * cf + 3 * s0 - 1) / (2 * s0)));
    }
    while (numPs !== 0) {
      let c1;
      if (this.hiUnit !== this.loUnit) c1 = this.hiUnit -= UNIT_SIZE;
      else if (this.freeList[0] !== 0) c1 = this.removeNode(0);
      else {
        c1 = this.allocUnitsRare(0);
        if (!c1) return 0;
      }
      this.w16(c1, 1);
      this.heap[c1 + 2] = upSymbol;
      this.heap[c1 + 3] = upFreq;
      this.setSuccessor(c1 + 2, upSuccessor);
      this.w32(c1 + 8, c);
      this.setSuccessor(ps[--numPs], c1);
      c = c1;
    }
    return c;
  }

  swapStates(a, b) {
    const h = this.heap;
    for (let i = 0; i < 6; i++) {
      const t = h[a + i];
      h[a + i] = h[b + i];
      h[b + i] = t;
    }
  }

  updateModel() {
    const fs = this.foundState;
    const fsSymbol = this.sym(fs);
    const fsFreq = this.freq(fs);
    let fSuccessor = this.successor(fs);

    if (fsFreq < MAX_FREQ / 4 && this.suffix(this.minContext) !== 0) {
      const c = this.suffix(this.minContext);
      if (this.numStats(c) === 1) {
        const s = c + 2;
        if (this.freq(s) < 32) this.setFreq(s, this.freq(s) + 1);
      } else {
        let s = this.stats(c);
        if (this.sym(s) !== fsSymbol) {
          s = this.findState(c, fsSymbol);
          if (this.freq(s) >= this.freq(s - 6)) {
            this.swapStates(s, s - 6);
            s -= 6;
          }
        }
        if (this.freq(s) < MAX_FREQ - 9) {
          this.setFreq(s, this.freq(s) + 2);
          this.w16(c + 2, this.summFreq(c) + 2);
        }
      }
    }

    if (this.orderFall === 0) {
      this.minContext = this.maxContext = this.createSuccessors(true);
      if (this.minContext === 0) {
        this.restartModel();
        return;
      }
      this.setSuccessor(this.foundState, this.minContext);
      return;
    }

    this.heap[this.text++] = fsSymbol;
    let successor = this.text;
    if (this.text >= this.unitsStart) {
      this.restartModel();
      return;
    }

    if (fSuccessor) {
      if (fSuccessor <= successor) {
        const cs = this.createSuccessors(false);
        if (cs === 0) {
          this.restartModel();
          return;
        }
        fSuccessor = cs;
      }
      if (--this.orderFall === 0) {
        successor = fSuccessor;
        if (this.maxContext !== this.minContext) this.text--;
      }
    } else {
      this.setSuccessor(this.foundState, successor);
      fSuccessor = this.minContext;
    }

    const ns = this.numStats(this.minContext);
    const s0 = this.summFreq(this.minContext) - ns - (this.freq(this.foundState) - 1);

    for (let c = this.maxContext; c !== this.minContext; c = this.suffix(c)) {
      const ns1 = this.numStats(c);
      if (ns1 !== 1) {
        if ((ns1 & 1) === 0) {
          // Grow by one unit.
          const oldNU = ns1 >>> 1;
          const i = this.u2i(oldNU);
          if (i !== this.u2i(oldNU + 1)) {
            const ptr = this.allocUnits(i + 1);
            if (!ptr) {
              this.restartModel();
              return;
            }
            const oldPtr = this.stats(c);
            this.heap.copyWithin(ptr, oldPtr, oldPtr + oldNU * UNIT_SIZE);
            this.insertNode(oldPtr, i);
            this.w32(c + 4, ptr);
          }
        }
        const sf = this.summFreq(c);
        this.w16(c + 2, sf + (2 * ns1 < ns ? 1 : 0) + 2 * ((4 * ns1 <= ns ? 1 : 0) & (sf <= 8 * ns1 ? 1 : 0)));
      } else {
        const s = this.allocUnits(0);
        if (!s) {
          this.restartModel();
          return;
        }
        this.copyState(s, c + 2);
        this.w32(c + 4, s);
        const f = this.freq(s);
        this.setFreq(s, f < MAX_FREQ / 4 - 1 ? f << 1 : MAX_FREQ - 4);
        this.w16(c + 2, this.freq(s) + this.initEsc + (ns > 3 ? 1 : 0));
      }
      let cf = 2 * this.freq(this.foundState) * (this.summFreq(c) + 6);
      const sf = s0 + this.summFreq(c);
      if (cf < 6 * sf) {
        cf = 1 + (cf > sf ? 1 : 0) + (cf >= 4 * sf ? 1 : 0);
        this.w16(c + 2, this.summFreq(c) + 3);
      } else {
        cf = 4 + (cf >= 9 * sf ? 1 : 0) + (cf >= 12 * sf ? 1 : 0) + (cf >= 15 * sf ? 1 : 0);
        this.w16(c + 2, this.summFreq(c) + cf);
      }
      const s = this.stats(c) + ns1 * 6;
      this.setSuccessor(s, successor);
      this.heap[s] = fsSymbol;
      this.heap[s + 1] = cf;
      this.w16(c, ns1 + 1);
    }
    this.maxContext = this.minContext = fSuccessor;
  }

  rescale() {
    const mc = this.minContext;
    const stats = this.stats(mc);
    let s = this.foundState;
    // Move the found state to the front.
    {
      const sym = this.sym(s);
      const f = this.freq(s);
      const succ = this.successor(s);
      for (; s !== stats; s -= 6) this.copyState(s, s - 6);
      this.heap[s] = sym;
      this.heap[s + 1] = f;
      this.setSuccessor(s, succ);
    }
    let escFreq = this.summFreq(mc) - this.freq(s);
    this.setFreq(s, this.freq(s) + 4);
    const adder = this.orderFall !== 0 ? 1 : 0;
    this.setFreq(s, (this.freq(s) + adder) >>> 1);
    let sumFreq = this.freq(s);

    let i = this.numStats(mc) - 1;
    do {
      s += 6;
      escFreq -= this.freq(s);
      this.setFreq(s, (this.freq(s) + adder) >>> 1);
      sumFreq += this.freq(s);
      if (this.freq(s) > this.freq(s - 6)) {
        let s1 = s;
        const sym = this.sym(s1);
        const f = this.freq(s1);
        const succ = this.successor(s1);
        do this.copyState(s1, s1 - 6);
        while ((s1 -= 6) !== stats && f > this.freq(s1 - 6));
        this.heap[s1] = sym;
        this.heap[s1 + 1] = f;
        this.setSuccessor(s1, succ);
      }
    } while (--i);

    if (this.freq(s) === 0) {
      const numStats = this.numStats(mc);
      do i++;
      while (this.freq((s -= 6)) === 0);
      escFreq += i;
      this.w16(mc, numStats - i);
      if (this.numStats(mc) === 1) {
        const sym = this.sym(stats);
        let f = this.freq(stats);
        const succ = this.successor(stats);
        do {
          f -= f >>> 1;
          escFreq >>>= 1;
        } while (escFreq > 1);
        this.insertNode(stats, this.u2i((numStats + 1) >>> 1));
        this.foundState = mc + 2;
        this.heap[mc + 2] = sym;
        this.heap[mc + 3] = f;
        this.setSuccessor(mc + 2, succ);
        return;
      }
      const n0 = (numStats + 1) >>> 1;
      const n1 = (this.numStats(mc) + 1) >>> 1;
      if (n0 !== n1) this.w32(mc + 4, this.shrinkUnits(stats, n0, n1));
    }
    this.w16(mc + 2, sumFreq + escFreq - (escFreq >>> 1));
    this.foundState = this.stats(mc);
  }

  // -> index of the SEE context to use (DUMMY_SEE for the order -1 context); sets this.escFreq.
  makeEscFreq(numMasked) {
    const mc = this.minContext;
    const ns = this.numStats(mc);
    const nonMasked = ns - numMasked;
    if (ns !== 256) {
      const see = this.ns2Indx[nonMasked - 1] * 16
        + (nonMasked < this.numStats(this.suffix(mc)) - ns ? 1 : 0)
        + 2 * (this.summFreq(mc) < 11 * ns ? 1 : 0)
        + 4 * (numMasked > nonMasked ? 1 : 0)
        + this.hiBitsFlag;
      const r = this.seeSumm[see] >>> this.seeShift[see];
      this.seeSumm[see] -= r;
      this.escFreq = r + (r === 0 ? 1 : 0);
      return see;
    }
    this.escFreq = 1;
    return DUMMY_SEE;
  }

  nextContext() {
    const c = this.successor(this.foundState);
    if (this.orderFall === 0 && c > this.text) this.minContext = this.maxContext = c;
    else this.updateModel();
  }

  update1() {
    let s = this.foundState;
    this.setFreq(s, this.freq(s) + 4);
    this.w16(this.minContext + 2, this.summFreq(this.minContext) + 4);
    if (this.freq(s) > this.freq(s - 6)) {
      this.swapStates(s, s - 6);
      this.foundState = s -= 6;
      if (this.freq(s) > MAX_FREQ) this.rescale();
    }
    this.nextContext();
  }

  update1_0() {
    this.prevSuccess = 2 * this.freq(this.foundState) > this.summFreq(this.minContext) ? 1 : 0;
    this.runLength += this.prevSuccess;
    this.w16(this.minContext + 2, this.summFreq(this.minContext) + 4);
    this.setFreq(this.foundState, this.freq(this.foundState) + 4);
    if (this.freq(this.foundState) > MAX_FREQ) this.rescale();
    this.nextContext();
  }

  updateBin() {
    const f = this.freq(this.foundState);
    this.setFreq(this.foundState, f + (f < 128 ? 1 : 0));
    this.prevSuccess = 1;
    this.runLength++;
    this.nextContext();
  }

  update2() {
    this.w16(this.minContext + 2, this.summFreq(this.minContext) + 4);
    this.setFreq(this.foundState, this.freq(this.foundState) + 4);
    if (this.freq(this.foundState) > MAX_FREQ) this.rescale();
    this.runLength = this.initRL;
    this.updateModel();
  }

  /** The next symbol (0-255), or -1 / -2 for the end of data or damaged data. */
  decodeSymbol(rc) {
    try {
      return this.decode(rc);
    } catch (err) {
      if (err instanceof Broken) return -2;
      throw err;
    }
  }

  decode(rc) {
    const mask = this.charMask;
    const mc = this.minContext;
    const ns = this.numStats(mc);
    if (ns === 0 || ns > 256) return -2;
    if (ns !== 1) {
      let s = this.stats(mc);
      const count = rc.getThreshold(this.summFreq(mc));
      let hiCnt = this.freq(s);
      if (count < hiCnt) {
        rc.decode(0, hiCnt);
        this.foundState = s;
        const symbol = this.sym(s);
        this.update1_0();
        return symbol;
      }
      this.prevSuccess = 0;
      let i = this.numStats(mc) - 1;
      do {
        s += 6;
        if ((hiCnt += this.freq(s)) > count) {
          rc.decode(hiCnt - this.freq(s), this.freq(s));
          this.foundState = s;
          const symbol = this.sym(s);
          this.update1();
          return symbol;
        }
      } while (--i);
      if (count >= this.summFreq(mc)) return -2;
      this.hiBitsFlag = this.hb2Flag[this.sym(this.foundState)];
      rc.decode(hiCnt, this.summFreq(mc) - hiCnt);
      mask.fill(-1);
      mask[this.sym(s)] = 0;
      i = this.numStats(mc) - 1;
      do {
        s -= 6;
        mask[this.sym(s)] = 0;
      } while (--i);
    } else {
      const one = mc + 2;
      this.hiBitsFlag = this.hb2Flag[this.sym(this.foundState)];
      const p = (this.freq(one) - 1) * 64
        + this.prevSuccess
        + this.ns2BSIndx[this.numStats(this.suffix(mc)) - 1]
        + this.hiBitsFlag
        + 2 * this.hb2Flag[this.sym(one)]
        + ((this.runLength >> 26) & 0x20);
      if (p >= this.binSumm.length) return -2;
      const prob = this.binSumm[p];
      if (rc.decodeBit(prob) === 0) {
        this.binSumm[p] = prob + (1 << 7) - ((prob + 32) >> 7);
        this.foundState = one;
        const symbol = this.sym(one);
        this.updateBin();
        return symbol;
      }
      this.binSumm[p] = prob - ((prob + 32) >> 7);
      this.initEsc = EXP_ESCAPE[this.binSumm[p] >>> 10];
      mask.fill(-1);
      mask[this.sym(one)] = 0;
      this.prevSuccess = 0;
    }
    const ps = this.ps;
    let steps = 0;
    for (;;) {
      const numMasked = this.numStats(this.minContext);
      do {
        if (++steps > 4 * MAX_ORDER) return -2;
        this.orderFall++;
        if (!this.suffix(this.minContext)) return -1;
        this.minContext = this.suffix(this.minContext);
      } while (this.numStats(this.minContext) === numMasked);
      let hiCnt = 0;
      let s = this.stats(this.minContext);
      let i = 0;
      const num = this.numStats(this.minContext) - numMasked;
      if (num <= 0 || this.numStats(this.minContext) > 256) return -2;
      for (let guard = this.numStats(this.minContext); i !== num; s += 6) {
        if (guard-- <= 0) return -2;
        const k = mask[this.sym(s)];
        hiCnt += this.freq(s) & k;
        ps[i] = s;
        i -= k;
      }
      const see = this.makeEscFreq(numMasked);
      const freqSum = this.escFreq + hiCnt;
      const count = rc.getThreshold(freqSum);
      if (count < hiCnt) {
        let k = 0;
        hiCnt = 0;
        while ((hiCnt += this.freq(ps[k])) <= count) k++;
        s = ps[k];
        rc.decode(hiCnt - this.freq(s), this.freq(s));
        if (this.seeShift[see] < PERIOD_BITS && --this.seeCount[see] === 0) {
          this.seeSumm[see] <<= 1;
          this.seeCount[see] = 3 << this.seeShift[see]++;
        }
        this.foundState = s;
        const symbol = this.sym(s);
        this.update2();
        return symbol;
      }
      if (count >= freqSum) return -2;
      rc.decode(hiCnt, freqSum - hiCnt);
      this.seeSumm[see] += freqSum;
      do mask[this.sym(ps[--i])] = 0;
      while (i !== 0);
    }
  }
}
