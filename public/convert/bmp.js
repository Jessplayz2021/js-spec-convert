// JS SPEC // CONVERT - a pure 24-bit BMP encoder. No DOM, no dependencies.
//
// Layout: a 14-byte file header, a 40-byte BITMAPINFOHEADER, then the pixels as BGR, rows
// stored bottom-up, each row padded with zeros to a multiple of 4 bytes. 24-bit BMP has no
// transparency, so every pixel is blended over `background` by its alpha.

/** '#rrggbb' (or [r, g, b]) -> [r, g, b]. Anything else -> white. */
export function parseHexColour(colour) {
  if (Array.isArray(colour) && colour.length >= 3) return colour.slice(0, 3).map((v) => Math.min(255, Math.max(0, Math.round(Number(v) || 0))));
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(colour ?? ''));
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [255, 255, 255];
}

/** Bytes in one stored row of a 24-bit BMP: 3 per pixel, rounded up to a multiple of 4. */
export const bmpRowSize = (width) => Math.ceil((width * 3) / 4) * 4;

/**
 * width x height RGBA pixels (row by row from the top, 4 bytes each) -> a 24-bit BMP file.
 * `background` ('#rrggbb' or [r, g, b]) fills transparency.
 */
export function encodeBmp(width, height, rgba, background = '#ffffff') {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new RangeError('BMP needs a whole-number width and height of at least 1');
  if (!rgba || rgba.length !== width * height * 4) throw new RangeError('BMP pixel data must be width x height x 4 bytes');
  const [br, bg, bb] = parseHexColour(background);
  const rowSize = bmpRowSize(width);
  const imageSize = rowSize * height;
  const fileSize = 54 + imageSize;
  if (fileSize > 0xffffffff) throw new RangeError('BMP would be over 4 GB');

  const out = new Uint8Array(fileSize);
  const view = new DataView(out.buffer);
  // File header
  out[0] = 0x42; // B
  out[1] = 0x4d; // M
  view.setUint32(2, fileSize, true);
  view.setUint32(6, 0, true); // reserved
  view.setUint32(10, 54, true); // where the pixels start
  // BITMAPINFOHEADER
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true); // positive: rows are bottom-up
  view.setUint16(26, 1, true); // planes
  view.setUint16(28, 24, true); // bits per pixel
  view.setUint32(30, 0, true); // BI_RGB, no compression
  view.setUint32(34, imageSize, true);
  view.setInt32(38, 2835, true); // 72 DPI in pixels per metre
  view.setInt32(42, 2835, true);
  view.setUint32(46, 0, true); // colours in palette
  view.setUint32(50, 0, true); // important colours

  for (let y = 0; y < height; y++) {
    let src = y * width * 4;
    let dst = 54 + (height - 1 - y) * rowSize;
    for (let x = 0; x < width; x++, src += 4, dst += 3) {
      const a = rgba[src + 3];
      if (a === 255) {
        out[dst] = rgba[src + 2];
        out[dst + 1] = rgba[src + 1];
        out[dst + 2] = rgba[src];
      } else {
        out[dst] = Math.round((rgba[src + 2] * a + bb * (255 - a)) / 255);
        out[dst + 1] = Math.round((rgba[src + 1] * a + bg * (255 - a)) / 255);
        out[dst + 2] = Math.round((rgba[src] * a + br * (255 - a)) / 255);
      }
    }
    // Padding bytes are already zero.
  }
  return out;
}
