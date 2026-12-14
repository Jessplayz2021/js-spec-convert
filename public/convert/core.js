// JS SPEC // CONVERT - the shared core every converter uses. Runs in the browser and in Node (the
// tests), with no DOM and no dependencies.
//
// A converter is a plain object in a module's `converters` array:
//
//   {
//     id: 'csv-to-json',          // unique, [a-z0-9-]
//     group: 'data',              // one of GROUPS
//     from: ['csv', 'tsv'],       // input kinds (ids in KINDS)
//     to: 'json',                 // output kind (an id in KINDS), or 'any' when run() decides it
//                                 // (Base64 decoding, tidying a file in place): then run() must
//                                 // return `name` and `mime`
//     label: 'JSON',              // what the button says
//     hint: 'An array of objects, one per row.',   // one short sentence
//     options: [ ...OPTION ],     // optional, see checkOption
//     async run(input, options, env) -> OUTPUT
//   }
//
// input   is from makeInput(): { name, type, size, bytes (Uint8Array), text() }.
// options has every option's value, already checked by readOptions().
// env     has `kind` (the KINDS id the input was taken as) plus what only a browser has (image converters use env.loadImage / env.newCanvas / env.encode, from image-env.js); pure
//         converters ignore it.
// OUTPUT  is { bytes: Uint8Array, name?, notes?: [string] }. The output's MIME type and extension
//         come from KINDS[to]; `name` defaults to the input's name with the new extension.
// A converter throws ConvertError with a plain-words message when the input can't be converted.

export const GROUPS = Object.freeze(['image', 'data', 'text']);

/** The most one file may be: the page refuses bigger ones before reading them. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

// binary: the extension alone decides it (these are never text, so the text check below doesn't apply).
const kind = (label, exts, mime, group, binary = false) => Object.freeze({ label, exts: Object.freeze(exts), mime, group, binary });

/** Every kind of file CONVERT knows. The first extension is the one an output gets. */
export const KINDS = Object.freeze({
  // Images
  png: kind('PNG image', ['png'], 'image/png', 'image'),
  jpeg: kind('JPEG image', ['jpg', 'jpeg', 'jfif'], 'image/jpeg', 'image'),
  webp: kind('WebP image', ['webp'], 'image/webp', 'image'),
  gif: kind('GIF image', ['gif'], 'image/gif', 'image'),
  bmp: kind('BMP image', ['bmp'], 'image/bmp', 'image'),
  ico: kind('Icon', ['ico'], 'image/x-icon', 'image'),
  svg: kind('SVG image', ['svg'], 'image/svg+xml', 'image'),
  avif: kind('AVIF image', ['avif'], 'image/avif', 'image'),
  // Data
  csv: kind('CSV', ['csv'], 'text/csv', 'data'),
  tsv: kind('TSV', ['tsv', 'tab'], 'text/tab-separated-values', 'data'),
  json: kind('JSON', ['json'], 'application/json', 'data'),
  ndjson: kind('JSON Lines', ['ndjson', 'jsonl'], 'application/x-ndjson', 'data'),
  yaml: kind('YAML', ['yaml', 'yml'], 'application/yaml', 'data'),
  xlsx: kind('Excel workbook', ['xlsx'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'data', true),
  sql: kind('SQL', ['sql'], 'application/sql', 'data'),
  xml: kind('XML', ['xml'], 'application/xml', 'data'),
  // Games: War Thunder's replays and its replay index (lib: public/convert/wrpl.js, shared with TELEMETRY, IDM #180)
  wrpl: kind('War Thunder replay', ['wrpl'], 'application/octet-stream', 'data', true),
  wdb: kind('War Thunder replay index', ['wdb'], 'application/octet-stream', 'data', true),
  // Text and documents
  md: kind('Markdown', ['md', 'markdown'], 'text/markdown', 'text'),
  html: kind('HTML', ['html', 'htm'], 'text/html', 'text'),
  txt: kind('Plain text', ['txt', 'text', 'log'], 'text/plain', 'text'),
  b64: kind('Base64', ['b64', 'base64'], 'text/plain', 'text'),
  hex: kind('Hex dump', ['hex'], 'text/plain', 'text'),
  // Archives: known by their first bytes only, never by the name, and opened by the page with
  // archive.js (a list of files to pick from) rather than converted.
  zip: kind('Zip archive', ['zip'], 'application/zip', 'archive', true),
  rar: kind('RAR archive', ['rar'], 'application/vnd.rar', 'archive', true),
  // Anything at all (Base64 and hex take any file)
  any: kind('Any file', [], 'application/octet-stream', 'text'),
});

/** A converter's refusal: `message` is shown to the person as it is. */
export class ConvertError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConvertError';
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: false });
const encoder = new TextEncoder();

/** UTF-8 bytes -> string, without a leading byte-order mark. */
export function decodeText(bytes) {
  const s = utf8.decode(bytes);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** string -> UTF-8 bytes (no byte-order mark). */
export function encodeText(text) {
  return encoder.encode(String(text));
}

/** True when the bytes are text (valid UTF-8 with no NUL bytes in the first 64 KB). */
export function looksLikeText(bytes) {
  const head = bytes.subarray(0, 65536);
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head.length < bytes.length ? trimPartial(head) : head);
    return true;
  } catch {
    return false;
  }
}

// A slice can end halfway through a multi-byte character: drop up to 3 trailing continuation bytes
// and their lead byte so the check above doesn't fail on the cut.
function trimPartial(head) {
  let end = head.length;
  for (let i = 1; i <= 3 && end - i >= 0; i++) {
    const b = head[end - i];
    if ((b & 0xc0) === 0xc0) return head.subarray(0, end - i);
    if ((b & 0xc0) !== 0x80) break;
  }
  return head;
}

/** One file to convert. `bytes` is a Uint8Array; text() decodes it once as UTF-8. */
export function makeInput(name, type, bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
  let text = null;
  return Object.freeze({
    name: safeName(name),
    type: String(type ?? ''),
    size: bytes.length,
    bytes,
    text() {
      if (text === null) text = decodeText(bytes);
      return text;
    },
  });
}

/**
 * A file name safe to offer as a download: no folders, no control or reserved characters, not
 * empty, at most 120 characters (the extension kept).
 */
export function safeName(name) {
  let s = String(name ?? '').split(/[\\/]/).pop();
  s = s.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!s) s = 'file';
  if (s.length > 120) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, 120 - ext.length) + ext;
  }
  return s;
}

/** "photo.final.png" -> "photo.final" ; "README" -> "README" ; ".env" -> ".env" */
export function baseName(name) {
  const s = safeName(name);
  const dot = s.lastIndexOf('.');
  return dot > 0 ? s.slice(0, dot) : s;
}

/** The input's name with the output kind's extension: ("photo.png", 'jpeg') -> "photo.jpg". */
export function outputName(name, kindId) {
  const k = KINDS[kindId];
  const ext = k?.exts[0];
  return safeName(ext ? `${baseName(name)}.${ext}` : baseName(name));
}

/** The lower-case extension of a name, or ''. */
export function extensionOf(name) {
  const s = String(name ?? '');
  const dot = s.lastIndexOf('.');
  return dot > 0 && dot < s.length - 1 ? s.slice(dot + 1).toLowerCase() : '';
}

const startsWith = (bytes, sig, at = 0) => sig.every((b, i) => bytes[at + i] === b);
const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to));

// Formats built on zip that keep their own handling: an Excel workbook converts as data, and the
// rest stay plain files, as they were before archives could be opened.
const ZIP_BASED = new Set(['xlsx', 'xlsm', 'xltx', 'xltm', 'docx', 'docm', 'dotx', 'dotm', 'pptx', 'pptm', 'potx', 'ppsx', 'vsdx', 'odt', 'ods', 'odp', 'odg']);

/**
 * 'zip' or 'rar' when the bytes start like an archive, else null. The same signatures as
 * archiveFormat() in archive.js (which this file can't import), plus RAR 1.4 and older, so the
 * page can say plainly that those aren't supported.
 */
export function archiveKind(bytes) {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && ((bytes[2] === 3 && bytes[3] === 4) || (bytes[2] === 5 && bytes[3] === 6) || (bytes[2] === 7 && bytes[3] === 8))) return 'zip';
  if (ascii(bytes, 0, 6) === 'Rar!\x1a\x07' && (bytes[6] === 0 || (bytes[6] === 1 && bytes[7] === 0))) return 'rar';
  if (ascii(bytes, 0, 4) === 'RE~^') return 'rar';
  return null;
}

/**
 * What a file is: a KINDS id, from its first bytes where they're decisive (images, archives,
 * xlsx), else its extension, else a look at the text. 'any' for anything else.
 */
export function detectKind(name, bytes) {
  const ext = extensionOf(name);
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp';
  if (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a') return 'gif';
  if (ascii(bytes, 0, 2) === 'BM' && bytes.length > 26) return 'bmp';
  if (startsWith(bytes, [0, 0, 1, 0]) && bytes.length > 6 && bytes[4] + bytes[5] * 256 > 0) return 'ico';
  if (ascii(bytes, 4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(bytes, 8, 12))) return 'avif';
  const archive = archiveKind(bytes);
  if (archive === 'zip' && ZIP_BASED.has(ext)) return ext === 'xlsx' ? 'xlsx' : 'any';
  if (archive) return archive;

  for (const [id, k] of Object.entries(KINDS)) {
    if (id !== 'any' && k.group !== 'image' && k.group !== 'archive' && k.exts.includes(ext)) return k.binary || looksLikeText(bytes) ? id : 'any';
  }
  if (ext === 'svg' && looksLikeText(bytes)) return 'svg';
  if (!looksLikeText(bytes)) return 'any';

  const head = decodeText(bytes.subarray(0, 4096)).trimStart();
  if (/^<svg[\s>]/i.test(head) || (/^<\?xml/i.test(head) && /<svg[\s>]/i.test(head))) return 'svg';
  if (/^<\?xml[\s?]/i.test(head)) return 'xml';
  if (/^<!doctype html|^<html[\s>]/i.test(head)) return 'html';
  if (/^[[{]/.test(head)) return 'json';
  return 'txt';
}

const OPTION_ID = /^[a-z][a-zA-Z0-9]{0,30}$/;
const OPTION_TYPES = new Set(['select', 'number', 'checkbox', 'text', 'color']);

/**
 * An option is { id, label, type, default } plus, per type:
 *   select:   choices [{ value, label }] (default is one of the values)
 *   number:   min, max, step? (default within min..max); an empty box means the default
 *   checkbox: default true/false
 *   text:     maxLength (default a string no longer than that)
 *   color:    default '#rrggbb'
 * -> a list of problems (empty when fine).
 */
export function checkOption(o) {
  const bad = [];
  if (!o || typeof o !== 'object') return ['not an object'];
  if (!OPTION_ID.test(o.id ?? '')) bad.push(`bad id ${o.id}`);
  if (typeof o.label !== 'string' || !o.label) bad.push(`${o.id}: no label`);
  if (!OPTION_TYPES.has(o.type)) bad.push(`${o.id}: bad type ${o.type}`);
  if (o.type === 'select' && !(Array.isArray(o.choices) && o.choices.length && o.choices.some((c) => c.value === o.default))) bad.push(`${o.id}: default isn't a choice`);
  if (o.type === 'number' && !(Number.isFinite(o.min) && Number.isFinite(o.max) && o.min <= o.default && o.default <= o.max)) bad.push(`${o.id}: default outside min..max`);
  if (o.type === 'checkbox' && typeof o.default !== 'boolean') bad.push(`${o.id}: checkbox default must be true/false`);
  if (o.type === 'text' && !(Number.isInteger(o.maxLength) && typeof o.default === 'string' && o.default.length <= o.maxLength)) bad.push(`${o.id}: text needs maxLength`);
  if (o.type === 'color' && !/^#[0-9a-f]{6}$/i.test(o.default ?? '')) bad.push(`${o.id}: color default must be #rrggbb`);
  return bad;
}

/** Problems with a converter (empty when fine). */
export function checkConverter(c) {
  const bad = [];
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(c?.id ?? '')) return [`bad id ${c?.id}`];
  if (!GROUPS.includes(c.group)) bad.push(`${c.id}: bad group`);
  if (!Array.isArray(c.from) || !c.from.length || !c.from.every((k) => k in KINDS)) bad.push(`${c.id}: bad from`);
  if (!(c.to in KINDS)) bad.push(`${c.id}: bad to`);
  if (typeof c.label !== 'string' || !c.label) bad.push(`${c.id}: no label`);
  if (typeof c.hint !== 'string' || !/[.]$/.test(c.hint)) bad.push(`${c.id}: hint must be a sentence`);
  if (typeof c.run !== 'function') bad.push(`${c.id}: no run()`);
  const ids = new Set();
  for (const o of c.options ?? []) {
    for (const p of checkOption(o)) bad.push(`${c.id}: ${p}`);
    if (ids.has(o.id)) bad.push(`${c.id}: duplicate option ${o.id}`);
    ids.add(o.id);
  }
  return bad;
}

/**
 * Every option's value from what the page sent (strings from form fields, or real values),
 * falling back to the default for anything missing or wrong, and clamping numbers.
 */
export function readOptions(converter, raw = {}) {
  const out = {};
  for (const o of converter.options ?? []) {
    const v = raw?.[o.id];
    if (o.type === 'select') out[o.id] = o.choices.some((c) => c.value === v) ? v : o.default;
    else if (o.type === 'number') {
      const n = v === '' || v === null || v === undefined ? NaN : Number(v);
      out[o.id] = Number.isFinite(n) ? Math.min(o.max, Math.max(o.min, n)) : o.default;
    } else if (o.type === 'checkbox') out[o.id] = v === true || v === 'true' || v === 'on' ? true : v === false || v === 'false' || v === '' ? false : o.default;
    else if (o.type === 'text') out[o.id] = typeof v === 'string' ? v.slice(0, o.maxLength) : o.default;
    else if (o.type === 'color') out[o.id] = typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : o.default;
  }
  return out;
}

/**
 * Runs a converter on one input and fills in the output's name, MIME type and size. `asKind`
 * is the person's "Read it as" choice when the detected kind is wrong (a CSV saved as .txt).
 */
/**
 * Does this converter take this kind? from: ['any'] alone takes every kind (Base64, hex dump);
 * 'any' next to named kinds (['txt', 'any']) takes those plus files nothing recognised, so
 * "Fix encoding" is offered for a UTF-16 text file but never for a PNG.
 */
export function takesKind(converter, kind) {
  return converter.from.includes(kind) || (converter.from.length === 1 && converter.from[0] === 'any');
}

export async function convert(converter, input, rawOptions = {}, env = {}, asKind = null) {
  const k = asKind in KINDS ? asKind : detectKind(input.name, input.bytes);
  if (!takesKind(converter, k)) {
    throw new ConvertError(`${converter.label} needs ${converter.from.map((f) => KINDS[f].label).join(' or ')}, and this is ${KINDS[k].label}.`);
  }
  // env.kind: what the file was taken to be (detected, or the person's "Read it as" choice).
  const result = await converter.run(input, readOptions(converter, rawOptions), { ...env, kind: k });
  if (!result || !(result.bytes instanceof Uint8Array)) throw new Error(`${converter.id} returned no bytes`);
  if (converter.to === 'any' && !(typeof result.name === 'string' && typeof result.mime === 'string')) throw new Error(`${converter.id} decides its output but returned no name and mime`);
  const to = KINDS[converter.to];
  return {
    name: safeName(result.name ?? outputName(input.name, converter.to)),
    mime: result.mime ?? to.mime,
    bytes: result.bytes,
    size: result.bytes.length,
    notes: Array.isArray(result.notes) ? result.notes.map(String) : [],
  };
}

/** 1536 -> "1.5 KB" */
export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '?';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n;
  let u = -1;
  do {
    v /= 1024;
    u++;
  } while (v >= 1024 && u < units.length - 1);
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[u]}`;
}
