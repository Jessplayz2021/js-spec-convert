// JS SPEC // CONVERT - a pure ICO writer that packs PNG-encoded pictures. No DOM, no dependencies.
//
// Layout: a 6-byte header (reserved 0, type 1 = icon, count), one 16-byte directory entry per
// picture, then each PNG as it is. A width or height of 256 is stored as 0 in its entry.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** [{ width, height, png: Uint8Array }] -> the bytes of one .ico file. */
export function makeIco(images) {
  if (!Array.isArray(images) || images.length < 1) throw new RangeError('An icon needs at least one picture');
  if (images.length > 255) throw new RangeError('An icon holds at most 255 pictures');
  for (const im of images) {
    if (!Number.isInteger(im?.width) || !Number.isInteger(im?.height) || im.width < 1 || im.height < 1 || im.width > 256 || im.height > 256) {
      throw new RangeError('Icon pictures must be 1 to 256 pixels on each side');
    }
    if (!(im.png instanceof Uint8Array) || !PNG_SIGNATURE.every((b, i) => im.png[i] === b)) throw new TypeError('Icon pictures must be PNG bytes');
  }

  const headerSize = 6 + 16 * images.length;
  const total = images.reduce((n, im) => n + im.png.length, headerSize);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // 1 = icon (2 would be a cursor)
  view.setUint16(4, images.length, true);

  let offset = headerSize;
  images.forEach((im, i) => {
    const e = 6 + 16 * i;
    out[e] = im.width === 256 ? 0 : im.width;
    out[e + 1] = im.height === 256 ? 0 : im.height;
    out[e + 2] = 0; // colours in palette (none)
    out[e + 3] = 0; // reserved
    view.setUint16(e + 4, 1, true); // colour planes
    view.setUint16(e + 6, 32, true); // bits per pixel
    view.setUint32(e + 8, im.png.length, true);
    view.setUint32(e + 12, offset, true);
    out.set(im.png, offset);
    offset += im.png.length;
  });
  return out;
}
