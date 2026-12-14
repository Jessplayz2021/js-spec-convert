// JS SPEC // CONVERT - the rules every archive reader (unzip.js, rar.js) follows: limits, safe
// names and plain-words errors. Runs in the browser and in Node, with no dependencies.
//
// Archives are the classic place for bombs and path tricks, so:
//   - every size an archive states is untrusted: totals are checked before anything is unpacked,
//     output never grows past what the archive claimed, and memory follows the real output;
//   - every name comes back as a safe relative path (no drive, no leading slash, no "..", no
//     device names such as CON or NUL, no control characters), ready for a future desktop
//     version to write to disk;
//   - anything that goes wrong comes back as a ConvertError with a message for a person.

import { ConvertError, formatBytes } from './core.js';

/** The defaults. Every reader takes the same option names to change them. */
export const ARCHIVE_LIMITS = Object.freeze({
  /** The most all the entries may unpack to, together. */
  maxTotal: 1024 * 1024 * 1024,
  /** The most one entry may unpack to. */
  maxEntry: 512 * 1024 * 1024,
  /** The most entries (files and folders) an archive may list. */
  maxEntries: 10000,
  /** The longest name an entry may have, in bytes as stored. */
  maxNameBytes: 4096,
  /**
   * The most the entries may claim to unpack to, as a multiple of the archive's own size, once
   * that claim passes 16 MB. Real archives stay far below it; bombs don't.
   */
  maxRatio: 10000,
  /** The most memory a RAR 4 PPMd model may ask for (the format allows 256 MB). */
  maxPpmdMemory: 256 * 1024 * 1024,
});

const RATIO_FLOOR = 16 * 1024 * 1024;

/** The limits with the caller's numbers in place of the defaults (bad values are ignored). */
export function readLimits(options = {}) {
  const out = { ...ARCHIVE_LIMITS };
  for (const k of Object.keys(ARCHIVE_LIMITS)) {
    const v = options?.[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.floor(v);
  }
  return out;
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;

/** A name short enough to quote in a message. */
export const short = (s) => (s.length > 60 ? `${s.slice(0, 57)}...` : s);

/** A refusal to show as it is. */
export const refuse = (message) => new ConvertError(message);

/**
 * Checks what an archive's headers claim before anything is unpacked: the number of entries,
 * the total, each entry, and the total against the archive's own size. `what` names the
 * archive in messages ("This zip", "This RAR archive").
 */
export function checkClaims(entries, archiveSize, limits, what) {
  if (entries.length > limits.maxEntries) throw refuse(`${what} holds ${plural(entries.length, 'entry', 'entries')}; the most that can be opened is ${limits.maxEntries.toLocaleString('en-GB')}.`);
  let total = 0;
  for (const e of entries) {
    if (e.dir) continue;
    total += e.size;
    if (total > limits.maxTotal) throw refuse(`${what} would unpack to more than ${formatBytes(limits.maxTotal)}, which is too much to open.`);
    if (e.size > limits.maxEntry) throw refuse(`"${short(e.name)}" would unpack to ${formatBytes(e.size)}; the most for one file is ${formatBytes(limits.maxEntry)}.`);
  }
  if (total > RATIO_FLOOR && total > limits.maxRatio * Math.max(1, archiveSize)) {
    throw refuse(`${what} claims to unpack to ${formatBytes(total)} from only ${formatBytes(archiveSize)}, which is how zip bombs look, so it wasn't opened.`);
  }
  return total;
}

/** Keeps count of what has really been unpacked, and stops at the limit. */
export class Budget {
  constructor(limits, what) {
    this.limits = limits;
    this.what = what;
    this.used = 0;
  }

  take(n) {
    this.used += n;
    if (this.used > this.limits.maxTotal) throw refuse(`${this.what} unpacks to more than ${formatBytes(this.limits.maxTotal)}, which is too much to open.`);
  }
}

/**
 * A byte buffer that grows as output arrives, never past `limit` (the size the archive claimed
 * for the entry), so memory follows what is really unpacked, not what a header says.
 */
export class Output {
  constructor(limit, tooBig) {
    this.limit = limit;
    this.tooBig = tooBig;
    this.bytes = new Uint8Array(Math.min(limit, 64 * 1024));
    this.length = 0;
  }

  /** Room for n more bytes; returns the offset to write at. */
  reserve(n) {
    const end = this.length + n;
    if (end > this.limit) throw this.tooBig();
    if (end > this.bytes.length) {
      let size = this.bytes.length * 2;
      while (size < end) size *= 2;
      const grown = new Uint8Array(Math.min(this.limit, size));
      grown.set(this.bytes.subarray(0, this.length));
      this.bytes = grown;
    }
    const at = this.length;
    this.length = end;
    return at;
  }

  push(chunk) {
    const at = this.reserve(chunk.length);
    this.bytes.set(chunk, at);
  }

  result() {
    return this.length === this.bytes.length ? this.bytes : this.bytes.slice(0, this.length);
  }
}

// ---------------------------------------------------------------------------------------------
// Names

// Windows' reserved device names, with or without an extension ("CON", "nul.txt", "COM1.log").
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\.|$)/i;
// Control characters (C0, DEL, C1) and the invisible marks that can flip how a name reads
// ("txt.exe" shown as "exe.txt").
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;
// Characters Windows refuses in a name (":" would also open an NTFS stream).
const RESERVED = /[<>:"|?*]/g;
const MAX_SEGMENT = 255;

function cleanSegment(seg) {
  let s = seg.replace(INVISIBLE, '_').replace(RESERVED, '_');
  // Windows drops trailing dots and spaces, so "..", "a." and "a " would name something else.
  let end = s.length;
  while (end > 0 && (s[end - 1] === '.' || s[end - 1] === ' ')) end--;
  s = s.slice(0, end);
  if (!s) return '';
  if (DEVICE.test(s)) s = `_${s}`;
  if (s.length > MAX_SEGMENT) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
    s = s.slice(0, MAX_SEGMENT - ext.length) + ext;
  }
  return s;
}

/**
 * An entry's name as a safe relative path: forward slashes, no drive letter, UNC prefix or
 * leading slash, no "." or ".." parts (dropped, so "a/../b" becomes "a/b"), every part cleaned
 * as above. -> { name, dir, changed } ; `name` is '' when nothing was left.
 */
export function safeEntryPath(raw) {
  const s = String(raw ?? '').replace(/\\/g, '/');
  const dir = s.endsWith('/');
  const body = s.replace(/^\/\/[?.]\//, '').replace(/^\/+/, '').replace(/^[a-zA-Z]:/, '');
  const parts = body.split('/').map(cleanSegment).filter(Boolean);
  const name = parts.join('/');
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  const plain = s.slice(0, end);
  return { name, dir, changed: name !== plain };
}

/**
 * Gives each entry a unique, safe name (case-insensitively, as Windows sees them): repeats get
 * " (2)", " (3)". Sets entry.name and entry.renamed. `rawName` stays as the archive had it.
 */
export function assignSafeNames(entries) {
  const used = new Set();
  for (const e of entries) {
    const { name, dir, changed } = safeEntryPath(e.rawName);
    let n = name || (dir || e.dir ? 'folder' : 'file');
    e.dir = e.dir || dir;
    if (!e.dir) n = unique(n, used);
    else used.add(n.toLowerCase());
    e.name = n;
    e.renamed = changed || n !== name;
  }
  return entries;
}

function unique(name, used) {
  let candidate = name;
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  const cut = dot > slash + 1 ? dot : name.length;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${name.slice(0, cut)} (${n})${name.slice(cut)}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

/** True when a name would climb out of the folder it's unpacked into, or names a drive. */
export function isUnsafeName(name) {
  const n = String(name).replace(/\\/g, '/');
  return n.includes('\0') || n.startsWith('/') || /^[a-zA-Z]:/.test(n) || n.split('/').includes('..');
}

// IBM PC code page 437, which zips and old RARs use for names that aren't marked as Unicode.
const CP437_HIGH = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
const utf8Strict = new TextDecoder('utf-8', { fatal: true });
const utf8 = new TextDecoder('utf-8');

/** Bytes -> text: UTF-8 when `isUtf8`, else plain ASCII, valid UTF-8, or code page 437. */
export function decodeName(bytes, isUtf8 = false) {
  if (isUtf8) return utf8.decode(bytes);
  let ascii = true;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] >= 0x80) { ascii = false; break; }
  if (ascii) return String.fromCharCode(...bytes);
  // macOS and some other tools write UTF-8 without setting the flag.
  try {
    return utf8Strict.decode(bytes);
  } catch {
    let s = '';
    for (const b of bytes) s += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
    return s;
  }
}

// ---------------------------------------------------------------------------------------------
// Errors

/**
 * Runs `fn` and turns anything that isn't already a refusal into one: running out of memory
 * or stack (RangeError) becomes "too big", anything else (a reader tripping over a damaged
 * file) becomes `damagedMessage`. Nothing but a ConvertError ever leaves.
 */
export async function plainErrors(fn, damagedMessage) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ConvertError) throw err;
    if (err instanceof RangeError) throw refuse('This archive is too big or too complicated to open here.');
    throw refuse(damagedMessage);
  }
}

/** Notes for a person about what extraction left out or changed. */
export function extractionNotes({ renamed = 0, links = 0, folders = 0, unverified = 0 }) {
  const notes = [];
  if (renamed) notes.push(`${plural(renamed, 'name was', 'names were')} changed to be safe to save (no "..", drive letters, reserved names or control characters).`);
  if (links) notes.push(`${plural(links, 'link')} (shortcuts to other files) ${links === 1 ? 'was' : 'were'} left out.`);
  if (folders) notes.push(`${plural(folders, 'empty folder')} ${folders === 1 ? "isn't" : "aren't"} included.`);
  if (unverified) notes.push(`${plural(unverified, 'file')} had no checksum to check against.`);
  return notes;
}
