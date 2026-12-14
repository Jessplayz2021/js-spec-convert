// JS SPEC // CONVERT - the browser side of the image converters: the `env` the page passes to
// convert() for image converters. Nothing here leaves the device: images are read from blobs and
// drawn on canvases in memory.
//
// The SVG path loads the file through an <img> from a blob: URL, so the page's CSP needs
// `img-src blob:`. SVG in an <img> runs no scripts and loads nothing from the network.

import { ConvertError, KINDS } from './core.js';
import { cantSaveMessage } from './image.js';

const SVG_MIME = KINDS.svg.mime;
const kindOfMime = (mime) => Object.keys(KINDS).find((id) => KINDS[id].group === 'image' && KINDS[id].mime === mime);

/** -> { loadImage(bytes, mime), newCanvas(width, height), encode(canvas, mime, quality) } */
export function createImageEnv(win = globalThis) {
  /** Loads through an <img> from a blob: URL, which is revoked as soon as the image is ready. */
  function loadElement(blob) {
    return new Promise((resolve, reject) => {
      const url = win.URL.createObjectURL(blob);
      const img = typeof win.Image === 'function' ? new win.Image() : win.document.createElement('img');
      img.decoding = 'async';
      img.onload = async () => {
        try {
          await img.decode?.();
        } catch {
          /* onload already means it's usable */
        }
        win.URL.revokeObjectURL(url);
        resolve({ width: img.naturalWidth, height: img.naturalHeight, source: img });
      };
      img.onerror = () => {
        win.URL.revokeObjectURL(url);
        reject(new Error('The image could not be loaded'));
      };
      img.src = url;
    });
  }

  return Object.freeze({
    /** bytes -> { width, height, source (drawable), release() } */
    async loadImage(bytes, mime) {
      const blob = new win.Blob([bytes], { type: mime || '' });
      if (mime !== SVG_MIME && typeof win.createImageBitmap === 'function') {
        try {
          const bitmap = await win.createImageBitmap(blob);
          return { width: bitmap.width, height: bitmap.height, source: bitmap, release: () => bitmap.close?.() };
        } catch {
          /* some kinds (ICO in some browsers) only load through <img> */
        }
      }
      return loadElement(blob);
    },

    /** An OffscreenCanvas where the browser has a 2D one, else a <canvas>. */
    newCanvas(width, height) {
      if (typeof win.OffscreenCanvas === 'function') {
        try {
          const canvas = new win.OffscreenCanvas(width, height);
          if (canvas.getContext('2d')) return canvas;
        } catch {
          /* fall back to a <canvas> */
        }
      }
      const canvas = win.document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas;
    },

    /** canvas -> the bytes of an image of `mime`. Refuses if the browser made another kind. */
    async encode(canvas, mime, quality) {
      const blob =
        typeof canvas.convertToBlob === 'function'
          ? await canvas.convertToBlob({ type: mime, quality })
          : await new Promise((resolve, reject) => {
              try {
                canvas.toBlob(resolve, mime, quality);
              } catch (err) {
                reject(err);
              }
            });
      if (!blob) throw new ConvertError("This browser couldn't save the image. Try a smaller size.");
      // Browsers that can't write a format quietly write PNG instead (Safari and WebP).
      if (blob.type && blob.type !== mime) throw new ConvertError(cantSaveMessage(kindOfMime(mime)));
      return new Uint8Array(await blob.arrayBuffer());
    },
  });
}
