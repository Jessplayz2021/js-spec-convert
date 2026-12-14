// JS SPEC // CONVERT - YAML. toYaml writes any JSON value as block-style YAML that YAML 1.1 and
// 1.2 readers both read back the same (so "yes", "no", "on", "007" and "1e5" get quotes).
// parseYaml reads the common block-style subset: maps, lists, plain and quoted scalars, comments,
// | and > blocks, and one-line [a, b] / {a: 1} lists. Anchors, aliases, tags, complex keys,
// nested or multi-line flow lists and multi-line quoted text are refused, not guessed.

import { ConvertError } from './core.js';

// ---------------------------------------------------------------------------------------------
// Writing

const isRaw = (v) => typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Sets o[k] even when k is "__proto__". */
export function setKey(o, k, v) {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  else o[k] = v;
}

// Characters YAML can't hold as they are (or that 1.1 readers take as line breaks).
const UNPRINTABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const RESERVED = /^(?:~|null|true|false|yes|no|on|off|y|n|=|<<)$/i;
const NUMBERISH = /^[-+]?(?:[0-9][0-9_,:]*(?:\.[0-9_]*)?(?:e[-+]?[0-9]+)?|\.[0-9][0-9_]*(?:e[-+]?[0-9]+)?|0x[0-9a-f_]+|0o[0-7_]+|0b[01_]+|\.inf|\.nan)$/i;
const DATEISH = /^\d{4}-\d\d?-\d\d?(?:$|[Tt\s])/;

function needsQuotes(s) {
  return (
    s === '' ||
    /^\s|\s$/.test(s) ||
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(s) ||
    /:\s|:$|\s#|\t|\n|\r/.test(s) ||
    RESERVED.test(s) ||
    NUMBERISH.test(s) ||
    DATEISH.test(s) ||
    UNPRINTABLE.test(s)
  );
}

const hex4 = (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
function doubleQuoted(s) {
  // JSON's escapes are all valid YAML; YAML also wants DEL, C1 controls, BOM and the Unicode line
  // and paragraph separators escaped.
  return JSON.stringify(s).replace(/[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g, hex4);
}

function scalarText(s) {
  return needsQuotes(s) ? doubleQuoted(s) : s;
}

// A multi-line string that a | block keeps exactly: no CR or unprintables, the first line not
// starting with a space, no whitespace-only lines, at most one line break at the end.
function literalOk(s) {
  if (!s.includes('\n') || s.includes('\r') || UNPRINTABLE.test(s)) return false;
  if (/^[ \t]/.test(s) || s.startsWith('\n')) return false;
  if (/\n\n$/.test(s)) return false;
  if (/(^|\n)[ \t]+(\n|$)/.test(s)) return false;
  return true;
}

function scalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? (Object.is(v, -0) ? '0' : String(v)) : 'null';
  if (typeof v === 'bigint') return String(v);
  if (isRaw(v)) return JSON.stringify(v);
  return scalarText(String(v));
}

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !isRaw(v);
const pad = (n) => ' '.repeat(n);

function pushLiteral(out, head, s, ind) {
  const chomp = s.endsWith('\n') ? '' : '-';
  out.push(`${head}|${chomp}`);
  const body = chomp ? s : s.slice(0, -1);
  const p = pad(ind);
  for (const line of body.split('\n')) out.push(line ? p + line : '');
}

// Writes v as a block node whose lines sit at indent `ind`; the first line starts with
// `first` (exactly `ind` characters long) instead of spaces, which is how "- key: v" happens.
function writeNode(v, ind, out, first) {
  if (Array.isArray(v) && v.length) {
    for (let k = 0; k < v.length; k++) writeItem(v[k], ind + 2, out, `${k ? pad(ind) : first}- `);
  } else if (isMap(v) && Object.keys(v).length) {
    let k = 0;
    for (const key of Object.keys(v)) writeAfterKey(v[key], ind, out, `${k++ ? pad(ind) : first}${scalarText(key)}:`);
  } else if (typeof v === 'string' && literalOk(v)) {
    pushLiteral(out, first, v, ind + 2);
  } else {
    out.push(first + (Array.isArray(v) ? '[]' : isMap(v) ? '{}' : scalar(v)));
  }
}

function writeItem(item, ind, out, prefix) {
  if ((Array.isArray(item) && item.length) || (isMap(item) && Object.keys(item).length)) writeNode(item, ind, out, prefix);
  else if (typeof item === 'string' && literalOk(item)) pushLiteral(out, prefix, item, ind);
  else out.push(prefix + (Array.isArray(item) ? '[]' : isMap(item) ? '{}' : scalar(item)));
}

function writeAfterKey(v, ind, out, head) {
  if ((Array.isArray(v) && v.length) || (isMap(v) && Object.keys(v).length)) {
    out.push(head);
    writeNode(v, ind + 2, out, pad(ind + 2));
  } else if (typeof v === 'string' && literalOk(v)) pushLiteral(out, `${head} `, v, ind + 2);
  else out.push(`${head} ${Array.isArray(v) ? '[]' : isMap(v) ? '{}' : scalar(v)}`);
}

/** Any JSON value -> YAML text (ending in a line break). */
export function toYaml(value) {
  const out = [];
  writeNode(value, 0, out, '');
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// Reading

const fail = (no, msg) => new ConvertError(`Line ${no}: ${msg}`);

function resolvePlain(s) {
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (/^[-+]?(?:0|[1-9][0-9]*)$/.test(s)) return s.replace(/^[-+]/, '').length <= 15 ? Number(s) : s;
  if (/^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*|[0-9]+(?:\.[0-9]*)?[eE][-+]?[0-9]+)$/.test(s) && !/^[-+]?0[0-9]/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : s;
  }
  if (/^0x[0-9a-fA-F]+$/.test(s) && s.length <= 15) return parseInt(s.slice(2), 16);
  if (/^0o[0-7]+$/.test(s) && s.length <= 17) return parseInt(s.slice(2), 8);
  return s;
}

const ESCAPES = { 0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\u0085', _: '\u00a0', L: '\u2028', P: '\u2029' };

// A quoted scalar starting at s[0]; -> { value, end } (end just past the closing quote).
function readQuoted(s, no) {
  const q = s[0];
  let out = '';
  let i = 1;
  for (;;) {
    if (i >= s.length) throw fail(no, 'quoted text that runs over several lines isn\'t supported; keep it on one line or use a | block.');
    const c = s[i];
    if (q === "'") {
      if (c === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return { value: out, end: i + 1 };
      }
      out += c;
      i++;
      continue;
    }
    if (c === '"') return { value: out, end: i + 1 };
    if (c !== '\\') {
      out += c;
      i++;
      continue;
    }
    const e = s[i + 1];
    if (e in ESCAPES) {
      out += ESCAPES[e];
      i += 2;
      continue;
    }
    const len = e === 'x' ? 2 : e === 'u' ? 4 : e === 'U' ? 8 : 0;
    const h = s.slice(i + 2, i + 2 + len);
    if (!len || h.length !== len || !/^[0-9a-fA-F]+$/.test(h)) throw fail(no, `"\\${e ?? ''}" isn't a known escape in quoted text.`);
    const cp = parseInt(h, 16);
    if (cp > 0x10ffff) throw fail(no, `"\\${e}${h}" isn't a real character.`);
    out += String.fromCodePoint(cp);
    i += 2 + len;
  }
}

// Text before a comment (a # at the start or after a space), outside quotes, trimmed.
function stripComment(s) {
  const m = /(^|\s)#/.exec(s);
  return (m ? s.slice(0, m.index) : s).trim();
}

function checkIndicators(s, no) {
  if (/^[&*]/.test(s)) throw fail(no, 'anchors and aliases (& and *) aren\'t supported; write the value out in full.');
  if (/^!/.test(s)) throw fail(no, 'tags (values starting with !) aren\'t supported.');
  if (/^[@`]/.test(s)) throw fail(no, `a value can't start with ${s[0]} unless it's in quotes.`);
}

// A one-line value: quoted, [flow], {flow} or plain.
function readInline(raw, no) {
  const s = raw.trim();
  if (s[0] === '"' || s[0] === "'") {
    const { value, end } = readQuoted(s, no);
    const rest = s.slice(end).trim();
    if (rest && !rest.startsWith('#')) throw fail(no, 'unexpected text after the closing quote.');
    return value;
  }
  if (s[0] === '[' || s[0] === '{') return readFlow(s, no);
  const t = stripComment(s);
  checkIndicators(t, no);
  if (/:\s/.test(t) || t.endsWith(':')) throw fail(no, 'a value can\'t contain ": " unless it\'s in quotes.');
  return resolvePlain(t);
}

// Splits flow text on commas outside quotes; nested brackets are refused.
function readFlow(s, no) {
  const open = s[0];
  const close = open === '[' ? ']' : '}';
  const items = [];
  let cur = '';
  let i = 1;
  let closed = false;
  while (i < s.length) {
    const c = s[i];
    if (c === '"' || c === "'") {
      const { end } = readQuoted(s.slice(i), no);
      cur += s.slice(i, i + end);
      i += end;
      continue;
    }
    if (c === '[' || c === '{') throw fail(no, 'lists inside [ ] or { } aren\'t supported; use the indented style.');
    if (c === ']' || c === '}') {
      if (c !== close) throw fail(no, `"${c}" doesn't match the "${open}" it closes.`);
      closed = true;
      i++;
      break;
    }
    if (c === ',') {
      items.push(cur);
      cur = '';
    } else cur += c;
    i++;
  }
  if (!closed) throw fail(no, `a ${open} ${close} list that runs over several lines isn't supported; put it on one line or use the indented style.`);
  const after = s.slice(i).trim();
  if (after && !after.startsWith('#')) throw fail(no, `unexpected text after "${close}".`);
  if (cur.trim() || items.length) items.push(cur);
  if (items.length && !items[items.length - 1].trim()) items.pop(); // [a, b,]
  const scalarOf = (t) => {
    const v = t.trim();
    if (!v) throw fail(no, 'an empty item in a [ ] or { } list.');
    if (v[0] === '"' || v[0] === "'") {
      const { value, end } = readQuoted(v, no);
      if (v.slice(end).trim()) throw fail(no, 'unexpected text after the closing quote.');
      return value;
    }
    checkIndicators(v, no);
    return resolvePlain(v);
  };
  if (open === '[') return items.map(scalarOf);
  const obj = {};
  for (const item of items) {
    const kv = splitKey(item.trim(), no);
    if (!kv) throw fail(no, `"${item.trim()}" in { } needs to be "key: value".`);
    if (hasOwn(obj, kv.key)) throw fail(no, `the key "${kv.key}" appears twice.`);
    setKey(obj, kv.key, kv.rest.trim() ? scalarOf(kv.rest) : null);
  }
  return obj;
}

// "key: rest" -> { key, rest } ; anything else -> null.
function splitKey(text, no) {
  if (text[0] === '"' || text[0] === "'") {
    let q;
    try {
      q = readQuoted(text, no);
    } catch {
      return null;
    }
    const m = /^\s*:(?=\s|$)/.exec(text.slice(q.end));
    return m ? { key: q.value, rest: text.slice(q.end + m[0].length) } : null;
  }
  if (text.startsWith('? ') || text === '?') throw fail(no, 'complex keys (starting with ?) aren\'t supported.');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) return null;
    if (c === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      const key = text.slice(0, i).trim();
      if (!key) return null;
      if (/^[[{]/.test(key)) throw fail(no, '[ ] or { } as a key isn\'t supported.');
      checkIndicators(key, no);
      if (key === '<<') throw fail(no, 'merge keys (<<) aren\'t supported.');
      return { key, rest: text.slice(i + 1) };
    }
  }
  return null;
}

const MAX_DEPTH = 500;
const MORE_INDENTED = 'this line is indented more than expected (text that runs over several lines needs quotes or a | block).';
const isDash =(t) => t === '-' || t.startsWith('- ') || t.startsWith('-\t');

class Reader {
  constructor(text) {
    this.raw = text.split(/\r\n|\r|\n/);
    this.lines = this.raw.map((r, k) => {
      const indent = r.length - r.replace(/^ +/, '').length;
      const rest = r.slice(indent).trimEnd();
      return { no: k + 1, indent, text: rest, blank: rest === '' || rest[0] === '#' };
    });
    this.i = 0;
    this.depth = 0;
  }

  // The next line with content (skipping blanks and comments), or null at the end.
  peek() {
    while (this.i < this.lines.length) {
      const ln = this.lines[this.i];
      if (!ln.blank) {
        if (ln.text[0] === '\t') throw fail(ln.no, 'indentation uses a tab; YAML needs spaces.');
        if (ln.indent === 0 && (ln.text === '---' || ln.text.startsWith('--- ') || ln.text === '...')) return { ...ln, marker: true };
        return ln;
      }
      this.i++;
    }
    return null;
  }

  // Any node whose lines are indented at least minIndent.
  block(minIndent) {
    const ln = this.peek();
    if (!ln || ln.marker || ln.indent < minIndent) return null;
    if (this.depth >= MAX_DEPTH) throw fail(ln.no, `the data is nested more than ${MAX_DEPTH} levels deep, which isn't supported.`);
    this.depth++;
    try {
      if (isDash(ln.text)) return this.seq(ln.indent);
      if (splitKey(ln.text, ln.no)) return this.map(ln.indent);
      this.i++;
      return this.value(ln.text, minIndent - 1, ln.no);
    } finally {
      this.depth--;
    }
  }

  // A value written after "key:" or "- " (or alone on a line). `parent` is the indent of the
  // line that owns it.
  value(text, parent, no) {
    const t = text.trim();
    if (t[0] === '|' || t[0] === '>') return this.blockScalar(t, parent, no);
    return readInline(t, no);
  }

  map(indent) {
    const obj = {};
    for (;;) {
      const ln = this.peek();
      if (!ln || ln.marker || ln.indent < indent) break;
      if (ln.indent > indent) throw fail(ln.no, MORE_INDENTED);
      if (isDash(ln.text)) throw fail(ln.no, 'a list item where a "key: value" was expected.');
      const kv = splitKey(ln.text, ln.no);
      if (!kv) throw fail(ln.no, 'expected "key: value".');
      if (hasOwn(obj, kv.key)) throw fail(ln.no, `the key "${kv.key}" appears twice.`);
      this.i++;
      let v;
      if (stripComment(kv.rest) === '') {
        const next = this.peek();
        if (next && !next.marker && next.indent > indent) v = this.block(indent + 1);
        else if (next && !next.marker && next.indent === indent && isDash(next.text)) v = this.seq(indent);
        else v = null;
      } else v = this.value(kv.rest, indent, ln.no);
      setKey(obj, kv.key, v);
    }
    return obj;
  }

  seq(indent) {
    const arr = [];
    for (;;) {
      const ln = this.peek();
      if (!ln || ln.marker || ln.indent !== indent || !isDash(ln.text)) {
        if (ln && !ln.marker && ln.indent > indent) throw fail(ln.no, MORE_INDENTED);
        break;
      }
      const after = ln.text.slice(1);
      const lead = after.length - after.replace(/^[ \t]+/, '').length;
      const rest = after.slice(lead);
      if (rest === '' || rest[0] === '#') {
        this.i++;
        const next = this.peek();
        arr.push(next && !next.marker && next.indent > indent ? this.block(indent + 1) : null);
      } else {
        // "- rest": read rest as if it were its own line, indented past the dash.
        this.lines[this.i] = { no: ln.no, indent: indent + 1 + lead, text: rest, blank: false };
        arr.push(this.block(indent + 1));
      }
    }
    return arr;
  }

  blockScalar(header, parent, no) {
    const m = /^([|>])(?:([1-9])([-+])?|([-+])([1-9])?)?\s*(?:#.*)?$/.exec(header);
    if (!m) throw fail(no, `"${header}" isn't a block header YAML understands.`);
    const folded = m[1] === '>';
    const chomp = m[3] || m[4] || '';
    const explicit = Number(m[2] || m[5] || 0);
    let indent = explicit ? Math.max(parent, 0) + explicit : -1;
    const body = [];
    let k = this.i;
    for (; k < this.raw.length; k++) {
      const r = this.raw[k];
      if (/^\s*$/.test(r)) {
        body.push(indent >= 0 && r.length > indent ? r.slice(indent) : '');
        continue;
      }
      const lead = r.length - r.replace(/^ +/, '').length;
      if (indent < 0) {
        if (lead <= parent) break;
        indent = lead;
      }
      if (lead < indent) break;
      body.push(r.slice(indent));
    }
    this.i = k;
    let trailing = 0;
    while (body.length && body[body.length - 1].trim() === '') {
      body.pop();
      trailing++;
    }
    let text;
    if (!folded) text = body.join('\n');
    else {
      text = '';
      let empties = 0;
      let prevMore = false;
      let started = false;
      for (const line of body) {
        if (line === '' || /^\s*$/.test(line)) {
          empties++;
          continue;
        }
        const more = line[0] === ' ' || line[0] === '\t';
        if (!started) text = '\n'.repeat(empties) + line;
        else if (more || prevMore) text += `\n${'\n'.repeat(empties)}${line}`;
        else text += (empties ? '\n'.repeat(empties) : ' ') + line;
        started = true;
        prevMore = more;
        empties = 0;
      }
    }
    if (!body.length) return chomp === '+' ? '\n'.repeat(trailing) : '';
    if (chomp === '-') return text;
    if (chomp === '+') return `${text}\n${'\n'.repeat(trailing)}`;
    return `${text}\n`;
  }
}

/** YAML text (the block-style subset) -> a JSON value. Throws ConvertError with a line number. */
export function parseYaml(text) {
  const r = new Reader(text);
  // Directives and a document start.
  for (let ln = r.peek(); ln; ln = r.peek()) {
    if (ln.indent === 0 && ln.text.startsWith('%')) {
      if (/^%TAG\b/.test(ln.text)) throw fail(ln.no, 'tags (%TAG) aren\'t supported.');
      r.i++;
      continue;
    }
    break;
  }
  const start = r.peek();
  let value = null;
  if (start?.marker && start.text !== '...') {
    const rest = start.text.slice(3).trim();
    r.i++;
    if (rest && !rest.startsWith('#')) value = r.value(rest, -1, start.no);
    else value = r.block(0);
  } else if (start && !start.marker) value = r.block(0);
  const after = r.peek();
  if (after) {
    if (after.marker && after.text === '...') {
      r.i++;
      const more = r.peek();
      if (more) throw fail(more.no, 'this file holds more than one YAML document; split them into separate files first.');
    } else if (after.marker) throw fail(after.no, 'this file holds more than one YAML document; split them into separate files first.');
    else throw fail(after.no, 'this line doesn\'t fit with the lines above it (check its indentation).');
  }
  return value;
}
