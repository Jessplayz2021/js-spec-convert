// Draws the Home Screen icons (public/icons/icon-180.png and icon-512.png): a dark square with a
// yellow tile holding two arrows passing each other (convert this into that). No dependencies
// beyond Node itself; the approach is ABC's tools/make-icons.mjs (a tiny PNG writer and supersampled shapes).
// Run from the repository root: node tools/make-icons.mjs   (or npm run icons)
// A test checks the committed PNGs match this script, so change the drawing here and re-run it.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SIZES = [180, 512];

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};
const png = (size, rgb) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour RGB, no alpha (iOS fills transparent corners with black anyway)
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0; // filter: none
    rgb.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};


const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * Math.min(1, Math.max(0, t)));
const TOP = [0x2c, 0x28, 0x18]; // lifted olive
const BOTTOM = [0x0f, 0x0e, 0x0b]; // the page's background
const YELLOW = [0xfc, 0xd3, 0x4d]; // --accent
const YELLOW_DEEP = [0xf0, 0xb4, 0x29];
const INK = [0x2a, 0x1f, 0x02]; // --accent-ink

/** Distance from (x, y) to the segment (ax, ay)-(bx, by). */
function toSegment(x, y, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

/** Inside the rounded rectangle (x0, y0)-(x1, y1) with corner radius r? */
function inRoundRect(x, y, [x0, y0, x1, y1], r) {
  const dx = Math.max(x0 + r - x, 0, x - (x1 - r));
  const dy = Math.max(y0 + r - y, 0, y - (y1 - r));
  return Math.hypot(dx, dy) <= r;
}

/** Inside the triangle a-b-c? */
function inTriangle(x, y, [[ax, ay], [bx, by], [cx, cy]]) {
  const side = (px, py, qx, qy) => (x - qx) * (py - qy) - (px - qx) * (y - qy);
  const d1 = side(ax, ay, bx, by);
  const d2 = side(bx, by, cx, cy);
  const d3 = side(cx, cy, ax, ay);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

// In unit coordinates (0..1): the tile, then two arrows: one pointing right along the top, one
// pointing left along the bottom, like the page's swap icon.
const TILE = [0.17, 0.17, 0.83, 0.83];
const TILE_R = 0.16;
const STROKE = 0.035;
const ARROWS = [
  { shaft: [0.3, 0.41, 0.66, 0.41], head: [[0.73, 0.41], [0.6, 0.31], [0.6, 0.51]] },
  { shaft: [0.7, 0.59, 0.34, 0.59], head: [[0.27, 0.59], [0.4, 0.49], [0.4, 0.69]] },
];

export function draw(size) {
  const rgb = Buffer.alloc(size * size * 3);
  const samples = 4; // 4x4 supersampling for smooth edges
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      const v = (py + 0.5) / size;
      let colour = mix(TOP, BOTTOM, u * 0.3 + v * 0.7);
      let tile = 0;
      let mark = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = (px + (sx + 0.5) / samples) / size;
          const y = (py + (sy + 0.5) / samples) / size;
          if (inRoundRect(x, y, TILE, TILE_R)) tile++;
          if (ARROWS.some((a) => toSegment(x, y, ...a.shaft) <= STROKE || inTriangle(x, y, a.head))) mark++;
        }
      }
      const n = samples * samples;
      colour = mix(colour, mix(YELLOW, YELLOW_DEEP, (v - 0.17) / 0.66), tile / n);
      colour = mix(colour, INK, mark / n);
      const at = (py * size + px) * 3;
      rgb[at] = Math.round(colour[0]);
      rgb[at + 1] = Math.round(colour[1]);
      rgb[at + 2] = Math.round(colour[2]);
    }
  }
  return png(size, rgb);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dir = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'public', 'icons');
  mkdirSync(dir, { recursive: true });
  for (const size of SIZES) {
    writeFileSync(path.join(dir, `icon-${size}.png`), draw(size));
    console.log(`public/icons/icon-${size}.png`);
  }
}
