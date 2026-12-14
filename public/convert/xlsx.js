// JS SPEC // CONVERT - Excel workbooks (.xlsx), one sheet at a time, with no dependencies.
//
//   writeXlsx(rows, { sheetName, header, bold, protect }) -> Promise<{ bytes, notes }>
//   readXlsx(bytes, { sheet }) -> Promise<{ rows, sheetName, notes }>
//
// rows are arrays of cells: string, number, boolean or null. Strings go in the shared-string table;
// numbers stay numbers. Characters XML 1.0 forbids are dropped, CR and "_xHHHH_" are escaped the
// way Excel does, cells longer than Excel's 32,767 characters are cut, and text that would run as
// a formula is marked "quote prefix" (shown and kept as text) when `protect` is on.

import { ConvertError } from './core.js';
import { checkTableSize } from './csv.js';
import { makeZip, readZip } from './zip.js';

export const XLSX_MAX_ROWS = 1048576;
export const XLSX_MAX_COLS = 16384;
export const XLSX_MAX_CELL = 32767;
/** The most characters of text readXlsx returns from one sheet (shared strings can repeat one long text in many cells). */
export const XLSX_MAX_TEXT = 100_000_000;

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8');

/** XML 1.0 can't hold these at all (controls, lone surrogates, U+FFFE/U+FFFF). */
export const XML_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function escapeXml(s) {
  return s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}

/** 0 -> "A", 27 -> "AB" */
export function columnName(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** "AB" -> 27 */
function columnIndex(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n - 1;
}

/** A sheet name Excel accepts: 1-31 characters, none of []:*?/\, no apostrophe at either end. */
export function cleanSheetName(name) {
  let s = String(name ?? '').replace(XML_FORBIDDEN, '').replace(/[[\]:*?/\\]/g, '_').trim().replace(/^'+|'+$/g, '').slice(0, 31).trim();
  if (!s) s = 'Sheet1';
  if (s.toLowerCase() === 'history') s = 'History_';
  return s;
}

const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
/** True when Excel would try to run this text as a formula (plain numbers like -5 are fine). */
export function looksLikeFormula(s) {
  return typeof s === 'string' && FORMULA_START.test(s) && s !== '-' && !PLAIN_NUMBER.test(s);
}

const STYLES = `${HEAD}<styleSheet xmlns="${MAIN}">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" quotePrefix="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

const CONTENT_TYPES = `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`;

const ROOT_RELS = `${HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

const WORKBOOK_RELS = `${HEAD}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;

// Collects XML text in pieces and turns it into bytes every ~1 MB, so a big sheet never needs
// one huge string.
class ByteBuilder {
  constructor() {
    this.parts = [];
    this.size = 0;
    this.chunks = [];
    this.total = 0;
  }
  add(s) {
    this.parts.push(s);
    this.size += s.length;
    if (this.size > 1 << 20) this.flush();
  }
  flush() {
    if (!this.parts.length) return;
    const b = encoder.encode(this.parts.join(''));
    this.chunks.push(b);
    this.total += b.length;
    this.parts = [];
    this.size = 0;
  }
  bytes() {
    this.flush();
    const out = new Uint8Array(this.total);
    let at = 0;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}

/**
 * Rows -> an .xlsx workbook with one sheet. `header`: the first row is a header row (bold when
 * `bold`, and frozen). `protect`: formula-looking text is marked as text.
 */
export async function writeXlsx(rows, { sheetName = 'Sheet1', header = false, bold = true, protect = true } = {}) {
  const notes = [];
  if (rows.length > XLSX_MAX_ROWS) throw new ConvertError(`That's ${rows.length.toLocaleString('en-GB')} rows, and one Excel sheet holds at most ${XLSX_MAX_ROWS.toLocaleString('en-GB')}.`);
  let width = 0;
  for (const r of rows) if (r.length > width) width = r.length;
  if (width > XLSX_MAX_COLS) throw new ConvertError(`That's ${width.toLocaleString('en-GB')} columns, and one Excel sheet holds at most ${XLSX_MAX_COLS.toLocaleString('en-GB')}.`);
  const name = cleanSheetName(sheetName);
  if (name !== String(sheetName ?? '').trim() && String(sheetName ?? '').trim()) notes.push(`The sheet name was changed to "${name}" to suit Excel.`);

  const cols = Array.from({ length: width }, (_, i) => columnName(i));
  const strings = new Map();
  const sst = [];
  let stripped = 0;
  let cut = 0;
  let marked = 0;
  const widths = new Array(width).fill(0);

  const sheet = new ByteBuilder();
  const lastRef = width && rows.length ? `${cols[width - 1]}${rows.length}` : 'A1';
  const freeze = header && rows.length > 1;
  sheet.add(`${HEAD}<worksheet xmlns="${MAIN}" xmlns:r="${REL}"><dimension ref="${width && rows.length ? `A1:${lastRef}` : 'A1'}"/>`);
  sheet.add(`<sheetViews><sheetView workbookViewId="0"${freeze ? '' : ' tabSelected="1"'}>${freeze ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' : ''}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>`);
  // Column widths from the first 2,000 rows.
  for (let r = 0; r < Math.min(rows.length, 2000); r++) {
    const row = rows[r];
    for (let c = 0; c < row.length; c++) {
      const v = row[c];
      const len = v === null || v === undefined ? 0 : String(v).length;
      if (len > widths[c]) widths[c] = len;
    }
  }
  if (width) {
    sheet.add('<cols>');
    for (let c = 0; c < width; c++) sheet.add(`<col min="${c + 1}" max="${c + 1}" width="${Math.min(60, Math.max(8, widths[c] + 2))}" customWidth="1"/>`);
    sheet.add('</cols>');
  }
  sheet.add('<sheetData>');
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const n = r + 1;
    const headRow = header && r === 0;
    let line = `<row r="${n}">`;
    for (let c = 0; c < row.length; c++) {
      let v = row[c];
      if (v === null || v === undefined || v === '') continue;
      const ref = cols[c] + n;
      if (typeof v === 'number' && Number.isFinite(v)) {
        line += `<c r="${ref}"${headRow && bold ? ' s="1"' : ''}><v>${v}</v></c>`;
        continue;
      }
      if (typeof v === 'boolean') {
        line += `<c r="${ref}" t="b"${headRow && bold ? ' s="1"' : ''}><v>${v ? 1 : 0}</v></c>`;
        continue;
      }
      v = String(v);
      const clean = v.replace(XML_FORBIDDEN, '');
      if (clean !== v) {
        stripped++;
        v = clean;
      }
      if (v.length > XLSX_MAX_CELL) {
        cut++;
        v = v.slice(0, XLSX_MAX_CELL);
      }
      let style = headRow && bold ? 1 : 0;
      if (protect && looksLikeFormula(v)) {
        marked++;
        style += 2;
      }
      let k = strings.get(v);
      if (k === undefined) {
        k = sst.length;
        strings.set(v, k);
        sst.push(v);
      }
      line += `<c r="${ref}" t="s"${style ? ` s="${style}"` : ''}><v>${k}</v></c>`;
    }
    sheet.add(`${line}</row>`);
  }
  sheet.add('</sheetData></worksheet>');

  const shared = new ByteBuilder();
  shared.add(`${HEAD}<sst xmlns="${MAIN}" count="${sst.length}" uniqueCount="${sst.length}">`);
  for (const s of sst) shared.add(`<si><t xml:space="preserve">${escapeXml(encodeOoxml(s))}</t></si>`);
  shared.add('</sst>');

  const workbook = `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><bookViews><workbookView/></bookViews><sheets><sheet name="${escapeXml(name)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;

  const bytes = await makeZip([
    { name: '[Content_Types].xml', bytes: encoder.encode(CONTENT_TYPES) },
    { name: '_rels/.rels', bytes: encoder.encode(ROOT_RELS) },
    { name: 'xl/workbook.xml', bytes: encoder.encode(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', bytes: encoder.encode(WORKBOOK_RELS) },
    { name: 'xl/styles.xml', bytes: encoder.encode(STYLES) },
    { name: 'xl/sharedStrings.xml', bytes: shared.bytes() },
    { name: 'xl/worksheets/sheet1.xml', bytes: sheet.bytes() },
  ]);
  if (stripped) notes.push(`${plural(stripped, 'cell')} had invisible control characters that Excel can't hold; they were removed.`);
  if (cut) notes.push(`${plural(cut, 'cell')} had more than ${XLSX_MAX_CELL.toLocaleString('en-GB')} characters, Excel's limit, and ${cut === 1 ? 'was' : 'were'} cut short.`);
  if (marked) notes.push(`${plural(marked, 'cell')} started with = + - or @; ${marked === 1 ? "it's" : "they're"} marked as text so Excel won't run ${marked === 1 ? 'it as a formula' : 'them as formulas'}.`);
  return { bytes, notes };
}

const plural = (n, word) => `${n.toLocaleString('en-GB')} ${word}${n === 1 ? '' : 's'}`;

// Excel reads "_xHHHH_" in text as a character, so a real "_x0041_" needs its underscore escaped;
// a CR would be lost to XML's line-end handling, so it is written as _x000D_.
function encodeOoxml(s) {
  if (s.includes('_x')) s = s.replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_');
  if (s.includes('\r')) s = s.replace(/\r/g, '_x000D_');
  return s;
}

// ---------------------------------------------------------------------------------------------
// Reading

function unescapeXml(s) {
  if (s.includes('&')) {
    s = s.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(lt|gt|amp|quot|apos));/g, (m, hex, dec, name) => {
      if (name) return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[name];
      const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
  }
  return s;
}

function decodeOoxml(s) {
  s = unescapeXml(s);
  return s.includes('_x') ? s.replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16))) : s;
}

function attrs(s) {
  const out = {};
  // The look-behind makes each name start only once, so a long run of letters is scanned once.
  const re = /(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m = re.exec(s); m; m = re.exec(s)) out[m[1]] = unescapeXml(m[2] ?? m[3]);
  return out;
}

const damaged = () => new ConvertError('This workbook is damaged (some of its XML is cut short).');

// The index of the ">" that ends the tag being read from `i` (skipping quoted attribute values,
// which may hold ">"), or -1.
function tagEnd(xml, i) {
  let quote = 0;
  for (; i < xml.length; i++) {
    const c = xml.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) quote = c;
    else if (c === 62) return i;
  }
  return -1;
}

// Every <tag ...>...</tag> (or <tag .../>) in xml, any namespace prefix, in order: calls
// fn(attributes text, inner text or null, tag name); fn returning exactly true stops. `tag` may be an
// alternation like 't|r'. Only forward indexOf-style scanning, so it is linear in the XML's size;
// a tag that never ends means the file is damaged.
function eachElement(xml, tag, fn) {
  const open = new RegExp(`<((?:[\\w-]+:)?)(${tag})(?=[\\s>/])`, 'g');
  for (let m = open.exec(xml); m; m = open.exec(xml)) {
    const end = tagEnd(xml, open.lastIndex);
    if (end === -1) throw damaged();
    const selfClosing = xml.charCodeAt(end - 1) === 47;
    const attrText = xml.slice(open.lastIndex, selfClosing ? end - 1 : end);
    if (selfClosing) {
      open.lastIndex = end + 1;
      if (fn(attrText, null, m[2]) === true) return;
      continue;
    }
    const close = `</${m[1]}${m[2]}>`;
    const stop = xml.indexOf(close, end + 1);
    if (stop === -1) throw damaged();
    open.lastIndex = stop + close.length;
    if (fn(attrText, xml.slice(end + 1, stop), m[2]) === true) return;
  }
}

/** The inner XML of the first <tag> ('' when it is empty or self-closing), or null. */
function firstInner(xml, tag) {
  let out = null;
  eachElement(xml, tag, (a, inner) => {
    out = inner ?? '';
    return true;
  });
  return out;
}

// The raw text of the <t>s in a string item, rich-text runs (<r>) included, phonetic guides (<rPh>) not.
function rawText(xml) {
  let out = '';
  eachElement(xml, 't|r|rPh', (a, inner, name) => {
    if (inner === null || name === 'rPh') return;
    out += name === 't' ? inner : rawText(inner);
  });
  return out;
}

const textOf = (xml) => decodeOoxml(rawText(xml));

function resolvePart(base, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = base.split('/').slice(0, -1);
  for (const p of target.split('/')) {
    if (p === '..') parts.pop();
    else if (p && p !== '.') parts.push(p);
  }
  return parts.join('/');
}

function relsFor(files, part) {
  const slash = part.lastIndexOf('/');
  const relsPath = `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
  const xml = files.get(relsPath);
  const out = [];
  if (!xml) return out;
  eachElement(xml, 'Relationship', (a) => {
    const at = attrs(a);
    if (at.TargetMode === 'External') return;
    out.push({ id: at.Id, type: at.Type ?? '', target: resolvePart(part, at.Target ?? '') });
  });
  return out;
}

const DATE_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const TIME_IDS = new Set([18, 19, 20, 21, 45, 46, 47]);

// For each cell style index: 'date', 'time' or null.
function dateStyles(xml) {
  if (!xml) return [];
  const custom = new Map();
  eachElement(xml, 'numFmt', (a) => {
    const at = attrs(a);
    custom.set(Number(at.numFmtId), at.formatCode ?? '');
  });
  const kinds = [];
  const cellXfs = firstInner(xml, 'cellXfs');
  if (!cellXfs) return kinds;
  eachElement(cellXfs, 'xf', (a) => {
    const id = Number(attrs(a).numFmtId ?? 0);
    let kind = null;
    if (custom.has(id)) {
      // Quoted text, \-escaped characters and [colour] / [$-locale] / [h] parts don't count.
      const code = custom.get(id).replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '');
      if (/[dy]/i.test(code)) kind = 'date';
      else if (/[hs]/i.test(code)) kind = 'time';
    } else if (DATE_IDS.has(id)) kind = TIME_IDS.has(id) ? 'time' : 'date';
    kinds.push(kind);
  });
  return kinds;
}

const two = (n) => String(n).padStart(2, '0');
/** An Excel date serial -> "2026-12-14", "2026-12-14 09:30:00" or (time only) "09:30:00". */
export function serialToDate(serial, kind, date1904 = false) {
  const secs = Math.round(serial * 86400);
  const tod = ((secs % 86400) + 86400) % 86400;
  const time = `${two(Math.floor(tod / 3600))}:${two(Math.floor(tod / 60) % 60)}:${two(tod % 60)}`;
  if (kind === 'time' && serial < 1) return time;
  let days = Math.floor(secs / 86400);
  if (date1904) days += 1462;
  else if (days === 60) return `1900-02-29${tod ? ` ${time}` : ''}`; // the leap day Excel invented
  else if (days < 60) days += 1;
  const d = new Date(Date.UTC(1899, 11, 30) + days * 86400000);
  if (Number.isNaN(d.getTime())) return serial;
  const day = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
  return tod ? `${day} ${time}` : day;
}

/**
 * An .xlsx workbook -> { rows, sheetName, sheetNames, notes } for one sheet (`sheet` by name, any
 * case, or the first). Cells are strings, numbers, booleans or null; leading empty rows go.
 */
export async function readXlsx(bytes, { sheet = '' } = {}) {
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new ConvertError('This is an old-style .xls workbook or one locked with a password. Open it in Excel, save it as .xlsx without a password, and try again.');
  }
  let entries;
  try {
    entries = await readZip(bytes);
  } catch (err) {
    if (err instanceof ConvertError && /too much|entries|unsafe|password/.test(err.message)) throw err;
    throw new ConvertError("This isn't an Excel workbook (.xlsx), or it is damaged.");
  }
  const files = new Map();
  for (const e of entries) files.set(e.name.replace(/^\/+/, ''), e.bytes);
  const text = (p) => {
    const b = files.get(p);
    if (!b) return null;
    const s = utf8.decode(b);
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
  };
  const xmlFiles = { get: text };

  const rootRels = relsFor(xmlFiles, '');
  const wbPath = rootRels.find((r) => /\/officeDocument$/.test(r.type))?.target ?? 'xl/workbook.xml';
  const wb = text(wbPath);
  if (!wb) throw new ConvertError("This isn't an Excel workbook (.xlsx): it has no workbook inside.");
  const rels = relsFor(xmlFiles, wbPath);
  let date1904 = false;
  eachElement(wb, 'workbookPr', (a) => {
    date1904 = /^(?:1|true)$/.test(attrs(a).date1904 ?? '');
    return true;
  });

  const sheets = [];
  eachElement(wb, 'sheet', (a) => {
    const at = attrs(a);
    const rid = Object.entries(at).find(([k]) => k === 'r:id' || /:id$/.test(k))?.[1];
    const rel = rels.find((r) => r.id === rid);
    sheets.push({ name: at.name ?? `Sheet${sheets.length + 1}`, path: rel?.target });
  });
  if (!sheets.length) throw new ConvertError('This workbook has no sheets.');
  const notes = [];
  const want = String(sheet ?? '').trim();
  let chosen;
  if (want) {
    chosen = sheets.find((s) => s.name.toLowerCase() === want.toLowerCase());
    if (!chosen) throw new ConvertError(`There's no sheet called "${want}". This workbook has: ${sheets.map((s) => `"${s.name}"`).join(', ')}.`);
  } else {
    chosen = sheets[0];
    if (sheets.length > 1) notes.push(`This workbook has ${sheets.length} sheets; this is the first, "${chosen.name}". Type a sheet name to pick another.`);
  }
  const sheetXml = chosen.path && text(chosen.path);
  if (!sheetXml) throw new ConvertError(`The sheet "${chosen.name}" isn't a normal worksheet (it may be a chart), so it can't be read.`);

  const sst = [];
  const sstPath = rels.find((r) => /\/sharedStrings$/.test(r.type))?.target ?? 'xl/sharedStrings.xml';
  const sstXml = text(sstPath);
  if (sstXml) eachElement(sstXml, 'si', (a, inner) => sst.push(inner === null ? '' : textOf(inner)));
  const stylesPath = rels.find((r) => /\/styles$/.test(r.type))?.target ?? 'xl/styles.xml';
  const styleKinds = dateStyles(text(stylesPath));

  const grid = [];
  let rowIdx = -1;
  let dates = 0;
  let errors = 0;
  let uncached = 0;
  let filled = 0;
  let chars = 0;
  eachElement(firstInner(sheetXml, 'sheetData') ?? '', 'row', (ra, rowXml) => {
    const r = attrs(ra).r;
    rowIdx = r ? Number(r) - 1 : rowIdx + 1;
    if (!(rowIdx >= 0 && rowIdx < XLSX_MAX_ROWS) || rowXml === null) return;
    let colIdx = -1;
    eachElement(rowXml, 'c', (ca, inner) => {
      const at = attrs(ca);
      const ref = at.r && /^([A-Z]+)\d*$/.exec(at.r.toUpperCase());
      colIdx = ref ? columnIndex(ref[1]) : colIdx + 1;
      if (inner === null || colIdx < 0 || colIdx >= XLSX_MAX_COLS) return;
      const raw = firstInner(inner, 'v');
      const t = at.t ?? 'n';
      let value = null;
      if (t === 'inlineStr') {
        const is = firstInner(inner, 'is');
        value = is === null ? '' : textOf(is);
      } else if (raw === null) {
        if (/<(?:[\w-]+:)?f\b/.test(inner)) uncached++;
        return;
      } else if (t === 's') value = sst[Number(raw)] ?? '';
      else if (t === 'str' || t === 'd') value = decodeOoxml(raw);
      else if (t === 'b') value = raw.trim() === '1' || raw.trim() === 'true';
      else if (t === 'e') {
        value = unescapeXml(raw);
        errors++;
      } else {
        const n = Number(raw);
        if (raw.trim() === '' || !Number.isFinite(n)) value = unescapeXml(raw);
        else {
          const kind = styleKinds[Number(at.s ?? 0)];
          if (kind) {
            value = serialToDate(n, kind, date1904);
            dates++;
          } else value = n;
        }
      }
      // Only real values are kept, so every row in the grid has something in it and every
      // row's length is its last real value.
      if (value === null || value === '') return;
      if (typeof value === 'string') {
        chars += value.length;
        if (chars > XLSX_MAX_TEXT) throw new ConvertError(`This sheet holds more than ${XLSX_MAX_TEXT.toLocaleString('en-GB')} characters of text, which is too much to convert here.`);
      }
      const row = (grid[rowIdx] ??= []);
      if (row[colIdx] === undefined) filled++;
      row[colIdx] = value;
    });
  });

  let first = 0;
  while (first < grid.length && !grid[first]) first++;
  const last = grid.length;
  let width = 0;
  for (let r = first; r < last; r++) if (grid[r] && grid[r].length > width) width = grid[r].length;
  // Check the size before making the rows: a few cells far apart would otherwise fill memory.
  checkTableSize(last - first, width, filled);
  const rows = [];
  for (let r = first; r < last; r++) {
    const src = grid[r] ?? [];
    const row = new Array(width);
    for (let c = 0; c < width; c++) row[c] = src[c] ?? null;
    rows.push(row);
  }
  if (first) notes.push(`The first ${plural(first, 'row')} of the sheet ${first === 1 ? 'was' : 'were'} empty and ${first === 1 ? 'was' : 'were'} skipped.`);
  if (dates) notes.push(`${plural(dates, 'date cell')} became text like 2026-12-14.`);
  if (errors) notes.push(`${plural(errors, 'cell')} held an Excel error such as #N/A; ${errors === 1 ? 'it was' : 'they were'} kept as text.`);
  if (uncached) notes.push(`${plural(uncached, 'formula')} had no saved result, so ${uncached === 1 ? 'its cell is' : 'their cells are'} empty. Open and save the file in Excel to fix that.`);
  return { rows, sheetName: chosen.name, sheetNames: sheets.map((s) => s.name), notes };
}
