// JS SPEC // CONVERT - the data converters: CSV, TSV, JSON, JSON Lines, YAML, XML and Excel in;
// those plus Markdown, HTML and SQL tables out. Every id starts "data-".
//
// Inputs come in four families, each read either as a TABLE { columns: [names] | null, rows: [[cell]] }
// or as a VALUE (any JSON value):
//   csv  (csv, tsv)            a table; as a value, a list of objects (or of lists, without headers)
//   xlsx (xlsx)                the same, from one sheet
//   json (json, ndjson, yaml)  a value; as a table, a list of objects (nested ones flattened)
//   xml  (xml)                 a value ({ root: ... }); as a table, its repeated elements
// Outputs either write a table (csv, tsv, xlsx, md, html, sql, and xml from tables) or a value
// (json, ndjson, yaml, and xml from values).

import { ConvertError, baseName, encodeText, extensionOf } from './core.js';
import { DELIMITERS, DELIMITER_NAMES, checkTableSize, parseCsv, sniffDelimiter, writeCsv } from './csv.js';
import { parseYaml, setKey, toYaml } from './yaml.js';
import { looksLikeFormula, readXlsx, writeXlsx } from './xlsx.js';
import { decodeXmlBytes, jsonToXml, parseXml, tableToXml, xmlRows, xmlToJson } from './xml.js';

const BOM = String.fromCharCode(0xfeff);
const isRaw = (v) => typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(v);
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !isRaw(v);
const plural = (n, word, many = `${word}s`) => `${n.toLocaleString('en-GB')} ${n === 1 ? word : many}`;
const was = (n) => (n === 1 ? 'was' : 'were');
const widest = (rows) => {
  let w = 0;
  for (const r of rows) if (r.length > w) w = r.length;
  return w;
};

// ---------------------------------------------------------------------------------------------
// JSON in

const HAS_RAW = typeof JSON.rawJSON === 'function';

// Significant digits in a number's source text ("0.000123" -> 3, "12345678901234567890" -> 18).
function sigDigits(src) {
  return src.replace(/[eE].*$/, '').replace(/[-+.]/g, '').replace(/^0+/, '').replace(/0+$/, '').length;
}

// Keeps numbers a double can't hold exactly (more than 15 significant digits) as their source.
function keepBig(key, value, ctx) {
  return typeof value === 'number' && ctx?.source && sigDigits(ctx.source) > 15 ? JSON.rawJSON(ctx.source) : value;
}

/** Where JSON text goes wrong: { pos, what } (null when it is fine). Only run after JSON.parse fails. */
export function locateJsonError(t) {
  const n = t.length;
  let i = 0;
  const fail = (what) => {
    throw Object.assign(new Error(what), { pos: i });
  };
  const ws = () => {
    while (i < n) {
      const c = t.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  };
  const unexpected = () => {
    if (i >= n) fail('the file ends too early');
    if (t[i] === "'") fail('text is in \'single quotes\'; JSON needs "double quotes"');
    if (t.startsWith('//', i) || t.startsWith('/*', i)) fail("comments aren't allowed in JSON");
    fail(`${JSON.stringify(t[i])} is unexpected here`);
  };
  const str = () => {
    i++;
    for (;;) {
      if (i >= n) fail('some "quoted" text is never closed');
      const c = t.charCodeAt(i);
      if (c === 34) {
        i++;
        return;
      }
      if (c === 92) {
        const e = t[i + 1];
        if (e && '"\\/bfnrt'.includes(e)) i += 2;
        else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(t.slice(i + 2, i + 6))) i += 6;
        else fail('a bad \\ escape in "quoted" text');
        continue;
      }
      if (c < 32) fail('a line break or control character inside "quoted" text');
      i++;
    }
  };
  const NUM = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/y;
  const value = (depth) => {
    if (depth > 4000) fail('it is nested too deeply');
    ws();
    const c = t[i];
    if (c === '{') {
      i++;
      ws();
      if (t[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        ws();
        if (t[i] !== '"') {
          if (t[i] === '}') fail('there is an extra comma before "}"');
          if (i >= n) fail('the file ends too early');
          if (t[i] === "'") unexpected();
          fail('a key needs "double quotes"');
        }
        str();
        ws();
        if (t[i] !== ':') fail('a ":" is missing after a key');
        i++;
        value(depth + 1);
        ws();
        if (t[i] === ',') {
          i++;
          continue;
        }
        if (t[i] === '}') {
          i++;
          return;
        }
        if (i >= n) fail('the file ends too early');
        fail('a "," or "}" is missing');
      }
    }
    if (c === '[') {
      i++;
      ws();
      if (t[i] === ']') {
        i++;
        return;
      }
      for (let first = true; ; first = false) {
        ws();
        if (!first && t[i] === ']') fail('there is an extra comma before "]"');
        value(depth + 1);
        ws();
        if (t[i] === ',') {
          i++;
          continue;
        }
        if (t[i] === ']') {
          i++;
          return;
        }
        if (i >= n) fail('the file ends too early');
        fail('a "," or "]" is missing');
      }
    }
    if (c === '"') return str();
    NUM.lastIndex = i;
    if (NUM.test(t)) {
      i = NUM.lastIndex;
      return;
    }
    for (const w of ['true', 'false', 'null']) {
      if (t.startsWith(w, i)) {
        i += w.length;
        return;
      }
    }
    unexpected();
  };
  try {
    value(0);
    ws();
    if (i < n) fail('there is more text after the JSON ends');
    return null;
  } catch (e) {
    return { pos: e.pos ?? i, what: e instanceof RangeError ? 'it is nested too deeply' : e.message };
  }
}

function jsonError(text) {
  const at = locateJsonError(text);
  if (!at) return new ConvertError("This isn't valid JSON.");
  const before = text.slice(0, at.pos);
  const line = (before.match(/\n/g)?.length ?? 0) + 1;
  const col = at.pos - before.lastIndexOf('\n');
  return new ConvertError(`This isn't valid JSON: ${at.what} (line ${line}, character ${col}).`);
}

/** JSON text -> a value. Numbers with more than 15 significant digits are kept exactly where the platform allows. */
export function parseJson(text, notes = []) {
  try {
    if (/\d{16}/.test(text)) {
      if (HAS_RAW) return JSON.parse(text, keepBig);
      notes.push('Some numbers have more than 15 digits and may have lost their last digits.');
    }
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) throw jsonError(text);
    throw err;
  }
}

/** JSON Lines -> a list of values (blank lines skipped). */
export function parseNdjson(text, notes = []) {
  const out = [];
  const lines = text.split('\n');
  const big = /\d{16}/.test(text);
  if (big && !HAS_RAW) notes.push('Some numbers have more than 15 digits and may have lost their last digits.');
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k].trim();
    if (!line) continue;
    try {
      out.push(big && HAS_RAW ? JSON.parse(line, keepBig) : JSON.parse(line));
    } catch {
      const at = locateJsonError(line);
      throw new ConvertError(`Line ${k + 1} isn't valid JSON${at ? `: ${at.what}` : ''}.`);
    }
  }
  if (!out.length) throw new ConvertError('The file is empty.');
  return out;
}

function readStructured(input, notes) {
  const text = input.text();
  if (!text.trim()) throw new ConvertError('The file is empty.');
  const ext = extensionOf(input.name);
  if (ext === 'yaml' || ext === 'yml') return parseYaml(text);
  if (ext === 'ndjson' || ext === 'jsonl') return parseNdjson(text, notes);
  const head = text.trimStart()[0];
  if (ext === 'json' || head === '{' || head === '[') {
    try {
      return parseJson(text, notes);
    } catch (err) {
      if (err instanceof ConvertError && /more text after the JSON ends/.test(err.message)) {
        let lines = null;
        try {
          lines = parseNdjson(text, []);
        } catch {
          /* not JSON Lines either: report the JSON error */
        }
        if (lines && lines.length > 1) {
          notes.push('This looks like JSON Lines (one value per line), so it was read that way.');
          return lines;
        }
      }
      throw err;
    }
  }
  return parseYaml(text);
}

// ---------------------------------------------------------------------------------------------
// Tables

const typeName = (v) => (v === null ? 'empty value (null)' : typeof v === 'string' ? 'piece of text' : typeof v === 'boolean' ? 'true/false value' : isRaw(v) ? 'number' : typeof v);

// A value as one table cell: scalars as they are, lists and objects as JSON text.
function cellOf(v) {
  if (v === undefined) return null;
  if (v === null || typeof v !== 'object') return v;
  return JSON.stringify(v);
}

/** Any JSON value -> a table, or a ConvertError saying why it isn't one. */
export function valueToTable(value, { flatten = true } = {}, notes = []) {
  let items;
  if (Array.isArray(value)) items = value;
  else if (isMap(value)) {
    items = [value];
    notes.push('This is a single object, so it became one row.');
    const list = Object.keys(value).find((k) => Array.isArray(value[k]) && value[k].length > 1 && value[k].every(isMap));
    if (list) notes.push(`The list under "${list}" may be the rows you want; convert just that part to get one row each.`);
  } else {
    throw new ConvertError(`This is a single ${typeName(value)}, not a table. A table needs a list of objects, like [{"name": "Ann"}, {"name": "Bo"}].`);
  }
  if (!items.length) throw new ConvertError('The list is empty, so there are no rows to convert.');

  if (items.every(Array.isArray)) {
    const width = widest(items);
    let filled = 0;
    for (const r of items) filled += r.length;
    checkTableSize(items.length, width, filled);
    return { columns: null, rows: items.map((r) => Array.from({ length: width }, (_, k) => cellOf(r[k]))) };
  }
  if (items.every((v) => !isMap(v) && !Array.isArray(v))) {
    notes.push('The list holds single values, so they became one column called "value".');
    return { columns: ['value'], rows: items.map((v) => [cellOf(v)]) };
  }
  const odd = items.findIndex((v) => !isMap(v));
  if (odd !== -1) {
    throw new ConvertError(`Item ${odd + 1} in the list is ${Array.isArray(items[odd]) ? 'a list' : `a ${typeName(items[odd])}`}, not an object, so this can't be a table.`);
  }

  const index = new Map();
  const columns = [];
  const rows = new Array(items.length);
  let flattened = false;
  let jsonCells = false;
  const flat = [];
  let filled = 0;
  const walk = (o, prefix) => {
    for (const k of Object.keys(o)) {
      const v = o[k];
      const key = prefix + k;
      if (flatten && isMap(v) && Object.keys(v).length) {
        flattened = true;
        walk(v, `${key}.`);
      } else {
        if (v !== null && typeof v === 'object' && !isRaw(v)) jsonCells = true;
        flat.push(key, cellOf(v));
      }
    }
  };
  for (let r = 0; r < items.length; r++) {
    flat.length = 0;
    walk(items[r], '');
    filled += flat.length / 2;
    const row = [];
    for (let k = 0; k < flat.length; k += 2) {
      let c = index.get(flat[k]);
      if (c === undefined) {
        c = columns.length;
        index.set(flat[k], c);
        columns.push(flat[k]);
      }
      row[c] = flat[k + 1];
    }
    rows[r] = row;
  }
  checkTableSize(rows.length, columns.length, filled);
  for (const row of rows) for (let c = 0; c < columns.length; c++) if (row[c] === undefined) row[c] = null;
  if (flattened) notes.push('Nested objects became columns named like "a.b".');
  if (jsonCells) notes.push(flatten ? 'Lists inside rows were written as JSON text.' : 'Nested objects and lists were written as JSON text.');
  return { columns, rows };
}

/** A table -> a list of objects (or of lists, when it has no headers). */
export function tableToValue(table) {
  if (!table.columns) return table.rows;
  const cols = table.columns;
  return table.rows.map((r) => {
    const o = {};
    for (let c = 0; c < cols.length; c++) setKey(o, cols[c], r[c] === undefined ? null : r[c]);
    return o;
  });
}

/**
 * A function that makes names unique: "a", "a", "a" -> "a", "a_2", "a_3". It remembers where each
 * name's count got to, so thousands of repeats stay fast. `fold` decides what counts as the same
 * (e.g. ignoring case).
 */
export function namer(fold = (s) => s) {
  const seen = new Set();
  const next = new Map();
  return (base) => {
    let name = base;
    const key = fold(base);
    if (seen.has(key)) {
      let n = next.get(key) ?? 2;
      while (seen.has(fold(`${base}_${n}`))) n++;
      next.set(key, n + 1);
      name = `${base}_${n}`;
    }
    seen.add(fold(name));
    return name;
  };
}

/** Header names made unique and non-empty: "", "name", "name" -> "column1", "name", "name_2". */
export function uniqueHeaders(row, notes = []) {
  const unique = namer();
  let renamed = 0;
  let example = '';
  const out = row.map((h, k) => {
    const given = h === null || h === undefined ? '' : String(h).trim();
    const name = unique(given || `column${k + 1}`);
    if (name !== given) {
      renamed++;
      example ||= name;
    }
    return name;
  });
  if (renamed) notes.push(`${plural(renamed, 'header')} ${was(renamed)} empty or repeated, so ${renamed === 1 ? 'it was' : 'they were'} renamed (like "${example}").`);
  return out;
}

/** A plain number that turns into the same text again: 42, -3.5, 0.25 (not 007, 1.50, 1e5, +44 or 16+ digits). */
export function isPlainNumber(s) {
  return s.length <= 17 && /^-?\d+(?:\.\d+)?$/.test(s) && s.replace(/[-.]/g, '').length <= 15 && String(Number(s)) === s;
}

// Rows of cells -> a table: headers taken (or not), ragged rows padded with `pad`.
function finishTable(rows, headers, notes, pad) {
  if (!rows.length) throw new ConvertError('There are no rows in this file.');
  let columns = null;
  let body = rows;
  if (headers) {
    columns = uniqueHeaders(rows[0], notes);
    body = rows.slice(1);
  }
  const hw = columns ? columns.length : 0;
  let width = hw;
  let short = 0;
  let long = 0;
  for (const r of body) {
    if (r.length > width) width = r.length;
    if (columns) {
      if (r.length < hw) short++;
      else if (r.length > hw) long++;
    }
  }
  if (!columns) for (const r of body) if (r.length < width) short++;
  let filled = hw;
  for (const r of body) filled += r.length;
  checkTableSize(body.length + (columns ? 1 : 0), width, filled);
  if (columns && width > hw) {
    const unique = namer();
    for (const c of columns) unique(c);
    for (let c = hw; c < width; c++) columns.push(unique(`column${c + 1}`));
  }
  for (const r of body) while (r.length < width) r.push(pad);
  if (short) notes.push(`${plural(short, 'row')} had fewer columns than ${columns ? 'the header' : 'the longest row'}; the gaps are empty.`);
  if (long) notes.push(`${plural(long, 'row')} had more columns than the header; the extra cells went into new columns (from "${columns[hw]}").`);
  return { columns, rows: body };
}

function readDelimited(input, o, notes) {
  const text = input.text();
  if (!text.trim()) throw new ConvertError('The file is empty.');
  const ext = extensionOf(input.name);
  const usual = ext === 'tsv' || ext === 'tab' ? '\t' : ',';
  const auto = !o.delimiter || o.delimiter === 'auto';
  const delimiter = auto ? sniffDelimiter(text, usual) : DELIMITERS[o.delimiter];
  const { rows, blankLines, strayQuotes } = parseCsv(text, { delimiter });
  if (auto && delimiter !== usual) notes.push(`Columns are split by ${DELIMITER_NAMES[delimiter]}.`);
  if (blankLines) notes.push(`${plural(blankLines, 'blank line')} ${was(blankLines)} skipped.`);
  if (strayQuotes) notes.push(`${plural(strayQuotes, 'cell')} had text after a closing quote; it was kept as it was.`);
  const table = finishTable(rows, o.headers ?? true, notes, '');
  if (o.numbers) {
    for (const r of table.rows) {
      for (let c = 0; c < r.length; c++) {
        const v = r[c];
        if (typeof v === 'string' && v.length && v.length <= 17 && isPlainNumber(v)) r[c] = Number(v);
      }
    }
  }
  return table;
}

async function readWorkbook(input, o, notes) {
  const book = await readXlsx(input.bytes, { sheet: o.sheet ?? '' });
  notes.push(...book.notes);
  if (!book.rows.length) throw new ConvertError(`The sheet "${book.sheetName}" is empty.`);
  return finishTable(book.rows, o.headers ?? true, notes, null);
}

function readXmlRoot(input, notes) {
  if (!input.bytes.length) throw new ConvertError('The file is empty.');
  const { text, notes: n } = decodeXmlBytes(input.bytes);
  notes.push(...n);
  if (!text.trim()) throw new ConvertError('The file is empty.');
  return parseXml(text);
}

function readXmlTable(input, o, notes) {
  const found = xmlRows(readXmlRoot(input, notes));
  if (!found) throw new ConvertError("This XML isn't shaped like a table. A table needs repeated elements, like <row>...</row><row>...</row>.");
  notes.push(...found.notes);
  return valueToTable(found.rows, { flatten: o.flatten ?? true }, notes);
}

// ---------------------------------------------------------------------------------------------
// Writing

function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function writeDelimited(table, delimiter, o, notes) {
  let marked = 0;
  const conv = (v) => {
    const s = cellText(v);
    if (o.safe && typeof v === 'string' && looksLikeFormula(s)) {
      marked++;
      return `'${s}`;
    }
    return s;
  };
  const rows = [];
  if (table.columns) rows.push(table.columns.map(conv));
  for (const r of table.rows) rows.push(r.map(conv));
  if (marked) notes.push(`${plural(marked, 'cell')} started with = + - or @, so an apostrophe was added to stop ${marked === 1 ? 'it running as a formula' : 'them running as formulas'} in Excel.`);
  const text = writeCsv(rows, delimiter);
  return encodeText(o.bom ? BOM + text : text);
}

const numericColumn = (rows, c) => {
  let any = false;
  for (const r of rows) {
    const v = r[c];
    if (v === null || v === undefined || v === '') continue;
    if (typeof v !== 'number') return false;
    any = true;
  }
  return any;
};

function writeMarkdown(table) {
  const width = table.columns ? table.columns.length : widest(table.rows);
  const head = table.columns ?? Array.from({ length: width }, (_, k) => `Column ${k + 1}`);
  const cell = (v) => {
    const s = cellText(v)
      .replace(/&(?=#?\w+;)/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|')
      .replace(/\r\n|\r|\n/g, '<br>')
      .trim();
    return s;
  };
  const lines = [];
  lines.push(`| ${head.map((h) => cell(h) || ' ').join(' | ')} |`);
  lines.push(`|${head.map((_, c) => (numericColumn(table.rows, c) ? ' ---: ' : ' --- ')).join('|')}|`);
  for (const r of table.rows) {
    const cells = new Array(width);
    for (let c = 0; c < width; c++) cells[c] = cell(r[c]);
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return encodeText(`${lines.join('\n')}\n`);
}

const escHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function writeHtml(table, title) {
  const width = table.columns ? table.columns.length : widest(table.rows);
  const out = [];
  out.push('<!doctype html>');
  out.push('<html lang="en-GB">');
  out.push('<head>');
  out.push('<meta charset="utf-8">');
  out.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  out.push('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">');
  out.push(`<title>${escHtml(title)}</title>`);
  out.push('<style>body{font:14px/1.45 system-ui,sans-serif;margin:1.5rem;color:#111;background:#fff}table{border-collapse:collapse}caption{text-align:left;font-weight:600;padding:0 0 .5rem}th,td{border:1px solid #ccc;padding:.3rem .6rem;text-align:left;vertical-align:top;white-space:pre-wrap}th{background:#f2f2f2;position:sticky;top:0}td.n{text-align:right;font-variant-numeric:tabular-nums}@media (prefers-color-scheme:dark){body{color:#eee;background:#161616}th,td{border-color:#444}th{background:#262626}}</style>');
  out.push('</head>');
  out.push('<body>');
  out.push('<table>');
  out.push(`<caption>${escHtml(title)}</caption>`);
  if (table.columns) out.push(`<thead><tr>${table.columns.map((h) => `<th scope="col">${escHtml(cellText(h))}</th>`).join('')}</tr></thead>`);
  out.push('<tbody>');
  for (const r of table.rows) {
    let line = '<tr>';
    for (let c = 0; c < width; c++) {
      const v = r[c];
      line += typeof v === 'number' ? `<td class="n">${escHtml(String(v))}</td>` : `<td>${escHtml(cellText(v))}</td>`;
    }
    out.push(`${line}</tr>`);
  }
  out.push('</tbody>');
  out.push('</table>');
  out.push('</body>');
  out.push('</html>');
  return encodeText(`${out.join('\n')}\n`);
}

// The two SQL dialects. Standard SQL (PostgreSQL, SQLite): "names", and in 'text' only the quote
// is special. MySQL/MariaDB: `names`, and in 'text' the backslash is an escape character too, so
// it is doubled; a lone \ before a quote would otherwise end the text early and let the rest run
// as SQL. (With NO_BACKSLASH_ESCAPES on, MySQL keeps both backslashes: wrong data, never injection.)
const noControls = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, '');
export const SQL_DIALECTS = {
  standard: {
    id: (s) => `"${noControls(s).replace(/"/g, '""')}"`,
    text: (s) => `'${s.replace(/'/g, "''")}'`,
  },
  mysql: {
    id: (s) => `\`${noControls(s).replace(/`/g, '``')}\``,
    text: (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`,
  },
};

function sqlType(rows, c) {
  let seen = false;
  let allInt = true;
  let allNum = true;
  let allBool = true;
  let big = false;
  for (const r of rows) {
    const v = r[c];
    if (v === null || v === undefined || v === '') continue;
    seen = true;
    if (typeof v === 'boolean') {
      allNum = false;
      continue;
    }
    allBool = false;
    if (typeof v !== 'number') return 'TEXT';
    if (!Number.isInteger(v)) allInt = false;
    else if (Math.abs(v) > 2147483647) big = true;
  }
  if (!seen) return 'TEXT';
  if (allBool) return 'BOOLEAN';
  if (!allNum) return 'TEXT';
  if (allInt) return big ? 'BIGINT' : 'INTEGER';
  return 'DOUBLE PRECISION';
}

function writeSql(table, o, inputName, notes) {
  const name = String(o.table ?? '').trim() || baseName(inputName) || 'data';
  const width = table.columns ? table.columns.length : widest(table.rows);
  const mysql = o.dialect === 'mysql';
  const dialect = mysql ? SQL_DIALECTS.mysql : SQL_DIALECTS.standard;
  const sqlId = dialect.id;
  // Column names, unique even ignoring case (SQLite and MySQL treat "Name" and "name" as the same).
  const unique = namer((s) => s.toLowerCase());
  const cols = Array.from({ length: width }, (_, c) => unique((table.columns ? String(table.columns[c]) : '') || `column${c + 1}`));
  const types = cols.map((_, c) => sqlType(table.rows, c));
  let nuls = 0;
  let backslashes = 0;
  const str = (s) => {
    if (s.includes('\0')) {
      nuls++;
      s = s.replace(/\0/g, '');
    }
    if (s.includes('\\')) backslashes++;
    return dialect.text(s);
  };
  const lit = (v, type) => {
    if (v === null || v === undefined) return 'NULL';
    if (v === '') return type === 'TEXT' ? "''" : 'NULL';
    if (typeof v === 'boolean') return type === 'BOOLEAN' ? (v ? 'TRUE' : 'FALSE') : str(String(v));
    if (typeof v === 'number') return type === 'TEXT' ? str(String(v)) : String(v);
    return str(cellText(v));
  };
  const table_ = sqlId(name);
  const out = [];
  out.push('BEGIN;');
  out.push(`CREATE TABLE ${table_} (`);
  out.push(cols.map((c, k) => `  ${sqlId(c)} ${types[k]}`).join(',\n'));
  out.push(');');
  const colList = cols.map(sqlId).join(', ');
  const BATCH = 500;
  for (let start = 0; start < table.rows.length; start += BATCH) {
    const end = Math.min(table.rows.length, start + BATCH);
    const values = [];
    for (let r = start; r < end; r++) {
      const row = table.rows[r];
      const cells = new Array(width);
      for (let c = 0; c < width; c++) cells[c] = lit(row[c], types[c]);
      values.push(`  (${cells.join(', ')})`);
    }
    out.push(`INSERT INTO ${table_} (${colList}) VALUES\n${values.join(',\n')};`);
  }
  out.push('COMMIT;');
  if (mysql) notes.push('This SQL is for MySQL or MariaDB.');
  else if (backslashes) {
    notes.push(`This SQL is for PostgreSQL or SQLite only: ${plural(backslashes, 'value')} ${backslashes === 1 ? 'has' : 'have'} a backslash (\\), which MySQL and MariaDB read differently. For those, choose them under "SQL for".`);
  } else notes.push('This SQL is for PostgreSQL or SQLite. For MySQL or MariaDB, choose them under "SQL for".');
  if (nuls) notes.push(`${plural(nuls, 'value')} held a NUL character, which databases refuse; it was removed.`);
  return encodeText(`${out.join('\n')}\n`);
}

const INDENTS = { 2: 2, 4: 4, tab: '\t', min: undefined };
function writeJson(value, o) {
  const indent = INDENTS[o.indent ?? '2'];
  const text = JSON.stringify(value, null, indent);
  return encodeText(indent === undefined ? text : `${text}\n`);
}

function writeNdjson(value, notes) {
  if (!Array.isArray(value)) {
    notes.push("This isn't a list, so it became a single line.");
    return encodeText(`${JSON.stringify(value)}\n`);
  }
  const lines = new Array(value.length);
  for (let k = 0; k < value.length; k++) lines[k] = JSON.stringify(value[k] === undefined ? null : value[k]);
  return encodeText(lines.length ? `${lines.join('\n')}\n` : '');
}

// ---------------------------------------------------------------------------------------------
// Options

const O = {
  delimiter: {
    id: 'delimiter',
    label: 'Columns are split by',
    type: 'select',
    default: 'auto',
    choices: [
      { value: 'auto', label: 'Work it out' },
      { value: 'comma', label: 'Commas' },
      { value: 'semicolon', label: 'Semicolons' },
      { value: 'tab', label: 'Tabs' },
      { value: 'pipe', label: 'Pipes ( | )' },
    ],
  },
  headers: { id: 'headers', label: 'First row is headers', type: 'checkbox', default: true },
  numbers: { id: 'numbers', label: 'Turn numbers into numbers', type: 'checkbox', default: true },
  sheet: { id: 'sheet', label: 'Sheet to read (empty = the first)', type: 'text', maxLength: 31, default: '' },
  flatten: { id: 'flatten', label: 'Flatten nested objects into "a.b" columns', type: 'checkbox', default: true },
  outDelimiter: {
    id: 'outDelimiter',
    label: 'Split columns with',
    type: 'select',
    default: 'comma',
    choices: [
      { value: 'comma', label: 'Commas' },
      { value: 'semicolon', label: 'Semicolons' },
      { value: 'tab', label: 'Tabs' },
      { value: 'pipe', label: 'Pipes ( | )' },
    ],
  },
  safe: { id: 'safe', label: 'Stop formulas running when opened in Excel', type: 'checkbox', default: true },
  bom: { id: 'bom', label: 'Add a UTF-8 marker so Excel shows £ and accents', type: 'checkbox', default: false },
  indent: {
    id: 'indent',
    label: 'Indent',
    type: 'select',
    default: '2',
    choices: [
      { value: '2', label: '2 spaces' },
      { value: '4', label: '4 spaces' },
      { value: 'tab', label: 'Tabs' },
      { value: 'min', label: 'None (minified)' },
    ],
  },
  sheetName: { id: 'sheetName', label: 'Sheet name', type: 'text', maxLength: 31, default: 'Sheet1' },
  bold: { id: 'bold', label: 'Make the header row bold', type: 'checkbox', default: true },
  table: { id: 'table', label: 'Table name (empty = the file name)', type: 'text', maxLength: 64, default: '' },
  dialect: {
    id: 'dialect',
    label: 'SQL for',
    type: 'select',
    default: 'standard',
    choices: [
      { value: 'standard', label: 'PostgreSQL or SQLite' },
      { value: 'mysql', label: 'MySQL or MariaDB' },
    ],
  },
};

// ---------------------------------------------------------------------------------------------
// Converters

// What each output needs and does. `table` outputs take a table; `value` outputs take a value.
const OUTPUTS = {
  csv: { label: 'CSV', hint: 'Comma-separated values that open in any spreadsheet.', options: [O.outDelimiter, O.safe, O.bom], table: (t, o, input, notes) => writeDelimited(t, DELIMITERS[o.outDelimiter] ?? ',', o, notes) },
  tsv: { label: 'TSV', hint: 'Tab-separated values, one row per line.', options: [O.safe, O.bom], table: (t, o, input, notes) => writeDelimited(t, '\t', o, notes) },
  xlsx: {
    label: 'Excel',
    hint: 'An Excel workbook with one sheet.',
    options: [O.sheetName, O.bold, O.safe],
    typed: true,
    table: async (t, o, input, notes) => {
      const rows = t.columns ? [t.columns, ...t.rows] : t.rows;
      const { bytes, notes: n } = await writeXlsx(rows, { sheetName: o.sheetName, header: !!t.columns, bold: o.bold, protect: o.safe });
      notes.push(...n);
      return bytes;
    },
  },
  md: { label: 'Markdown table', hint: 'A Markdown table for READMEs and notes.', options: [], table: (t) => writeMarkdown(t) },
  html: { label: 'HTML table', hint: 'A web page with the data in a table.', options: [], table: (t, o, input) => writeHtml(t, baseName(input.name)) },
  sql: { label: 'SQL', hint: 'CREATE TABLE and INSERT statements for PostgreSQL, SQLite, MySQL or MariaDB.', options: [O.table, O.dialect], typed: true, table: (t, o, input, notes) => writeSql(t, o, input.name, notes) },
  json: { label: 'JSON', hint: 'A list of objects, one per row.', options: [O.indent], typed: true, value: (v, o) => writeJson(v, o) },
  ndjson: { label: 'JSON Lines', hint: 'One JSON value per line.', options: [], typed: true, value: (v, o, notes) => writeNdjson(v, notes) },
  yaml: { label: 'YAML', hint: 'The same data as YAML, easy to read and edit.', options: [], typed: true, value: (v) => encodeText(toYaml(v)) },
  xml: { label: 'XML', hint: 'Each row becomes a <row> element.', options: [], table: (t, o, input, notes) => xmlOut(tableToXml(t.columns, t.rows), notes) },
};

function xmlOut({ text, notes: n }, notes) {
  notes.push(...n);
  return encodeText(text);
}

const FAMILIES = {
  csv: {
    from: ['csv', 'tsv'],
    options: [O.delimiter, O.headers],
    typedOptions: [O.numbers],
    table: (input, o, notes) => readDelimited(input, o, notes),
    value: (input, o, notes) => tableToValue(readDelimited(input, o, notes)),
  },
  xlsx: {
    from: ['xlsx'],
    options: [O.sheet, O.headers],
    table: (input, o, notes) => readWorkbook(input, o, notes),
    value: async (input, o, notes) => tableToValue(await readWorkbook(input, o, notes)),
  },
  json: {
    from: ['json', 'ndjson', 'yaml'],
    options: [],
    tableOptions: [O.flatten],
    table: (input, o, notes) => valueToTable(readStructured(input, notes), { flatten: o.flatten ?? true }, notes),
    value: (input, o, notes) => readStructured(input, notes),
  },
  xml: {
    from: ['xml'],
    options: [],
    tableOptions: [O.flatten],
    table: (input, o, notes) => readXmlTable(input, o, notes),
    value: (input, o, notes) => xmlToJson(readXmlRoot(input, notes)),
    // JSON Lines from XML: one line per repeated element when there are some.
    list: (input, o, notes) => {
      const root = readXmlRoot(input, notes);
      const found = xmlRows(root);
      if (!found) return xmlToJson(root);
      notes.push(...found.notes);
      return found.rows;
    },
  },
};

function make(familyId, to, { from, id, label, hint, value: asValue = false, write } = {}) {
  const fam = FAMILIES[familyId];
  const out = OUTPUTS[to];
  const takesTable = !asValue && Boolean(out.table);
  const options = [...fam.options, ...(takesTable ? fam.tableOptions ?? [] : []), ...(out.typed ? fam.typedOptions ?? [] : []), ...out.options];
  return {
    id: id ?? `data-${familyId}-to-${to}`,
    group: 'data',
    from: from ?? fam.from,
    to,
    label: label ?? out.label,
    hint: hint ?? out.hint,
    options,
    async run(input, o) {
      const notes = [];
      let bytes;
      try {
        if (write) bytes = await write(input, o, notes);
        else if (takesTable) bytes = await out.table(await fam.table(input, o, notes), o, input, notes);
        else {
          const v = to === 'ndjson' && fam.list ? await fam.list(input, o, notes) : await fam.value(input, o, notes);
          bytes = await out.value(v, o, notes);
        }
      } catch (err) {
        // Very deep nesting overflows the stack; very big output overflows a string.
        if (err instanceof RangeError) throw new ConvertError('This data is nested too deeply, or is too big, to convert here.');
        throw err;
      }
      return { bytes, notes };
    },
  };
}

const VALUE_HINTS = { json: 'The same data as JSON.', xml: 'Keys become elements; keys starting with @ become attributes.' };
const TABLE_OUTPUTS = ['csv', 'tsv', 'xlsx', 'md', 'html', 'sql'];

export const converters = [
  // CSV and TSV in
  make('csv', 'csv', { from: ['csv', 'tsv'], hint: 'The same table as CSV, tidied, with the delimiter you choose.' }),
  make('csv', 'tsv', { from: ['csv'] }),
  make('csv', 'json'),
  make('csv', 'ndjson', { hint: 'One JSON object per row, one per line.' }),
  make('csv', 'yaml', { hint: 'A YAML list with one entry per row.' }),
  make('csv', 'xml'),
  make('csv', 'xlsx'),
  make('csv', 'md'),
  make('csv', 'html'),
  make('csv', 'sql'),
  // Excel in
  ...['csv', 'tsv', 'json', 'ndjson', 'yaml', 'xml', 'md', 'html', 'sql'].map((to) => make('xlsx', to)),
  // JSON, JSON Lines and YAML in
  make('json', 'json', { id: 'data-json-tidy', from: ['json'], label: 'Tidy JSON', hint: 'Neatly indented, or squeezed onto one line.' }),
  make('json', 'json', { from: ['ndjson', 'yaml'], hint: VALUE_HINTS.json }),
  make('json', 'ndjson', { from: ['json', 'yaml'], hint: 'One line per item of the list.' }),
  make('json', 'yaml', { from: ['json', 'ndjson'] }),
  make('json', 'xml', {
    value: true,
    hint: VALUE_HINTS.xml,
    write: async (input, o, notes) => xmlOut(jsonToXml(readStructured(input, notes)), notes),
  }),
  ...TABLE_OUTPUTS.map((to) => make('json', to)),
  // XML in
  make('xml', 'json', { hint: 'Elements become objects; attributes start with @.' }),
  make('xml', 'ndjson', { hint: 'One line per repeated element.' }),
  make('xml', 'yaml', { hint: 'Elements become keys; attributes start with @.' }),
  ...TABLE_OUTPUTS.map((to) => make('xml', to)),
];
