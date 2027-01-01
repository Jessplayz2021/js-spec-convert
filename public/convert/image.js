// JS SPEC // CONVERT - image converters. Every browser call goes through `env` (see image-env.js):
//   env.loadImage(bytes, mime) -> Promise<{ width, height, source, release? }>
//   env.newCanvas(w, h)        -> a canvas with getContext('2d')
//   env.encode(canvas, mime, quality) -> Promise<Uint8Array>
// so everything here runs in Node with a fake env. The helpers below are pure.

import { ConvertError, KINDS, decodeText, detectKind, encodeText, looksLikeText } from './core.js';
import { encodeBmp } from './bmp.js';
import { makeIco } from './ico.js';

/** The image kinds every converter here reads. */
export const IMAGE_INPUTS = Object.freeze(['png', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'svg', 'avif']);
/** The most pixels an image (in or out) may have. */
export const MAX_PIXELS = 100_000_000;
/** The longest side a result may have: bigger canvases fail in some browsers. */
export const MAX_SIDE = 16384;
/** An SVG with no size of its own is drawn this long on its longer side. */
export const SVG_DEFAULT_SIZE = 512;
/** The ICO size choices. */
export const ICO_SIZES = Object.freeze({
  favicon: Object.freeze([16, 32, 48]),
  all: Object.freeze([16, 24, 32, 48, 64, 128, 256]),
});
const CAN_BE_TRANSPARENT = new Set(['png', 'webp', 'gif', 'ico', 'svg', 'avif', 'bmp']);

// ---------------------------------------------------------------------------------------------
// Pure helpers

/**
 * The size to draw width x height at so it fits within maxWidth x maxHeight (0 = no limit on that
 * side), keeping its shape. It never grows unless allowEnlarge. -> { width, height, scale }
 */
export function fitWithin(width, height, maxWidth = 0, maxHeight = 0, allowEnlarge = false) {
  let scale = Infinity;
  if (maxWidth > 0) scale = Math.min(scale, maxWidth / width);
  if (maxHeight > 0) scale = Math.min(scale, maxHeight / height);
  if (!Number.isFinite(scale)) scale = 1;
  if (!allowEnlarge) scale = Math.min(scale, 1);
  if (scale === 1) return { width, height, scale };
  let w = Math.max(1, Math.round(width * scale));
  let h = Math.max(1, Math.round(height * scale));
  if (maxWidth > 0) w = Math.min(w, maxWidth);
  if (maxHeight > 0) h = Math.min(h, maxHeight);
  return { width: w, height: h, scale };
}

/**
 * The in-between sizes for shrinking sw x sh to dw x dh by halves, so a big shrink doesn't
 * alias: [[w, h], ...]; empty when one step is enough (shrinking by 2 or less, or growing).
 */
export function halvingSteps(sw, sh, dw, dh) {
  const steps = [];
  let w = sw;
  let h = sh;
  while (w > dw * 2 && h > dh * 2) {
    w = Math.ceil(w / 2);
    h = Math.ceil(h / 2);
    steps.push([w, h]);
  }
  return steps;
}

const ascii = (b, from, to) => String.fromCharCode(...b.subarray(from, to));
const u16le = (b, i) => b[i] | (b[i + 1] << 8);
const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32le = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const i32le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
const u32be = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

function* jpegSegments(b) {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    if (m === 0xd9 || m === 0xda) return;
    const len = u16be(b, i + 2);
    if (len < 2) return;
    yield { marker: m, start: i + 4, end: Math.min(b.length, i + 2 + len) };
    i += 2 + len;
  }
}

/**
 * An image's size from its header, without decoding it: { width, height } (ICO adds `count`,
 * and gives its biggest picture), or null when unknown (AVIF, SVG, damaged files).
 */
export function readImageSize(bytes) {
  const b = bytes;
  const n = b.length;
  switch (detectKind('', b)) {
    case 'png':
      return n >= 24 && ascii(b, 12, 16) === 'IHDR' ? { width: u32be(b, 16), height: u32be(b, 20) } : null;
    case 'gif': {
      // A GIF's screen size can be 0 while its frames have one: leave those to the browser.
      const width = u16le(b, 6);
      const height = u16le(b, 8);
      return width && height ? { width, height } : null;
    }
    case 'bmp': {
      if (u32le(b, 14) === 12) return { width: u16le(b, 18), height: u16le(b, 20) };
      return { width: Math.abs(i32le(b, 18)), height: Math.abs(i32le(b, 22)) };
    }
    case 'jpeg':
      for (const s of jpegSegments(b)) {
        const m = s.marker;
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && s.start + 5 <= n) {
          return { width: u16be(b, s.start + 3), height: u16be(b, s.start + 1) };
        }
      }
      return null;
    case 'webp': {
      const chunk = ascii(b, 12, 16);
      if (chunk === 'VP8 ' && n >= 30) return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
      if (chunk === 'VP8L' && n >= 25 && b[20] === 0x2f) {
        return { width: 1 + (((b[22] & 0x3f) << 8) | b[21]), height: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
      }
      if (chunk === 'VP8X' && n >= 30) return { width: 1 + u24le(b, 24), height: 1 + u24le(b, 27) };
      return null;
    }
    case 'ico': {
      const count = u16le(b, 4);
      let best = null;
      for (let i = 0; i < count && 6 + 16 * i + 16 <= n; i++) {
        const e = 6 + 16 * i;
        const width = b[e] || 256;
        const height = b[e + 1] || 256;
        if (!best || width * height > best.width * best.height) best = { width, height, count };
      }
      return best;
    }
    default:
      return null;
  }
}

function skipSubBlocks(b, i) {
  while (i < b.length) {
    const size = b[i];
    i += 1;
    if (size === 0) return i;
    i += size;
  }
  return i;
}

/** How many frames a GIF has, counting no further than `stopAt`. */
export function gifFrameCount(b, stopAt = Infinity) {
  if (b.length < 13) return 0;
  let i = 13;
  if (b[10] & 0x80) i += 3 * (1 << ((b[10] & 7) + 1));
  let frames = 0;
  while (i < b.length) {
    const t = b[i];
    if (t === 0x21) i = skipSubBlocks(b, i + 2);
    else if (t === 0x2c) {
      if (++frames >= stopAt) return frames;
      const packed = b[i + 9];
      i += 10;
      if (packed & 0x80) i += 3 * (1 << ((packed & 7) + 1));
      i = skipSubBlocks(b, i + 1);
    } else break;
  }
  return frames;
}

/** True for an animated GIF, PNG (APNG) or WebP. */
export function isAnimated(bytes) {
  const b = bytes;
  switch (detectKind('', b)) {
    case 'gif':
      return gifFrameCount(b, 2) > 1;
    case 'png':
      for (let i = 8; i + 8 <= b.length; ) {
        const type = ascii(b, i + 4, i + 8);
        if (type === 'acTL') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        i += 12 + u32be(b, i);
      }
      return false;
    case 'webp':
      return ascii(b, 12, 16) === 'VP8X' && (b[20] & 0x02) !== 0;
    default:
      return false;
  }
}

/** True when a JPEG carries EXIF (camera, date and often location) details. */
export function hasExif(bytes) {
  if (detectKind('', bytes) !== 'jpeg') return false;
  for (const s of jpegSegments(bytes)) if (s.marker === 0xe1 && ascii(bytes, s.start, s.start + 6) === 'Exif\0\0') return true;
  return false;
}

/** True when a JPEG's EXIF says to turn it a quarter: phones save portrait photos on their side. */
export function isTurned(bytes) {
  if (detectKind('', bytes) !== 'jpeg') return false;
  for (const s of jpegSegments(bytes)) {
    if (s.marker !== 0xe1 || ascii(bytes, s.start, s.start + 6) !== 'Exif\0\0') continue;
    const tiff = bytes.subarray(s.start + 6, s.end);
    if (tiff.length < 14) return false;
    const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
    const little = ascii(tiff, 0, 2) === 'II';
    const at = view.getUint32(4, little);
    if (at + 2 > tiff.length) return false;
    const count = view.getUint16(at, little);
    for (let i = 0; i < count && at + 14 + i * 12 <= tiff.length; i++) {
      const entry = at + 2 + i * 12;
      if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little) >= 5;
    }
    return false;
  }
  return false;
}

/** readImageSize, the way up it's shown. */
export function shownSize(bytes) {
  const size = readImageSize(bytes);
  return size && isTurned(bytes) ? { width: size.height, height: size.width } : size;
}

const SVG_ROOT = /<svg\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;
const svgAttr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? (m[1] ?? m[2]) : null;
};
const UNIT_PX = { '': 1, px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4 };

/** An SVG length in pixels, or null for none, percentages, em and the like. */
function svgLength(v) {
  const m = /^\s*\+?(\d*\.?\d+(?:e[+-]?\d+)?)\s*(px|pt|pc|in|cm|mm)?\s*$/i.exec(v ?? '');
  if (!m) return null;
  const px = Number(m[1]) * UNIT_PX[(m[2] ?? '').toLowerCase()];
  return Number.isFinite(px) && px > 0 ? px : null;
}

function svgViewBox(tag) {
  const parts = (svgAttr(tag, 'viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  return parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0 ? { width: parts[2], height: parts[3] } : null;
}

/**
 * The pixel size of an SVG from its root element: { width, height, sized } where `sized` is false
 * when the file gives no usable size (then it's SVG_DEFAULT_SIZE on its longer side, shaped by its
 * viewBox if it has one). null when there is no <svg> element.
 */
export function svgInfo(text) {
  const tag = SVG_ROOT.exec(String(text ?? ''))?.[0];
  if (!tag) return null;
  const vb = svgViewBox(tag);
  let w = svgLength(svgAttr(tag, 'width'));
  let h = svgLength(svgAttr(tag, 'height'));
  if (w && !h && vb) h = (w * vb.height) / vb.width;
  if (h && !w && vb) w = (h * vb.width) / vb.height;
  if (w && h) return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)), sized: true };
  if (vb) {
    const scale = SVG_DEFAULT_SIZE / Math.max(vb.width, vb.height);
    return { width: Math.max(1, Math.round(vb.width * scale)), height: Math.max(1, Math.round(vb.height * scale)), sized: false };
  }
  return { width: SVG_DEFAULT_SIZE, height: SVG_DEFAULT_SIZE, sized: false };
}

/**
 * The SVG with its root element set to width x height pixels, so every browser draws it at that
 * size. A root with no viewBox gets one of base (its own size) so the drawing scales with it.
 */
export function setSvgSize(text, width, height, base = { width, height }) {
  const s = String(text);
  const m = SVG_ROOT.exec(s);
  if (!m) return s;
  const tag = m[0];
  const end = tag.endsWith('/>') ? tag.length - 2 : tag.length - 1;
  let attrs = tag.slice(4, end).replace(/\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  if (!svgViewBox(tag)) attrs = attrs.replace(/\sviewBox\s*=\s*(?:"[^"]*"|'[^']*')/gi, '') + ` viewBox="0 0 ${base.width} ${base.height}"`;
  const next = `<svg${attrs} width="${width}" height="${height}"${tag.slice(end)}`;
  return s.slice(0, m.index) + next + s.slice(m.index + tag.length);
}

/** True when any pixel of RGBA data isn't fully opaque. */
export function hasTransparency(rgba) {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// Messages

const kindLabel = (kind) => KINDS[kind]?.label ?? 'image';
const megapixels = (w, h) => Math.round((w * h) / 1e5) / 10;

/** What the page says when the browser saved a different format from the one asked for. */
export const cantSaveMessage = (kind) => `This browser can't save ${kindLabel(kind)}s. Try a different format.`;
const NO_PIXELS = "This image has no pixels, so there's nothing to convert.";
const COULD_NOT_SAVE = "This browser couldn't save the image. Try a smaller size.";
const BLOCKED = 'The browser blocked this image from being saved. SVGs with embedded web content often cause this.';
const cantOpen = (kind) => (kind ? `This ${kindLabel(kind)} couldn't be opened. It may be damaged, or this browser can't read this kind of image.` : "This file couldn't be opened as an image.");

function guardSource(width, height) {
  if (!(width >= 1 && height >= 1)) throw new ConvertError(NO_PIXELS);
  if (width * height > MAX_PIXELS) throw new ConvertError(`This image is ${width}x${height} (${megapixels(width, height)} megapixels), which is too big to convert here. The most is 100 megapixels.`);
}

function guardOutput(width, height) {
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    throw new ConvertError(`The result would be ${width}x${height}, which is too big for a browser to draw. Set a smaller maximum width or height.`);
  }
}

// ---------------------------------------------------------------------------------------------
// Drawing through env

/** The kind of image an input is, or null. Follows the bytes, then the browser's file type. */
export function imageKindOf(input) {
  const k = detectKind(input.name, input.bytes);
  if (IMAGE_INPUTS.includes(k)) return k;
  const head = input.bytes.subarray(0, 4096);
  if (looksLikeText(head) && /<svg[\s>]/i.test(decodeText(head))) return 'svg';
  return IMAGE_INPUTS.find((id) => KINDS[id].mime === input.type) ?? null;
}

function context(canvas) {
  const ctx = canvas?.getContext?.('2d');
  if (!ctx) throw new ConvertError("This browser couldn't draw the image.");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

function freeCanvas(canvas) {
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    /* some canvases can't be resized; the browser frees them later */
  }
}

async function load(env, bytes, mime, kind) {
  try {
    return await env.loadImage(bytes, mime);
  } catch (err) {
    if (err instanceof ConvertError) throw err;
    throw new ConvertError(cantOpen(kind));
  }
}

/**
 * Opens the input and works out its drawn size. `targetOf(width, height)` gives the size wanted.
 * -> { img, width, height, target, vector }
 */
async function openSource(input, env, kind, notes, targetOf) {
  if (kind === 'svg') {
    const text = typeof input.text === 'function' ? input.text() : decodeText(input.bytes);
    const info = svgInfo(text);
    if (!info) throw new ConvertError("This doesn't look like an SVG image.");
    if (!info.sized) notes.push(`This SVG has no set size, so it was drawn at ${SVG_DEFAULT_SIZE} pixels on its longer side.`);
    const target = targetOf(info.width, info.height);
    guardOutput(target.width, target.height);
    const img = await load(env, encodeText(setSvgSize(text, target.width, target.height, info)), KINDS.svg.mime, 'svg');
    return { img, width: info.width, height: info.height, target, vector: true };
  }

  const known = readImageSize(input.bytes);
  if (known) guardSource(known.width, known.height);
  const img = await load(env, input.bytes, kind ? KINDS[kind].mime : input.type, kind);
  let target;
  try {
    guardSource(img?.width, img?.height);
    target = targetOf(img.width, img.height);
    guardOutput(target.width, target.height);
  } catch (err) {
    img?.release?.();
    throw err;
  }
  if (isAnimated(input.bytes)) notes.push(`${kind === 'gif' ? 'GIF' : `Animated ${kind === 'png' ? 'PNG' : 'WebP'}`}: only the first frame was kept.`);
  if (kind === 'ico' && known?.count > 1) notes.push(`This icon holds ${known.count} sizes; only one of them was used.`);
  if (hasExif(input.bytes)) notes.push('Camera and location details were not copied.');
  return { img, width: img.width, height: img.height, target, vector: false };
}

/** Draws the source at (x, y) as dw x dh, shrinking big rasters by halves first. */
function drawScaled(env, ctx, src, x, y, dw, dh) {
  let from = src.img.source;
  let temp = null;
  if (!src.vector) {
    for (const [w, h] of halvingSteps(src.width, src.height, dw, dh)) {
      const next = env.newCanvas(w, h);
      context(next).drawImage(from, 0, 0, w, h);
      if (temp) freeCanvas(temp);
      temp = next;
      from = next;
    }
  }
  ctx.drawImage(from, x, y, dw, dh);
  if (temp) freeCanvas(temp);
}

function isSecurityError(err) {
  return err?.name === 'SecurityError';
}

async function encodeAs(env, canvas, kind, quality) {
  let bytes;
  try {
    bytes = await env.encode(canvas, KINDS[kind].mime, quality);
  } catch (err) {
    if (err instanceof ConvertError) throw err;
    throw new ConvertError(isSecurityError(err) ? BLOCKED : COULD_NOT_SAVE);
  }
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new ConvertError(COULD_NOT_SAVE);
  if (detectKind('', bytes) !== kind) throw new ConvertError(cantSaveMessage(kind));
  return bytes;
}

function sizeNotes(src, opts, notes) {
  const { width, height } = src;
  const { width: tw, height: th } = src.target;
  if (tw !== width || th !== height) notes.push(`Resized from ${width}x${height} to ${tw}x${th}.`);
  else if ((opts.maxWidth > 0 || opts.maxHeight > 0) && !opts.enlarge && fitWithin(width, height, opts.maxWidth, opts.maxHeight, true).scale > 1) {
    notes.push(`The image is already smaller than the maximum size, so it was kept at ${width}x${height}. Tick "Allow enlarging" to make it bigger.`);
  }
}

// ---------------------------------------------------------------------------------------------
// Options and converters

const KB = 1000;
const MB = 1000 * KB;
const sizeChoice = (n) => ({ value: n, label: `Under ${n >= MB ? `${n / MB} MB` : `${n / KB} KB`}` });

const OPT = {
  longSide: {
    id: 'longSide',
    label: 'Resolution (longest side)',
    type: 'select',
    choices: [
      { value: 0, label: 'As it is' },
      { value: 3840, label: '4K (3840)' },
      { value: 2560, label: '1440p (2560)' },
      { value: 1920, label: '1080p (1920)' },
      { value: 1280, label: '720p (1280)' },
      { value: 800, label: 'Small (800)' },
      { value: 400, label: 'Thumbnail (400)' },
    ],
    default: 0,
  },
  maxBytes: {
    id: 'maxBytes',
    label: 'File size',
    type: 'select',
    choices: [{ value: 0, label: 'Any size' }, ...[100 * KB, 250 * KB, 500 * KB, MB, 2 * MB, 5 * MB, 10 * MB].map(sizeChoice)],
    default: 0,
  },
  maxWidth: { id: 'maxWidth', label: 'Max width (pixels, 0 keeps it)', type: 'number', min: 0, max: MAX_SIDE, step: 1, default: 0 },
  maxHeight: { id: 'maxHeight', label: 'Max height (pixels, 0 keeps it)', type: 'number', min: 0, max: MAX_SIDE, step: 1, default: 0 },
  enlarge: { id: 'enlarge', label: 'Allow enlarging', type: 'checkbox', default: false },
  quality: { id: 'quality', label: 'Quality (1 to 100)', type: 'number', min: 1, max: 100, step: 1, default: 85 },
  background: { id: 'background', label: 'Background for transparent areas', type: 'color', default: '#ffffff' },
  icoSizes: {
    id: 'icoSizes',
    label: 'Icon sizes',
    type: 'select',
    choices: [
      { value: 'favicon', label: '16, 32, 48 (favicon)' },
      { value: 'all', label: '16 to 256 (every size)' },
    ],
    default: 'favicon',
  },
};
const SIZE_OPTIONS = [OPT.longSide, OPT.maxWidth, OPT.maxHeight, OPT.enlarge];

/** The limits an image converter's options set: the preset and the two maximums, whichever is smaller. */
function limitsOf(opts) {
  const tighter = (a, b) => (a && b ? Math.min(a, b) : a || b);
  const side = opts.longSide ?? 0;
  return {
    maxWidth: tighter(side, Math.round(opts.maxWidth ?? 0)),
    maxHeight: tighter(side, Math.round(opts.maxHeight ?? 0)),
    enlarge: opts.enlarge === true,
  };
}

/** The size a width x height picture comes out at with these options, before any file size limit. */
export function outputSize(width, height, opts) {
  const { maxWidth, maxHeight, enlarge } = limitsOf(opts);
  const size = fitWithin(width, height, maxWidth, maxHeight, enlarge);
  return { width: size.width, height: size.height };
}

/** The lowest quality a file size limit may use before it shrinks the picture instead. */
const LOWEST_QUALITY = 50;

/**
 * Encodes under `limit` bytes. It lowers the quality first (when the format has one), then the
 * resolution. `encode(width, height, quality)` -> bytes. -> { bytes, width, height, quality }
 */
export async function encodeUnder(limit, { width, height, quality }, encode) {
  const first = await encode(width, height, quality);
  if (first.length <= limit) return { bytes: first, width, height, quality };
  const floor = quality === undefined ? undefined : Math.min(quality, LOWEST_QUALITY);
  let smallest = floor === quality ? first : await encode(width, height, floor);
  for (let tries = 0; smallest.length > limit; tries++) {
    if (tries === 10 || (width === 1 && height === 1)) throw new ConvertError("This picture couldn't be made that small. Pick a bigger file size.");
    const scale = Math.min(0.9, Math.sqrt(limit / smallest.length) * 0.97);
    width = Math.max(1, Math.floor(width * scale));
    height = Math.max(1, Math.floor(height * scale));
    smallest = await encode(width, height, floor);
  }
  let best = { bytes: smallest, width, height, quality: floor };
  // The best quality that still fits.
  for (let low = floor, high = quality; high - low > 1; ) {
    const middle = Math.floor((low + high) / 2);
    const bytes = await encode(width, height, middle);
    if (bytes.length <= limit) {
      best = { bytes, width, height, quality: middle };
      low = middle;
    } else high = middle;
  }
  return best;
}

/** One output format: PNG, JPEG, WebP or BMP. */
function rasterConverter({ id, to, label, hint, options, quality = false, flatten = false, bmp = false }) {
  return Object.freeze({
    id,
    group: 'image',
    from: IMAGE_INPUTS,
    to,
    label,
    hint,
    options: Object.freeze(options),
    async run(input, opts, env) {
      const notes = [];
      const kind = imageKindOf(input);
      const src = await openSource(input, env, kind, notes, (w, h) => outputSize(w, h, opts));
      let canvas = null;
      let ctx = null;
      function draw(width, height) {
        if (canvas) freeCanvas(canvas);
        canvas = env.newCanvas(width, height);
        ctx = context(canvas);
        if (flatten) {
          ctx.fillStyle = opts.background;
          ctx.fillRect(0, 0, width, height);
        }
        drawScaled(env, ctx, src, 0, 0, width, height);
      }
      try {
        sizeNotes(src, limitsOf(opts), notes);
        const { width, height } = src.target;
        if (flatten && CAN_BE_TRANSPARENT.has(kind)) notes.push(`Any transparent areas were filled with ${opts.background}.`);
        draw(width, height);

        if (bmp) {
          let data;
          try {
            data = ctx.getImageData(0, 0, width, height).data;
          } catch (err) {
            throw new ConvertError(isSecurityError(err) ? BLOCKED : COULD_NOT_SAVE);
          }
          if (hasTransparency(data)) notes.push(`Transparency was filled with ${opts.background}.`);
          return { bytes: encodeBmp(width, height, data, opts.background), notes };
        }
        const q = quality ? Math.round(opts.quality) : undefined;
        const save = (value) => encodeAs(env, canvas, to, value === undefined ? undefined : value / 100);
        if (!opts.maxBytes) return { bytes: await save(q), notes };
        const fit = await encodeUnder(opts.maxBytes, { width, height, quality: q }, (w, h, value) => {
          if (canvas.width !== w || canvas.height !== h) draw(w, h);
          return save(value);
        });
        const changes = [];
        if (fit.quality !== q) changes.push(`lowered the quality from ${q} to ${fit.quality}`);
        if (fit.width !== width || fit.height !== height) changes.push(`shrank it to ${fit.width}x${fit.height}`);
        if (changes.length) notes.push(`To fit the file size, this ${changes.join(' and ')}.`);
        return { bytes: fit.bytes, notes };
      } finally {
        if (canvas) freeCanvas(canvas);
        src.img.release?.();
      }
    },
  });
}

const icoConverter = Object.freeze({
  id: 'img-to-ico',
  group: 'image',
  from: IMAGE_INPUTS,
  to: 'ico',
  label: 'Icon (ICO)',
  hint: 'A favicon with several sizes in one file.',
  options: Object.freeze([OPT.icoSizes]),
  async run(input, opts, env) {
    const notes = [];
    const kind = imageKindOf(input);
    const sizes = ICO_SIZES[opts.icoSizes] ?? ICO_SIZES.favicon;
    const largest = Math.max(...sizes);
    // An SVG is drawn once at the biggest icon size (it may grow); a raster never needs more.
    const src = await openSource(input, env, kind, notes, (w, h) => fitWithin(w, h, largest, largest, kind === 'svg'));
    try {
      let use = sizes;
      if (!src.vector) {
        use = sizes.filter((s) => s <= Math.max(src.width, src.height));
        if (!use.length) use = [sizes[0]];
        const left = sizes.filter((s) => !use.includes(s));
        if (left.length) notes.push(`Sizes bigger than the picture (${src.width}x${src.height}) were left out: ${left.join(', ')}.`);
      }
      if (src.width !== src.height) notes.push("The picture isn't square, so it was centred on a clear background.");

      const images = [];
      for (const s of use) {
        const fit = fitWithin(src.width, src.height, s, s, true);
        const canvas = env.newCanvas(s, s);
        try {
          drawScaled(env, context(canvas), src, Math.floor((s - fit.width) / 2), Math.floor((s - fit.height) / 2), fit.width, fit.height);
          images.push({ width: s, height: s, png: await encodeAs(env, canvas, 'png') });
        } finally {
          freeCanvas(canvas);
        }
      }
      notes.push(`Icon sizes: ${use.join(', ')}.`);
      return { bytes: makeIco(images), notes };
    } finally {
      src.img.release?.();
    }
  },
});

export const converters = Object.freeze([
  rasterConverter({
    id: 'img-to-png',
    to: 'png',
    label: 'PNG',
    hint: 'Sharp and lossless, and keeps transparency.',
    options: [OPT.maxBytes, ...SIZE_OPTIONS],
  }),
  rasterConverter({
    id: 'img-to-jpeg',
    to: 'jpeg',
    label: 'JPEG',
    hint: 'Small files for photos, with no transparency.',
    options: [OPT.maxBytes, OPT.quality, OPT.background, ...SIZE_OPTIONS],
    quality: true,
    flatten: true,
  }),
  rasterConverter({
    id: 'img-to-webp',
    to: 'webp',
    label: 'WebP',
    hint: 'Smaller than JPEG, and keeps transparency.',
    options: [OPT.maxBytes, OPT.quality, ...SIZE_OPTIONS],
    quality: true,
  }),
  rasterConverter({
    id: 'img-to-bmp',
    to: 'bmp',
    label: 'BMP',
    hint: 'Uncompressed, for older programs.',
    options: [OPT.background, ...SIZE_OPTIONS],
    bmp: true,
  }),
  icoConverter,
]);
