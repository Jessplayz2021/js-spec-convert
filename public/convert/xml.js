// JS SPEC // CONVERT - XML, with our own small tokenizer (no DOMParser, so it runs in Node too).
//
//   decodeXmlBytes(bytes) -> { text, notes }   (honours a UTF-16 BOM or an encoding="..." label)
//   parseXml(text) -> element tree { name, attrs: [[k, v]], children: [element | string], pos }
//   xmlToJson(root) -> { [root.name]: value }   attributes "@name", mixed text "#text",
//                                               repeated children become arrays
//   xmlRows(root) -> { rows: [object], name, notes } | null   (repeated same-named elements)
//   jsonToXml(value) / tableToXml(columns, rows) -> { text, notes }
//
// DOCTYPE and ENTITY declarations are refused (no entity expansion at all, so no XXE and no
// "billion laughs"); only the five built-in entities and numeric references are decoded.

import { ConvertError } from './core.js';
import { setKey } from './yaml.js';

const isRaw = (v) => typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(v);

function lineAt(text, pos) {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < pos; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** XML bytes -> text, by BOM, then the declaration's encoding, else UTF-8. */
export function decodeXmlBytes(bytes) {
  const notes = [];
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), notes };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), notes };
  const head = String.fromCharCode(...bytes.subarray(0, 200));
  const label = /^(?:\xef\xbb\xbf)?<\?xml[^>]*\bencoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1]?.toLowerCase();
  let text;
  if (label && !/^(utf-?8|us-ascii|ascii)$/.test(label)) {
    try {
      text = new TextDecoder(label).decode(bytes);
    } catch {
      notes.push(`This file says it uses "${label}", which isn't known here, so it was read as UTF-8; some characters may look wrong.`);
    }
  }
  text ??= new TextDecoder('utf-8').decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, notes };
}

const NAME = /^[A-Za-z_:\u00c0-\uffff][\w.:\-\u00b7-\uffff]*/;
const ENTITY = /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z_][\w.-]*))?;?/g;
const BUILT_IN = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(s, text, at) {
  if (!s.includes('&')) return s;
  return s.replace(ENTITY, (m, hex, dec, name, off) => {
    const where = () => `Line ${lineAt(text, at + off)}`;
    if (!m.endsWith(';') || m === '&;') throw new ConvertError(`${where()}: a "&" on its own isn't allowed in XML; write it as &amp;.`);
    if (name) {
      if (name in BUILT_IN) return BUILT_IN[name];
      throw new ConvertError(`${where()}: "&${name};" isn't one of XML's built-in entities, and declared entities aren't supported.`);
    }
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (!(cp > 0 && cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) throw new ConvertError(`${where()}: "${m}" isn't a real character.`);
    return String.fromCodePoint(cp);
  });
}

/** XML text -> the root element. Throws ConvertError with a line number when it's malformed. */
export function parseXml(text) {
  const n = text.length;
  const stack = [];
  let root = null;
  let i = 0;
  const err = (pos, msg) => new ConvertError(`Line ${lineAt(text, pos)}: ${msg}`);
  const addText = (s, at) => {
    if (!stack.length) {
      if (s.trim()) throw err(at, 'there is text outside the main element.');
      return;
    }
    const kids = stack[stack.length - 1].children;
    if (typeof kids[kids.length - 1] === 'string') kids[kids.length - 1] += s;
    else kids.push(s);
  };
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      addText(decodeEntities(text.slice(i), text, i), i);
      break;
    }
    if (lt > i) addText(decodeEntities(text.slice(i, lt), text, i), i);
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end === -1) throw err(lt, 'a comment (<!--) is never closed.');
      i = end + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end === -1) throw err(lt, 'a CDATA section is never closed.');
      if (!stack.length) throw err(lt, 'there is text outside the main element.');
      addText(text.slice(lt + 9, end), lt);
      i = end + 3;
    } else if (/^<!DOCTYPE/i.test(text.slice(lt, lt + 9))) {
      throw err(lt, "this XML has a DOCTYPE, which can declare entities that expand into huge or private data, so it isn't read. Remove the <!DOCTYPE ...> part and try again.");
    } else if (text.startsWith('<!ENTITY', lt)) {
      throw err(lt, "entity declarations (<!ENTITY) aren't supported.");
    } else if (text.startsWith('<!', lt)) {
      throw err(lt, `"${text.slice(lt, lt + 12).split(/\s/)[0]}" isn't something this reader understands.`);
    } else if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end === -1) throw err(lt, 'a "<?" instruction is never closed.');
      i = end + 2;
    } else if (text[lt + 1] === '/') {
      const m = NAME.exec(text.slice(lt + 2, lt + 2 + 1024));
      const end = text.indexOf('>', lt);
      if (!m || end === -1 || text.slice(lt + 2 + m[0].length, end).trim()) throw err(lt, 'a closing tag is broken.');
      const top = stack.pop();
      if (!top) throw err(lt, `</${m[0]}> closes an element that was never opened.`);
      if (top.name !== m[0]) throw err(lt, `</${m[0]}> closes <${top.name}> (opened on line ${lineAt(text, top.pos)}); the names should match.`);
      i = end + 1;
    } else {
      const m = NAME.exec(text.slice(lt + 1, lt + 1 + 1024));
      if (!m) throw err(lt, 'a "<" that doesn\'t start a tag; write it as &lt;.');
      const el = { name: m[0], attrs: [], children: [], pos: lt };
      let j = lt + 1 + m[0].length;
      let selfClosing = false;
      const names = new Set();
      for (;;) {
        while (j < n && /\s/.test(text[j])) j++;
        if (j >= n) throw err(lt, `the tag <${el.name}> is never finished (no ">").`);
        if (text[j] === '>') {
          j++;
          break;
        }
        if (text.startsWith('/>', j)) {
          j += 2;
          selfClosing = true;
          break;
        }
        const an = NAME.exec(text.slice(j, j + 1024));
        if (!an || !/\s/.test(text[j - 1])) throw err(j, `the tag <${el.name}> has something odd in it.`);
        j += an[0].length;
        while (j < n && /\s/.test(text[j])) j++;
        if (text[j] !== '=') throw err(j, `the attribute "${an[0]}" in <${el.name}> needs ="a value".`);
        j++;
        while (j < n && /\s/.test(text[j])) j++;
        const q = text[j];
        if (q !== '"' && q !== "'") throw err(j, `the value of "${an[0]}" in <${el.name}> needs quotes.`);
        const close = text.indexOf(q, j + 1);
        if (close === -1) throw err(j, `the value of "${an[0]}" in <${el.name}> is never closed.`);
        const rawValue = text.slice(j + 1, close);
        if (rawValue.includes('<')) throw err(j, `the value of "${an[0]}" in <${el.name}> contains "<"; write it as &lt;.`);
        if (names.has(an[0])) throw err(j, `<${el.name}> has the attribute "${an[0]}" twice.`);
        names.add(an[0]);
        el.attrs.push([an[0], decodeEntities(rawValue, text, j + 1).replace(/[\t\n\r]/g, ' ')]);
        j = close + 1;
      }
      if (stack.length) stack[stack.length - 1].children.push(el);
      else if (root) throw err(lt, `there is a second main element <${el.name}>; XML allows only one.`);
      else root = el;
      if (!selfClosing) stack.push(el);
      i = j;
    }
  }
  if (stack.length) {
    const open = stack[stack.length - 1];
    throw new ConvertError(`Line ${lineAt(text, open.pos)}: <${open.name}> is never closed.`);
  }
  if (!root) throw new ConvertError("This XML has no elements in it.");
  return root;
}

const elementsOf = (el) => el.children.filter((c) => typeof c !== 'string');
const textOf = (el) => el.children.filter((c) => typeof c === 'string').join('');

/** An element's value: text alone, or an object of "@attributes", children and "#text". */
export function elementValue(el) {
  const kids = elementsOf(el);
  const text = textOf(el);
  if (!el.attrs.length && !kids.length) return text;
  const obj = {};
  for (const [k, v] of el.attrs) setKey(obj, `@${k}`, v);
  const counts = new Map();
  for (const k of kids) counts.set(k.name, (counts.get(k.name) ?? 0) + 1);
  for (const k of kids) {
    const v = elementValue(k);
    if (counts.get(k.name) > 1) {
      if (!Object.prototype.hasOwnProperty.call(obj, k.name)) setKey(obj, k.name, []);
      obj[k.name].push(v);
    } else setKey(obj, k.name, v);
  }
  if (text.trim()) setKey(obj, '#text', kids.length ? text.trim() : text);
  return obj;
}

/** The whole document as JSON: { rootName: value }. */
export function xmlToJson(root) {
  const out = {};
  setKey(out, root.name, elementValue(root));
  return out;
}

/**
 * The rows of a table-shaped document: the biggest run of same-named elements (going down
 * through single wrappers). Each row is an object. null when nothing repeats.
 */
export function xmlRows(root) {
  const notes = [];
  const rowOf = (el) => {
    const v = elementValue(el);
    if (typeof v !== 'string') return v;
    const o = {};
    setKey(o, el.name, v);
    return o;
  };
  let el = root;
  for (;;) {
    const kids = elementsOf(el);
    if (!kids.length) return null;
    if (kids.length === 1) {
      if (elementsOf(kids[0]).length) {
        el = kids[0];
        continue;
      }
      return { rows: [rowOf(kids[0])], name: kids[0].name, notes };
    }
    const groups = new Map();
    for (const k of kids) {
      if (!groups.has(k.name)) groups.set(k.name, []);
      groups.get(k.name).push(k);
    }
    let best = null;
    for (const g of groups.values()) if (!best || g.length > best.length) best = g;
    if (groups.size > 1) {
      if (best.length < 2) return null;
      const left = kids.length - best.length;
      notes.push(`The ${best.length} <${best[0].name}> elements became the rows; ${left} other element${left === 1 ? ' was' : 's were'} left out.`);
    }
    return { rows: best.map(rowOf), name: best[0].name, notes };
  }
}

// ---------------------------------------------------------------------------------------------
// Writing

const FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** A valid XML element name made from any text ("first name" -> "first_name", "1st" -> "_1st"). */
export function xmlName(s) {
  let name = String(s).replace(/[^\w.\-\u00b7\u00c0-\ud7ff\uf900-\ufffd]/g, '_');
  if (!/^[A-Za-z_\u00c0-\ud7ff\uf900-\ufffd]/.test(name)) name = `_${name}`;
  if (/^xml/i.test(name)) name = `_${name}`;
  return name;
}

class XmlWriter {
  constructor() {
    this.out = ['<?xml version="1.0" encoding="UTF-8"?>'];
    this.stripped = 0;
    this.renamed = new Set();
  }
  clean(s) {
    const c = s.replace(FORBIDDEN, '');
    if (c !== s) this.stripped++;
    return c;
  }
  text(s) {
    return this.clean(s).replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;')).replace(/\r/g, '&#13;');
  }
  attr(s) {
    return this.clean(s).replace(/[&<>"\t\n\r]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\t': '&#9;', '\n': '&#10;', '\r': '&#13;' })[c]);
  }
  // <name original="..."> when the name had to change.
  open(key, extra = '') {
    const name = xmlName(key);
    if (name !== key) this.renamed.add(key);
    return { name, head: `<${name}${name !== key ? ` original="${this.attr(String(key))}"` : ''}${extra}` };
  }
  notes() {
    const notes = [];
    const renamed = this.renamed.size;
    if (renamed) notes.push(`${renamed} name${renamed === 1 ? " wasn't a valid XML name, so it was" : "s weren't valid XML names, so they were"} changed; the original is kept in an "original" attribute.`);
    if (this.stripped) notes.push(`${this.stripped} value${this.stripped === 1 ? '' : 's'} had control characters XML can't hold; they were removed.`);
    return notes;
  }
}

const scalarText = (v) => (v === null || v === undefined ? '' : isRaw(v) ? JSON.stringify(v) : typeof v === 'number' && !Number.isFinite(v) ? '' : String(v));
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !isRaw(v);

function writeElement(w, key, v, depth) {
  const pad = '  '.repeat(depth);
  if (Array.isArray(v)) {
    // Repeated elements; a list inside a list gets <item> wrappers.
    for (const item of v) {
      if (Array.isArray(item)) {
        const { name, head } = w.open(key);
        if (!item.length) w.out.push(`${pad}${head}/>`);
        else {
          w.out.push(`${pad}${head}>`);
          for (const inner of item) writeElement(w, 'item', inner, depth + 1);
          w.out.push(`${pad}</${name}>`);
        }
      } else writeElement(w, key, item, depth);
    }
    return;
  }
  if (!isMap(v)) {
    const { name, head } = w.open(key);
    const t = scalarText(v);
    w.out.push(t === '' ? `${pad}${head}/>` : `${pad}${head}>${w.text(t)}</${name}>`);
    return;
  }
  let attrs = '';
  const kids = [];
  let text = null;
  for (const k of Object.keys(v)) {
    const val = v[k];
    if (k.startsWith('@') && k.length > 1 && !isMap(val) && !Array.isArray(val)) {
      const an = xmlName(k.slice(1));
      if (an !== k.slice(1)) w.renamed.add(k);
      attrs += ` ${an}="${w.attr(scalarText(val))}"`;
    } else if (k === '#text' && !isMap(val) && !Array.isArray(val)) text = scalarText(val);
    else kids.push(k);
  }
  const { name, head } = w.open(key, attrs);
  if (!kids.length) {
    w.out.push(text ? `${pad}${head}>${w.text(text)}</${name}>` : `${pad}${head}/>`);
    return;
  }
  w.out.push(`${pad}${head}>${text ? w.text(text) : ''}`);
  for (const k of kids) writeElement(w, k, v[k], depth + 1);
  w.out.push(`${pad}</${name}>`);
}

/**
 * Any JSON value -> XML. { one: ... } becomes <one>...</one>; a list becomes <rows><row>...;
 * anything else is wrapped in <root>. "@x" keys become attributes and "#text" text.
 */
export function jsonToXml(value) {
  const w = new XmlWriter();
  const keys = isMap(value) ? Object.keys(value) : [];
  if (keys.length === 1 && !Array.isArray(value[keys[0]]) && !keys[0].startsWith('@') && keys[0] !== '#text') writeElement(w, keys[0], value[keys[0]], 0);
  else if (Array.isArray(value)) {
    w.out.push('<rows>');
    for (const item of value) writeElement(w, 'row', Array.isArray(item) ? { item } : item, 1);
    w.out.push('</rows>');
  } else writeElement(w, 'root', value, 0);
  return { text: `${w.out.join('\n')}\n`, notes: w.notes() };
}

/** A table -> <rows><row><column>..</column></row></rows>; with no headers, every cell is <col>. */
export function tableToXml(columns, rows) {
  const w = new XmlWriter();
  const heads = columns ? columns.map((c) => w.open(String(c))) : null;
  const plain = { name: 'col', head: '<col' };
  w.out.push('<rows>');
  for (const row of rows) {
    w.out.push('  <row>');
    const width = heads ? heads.length : row.length;
    for (let c = 0; c < width; c++) {
      const { name, head } = heads ? heads[c] : plain;
      const t = scalarText(row[c]);
      w.out.push(t === '' ? `    ${head}/>` : `    ${head}>${w.text(t)}</${name}>`);
    }
    w.out.push('  </row>');
  }
  w.out.push('</rows>');
  return { text: `${w.out.join('\n')}\n`, notes: w.notes() };
}
