// Image converters, the BMP and ICO encoders, and the browser env, all with fakes (no DOM).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ConvertError, checkConverter, convert, makeInput, readOptions, encodeText } from '../public/convert/core.js';
import {
  converters, fitWithin, halvingSteps, readImageSize, isAnimated, gifFrameCount, hasExif, svgInfo, setSvgSize,
  hasTransparency, imageKindOf, encodeUnder, outputSize, isTurned, shownSize, IMAGE_INPUTS, MAX_PIXELS, ICO_SIZES,
} from '../public/convert/image.js';
import { encodeBmp, bmpRowSize, parseHexColour } from '../public/convert/bmp.js';
import { makeIco } from '../public/convert/ico.js';
import { createImageEnv } from '../public/convert/image-env.js';

const byId = Object.fromEntries(converters.map((c) => [c.id, c]));
const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const ascii = (b, from, to) => String.fromCharCode(...b.subarray(from, to));
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const u32be = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n) => [n & 255, (n >> 8) & 255];
const str = (s) => [...s].map((c) => c.charCodeAt(0));

// ----- Sample files (headers only: the fake env never really decodes) -----

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const chunk = (type, data = []) => [...u32be(data.length), ...str(type), ...data, 0, 0, 0, 0];
function png(w, h, { animated = false } = {}) {
  return Uint8Array.from([
    ...PNG_SIG,
    ...chunk('IHDR', [...u32be(w), ...u32be(h), 8, 6, 0, 0, 0]),
    ...(animated ? chunk('acTL', [...u32be(2), ...u32be(0)]) : []),
    ...chunk('IDAT', [1, 2, 3]),
    ...chunk('IEND'),
  ]);
}
function gif(w, h, frames = 1) {
  const frame = [0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, ...le16(w), ...le16(h), 0, 2, 2, 0x4c, 0x01, 0];
  return Uint8Array.from([...str('GIF89a'), ...le16(w), ...le16(h), 0, 0, 0, ...Array(frames).fill(frame).flat(), 0x3b]);
}
function jpeg(w, h, { exif = false } = {}) {
  const app1 = exif ? [0xff, 0xe1, 0, 16, ...str('Exif'), 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8] : [];
  const sof = [0xff, 0xc0, 0, 17, 8, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, ...str('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, ...app1, ...sof, 0xff, 0xd9]);
}
function webpX(w, h, { animated = false } = {}) {
  const data = [animated ? 0x02 : 0, 0, 0, 0, (w - 1) & 255, ((w - 1) >> 8) & 255, ((w - 1) >> 16) & 255, (h - 1) & 255, ((h - 1) >> 8) & 255, ((h - 1) >> 16) & 255];
  return Uint8Array.from([...str('RIFF'), 22, 0, 0, 0, ...str('WEBPVP8X'), 10, 0, 0, 0, ...data]);
}
function webpLossy(w, h) {
  return Uint8Array.from([...str('RIFF'), 30, 0, 0, 0, ...str('WEBPVP8 '), 10, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h), 0, 0]);
}
function webpLossless(w, h) {
  const a = w - 1;
  const b = h - 1;
  const bits = [a & 0xff, ((a >> 8) & 0x3f) | ((b & 0x03) << 6), (b >> 2) & 0xff, (b >> 10) & 0x0f];
  return Uint8Array.from([...str('RIFF'), 20, 0, 0, 0, ...str('WEBPVP8L'), 5, 0, 0, 0, 0x2f, ...bits, 0]);
}
const bmp = (w, h) => encodeBmp(w, h, new Uint8ClampedArray(w * h * 4).fill(255));

// ----- A fake env that records every call -----

const MAGIC = {
  'image/png': (c) => png(c.width, c.height),
  'image/jpeg': () => Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0, 0]),
  'image/webp': (c) => webpLossy(c.width, c.height),
};

function fakeEnv({ width = 100, height = 50, loadError = null, savesAs = null, encodeError = null, noContext = false, pixels = null } = {}) {
  const log = { loads: [], canvases: [], encodes: [], released: 0 };
  return {
    log,
    async loadImage(bytes, mime) {
      log.loads.push({ bytes, mime });
      if (loadError) throw loadError;
      return { width, height, source: { fake: 'image' }, release: () => { log.released++; } };
    },
    newCanvas(w, h) {
      const calls = [];
      const ctx = {
        fillStyle: '#000000',
        drawImage: (...a) => calls.push(['drawImage', ...a]),
        fillRect: (...a) => calls.push(['fillRect', ctx.fillStyle, ...a]),
        getImageData: (x, y, gw, gh) => {
          calls.push(['getImageData', x, y, gw, gh]);
          return { data: pixels ? pixels(gw, gh) : new Uint8ClampedArray(gw * gh * 4).fill(255) };
        },
      };
      const canvas = { width: w, height: h, size: [w, h], calls, getContext: (t) => (noContext || t !== '2d' ? null : ctx) };
      log.canvases.push(canvas);
      return canvas;
    },
    async encode(canvas, mime, quality) {
      log.encodes.push({ size: [canvas.width, canvas.height], mime, quality });
      if (encodeError) throw encodeError;
      return MAGIC[savesAs ?? mime](canvas);
    },
  };
}

const run = (id, name, bytes, options = {}, env = fakeEnv(), type = '') => convert(byId[id], makeInput(name, type, bytes), options, env);
const refuses = (promise, pattern) => assert.rejects(promise, (err) => err instanceof ConvertError && pattern.test(err.message));

/** Parses an ICO back: { type, count, entries: [{ width, height, planes, bpp, size, offset, png }] } */
function parseIco(b) {
  const v = dv(b);
  const count = v.getUint16(4, true);
  const entries = [];
  for (let i = 0; i < count; i++) {
    const e = 6 + 16 * i;
    const size = v.getUint32(e + 8, true);
    const offset = v.getUint32(e + 12, true);
    entries.push({ width: b[e], height: b[e + 1], colours: b[e + 2], planes: v.getUint16(e + 4, true), bpp: v.getUint16(e + 6, true), size, offset, png: b.subarray(offset, offset + size) });
  }
  return { reserved: v.getUint16(0, true), type: v.getUint16(2, true), count, entries };
}

// ----- The converters list -----

test('every image converter passes checkConverter, with unique img- ids', () => {
  const ids = new Set();
  for (const c of converters) {
    assert.deepEqual(checkConverter(c), [], c.id);
    assert.match(c.id, /^img-/);
    assert.equal(c.group, 'image');
    assert.deepEqual([...c.from].sort(), [...IMAGE_INPUTS].sort());
    assert.ok(!ids.has(c.id), `duplicate ${c.id}`);
    ids.add(c.id);
  }
  assert.deepEqual([...ids], ['img-to-png', 'img-to-jpeg', 'img-to-webp', 'img-to-bmp', 'img-to-ico']);
  assert.deepEqual(IMAGE_INPUTS, ['png', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'svg', 'avif']);
});

test('options: defaults, and form strings are read and clamped', () => {
  assert.deepEqual(readOptions(byId['img-to-jpeg'], {}), { maxBytes: 0, quality: 85, background: '#ffffff', longSide: 0, maxWidth: 0, maxHeight: 0, enlarge: false });
  assert.deepEqual(readOptions(byId['img-to-jpeg'], { quality: '500', background: '#FF0000', maxWidth: '-4', maxHeight: '99999', enlarge: 'on' }), { maxBytes: 0, quality: 100, background: '#ff0000', longSide: 0, maxWidth: 0, maxHeight: 16384, enlarge: true });
  assert.deepEqual(readOptions(byId['img-to-ico'], { icoSizes: 'nonsense' }), { icoSizes: 'favicon' });
  assert.deepEqual(readOptions(byId['img-to-ico'], { icoSizes: 'all' }), { icoSizes: 'all' });
  assert.deepEqual(Object.keys(readOptions(byId['img-to-png'])), ['maxBytes', 'longSide', 'maxWidth', 'maxHeight', 'enlarge']);
  assert.deepEqual(Object.keys(readOptions(byId['img-to-webp'])), ['maxBytes', 'quality', 'longSide', 'maxWidth', 'maxHeight', 'enlarge']);
  assert.deepEqual(Object.keys(readOptions(byId['img-to-bmp'])), ['background', 'longSide', 'maxWidth', 'maxHeight', 'enlarge']);
});

// ----- Pure helpers -----

test('fitWithin keeps the shape, ignores 0 limits and never enlarges unless asked', () => {
  assert.deepEqual(fitWithin(4032, 3024, 0, 0), { width: 4032, height: 3024, scale: 1 });
  assert.deepEqual(fitWithin(4032, 3024, 1600, 0), { width: 1600, height: 1200, scale: 1600 / 4032 });
  assert.deepEqual(fitWithin(4032, 3024, 0, 600), { width: 800, height: 600, scale: 600 / 3024 });
  assert.equal(fitWithin(4032, 3024, 1600, 600).width, 800); // the tighter limit wins
  assert.deepEqual(fitWithin(300, 200, 1000, 1000), { width: 300, height: 200, scale: 1 });
  assert.deepEqual(fitWithin(300, 200, 1000, 1000, true), { width: 1000, height: 667, scale: 1000 / 300 });
  assert.deepEqual(fitWithin(300, 200, 0, 0, true), { width: 300, height: 200, scale: 1 });
  assert.deepEqual(fitWithin(10000, 1, 100, 0), { width: 100, height: 1, scale: 0.01 }); // never below 1
  const odd = fitWithin(999, 333, 100, 33);
  assert.ok(odd.width <= 100 && odd.height <= 33);
});

test('halvingSteps shrinks by halves until one step is enough', () => {
  assert.deepEqual(halvingSteps(1000, 1000, 100, 100), [[500, 500], [250, 250], [125, 125]]);
  assert.deepEqual(halvingSteps(4032, 3024, 1600, 1200), [[2016, 1512]]);
  assert.deepEqual(halvingSteps(200, 200, 100, 100), []);
  assert.deepEqual(halvingSteps(100, 100, 400, 400), []);
  assert.deepEqual(halvingSteps(1001, 999, 16, 16), [[501, 500], [251, 250], [126, 125], [63, 63], [32, 32]]);
});

test('readImageSize reads headers without decoding', () => {
  assert.deepEqual(readImageSize(png(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(readImageSize(gif(33, 44)), { width: 33, height: 44 });
  assert.equal(readImageSize(gif(0, 0)), null);
  assert.deepEqual(readImageSize(bmp(7, 3)), { width: 7, height: 3 });
  assert.deepEqual(readImageSize(jpeg(4032, 3024, { exif: true })), { width: 4032, height: 3024 });
  assert.deepEqual(readImageSize(webpX(5000, 3000)), { width: 5000, height: 3000 });
  assert.deepEqual(readImageSize(webpLossy(320, 240)), { width: 320, height: 240 });
  assert.deepEqual(readImageSize(webpLossless(1234, 567)), { width: 1234, height: 567 });
  const ico = makeIco([{ width: 16, height: 16, png: png(16, 16) }, { width: 256, height: 256, png: png(256, 256) }]);
  assert.deepEqual(readImageSize(ico), { width: 256, height: 256, count: 2 });
  assert.equal(readImageSize(encodeText('<svg/>')), null);
  // A top-down BMP has a negative height.
  const top = bmp(4, 2);
  dv(top).setInt32(22, -2, true);
  assert.deepEqual(readImageSize(top), { width: 4, height: 2 });
});

test('animation and EXIF detection', () => {
  assert.equal(gifFrameCount(gif(2, 2, 1)), 1);
  assert.equal(gifFrameCount(gif(2, 2, 3)), 3);
  assert.equal(isAnimated(gif(2, 2, 1)), false);
  assert.equal(isAnimated(gif(2, 2, 2)), true);
  assert.equal(isAnimated(png(2, 2)), false);
  assert.equal(isAnimated(png(2, 2, { animated: true })), true);
  assert.equal(isAnimated(webpX(2, 2)), false);
  assert.equal(isAnimated(webpX(2, 2, { animated: true })), true);
  assert.equal(hasExif(jpeg(2, 2)), false);
  assert.equal(hasExif(jpeg(2, 2, { exif: true })), true);
  assert.equal(hasExif(png(2, 2)), false);
});

test('svgInfo reads sizes, units and viewBox; setSvgSize rewrites the root only', () => {
  assert.deepEqual(svgInfo('<svg width="100" height="50"/>'), { width: 100, height: 50, sized: true });
  assert.deepEqual(svgInfo('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="1in" height="72pt">'), { width: 96, height: 96, sized: true });
  assert.deepEqual(svgInfo('<svg width="200" viewBox="0 0 40 10">'), { width: 200, height: 50, sized: true });
  assert.deepEqual(svgInfo('<svg viewBox="0 0 400 300">'), { width: 512, height: 384, sized: false });
  assert.deepEqual(svgInfo('<svg width="100%" height="100%" viewBox="0,0,10,20">'), { width: 256, height: 512, sized: false });
  assert.deepEqual(svgInfo('<svg stroke-width="3">'), { width: 512, height: 512, sized: false });
  assert.equal(svgInfo('<html>no svg here</html>'), null);

  const out = setSvgSize('<!-- x --><svg stroke-width="2" width="10" height="20" viewBox="0 0 10 20"><rect width="5" height="5"/></svg>', 30, 60);
  assert.equal(out, '<!-- x --><svg stroke-width="2" viewBox="0 0 10 20" width="30" height="60"><rect width="5" height="5"/></svg>');
  // No viewBox: one is added from its own size, so the drawing scales.
  assert.equal(setSvgSize('<svg>', 256, 256, { width: 512, height: 512 }), '<svg viewBox="0 0 512 512" width="256" height="256">');
  assert.equal(setSvgSize('<svg/>', 8, 8), '<svg viewBox="0 0 8 8" width="8" height="8"/>');
});

test('imageKindOf follows the bytes, then SVG markup, then the browser type', () => {
  assert.equal(imageKindOf(makeInput('a.txt', '', png(1, 1))), 'png');
  assert.equal(imageKindOf(makeInput('a.xml', '', encodeText('<?xml version="1.0"?>\n<svg width="1" height="1"/>'))), 'svg');
  assert.equal(imageKindOf(makeInput('a.bin', 'image/avif', Uint8Array.of(1, 2, 3))), 'avif');
  assert.equal(imageKindOf(makeInput('a.bin', '', Uint8Array.of(1, 2, 3))), null);
});

// ----- BMP -----

/** Reads a 24-bit BMP back: header fields and pixels as [r, g, b] rows from the top. */
function parseBmp(b) {
  const v = dv(b);
  const h = {
    magic: ascii(b, 0, 2), fileSize: v.getUint32(2, true), reserved: v.getUint32(6, true), offset: v.getUint32(10, true),
    dib: v.getUint32(14, true), width: v.getInt32(18, true), height: v.getInt32(22, true), planes: v.getUint16(26, true),
    bpp: v.getUint16(28, true), compression: v.getUint32(30, true), imageSize: v.getUint32(34, true),
  };
  const row = Math.ceil((h.width * 3) / 4) * 4;
  const rows = [];
  for (let y = 0; y < h.height; y++) {
    const start = h.offset + (h.height - 1 - y) * row; // stored bottom-up
    const px = [];
    for (let x = 0; x < h.width; x++) px.push([b[start + x * 3 + 2], b[start + x * 3 + 1], b[start + x * 3]]);
    rows.push(px);
  }
  return { ...h, row, rows };
}

test('encodeBmp writes a valid 24-bit header', () => {
  const b = encodeBmp(3, 2, new Uint8ClampedArray(3 * 2 * 4).fill(255));
  const p = parseBmp(b);
  assert.equal(p.magic, 'BM');
  assert.equal(p.fileSize, b.length);
  assert.equal(p.reserved, 0);
  assert.equal(p.offset, 54);
  assert.equal(p.dib, 40);
  assert.equal(p.width, 3);
  assert.equal(p.height, 2); // positive = bottom-up
  assert.equal(p.planes, 1);
  assert.equal(p.bpp, 24);
  assert.equal(p.compression, 0);
  assert.equal(p.imageSize, 12 * 2);
  assert.equal(b.length, 54 + 24);
});

test('encodeBmp pads rows to 4 bytes, stores them bottom-up, as BGR', () => {
  assert.equal(bmpRowSize(1), 4);
  assert.equal(bmpRowSize(3), 12);
  assert.equal(bmpRowSize(4), 12);
  assert.equal(bmpRowSize(5), 16);
  // 3x2: top row red, green, blue; bottom row white, black, grey.
  const rgba = Uint8ClampedArray.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 128, 128, 128, 255]);
  const b = encodeBmp(3, 2, rgba);
  // The first stored row is the bottom one, in BGR order, then 3 zero bytes of padding.
  assert.deepEqual([...b.subarray(54, 66)], [255, 255, 255, 0, 0, 0, 128, 128, 128, 0, 0, 0]);
  assert.deepEqual([...b.subarray(66, 78)], [0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 0, 0]);
  assert.deepEqual(parseBmp(b).rows, [[[255, 0, 0], [0, 255, 0], [0, 0, 255]], [[255, 255, 255], [0, 0, 0], [128, 128, 128]]]);
});

test('encodeBmp blends transparency over the background', () => {
  const rgba = Uint8ClampedArray.from([0, 0, 0, 0, 0, 0, 0, 128, 10, 20, 30, 255]);
  assert.deepEqual(parseBmp(encodeBmp(3, 1, rgba, '#ff8000')).rows[0], [[255, 128, 0], [127, 64, 0], [10, 20, 30]]);
  assert.deepEqual(parseBmp(encodeBmp(3, 1, rgba)).rows[0][0], [255, 255, 255]);
  assert.deepEqual(parseHexColour('#0A0b0C'), [10, 11, 12]);
  assert.deepEqual(parseHexColour('nope'), [255, 255, 255]);
  assert.deepEqual(parseHexColour([1, 2, 300]), [1, 2, 255]);
});

test('encodeBmp refuses bad sizes and data', () => {
  assert.throws(() => encodeBmp(0, 1, new Uint8ClampedArray(0)), RangeError);
  assert.throws(() => encodeBmp(2, 2, new Uint8ClampedArray(15)), RangeError);
  assert.throws(() => encodeBmp(1.5, 2, new Uint8ClampedArray(12)), RangeError);
});

// ----- ICO -----

test('makeIco writes the directory, offsets and 256 as 0', () => {
  const pngs = [png(16, 16), png(48, 48), png(256, 256)];
  const ico = makeIco([{ width: 16, height: 16, png: pngs[0] }, { width: 48, height: 48, png: pngs[1] }, { width: 256, height: 256, png: pngs[2] }]);
  const p = parseIco(ico);
  assert.equal(p.reserved, 0);
  assert.equal(p.type, 1);
  assert.equal(p.count, 3);
  assert.deepEqual(p.entries.map((e) => [e.width, e.height]), [[16, 16], [48, 48], [0, 0]]);
  assert.ok(p.entries.every((e) => e.planes === 1 && e.bpp === 32 && e.colours === 0));
  assert.equal(p.entries[0].offset, 6 + 16 * 3);
  assert.equal(p.entries[1].offset, p.entries[0].offset + pngs[0].length);
  assert.equal(p.entries[2].offset, p.entries[1].offset + pngs[1].length);
  p.entries.forEach((e, i) => assert.deepEqual(e.png, pngs[i]));
  assert.equal(ico.length, 6 + 48 + pngs.reduce((n, x) => n + x.length, 0));
});

test('makeIco refuses what an icon cannot hold', () => {
  assert.throws(() => makeIco([]), RangeError);
  assert.throws(() => makeIco([{ width: 257, height: 257, png: png(1, 1) }]), RangeError);
  assert.throws(() => makeIco([{ width: 0, height: 16, png: png(1, 1) }]), RangeError);
  assert.throws(() => makeIco([{ width: 16, height: 16, png: Uint8Array.of(1, 2, 3) }]), TypeError);
});

// ----- Running the converters -----

test('PNG to PNG keeps the size, with no notes', async () => {
  const env = fakeEnv({ width: 100, height: 50 });
  const out = await run('img-to-png', 'pic.png', png(100, 50), {}, env);
  assert.equal(out.name, 'pic.png');
  assert.equal(out.mime, 'image/png');
  assert.deepEqual(out.notes, []);
  assert.deepEqual(env.log.loads.map((l) => l.mime), ['image/png']);
  assert.deepEqual(env.log.canvases.map((c) => c.size), [[100, 50]]);
  assert.deepEqual(env.log.canvases[0].calls, [['drawImage', { fake: 'image' }, 0, 0, 100, 50]]);
  assert.deepEqual(env.log.encodes, [{ size: [100, 50], mime: 'image/png', quality: undefined }]);
  assert.equal(env.log.released, 1);
  assert.equal(env.log.canvases[0].width, 0); // freed after use
});

test('JPEG: resized, quality passed, background filled first', async () => {
  const env = fakeEnv({ width: 4032, height: 3024 });
  const out = await run('img-to-jpeg', 'photo.png', png(4032, 3024), { maxWidth: '1600', quality: '50', background: '#123456' }, env);
  assert.equal(out.name, 'photo.jpg');
  assert.equal(out.mime, 'image/jpeg');
  assert.deepEqual(out.notes, ['Resized from 4032x3024 to 1600x1200.', 'Any transparent areas were filled with #123456.']);
  // One halving step (4032 -> 2016), then the final canvas.
  assert.deepEqual(env.log.canvases.map((c) => c.size), [[1600, 1200], [2016, 1512]]);
  const [main, half] = env.log.canvases;
  assert.deepEqual(half.calls, [['drawImage', { fake: 'image' }, 0, 0, 2016, 1512]]);
  assert.deepEqual(main.calls, [['fillRect', '#123456', 0, 0, 1600, 1200], ['drawImage', half, 0, 0, 1600, 1200]]);
  assert.equal(env.log.encodes[0].quality, 0.5);
  assert.equal(env.log.encodes[0].mime, 'image/jpeg');
});

test('JPEG from a JPEG: no transparency note, default quality, EXIF note', async () => {
  const env = fakeEnv({ width: 10, height: 10 });
  const out = await run('img-to-jpeg', 'cam.jpg', jpeg(10, 10, { exif: true }), {}, env);
  assert.deepEqual(out.notes, ['Camera and location details were not copied.']);
  assert.equal(env.log.encodes[0].quality, 0.85);
});

test('never enlarges unless asked', async () => {
  let env = fakeEnv({ width: 300, height: 200 });
  let out = await run('img-to-png', 'small.png', png(300, 200), { maxWidth: 1000 }, env);
  assert.deepEqual(env.log.canvases.map((c) => c.size), [[300, 200]]);
  assert.match(out.notes[0], /already smaller than the maximum size, so it was kept at 300x200/);

  env = fakeEnv({ width: 300, height: 200 });
  out = await run('img-to-png', 'small.png', png(300, 200), { maxWidth: 1000, enlarge: 'on' }, env);
  assert.deepEqual(env.log.canvases.map((c) => c.size), [[1000, 667]]);
  assert.deepEqual(out.notes, ['Resized from 300x200 to 1000x667.']);
});

test('WebP: a browser that saves PNG instead is refused, not mislabelled', async () => {
  const env = fakeEnv({ savesAs: 'image/png' });
  await refuses(run('img-to-webp', 'a.png', png(100, 50), {}, env), /^This browser can't save WebP images\. Try a different format\.$/);
  assert.equal(env.log.released, 1);
  const ok = await run('img-to-webp', 'a.png', png(100, 50), { quality: 70 }, fakeEnv());
  assert.equal(ok.name, 'a.webp');
});

test('BMP: pixels read back, transparency noted and filled', async () => {
  const env = fakeEnv({ width: 3, height: 2, pixels: (w, h) => { const d = new Uint8ClampedArray(w * h * 4).map((_, i) => (i % 4 === 3 ? 255 : 200)); d[3] = 0; return d; } });
  const out = await run('img-to-bmp', 'logo.png', png(3, 2), { background: '#00ff00' }, env);
  assert.equal(out.name, 'logo.bmp');
  assert.deepEqual(out.notes, ['Transparency was filled with #00ff00.']);
  assert.deepEqual(env.log.encodes, []); // BMP is encoded here, not by the browser
  const p = parseBmp(out.bytes);
  assert.equal(p.width, 3);
  assert.equal(p.height, 2);
  assert.deepEqual(p.rows[0][0], [0, 255, 0]);
  assert.deepEqual(p.rows[1][2], [200, 200, 200]);

  const opaque = await run('img-to-bmp', 'logo.png', png(3, 2), {}, fakeEnv({ width: 3, height: 2 }));
  assert.deepEqual(opaque.notes, []);
});

test('animated GIF, APNG and WebP keep the first frame and say so', async () => {
  assert.deepEqual((await run('img-to-png', 'a.gif', gif(100, 50, 3))).notes, ['GIF: only the first frame was kept.']);
  assert.deepEqual((await run('img-to-png', 'a.gif', gif(100, 50, 1))).notes, []);
  assert.deepEqual((await run('img-to-jpeg', 'a.png', png(100, 50, { animated: true }))).notes.slice(0, 1), ['Animated PNG: only the first frame was kept.']);
  assert.deepEqual((await run('img-to-png', 'a.webp', webpX(100, 50, { animated: true }))).notes, ['Animated WebP: only the first frame was kept.']);
});

test('refuses 0x0 images', async () => {
  await refuses(run('img-to-png', 'a.png', png(100, 50), {}, fakeEnv({ width: 0, height: 0 })), /no pixels/);
  const env = fakeEnv();
  await refuses(run('img-to-png', 'a.png', png(0, 0), {}, env), /no pixels/);
  assert.equal(env.log.loads.length, 0); // refused from the header, before decoding
});

test('refuses huge images before decoding them', async () => {
  const env = fakeEnv({ width: 20000, height: 20000 });
  await refuses(run('img-to-png', 'big.png', png(20000, 20000), { maxWidth: 100 }, env), /^This image is 20000x20000 \(400 megapixels\), which is too big to convert here\. The most is 100 megapixels\.$/);
  assert.equal(env.log.loads.length, 0);
  // Too big after decoding (no size in the header, e.g. AVIF).
  const avif = Uint8Array.from([0, 0, 0, 24, ...str('ftypavif'), 0, 0, 0, 0, ...str('mif1avif')]);
  const env2 = fakeEnv({ width: 12000, height: 9000 });
  await refuses(run('img-to-png', 'big.avif', avif, {}, env2), /108 megapixels/);
  assert.equal(env2.log.loads[0].mime, 'image/avif');
  assert.equal(env2.log.released, 1);
  assert.ok(MAX_PIXELS === 100_000_000);
});

test('refuses a result too big to draw', async () => {
  await refuses(run('img-to-png', 'a.png', png(100, 100), { maxWidth: 16384, maxHeight: 16384, enlarge: true }, fakeEnv({ width: 100, height: 100 })), /^The result would be 16384x16384, which is too big/);
  // A long panorama with no maximum set is wider than a canvas can be.
  await refuses(run('img-to-png', 'pano.jpg', jpeg(30000, 1000), {}, fakeEnv({ width: 30000, height: 1000 })), /30000x1000/);
  const ok = await run('img-to-png', 'pano.jpg', jpeg(30000, 1000), { maxWidth: 3000 }, fakeEnv({ width: 30000, height: 1000 }));
  assert.deepEqual(ok.notes, ['Resized from 30000x1000 to 3000x100.']);
});

test('plain-words refusals when the browser fails', async () => {
  await refuses(run('img-to-png', 'a.avif', Uint8Array.from([0, 0, 0, 24, ...str('ftypavif'), 0, 0, 0, 0]), {}, fakeEnv({ loadError: new Error('decode') })), /^This AVIF image couldn't be opened\. It may be damaged, or this browser can't read this kind of image\.$/);
  await refuses(run('img-to-png', 'a.png', png(100, 50), {}, fakeEnv({ noContext: true })), /couldn't draw the image/);
  const security = Object.assign(new Error('tainted'), { name: 'SecurityError' });
  await refuses(run('img-to-png', 'a.png', png(100, 50), {}, fakeEnv({ encodeError: security })), /blocked this image/);
  await refuses(run('img-to-png', 'a.png', png(100, 50), {}, fakeEnv({ encodeError: new Error('oom') })), /couldn't save the image\. Try a smaller size\./);
  const own = new ConvertError('Own words.');
  await refuses(run('img-to-png', 'a.png', png(100, 50), {}, fakeEnv({ encodeError: own })), /^Own words\.$/);
  await refuses(run('img-to-png', 'a.png', png(100, 50), {}, fakeEnv({ loadError: own })), /^Own words\.$/);
  // Not an image at all (read as PNG by the person's choice).
  await refuses(convert(byId['img-to-png'], makeInput('a.txt', '', encodeText('hello')), {}, fakeEnv({ loadError: new Error('x') }), 'png'), /^This file couldn't be opened as an image\.$/);
});

test('SVG with no size is drawn at 512 on its longer side and says so', async () => {
  const env = fakeEnv({ width: 300, height: 150 }); // what a browser might guess: ignored
  const out = await run('img-to-png', 'logo.svg', encodeText('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><circle r="5"/></svg>'), {}, env);
  assert.deepEqual(out.notes, ['This SVG has no set size, so it was drawn at 512 pixels on its longer side.']);
  assert.equal(env.log.loads[0].mime, 'image/svg+xml');
  assert.match(new TextDecoder().decode(env.log.loads[0].bytes), /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 40 20" width="512" height="256">/);
  assert.deepEqual(env.log.canvases.map((c) => c.size), [[512, 256]]);
});

test('SVG with a size is drawn at the resized size directly (no halving)', async () => {
  const env = fakeEnv();
  const out = await run('img-to-jpeg', 'logo.svg', encodeText('<svg width="2000" height="1000"></svg>'), { maxWidth: 200 }, env);
  assert.deepEqual(out.notes, ['Resized from 2000x1000 to 200x100.', 'Any transparent areas were filled with #ffffff.']);
  assert.match(new TextDecoder().decode(env.log.loads[0].bytes), /^<svg viewBox="0 0 2000 1000" width="200" height="100">/);
  assert.deepEqual(env.log.canvases.map((c) => c.size), [[200, 100]]);
  await refuses(run('img-to-png', 'x.svg', encodeText('<html></html>'), {}, fakeEnv()), /doesn't look like an SVG/);
});

test('ICO: favicon sizes, each a PNG, packed with the right directory', async () => {
  const env = fakeEnv({ width: 64, height: 64 });
  const out = await run('img-to-ico', 'logo.png', png(64, 64), {}, env);
  assert.equal(out.name, 'logo.ico');
  assert.equal(out.mime, 'image/x-icon');
  assert.deepEqual(out.notes, ['Icon sizes: 16, 32, 48.']);
  const p = parseIco(out.bytes);
  assert.deepEqual(p.entries.map((e) => e.width), [16, 32, 48]);
  assert.deepEqual(p.entries.map((e) => readImageSize(e.png)), [16, 32, 48].map((s) => ({ width: s, height: s })));
  assert.ok(env.log.encodes.every((e) => e.mime === 'image/png'));
  // 64 -> 16 shrinks by halves first (64 -> 32).
  assert.ok(env.log.canvases.some((c) => c.size[0] === 32 && c.calls[0][0] === 'drawImage' && c.calls[0][1].fake === 'image'));
  assert.equal(env.log.released, 1);
});

test('ICO: leaves out sizes bigger than a raster, centres non-square pictures', async () => {
  const env = fakeEnv({ width: 64, height: 32 });
  const out = await run('img-to-ico', 'wide.png', png(64, 32), { icoSizes: 'all' }, env);
  assert.deepEqual(out.notes, [
    'Sizes bigger than the picture (64x32) were left out: 128, 256.',
    "The picture isn't square, so it was centred on a clear background.",
    'Icon sizes: 16, 24, 32, 48, 64.',
  ]);
  const at48 = env.log.canvases.find((c) => c.size[0] === 48);
  assert.deepEqual(at48.calls.at(-1).slice(2), [0, 12, 48, 24]);
  // A picture smaller than every size still gives the smallest.
  const tiny = await run('img-to-ico', 't.png', png(8, 8), {}, fakeEnv({ width: 8, height: 8 }));
  assert.deepEqual(parseIco(tiny.bytes).entries.map((e) => e.width), [16]);
});

test('ICO from SVG: every size, 256 stored as 0', async () => {
  const env = fakeEnv();
  const out = await run('img-to-ico', 'mark.svg', encodeText('<svg width="24" height="24" viewBox="0 0 24 24"/>'), { icoSizes: 'all' }, env);
  assert.deepEqual(parseIco(out.bytes).entries.map((e) => e.width), [16, 24, 32, 48, 64, 128, 0]);
  assert.deepEqual(out.notes, ['Icon sizes: 16, 24, 32, 48, 64, 128, 256.']);
  assert.match(new TextDecoder().decode(env.log.loads[0].bytes), /width="256" height="256"/);
  assert.equal(env.log.loads.length, 1);
  assert.deepEqual(ICO_SIZES.all, [16, 24, 32, 48, 64, 128, 256]);
});

test('ICO input: notes that only one of its sizes was used', async () => {
  const ico = makeIco([{ width: 16, height: 16, png: png(16, 16) }, { width: 32, height: 32, png: png(32, 32) }]);
  const out = await run('img-to-png', 'favicon.ico', ico, {}, fakeEnv({ width: 32, height: 32 }));
  assert.deepEqual(out.notes, ['This icon holds 2 sizes; only one of them was used.']);
});

test('hasTransparency', () => {
  assert.equal(hasTransparency(Uint8ClampedArray.of(1, 2, 3, 255, 4, 5, 6, 255)), false);
  assert.equal(hasTransparency(Uint8ClampedArray.of(1, 2, 3, 255, 4, 5, 6, 254)), true);
});

// ----- The browser env, with a fake window -----

function fakeWindow({ bitmapFails = false, offscreen = true, savesAs = null, toBlobOnly = false, imageFails = false } = {}) {
  const log = { bitmaps: 0, urls: [], revoked: [], blobs: [] };
  class FakeImage {
    naturalWidth = 640;
    naturalHeight = 480;
    set src(url) {
      this._src = url;
      queueMicrotask(() => (imageFails ? this.onerror() : this.onload()));
    }
    get src() { return this._src; }
    async decode() {}
  }
  const makeCanvas = (w, h) => {
    const c = {
      width: w, height: h, kind: 'element',
      getContext: () => ({ drawImage() {} }),
      toBlob(cb, mime, quality) { log.blobs.push({ mime, quality }); cb(new Blob([png(1, 1)], { type: savesAs ?? mime })); },
    };
    return c;
  };
  class FakeOffscreen {
    constructor(w, h) { this.width = w; this.height = h; this.kind = 'offscreen'; }
    getContext() { return { drawImage() {} }; }
    async convertToBlob({ type, quality }) { log.blobs.push({ mime: type, quality }); return new Blob([png(1, 1)], { type: savesAs ?? type }); }
  }
  return {
    log,
    Blob,
    Image: FakeImage,
    URL: { createObjectURL: (b) => { const u = `blob:x/${log.urls.length}`; log.urls.push([u, b.type]); return u; }, revokeObjectURL: (u) => log.revoked.push(u) },
    createImageBitmap: async (blob) => {
      log.bitmaps++;
      if (bitmapFails) throw new Error('unsupported');
      return { width: 10, height: 20, closed: false, close() { this.closed = true; }, type: blob.type };
    },
    OffscreenCanvas: offscreen && !toBlobOnly ? FakeOffscreen : undefined,
    document: { createElement: (tag) => (tag === 'canvas' ? makeCanvas(0, 0) : new FakeImage()) },
  };
}

test('env: rasters load with createImageBitmap, and release closes them', async () => {
  const win = fakeWindow();
  const env = createImageEnv(win);
  const img = await env.loadImage(png(10, 20), 'image/png');
  assert.equal(img.width, 10);
  assert.equal(img.height, 20);
  assert.equal(img.source.type, 'image/png');
  img.release();
  assert.equal(img.source.closed, true);
  assert.equal(win.log.urls.length, 0);
});

test('env: SVG (and failed bitmaps) load through <img> from a blob: URL that is revoked', async () => {
  const win = fakeWindow();
  const env = createImageEnv(win);
  const svg = await env.loadImage(encodeText('<svg/>'), 'image/svg+xml');
  assert.equal(win.log.bitmaps, 0);
  assert.deepEqual(win.log.urls, [['blob:x/0', 'image/svg+xml']]);
  assert.deepEqual(win.log.revoked, ['blob:x/0']);
  assert.equal(svg.width, 640);
  assert.equal(svg.height, 480);

  const win2 = fakeWindow({ bitmapFails: true });
  const ico = await createImageEnv(win2).loadImage(Uint8Array.of(0, 0, 1, 0), 'image/x-icon');
  assert.equal(win2.log.bitmaps, 1);
  assert.equal(ico.width, 640);
  assert.deepEqual(win2.log.revoked, ['blob:x/0']);

  const win3 = fakeWindow({ imageFails: true });
  await assert.rejects(createImageEnv(win3).loadImage(encodeText('<svg/>'), 'image/svg+xml'));
  assert.deepEqual(win3.log.revoked, ['blob:x/0']);
});

test('env: OffscreenCanvas first, <canvas> as the fallback', () => {
  const off = createImageEnv(fakeWindow()).newCanvas(30, 40);
  assert.equal(off.kind, 'offscreen');
  assert.deepEqual([off.width, off.height], [30, 40]);
  const el = createImageEnv(fakeWindow({ offscreen: false })).newCanvas(30, 40);
  assert.equal(el.kind, 'element');
  assert.deepEqual([el.width, el.height], [30, 40]);
});

test('env: encode returns bytes, and refuses a format the browser swapped', async () => {
  for (const opts of [{}, { toBlobOnly: true }]) {
    const win = fakeWindow(opts);
    const env = createImageEnv(win);
    const bytes = await env.encode(env.newCanvas(1, 1), 'image/webp', 0.8);
    assert.ok(bytes instanceof Uint8Array && bytes.length > 0);
    assert.deepEqual(win.log.blobs, [{ mime: 'image/webp', quality: 0.8 }]);

    const swapped = createImageEnv(fakeWindow({ ...opts, savesAs: 'image/png' }));
    await assert.rejects(swapped.encode(swapped.newCanvas(1, 1), 'image/webp', 0.8), (err) => err instanceof ConvertError && err.message === "This browser can't save WebP images. Try a different format.");
  }
});

test('the whole path with the real env shape and a fake window', async () => {
  // image.js only sees env; this checks createImageEnv gives it what it needs.
  const win = fakeWindow();
  const env = createImageEnv(win);
  const out = await convert(byId['img-to-png'], makeInput('x.png', 'image/png', png(10, 20)), {}, env);
  assert.equal(out.name, 'x.png');
  assert.deepEqual([...out.bytes.subarray(0, 8)], PNG_SIG);
});

// ----- File size limits and resolution presets -----

test('outputSize: the preset limits the longest side, and the tighter limit wins', () => {
  assert.deepEqual(outputSize(4032, 3024, { longSide: 1920 }), { width: 1920, height: 1440 });
  assert.deepEqual(outputSize(3024, 4032, { longSide: 1920 }), { width: 1440, height: 1920 });
  assert.deepEqual(outputSize(4032, 3024, { longSide: 1920, maxWidth: 800 }), { width: 800, height: 600 });
  assert.deepEqual(outputSize(4032, 3024, { longSide: 800, maxWidth: 1920 }), { width: 800, height: 600 });
  assert.deepEqual(outputSize(640, 480, { longSide: 1920 }), { width: 640, height: 480 }, 'never enlarged unless asked');
  assert.deepEqual(outputSize(640, 480, {}), { width: 640, height: 480 });
});

// A made-up encoder whose files grow with the area and the quality.
const sized = (log) => async (w, h, q = 100) => { log.push([w, h, q]); return { length: Math.round(w * h * q / 100) }; };

test('encodeUnder: untouched when it fits, then quality, then resolution', async () => {
  let log = [];
  assert.deepEqual(await encodeUnder(100_000, { width: 100, height: 100, quality: 85 }, sized(log)), { bytes: { length: 8500 }, width: 100, height: 100, quality: 85 });
  assert.equal(log.length, 1);
  // 1000x1000 at 70 is exactly 700,000: the best quality that fits.
  const q = await encodeUnder(700_000, { width: 1000, height: 1000, quality: 85 }, sized([]));
  assert.deepEqual([q.width, q.height, q.quality], [1000, 1000, 70]);
  const small = await encodeUnder(100_000, { width: 2000, height: 1000, quality: 85 }, sized([]));
  assert.ok(small.bytes.length <= 100_000 && small.bytes.length > 80_000, String(small.bytes.length));
  assert.ok(small.quality >= 50);
  assert.ok(Math.abs(small.width / small.height - 2) < 0.02, 'keeps its shape');
  // A quality already under the floor is never raised.
  assert.equal((await encodeUnder(1000, { width: 100, height: 100, quality: 20 }, sized([]))).quality, 20);
  // Lossless: only the resolution changes.
  const png8 = await encodeUnder(250_000, { width: 1000, height: 1000 }, sized([]));
  assert.ok(png8.width < 1000 && png8.bytes.length <= 250_000);
  assert.equal(png8.quality, undefined);
  await assert.rejects(encodeUnder(10, { width: 50, height: 50, quality: 85 }, async () => ({ length: 5000 })), /couldn't be made that small/);
});

test('a JPEG over its limit is redrawn smaller, and the result says what changed', async () => {
  const env = fakeEnv({ width: 2000, height: 1000 });
  env.encode = async (canvas, mime, quality) => {
    env.log.encodes.push(quality);
    const out = new Uint8Array(Math.round(canvas.width * canvas.height * quality / 2));
    out.set([0xff, 0xd8, 0xff, 0xdb]);
    return out;
  };
  const out = await run('img-to-jpeg', 'photo.png', png(2000, 1000), { maxBytes: 100_000 }, env);
  assert.ok(out.bytes.length <= 100_000);
  assert.match(out.notes.at(-1), /^To fit the file size, this lowered the quality from 85 to \d+ and shrank it to \d+x\d+\.$/);
  assert.ok(env.log.canvases.every((c) => c.width === 0), 'every canvas is freed');
  assert.equal(env.log.released, 1);
});

test('shownSize turns a portrait phone photo the right way up', () => {
  const exif = (orientation) => [...str('Exif'), 0, 0, ...str('II'), 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0];
  const photo = (orientation) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, exif(1).length + 2, ...exif(orientation), 0xff, 0xc0, 0, 17, 8, 3024 >> 8, 3024 & 255, 4032 >> 8, 4032 & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  assert.equal(isTurned(photo(1)), false);
  assert.equal(isTurned(photo(6)), true);
  assert.deepEqual(shownSize(photo(1)), { width: 4032, height: 3024 });
  assert.deepEqual(shownSize(photo(6)), { width: 3024, height: 4032 });
  assert.equal(shownSize(encodeText('nope')), null);
});
