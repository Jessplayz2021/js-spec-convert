// JS SPEC // CONVERT - archives, whatever their format: one way to look inside a zip or a RAR,
// unpack it, and pack files into a zip. Runs in the browser and in Node 18+, with no
// dependencies.
//
//   archiveFormat(bytes)          -> 'zip' | 'rar5' | 'rar4' | null   (by the first bytes)
//   listArchive(bytes, options)   -> Promise<{ format, entries: [{ name, size, packedSize, dir, encrypted, method, mtime, link, renamed }] }>
//   extractArchive(bytes, options)-> Promise<{ format, files: [{ name, bytes, mtime }], notes }>
//   makeArchive(files, options)   -> Promise<Uint8Array>   (always a zip: see zip.js)
//
// Options for listArchive and extractArchive:
//   only        extractArchive only: names as listArchive gives them (array or Set), or a
//               function given each entry
//   onProgress  extractArchive only: called after each file with { done, total, name, bytes }
//   maxTotal, maxEntry, maxEntries, maxNameBytes, maxRatio, maxPpmdMemory: see archive-safe.js
//
// Names always come back as safe relative paths ("a/b.txt": no drive, no leading slash, no
// "..", no device names, no control characters), unique ignoring case. Anything that goes
// wrong is a ConvertError with a message for a person.

import { ARCHIVE_LIMITS, plainErrors, refuse } from './archive-safe.js';
import { extractZip, isZip, listZip } from './unzip.js';
import { extractRar, listRar, rarVersion } from './rar.js';
import { makeZip } from './zip.js';

export { ARCHIVE_LIMITS };

/** The archive format the bytes start with: 'zip', 'rar5', 'rar4', or null. */
export function archiveFormat(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (isZip(bytes)) return 'zip';
  const rar = rarVersion(bytes);
  return rar === 'rar5' || rar === 'rar4' ? rar : null;
}

function route(bytes) {
  if (!(bytes instanceof Uint8Array)) throw refuse('There was no archive to open.');
  if (isZip(bytes)) return 'zip';
  if (rarVersion(bytes)) return 'rar';
  throw refuse("This isn't a zip or RAR archive (or it's a kind that isn't supported yet).");
}

/** What an archive holds, without unpacking anything. */
export async function listArchive(bytes, options = {}) {
  const kind = route(bytes);
  return kind === 'zip' ? listZip(bytes, options) : listRar(bytes, options);
}

/** Unpacks an archive (every file, or those `only` picks). Folders and links aren't returned. */
export async function extractArchive(bytes, options = {}) {
  const kind = route(bytes);
  return kind === 'zip' ? extractZip(bytes, options) : extractRar(bytes, options);
}

/**
 * Packs files into one zip: [{ name, bytes, mtime?, dir? }] ("folder/file.txt" names make
 * folders; a name ending in "/" or dir: true adds an empty folder). Deflates each file unless
 * that doesn't make it smaller (or compress: false), names are UTF-8, and ZIP64 is used only
 * when the sizes need it. Names are cleaned (no drive, leading slash or ".."), never refused.
 */
export async function makeArchive(files, options = {}) {
  if (!Array.isArray(files)) throw new TypeError('needs an array of files');
  return plainErrors(() => makeZip(files, options), "The zip couldn't be made.");
}
