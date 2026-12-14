// JS SPEC // CONVERT - BLAKE2sp, the checksum RAR 5 archives use when made with -htb.
//
// Written from the BLAKE2 specification (https://www.blake2.net/blake2.pdf, RFC 7693 for
// BLAKE2s): eight BLAKE2s leaves hash every eighth 64-byte block of the input in turn, and a
// root BLAKE2s hashes the eight leaf digests. The algorithm and its reference code are public
// domain (CC0); no code was copied.

const IV = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];

const v = new Uint32Array(16);
const m = new Uint32Array(16);

function compress(h, block, at, t, last, lastNode) {
  for (let i = 0; i < 16; i++) {
    const p = at + i * 4;
    m[i] = block[p] | (block[p + 1] << 8) | (block[p + 2] << 16) | (block[p + 3] << 24);
  }
  for (let i = 0; i < 8; i++) {
    v[i] = h[i];
    v[i + 8] = IV[i];
  }
  v[12] ^= t % 0x100000000;
  v[13] ^= Math.floor(t / 0x100000000);
  if (last) v[14] = ~v[14];
  if (lastNode) v[15] = ~v[15];
  for (let r = 0; r < 10; r++) {
    const s = SIGMA[r];
    g(0, 4, 8, 12, m[s[0]], m[s[1]]);
    g(1, 5, 9, 13, m[s[2]], m[s[3]]);
    g(2, 6, 10, 14, m[s[4]], m[s[5]]);
    g(3, 7, 11, 15, m[s[6]], m[s[7]]);
    g(0, 5, 10, 15, m[s[8]], m[s[9]]);
    g(1, 6, 11, 12, m[s[10]], m[s[11]]);
    g(2, 7, 8, 13, m[s[12]], m[s[13]]);
    g(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }
  for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
}

function g(a, b, c, d, x, y) {
  let t;
  v[a] = v[a] + v[b] + x;
  t = v[d] ^ v[a]; v[d] = (t >>> 16) | (t << 16);
  v[c] = v[c] + v[d];
  t = v[b] ^ v[c]; v[b] = (t >>> 12) | (t << 20);
  v[a] = v[a] + v[b] + y;
  t = v[d] ^ v[a]; v[d] = (t >>> 8) | (t << 24);
  v[c] = v[c] + v[d];
  t = v[b] ^ v[c]; v[b] = (t >>> 7) | (t << 25);
}

// A BLAKE2s state for one node of the tree: 32-byte digest, fanout 8, depth 2, inner length 32.
function node(offset, depth) {
  const h = new Uint32Array(IV);
  h[0] ^= 0x02080020; // digest length 32, key length 0, fanout 8, depth 2
  h[2] ^= offset; // node offset (low 32 bits)
  h[3] ^= (depth << 16) | (32 << 24); // node depth, inner length 32
  return h;
}

const ZERO = new Uint8Array(64);

/** The BLAKE2sp digest (32 bytes) of some bytes. */
export function blake2sp(bytes) {
  const len = bytes.length;
  const blocks = Math.ceil(len / 64);
  const leaves = new Uint8Array(8 * 32);
  const pad = new Uint8Array(64);
  for (let leaf = 0; leaf < 8; leaf++) {
    const h = node(leaf, 0);
    const lastNode = leaf === 7;
    let t = 0;
    let b = leaf;
    if (b >= blocks) {
      compress(h, ZERO, 0, 0, true, lastNode);
    } else {
      for (; b < blocks; b += 8) {
        const start = b * 64;
        const n = Math.min(64, len - start);
        t += n;
        const final = b + 8 >= blocks;
        if (n === 64) compress(h, bytes, start, t, final, final && lastNode);
        else {
          pad.fill(0);
          pad.set(bytes.subarray(start, start + n));
          compress(h, pad, 0, t, final, final && lastNode);
        }
      }
    }
    for (let i = 0; i < 8; i++) {
      const at = leaf * 32 + i * 4;
      leaves[at] = h[i] & 0xff;
      leaves[at + 1] = (h[i] >>> 8) & 0xff;
      leaves[at + 2] = (h[i] >>> 16) & 0xff;
      leaves[at + 3] = h[i] >>> 24;
    }
  }
  const root = node(0, 1);
  for (let i = 0; i < 4; i++) compress(root, leaves, i * 64, (i + 1) * 64, i === 3, i === 3);
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = root[i] & 0xff;
    out[i * 4 + 1] = (root[i] >>> 8) & 0xff;
    out[i * 4 + 2] = (root[i] >>> 16) & 0xff;
    out[i * 4 + 3] = root[i] >>> 24;
  }
  return out;
}
