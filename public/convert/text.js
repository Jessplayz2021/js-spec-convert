// JS SPEC // CONVERT - text and document converters: Markdown, HTML, plain text, Base64, hex dumps,
// tidying text and fixing its encoding. Pure functions of the bytes; nothing leaves the device.

import { KINDS, ConvertError, detectKind, encodeText, baseName, safeName, extensionOf, formatBytes } from './core.js';
import { markdownToHtml, markdownToText } from './markdown.js';
import { htmlToText, htmlToMarkdown, htmlPage, escapeHtml } from './html-text.js';

const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hasUtf8Bom = (b) => b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
/** The kind the input was taken as: env.kind from convert() (honours "Read it as"), else detected. */
const inputKind = (input, env) => (env?.kind && env.kind in KINDS ? env.kind : detectKind(input.name, input.bytes));
/** The MIME type for text kept in its own kind; plain text when the kind has no text type of its own. */
const textMime = (k) => (k in KINDS && k !== 'any' && !KINDS[k].binary && KINDS[k].group !== 'image' ? KINDS[k].mime : k === 'svg' ? KINDS.svg.mime : 'text/plain');
const NOT_UTF8 = "Some characters couldn't be read. If the text looks wrong, try Fix text encoding first.";

/** The input as UTF-8 text (no byte-order mark), with a note if some of it wasn't readable. */
function readText(input, notes) {
  try {
    return FATAL_UTF8.decode(hasUtf8Bom(input.bytes) ? input.bytes.subarray(3) : input.bytes);
  } catch {
    notes.push(NOT_UTF8);
    return input.text();
  }
}

/** HTML as text: UTF-8, or the encoding its <meta charset> names. */
function readHtml(input, notes) {
  try {
    return FATAL_UTF8.decode(hasUtf8Bom(input.bytes) ? input.bytes.subarray(3) : input.bytes);
  } catch {
    const head = latin1(input.bytes.subarray(0, 4096));
    const label = /<meta[^>]*charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1];
    if (label) {
      try {
        return new TextDecoder(label).decode(input.bytes);
      } catch {
        /* an encoding this browser doesn't know: fall through */
      }
    }
    notes.push(NOT_UTF8);
    return input.text();
  }
}

/** Bytes -> string, one character per byte (true ISO-8859-1). */
function latin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return out;
}

// ---------------------------------------------------------------------------------------------
// Base64

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ENC = Uint8Array.from(B64, (c) => c.charCodeAt(0));
// 0-63 a digit, -1 not Base64, -2 whitespace (skipped), -3 padding.
const DEC = new Int8Array(256).fill(-1);
for (let i = 0; i < 64; i++) DEC[ENC[i]] = i;
DEC[0x2d] = 62; // '-' (URL-safe)
DEC[0x5f] = 63; // '_' (URL-safe)
for (const c of [9, 10, 11, 12, 13, 32]) DEC[c] = -2;
DEC[0x3d] = -3;

/**
 * Bytes -> Base64 as ASCII bytes, written straight into one buffer (no giant strings, no call-stack
 * limits). `wrap` puts a newline every that many characters, and one at the end.
 */
export function encodeBase64(bytes, { wrap = 0, prefix = '' } = {}) {
  const n = bytes.length;
  const chars = Math.ceil(n / 3) * 4;
  const breaks = wrap && chars ? Math.ceil(chars / wrap) : 0;
  const pre = encodeText(prefix);
  const out = new Uint8Array(pre.length + chars + breaks);
  out.set(pre);
  let o = pre.length;
  let col = 0;
  const put = (c) => {
    if (wrap && col === wrap) {
      out[o++] = 10;
      col = 0;
    }
    out[o++] = c;
    col++;
  };
  let i = 0;
  for (; i + 2 < n; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    put(ENC[v >> 18]);
    put(ENC[(v >> 12) & 63]);
    put(ENC[(v >> 6) & 63]);
    put(ENC[v & 63]);
  }
  if (i < n) {
    const v = (bytes[i] << 16) | ((i + 1 < n ? bytes[i + 1] : 0) << 8);
    put(ENC[v >> 18]);
    put(ENC[(v >> 12) & 63]);
    put(i + 1 < n ? ENC[(v >> 6) & 63] : 61);
    put(61);
  }
  if (breaks) out[o++] = 10;
  return o === out.length ? out : out.subarray(0, o);
}

function describeByte(bytes, at) {
  const b = bytes[at];
  if (b >= 0x21 && b < 0x7f) return `"${String.fromCharCode(b)}"`;
  if (b >= 0x80) {
    const ch = new TextDecoder().decode(bytes.subarray(at, at + 4))[0];
    if (ch && ch !== '\ufffd') return `"${ch}"`;
  }
  return 'a character';
}

/**
 * Base64 (standard or URL-safe, whitespace and missing padding tolerated) in bytes[from..to) ->
 * the decoded bytes. Throws ConvertError when it isn't Base64.
 */
export function decodeBase64(bytes, from = 0, to = bytes.length) {
  let count = 0;
  let padAt = -1;
  for (let k = from; k < to; k++) {
    const v = DEC[bytes[k]];
    if (v >= 0) {
      if (padAt >= 0) throw new ConvertError("This isn't valid Base64: there's more after the \"=\" that should end it.");
      count++;
    } else if (v === -3) {
      if (padAt < 0) padAt = k;
    } else if (v === -1) {
      throw new ConvertError(`This isn't valid Base64: it has ${describeByte(bytes, k)} where only letters, numbers, + and / belong.`);
    }
  }
  if (count === 0) throw new ConvertError("There's no Base64 in this file.");
  if (count % 4 === 1) throw new ConvertError("This Base64 is cut short or damaged, so it can't be decoded.");
  const out = new Uint8Array(Math.floor((count * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let k = from; k < to; k++) {
    const v = DEC[bytes[k]];
    if (v < 0) continue;
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

function percentDecodeBytes(bytes) {
  const out = new Uint8Array(bytes.length);
  let o = 0;
  const hex = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x25 && i + 2 < bytes.length && hex(bytes[i + 1]) >= 0 && hex(bytes[i + 2]) >= 0) {
      out[o++] = hex(bytes[i + 1]) * 16 + hex(bytes[i + 2]);
      i += 2;
    } else out[o++] = b;
  }
  return out.subarray(0, o);
}

// The kind a MIME type names (never a generic one: several kinds are application/octet-stream).
const kindForMime = (mime) =>
  mime === 'application/octet-stream' || mime === 'text/plain' ? (mime === 'text/plain' ? 'txt' : null) : (Object.keys(KINDS).find((id) => id !== 'any' && KINDS[id].mime === mime) ?? null);
const VALID_MIME = /^[\w.+-]+\/[\w.+-]+$/;
const isTextKind = (k) => k in KINDS && k !== 'any' && !KINDS[k].binary && KINDS[k].group !== 'image';

/** A name for decoded bytes: the original name if the Base64 file kept it ("photo.png.b64"). */
function decodedName(inputName, kind) {
  const base = baseName(inputName);
  const ext = extensionOf(base);
  if (ext && (kind === 'any' || kind === 'txt' || KINDS[kind].exts.includes(ext))) return base;
  if (kind === 'any') return `${base}.bin`;
  return `${ext ? baseName(base) : base}.${KINDS[kind].exts[0]}`;
}

// ---------------------------------------------------------------------------------------------
// Hex dump

/** The biggest file a hex dump takes (the dump is about four times the size). */
export const HEX_MAX_BYTES = 10 * 1024 * 1024;
const HEXD = '0123456789abcdef';

function hexDump(bytes, layout) {
  const lines = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const row = bytes.subarray(off, off + 16);
    let hex = '';
    let text = '';
    for (let k = 0; k < 16; k++) {
      if (k < row.length) {
        const b = row[k];
        hex += HEXD[b >> 4] + HEXD[b & 15];
        text += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.';
      } else if (layout === 'dump') hex += '  ';
      if (layout === 'dump' ? k % 2 === 1 : k < row.length - 1) hex += ' ';
    }
    lines.push(layout === 'dump' ? `${off.toString(16).padStart(8, '0')}: ${hex} ${text}` : hex);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

// ---------------------------------------------------------------------------------------------
// Encodings

const ENCODINGS = [
  { value: 'auto', label: 'Work it out' },
  { value: 'windows-1252', label: 'Windows Western (1252)' },
  { value: 'iso-8859-1', label: 'ISO-8859-1 (Latin-1)' },
  { value: 'utf-16le', label: 'UTF-16 little-endian' },
  { value: 'utf-16be', label: 'UTF-16 big-endian' },
  { value: 'macintosh', label: 'Mac Roman' },
  { value: 'utf-8', label: 'UTF-8' },
];
const labelOf = (enc) => ENCODINGS.find((e) => e.value === enc)?.label ?? enc;

/** What encoding the bytes are probably in: -> { enc, why } */
export function sniffEncoding(bytes) {
  if (hasUtf8Bom(bytes)) return { enc: 'utf-8', why: 'bom' };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { enc: 'utf-16le', why: 'bom' };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { enc: 'utf-16be', why: 'bom' };
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192) & ~1);
  const pairs = sample.length / 2;
  if (pairs >= 2) {
    let even = 0;
    let odd = 0;
    for (let i = 0; i < sample.length; i += 2) {
      if (sample[i] === 0) even++;
      if (sample[i + 1] === 0) odd++;
    }
    if (odd > pairs * 0.3 && even < pairs * 0.05) return { enc: 'utf-16le', why: 'zeros' };
    if (even > pairs * 0.3 && odd < pairs * 0.05) return { enc: 'utf-16be', why: 'zeros' };
  }
  try {
    FATAL_UTF8.decode(bytes);
    return { enc: 'utf-8', why: 'valid' };
  } catch {
    return { enc: 'windows-1252', why: 'guess' };
  }
}

function decodeAs(bytes, enc) {
  if (enc === 'iso-8859-1') return latin1(bytes);
  // TextDecoder drops a byte-order mark that matches the encoding.
  return new TextDecoder(enc).decode(bytes);
}

// ---------------------------------------------------------------------------------------------
// Tidy text

const TIDY_FROM = ['txt', 'md', 'html', 'csv', 'tsv', 'json', 'ndjson', 'yaml', 'sql', 'xml'].filter((k) => k in KINDS);

/** The line without trailing spaces, tabs and no-break spaces (a loop: "[ \t]+$" is quadratic on long runs). */
function trimTrailingBlanks(line) {
  let end = line.length;
  for (;;) {
    const c = line.charCodeAt(end - 1);
    if (end > 0 && (c === 32 || c === 9 || c === 0xa0)) end--;
    else break;
  }
  return end === line.length ? line : line.slice(0, end);
}

function expandTabs(line, size) {
  let out = '';
  let col = 0;
  for (const ch of line) {
    if (ch === '\t') {
      const w = size - (col % size);
      out += ' '.repeat(w);
      col += w;
    } else {
      out += ch;
      col++;
    }
  }
  return out;
}

function tidy(text, o) {
  const notes = [];
  const parts = text.split(/(\r\n|\r|\n)/);
  const target = o.lineEndings === 'lf' ? '\n' : o.lineEndings === 'crlf' ? '\r\n' : null;
  const seen = { '\n': 0, '\r\n': 0, '\r': 0 };
  for (let k = 1; k < parts.length; k += 2) seen[parts[k]]++;
  const size = o.tabs === 'keep' ? 0 : Number(o.tabs);
  let changedEol = 0;
  let trimmed = 0;
  let tabs = 0;
  for (let k = 0; k < parts.length; k += 2) {
    let line = parts[k];
    if (size && line.includes('\t')) {
      tabs += line.split('\t').length - 1;
      line = expandTabs(line, size);
    }
    if (o.trimTrailing) {
      const t = trimTrailingBlanks(line);
      if (t !== line) trimmed++;
      line = t;
    }
    parts[k] = line;
    if (target && k + 1 < parts.length && parts[k + 1] !== target) {
      parts[k + 1] = target;
      changedEol++;
    }
  }
  if (o.finalNewline && parts.some((p) => p !== '')) {
    let removed = 0;
    while (parts.length >= 3 && parts[parts.length - 1] === '' && parts[parts.length - 3] === '') {
      parts.length -= 2;
      removed++;
    }
    if (removed) notes.push(`Removed ${plural(removed, 'empty line')} at the end.`);
    if (parts[parts.length - 1] !== '') {
      const usual = target ?? (seen['\r\n'] > seen['\n'] ? '\r\n' : seen['\r'] > seen['\n'] ? '\r' : '\n');
      parts.push(usual, '');
      notes.push('Added a newline at the end.');
    }
  }
  const name = o.lineEndings === 'crlf' ? 'CRLF (Windows)' : 'LF';
  if (changedEol) notes.unshift(`Changed ${plural(changedEol, 'line ending')} to ${name}.`);
  if (trimmed) notes.push(`Trimmed trailing spaces from ${plural(trimmed, 'line')}.`);
  if (tabs) notes.push(`Turned ${plural(tabs, 'tab')} into spaces.`);
  if (!target && [seen['\n'], seen['\r\n'], seen['\r']].filter(Boolean).length > 1) {
    notes.push('This file mixes line ending styles. Choose LF or CRLF to make them all match.');
  }
  return { text: parts.join(''), notes };
}

// ---------------------------------------------------------------------------------------------
// The converters

const PAGE_OPTION = {
  id: 'page',
  label: 'Output',
  type: 'select',
  choices: [
    { value: 'full', label: 'A complete web page' },
    { value: 'fragment', label: 'Just the HTML, to paste into a page' },
  ],
  default: 'full',
};

const out = (text, notes = [], extra = {}) => ({ bytes: encodeText(text), notes, ...extra });

const list = [
  {
    id: 'text-md-to-html',
    group: 'text',
    from: ['md'],
    to: 'html',
    label: 'HTML',
    hint: 'A web page from Markdown, with any HTML in it shown as text and unsafe links left out.',
    options: [PAGE_OPTION, { id: 'remoteImages', label: 'Keep pictures from the web', type: 'checkbox', default: false }],
    async run(input, options) {
      const notes = [];
      const md = readText(input, notes);
      const r = markdownToHtml(md, { remoteImages: options.remoteImages });
      if (r.unsafe) notes.push(`Left out ${plural(r.unsafe, 'link or image', 'links or images')} that weren't safe. Only web, email and relative links are kept.`);
      if (r.remote) notes.push(`Left out ${plural(r.remote, 'picture')} from the web (their descriptions are kept), so opening the page tells no other site. Tick "Keep pictures from the web" to keep them.`);
      if (r.rawHtml) notes.push(`Showed ${plural(r.rawHtml, 'HTML tag')} as plain text, for safety.`);
      const html = options.page === 'full' ? htmlPage(r.title || baseName(input.name), r.html, { remoteImages: options.remoteImages }) : r.html;
      return out(html, notes);
    },
  },
  {
    id: 'text-md-to-txt',
    group: 'text',
    from: ['md'],
    to: 'txt',
    label: 'Plain text',
    hint: 'The Markdown without its markup, easy to read anywhere.',
    async run(input) {
      const notes = [];
      return out(markdownToText(readText(input, notes)), notes);
    },
  },
  {
    id: 'text-html-to-txt',
    group: 'text',
    from: ['html'],
    to: 'txt',
    label: 'Plain text',
    hint: 'The words on the page, without scripts, styles or tags.',
    options: [{ id: 'links', label: 'Show link addresses after their text', type: 'checkbox', default: false }],
    async run(input, options) {
      const notes = [];
      const text = htmlToText(readHtml(input, notes), { links: options.links });
      if (!text.trim()) notes.push('The page has no text to show.');
      return out(text, notes);
    },
  },
  {
    id: 'text-html-to-md',
    group: 'text',
    from: ['html'],
    to: 'md',
    label: 'Markdown',
    hint: 'Headings, links, lists, code and simple tables as Markdown.',
    async run(input) {
      const notes = [];
      const md = htmlToMarkdown(readHtml(input, notes));
      if (!md.trim()) notes.push('The page has no text to show.');
      return out(md, notes);
    },
  },
  {
    id: 'text-txt-to-html',
    group: 'text',
    from: ['txt'],
    to: 'html',
    label: 'HTML',
    hint: 'A simple web page showing the text exactly as written.',
    options: [
      {
        id: 'layout',
        label: 'Layout',
        type: 'select',
        choices: [
          { value: 'pre', label: 'Keep every line as it is' },
          { value: 'paragraphs', label: 'Paragraphs (split at blank lines)' },
        ],
        default: 'pre',
      },
    ],
    async run(input, options) {
      const notes = [];
      const text = readText(input, notes).replace(/\r\n?/g, '\n');
      let body;
      if (options.layout === 'paragraphs') {
        body = text
          .split(/\n[ \t]*\n/)
          .map((p) => p.replace(/^\n+/, '').trimEnd())
          .filter((p) => p.trim())
          .map((p) => `<p>${p.split('\n').map(escapeHtml).join('<br>\n')}</p>`)
          .join('\n');
      } else body = `<pre class="text">${escapeHtml(text.replace(/\n$/, ''))}</pre>`;
      return out(htmlPage(baseName(input.name), body), notes);
    },
  },
  {
    id: 'text-base64-encode',
    group: 'text',
    from: ['any'],
    to: 'b64',
    label: 'Base64',
    hint: 'Any file as Base64 text, or as a data: URL to paste into a page.',
    options: [
      {
        id: 'format',
        label: 'Format',
        type: 'select',
        choices: [
          { value: 'plain', label: 'Plain Base64' },
          { value: 'dataUrl', label: 'data: URL' },
        ],
        default: 'plain',
      },
      { id: 'wrap', label: 'Break lines every 76 characters', type: 'checkbox', default: false },
    ],
    async run(input, options, env = {}) {
      const notes = [];
      if (options.format === 'dataUrl') {
        const k = inputKind(input, env);
        let mime = k === 'any' ? (VALID_MIME.test(input.type) ? input.type.toLowerCase() : 'application/octet-stream') : KINDS[k].mime;
        if (isTextKind(k)) mime += ';charset=utf-8';
        if (options.wrap) notes.push("Data URLs aren't broken into lines, so they still work when pasted.");
        notes.push(`The data URL says it's ${mime.split(';')[0]}.`);
        return { bytes: encodeBase64(input.bytes, { prefix: `data:${mime};base64,` }), name: safeName(`${input.name}.txt`), mime: 'text/plain', notes };
      }
      return { bytes: encodeBase64(input.bytes, { wrap: options.wrap ? 76 : 0 }), name: safeName(`${input.name}.b64`), notes };
    },
  },
  {
    id: 'text-base64-decode',
    group: 'text',
    from: ['b64', 'txt'],
    to: 'any', // whatever the bytes turn out to be: run() returns name and mime
    label: 'Decode Base64',
    hint: 'Turns Base64 or a data: URL back into the file it came from.',
    async run(input) {
      const bytes = input.bytes;
      let from = hasUtf8Bom(bytes) ? 3 : 0;
      let to = bytes.length;
      while (from < to && DEC[bytes[from]] === -2) from++;
      while (to > from && DEC[bytes[to - 1]] === -2) to--;
      let data;
      let declared = '';
      const head = latin1(bytes.subarray(from, Math.min(to, from + 5))).toLowerCase();
      if (head === 'data:') {
        const comma = bytes.indexOf(0x2c, from);
        if (comma < 0 || comma > from + 1024) throw new ConvertError("This data: URL has no comma, so there's no data to decode.");
        const header = latin1(bytes.subarray(from + 5, comma));
        const parts = header.split(';').map((p) => p.trim());
        declared = parts[0].toLowerCase();
        const isB64 = parts.slice(1).some((p) => p.toLowerCase() === 'base64');
        let body = bytes.subarray(comma + 1, to);
        if (body.includes(0x25)) body = percentDecodeBytes(body);
        data = isB64 ? decodeBase64(body) : body.slice();
      } else {
        // Drop PEM armour lines ("-----BEGIN CERTIFICATE-----") if there are any.
        let body = bytes.subarray(from, to);
        if (body[0] === 0x2d && body[1] === 0x2d) {
          const text = latin1(body).replace(/^-----(?:BEGIN|END)[^\n]*-----\s*$/gm, '');
          body = Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
        }
        data = decodeBase64(body);
      }
      let kind = declared ? kindForMime(declared) : null;
      const sniffed = detectKind(baseName(input.name), data);
      if (!kind || (sniffed !== 'txt' && sniffed !== 'any' && sniffed !== kind && KINDS[sniffed].group === 'image')) kind = sniffed;
      const name = decodedName(input.name, kind);
      const mime = kind !== 'any' ? KINDS[kind].mime : VALID_MIME.test(declared) ? declared : 'application/octet-stream';
      const what = kind === 'any' ? (declared && VALID_MIME.test(declared) ? declared : 'a file this app can\'t name') : `a ${KINDS[kind].label}`;
      return { bytes: data, name, mime, notes: [`Decoded ${formatBytes(data.length)}. It looks like ${what}.`] };
    },
  },
  {
    id: 'text-hex-dump',
    group: 'text',
    from: ['any'],
    to: 'hex',
    label: 'Hex dump',
    hint: 'Every byte of a file in hexadecimal, for looking inside it.',
    options: [
      {
        id: 'layout',
        label: 'Layout',
        type: 'select',
        choices: [
          { value: 'dump', label: 'Offsets, hex and text (like xxd)' },
          { value: 'plain', label: 'Hex only' },
        ],
        default: 'dump',
      },
    ],
    async run(input, options) {
      if (input.bytes.length > HEX_MAX_BYTES) {
        throw new ConvertError(`Hex dumps take files up to ${formatBytes(HEX_MAX_BYTES)}, and this one is ${formatBytes(input.bytes.length)}.`);
      }
      const notes = input.bytes.length ? [] : ['The file is empty, so the dump is too.'];
      return { bytes: encodeText(hexDump(input.bytes, options.layout)), name: safeName(`${input.name}.hex`), notes };
    },
  },
  {
    id: 'text-tidy',
    group: 'text',
    from: TIDY_FROM,
    to: 'any', // the output keeps the input's name and type
    label: 'Tidy text',
    hint: 'Evens out line endings, trailing spaces, tabs and the end of the file.',
    options: [
      {
        id: 'lineEndings',
        label: 'Line endings',
        type: 'select',
        choices: [
          { value: 'keep', label: 'Leave as they are' },
          { value: 'lf', label: 'LF (Mac, Linux, the web)' },
          { value: 'crlf', label: 'CRLF (Windows)' },
        ],
        default: 'keep',
      },
      { id: 'trimTrailing', label: 'Trim spaces at the ends of lines', type: 'checkbox', default: true },
      {
        id: 'tabs',
        label: 'Tabs',
        type: 'select',
        choices: [
          { value: 'keep', label: 'Leave tabs' },
          { value: '2', label: 'Turn into 2 spaces' },
          { value: '4', label: 'Turn into 4 spaces' },
          { value: '8', label: 'Turn into 8 spaces' },
        ],
        default: 'keep',
      },
      { id: 'finalNewline', label: 'End with exactly one newline', type: 'checkbox', default: true },
      { id: 'stripBom', label: 'Remove the byte-order mark', type: 'checkbox', default: true },
    ],
    async run(input, options, env = {}) {
      const bytes = input.bytes;
      const bom = hasUtf8Bom(bytes);
      let text;
      try {
        text = FATAL_UTF8.decode(bom ? bytes.subarray(3) : bytes);
      } catch {
        throw new ConvertError("This file isn't UTF-8 text. Use Fix text encoding first, then tidy it.");
      }
      const r = tidy(text, options);
      const keepBom = bom && !options.stripBom;
      if (bom && options.stripBom) r.notes.push('Removed the byte-order mark.');
      if (!r.notes.length) r.notes.push('Nothing needed tidying.');
      return {
        bytes: encodeText(keepBom ? `\ufeff${r.text}` : r.text),
        name: input.name,
        mime: textMime(inputKind(input, env)),
        notes: r.notes,
      };
    },
  },
  {
    id: 'text-fix-encoding',
    group: 'text',
    from: [...TIDY_FROM, 'any'], // any text kind, plus files nothing recognised (a UTF-16 or Windows-1252 file often isn't valid UTF-8)
    to: 'any', // the output keeps the input's name and type
    label: 'Fix encoding (UTF-8)',
    hint: 'Rescues text saved in an older encoding, where accents show as \ufffd or odd symbols.',
    options: [
      { id: 'encoding', label: 'Read it as', type: 'select', choices: ENCODINGS, default: 'auto' },
      { id: 'bom', label: 'Add a byte-order mark (helps Excel)', type: 'checkbox', default: false },
    ],
    async run(input, options, env = {}) {
      const bytes = input.bytes;
      const notes = [];
      let enc = options.encoding;
      if (enc === 'auto') {
        const s = sniffEncoding(bytes);
        enc = s.enc;
        if (s.why === 'bom' && enc !== 'utf-8') notes.push(`Found a byte-order mark saying it's ${labelOf(enc)}.`);
        else if (s.why === 'zeros') notes.push(`It looks like ${labelOf(enc)}.`);
        else if (s.why === 'guess') notes.push(`It isn't UTF-8, so it was read as ${labelOf(enc)}, the most common older encoding.`);
      }
      let text;
      try {
        text = decodeAs(bytes, enc);
      } catch {
        throw new ConvertError(`This browser can't read ${labelOf(enc)}. Try another encoding.`);
      }
      if (enc === 'utf-8' && hasUtf8Bom(bytes)) text = text.replace(/^\ufeff/, '');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      const bad = (text.match(/\ufffd/g) ?? []).length;
      if (options.encoding === 'auto' && enc === 'utf-8') {
        const had = hasUtf8Bom(bytes);
        if (had === options.bom) notes.push("It's already UTF-8, so nothing changed.");
        else notes.push(had ? "It's already UTF-8. Removed its byte-order mark." : "It's already UTF-8. Added a byte-order mark.");
      } else {
        notes.push(`Read it as ${labelOf(enc)} and saved it as UTF-8${options.bom ? ' with a byte-order mark' : ''}.`);
      }
      if (bad) notes.push(`${plural(bad, 'character')} couldn't be read and show as \ufffd. Try a different encoding.`);
      const outBytes = encodeText(options.bom ? `\ufeff${text}` : text);
      // An old-encoding file is usually taken as 'any' (it isn't UTF-8): then look at the fixed text.
      const taken = inputKind(input, env);
      const k = taken === 'any' ? detectKind(input.name, outBytes) : taken;
      return { bytes: outBytes, name: input.name, mime: textMime(k), notes };
    },
  },
];

const TOO_BIG = 'This file is too big or too deeply nested to convert.';

/** The converter, with "out of stack or memory" (a RangeError) turned into a plain-words refusal. */
export function withPlainErrors(c) {
  return {
    ...c,
    async run(input, options, env) {
      try {
        return await c.run(input, options, env);
      } catch (e) {
        if (e instanceof RangeError) throw new ConvertError(TOO_BIG);
        throw e;
      }
    },
  };
}

export const converters = list.map(withPlainErrors);
