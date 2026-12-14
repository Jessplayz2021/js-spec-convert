// JS SPEC // CONVERT - CSV and TSV (RFC 4180): quoted fields, doubled quotes, line breaks inside
// quotes, CRLF / LF / CR line ends, ragged rows, and a delimiter sniffer for , ; tab and |.
// The byte-order mark is already gone: core's decodeText drops it.

import { ConvertError } from './core.js';

export const DELIMITERS = Object.freeze({ comma: ',', semicolon: ';', tab: '\t', pipe: '|' });
export const DELIMITER_NAMES = Object.freeze({ ',': 'commas', ';': 'semicolons', '\t': 'tabs', '|': 'pipes' });

/** The most cells a table may have once its rows are padded to the same width. */
export const MAX_TABLE_CELLS = 20_000_000;

const count = (n) => n.toLocaleString('en-GB');

/**
 * Refuses a table too big to hold: more than MAX_TABLE_CELLS cells, or one that would be almost
 * all padding (a tiny file whose rows differ wildly in length can't be blown up into gigabytes).
 * `filled` is how many cells the input really has.
 */
export function checkTableSize(rows, width, filled) {
  const total = rows * width;
  if (total > MAX_TABLE_CELLS) {
    throw new ConvertError(`This would make a table of ${count(rows)} rows by ${count(width)} columns, which is too big to convert here.`);
  }
  if (total > 1_000_000 && total > 20 * filled) {
    throw new ConvertError(`This would make a table of ${count(rows)} rows by ${count(width)} columns that is almost all empty, which is too big to convert here.`);
  }
}

const QUOTE = 34;
const LF = 10;
const CR = 13;

function lineAt(text, pos) {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < pos; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/**
 * Delimited text -> { rows: string[][], blankLines, strayQuotes }.
 * Blank lines are skipped (and counted). A quote that is never closed is an error, unless
 * `partial` (a sample cut short), when the field just ends. `maxRows` stops early.
 */
export function parseCsv(text, { delimiter = ',', maxRows = Infinity, partial = false } = {}) {
  const d = delimiter.charCodeAt(0);
  const n = text.length;
  const rows = [];
  let row = [];
  let i = 0;
  let blankLines = 0;
  let strayQuotes = 0;
  let quoted = false;
  for (;;) {
    // At the start of a field.
    if (i < n && text.charCodeAt(i) === QUOTE) {
      const open = i;
      let start = i + 1;
      let parts = null;
      let value;
      for (;;) {
        const q = text.indexOf('"', start);
        if (q === -1) {
          if (!partial) {
            throw new ConvertError(`Row ${rows.length + 1} (line ${lineAt(text, open)}): a quote is opened but never closed.`);
          }
          value = (parts ? parts.join('') : '') + text.slice(start);
          i = n;
          break;
        }
        if (text.charCodeAt(q + 1) === QUOTE) {
          (parts ??= []).push(text.slice(start, q + 1));
          start = q + 2;
          continue;
        }
        value = parts ? parts.join('') + text.slice(start, q) : text.slice(start, q);
        i = q + 1;
        break;
      }
      if (i < n) {
        const c = text.charCodeAt(i);
        if (c !== d && c !== LF && c !== CR) {
          // Text after the closing quote ("abc"def): keep it as it is.
          strayQuotes++;
          let j = i;
          while (j < n) {
            const k = text.charCodeAt(j);
            if (k === d || k === LF || k === CR) break;
            j++;
          }
          value += text.slice(i, j);
          i = j;
        }
      }
      row.push(value);
      quoted = true;
    } else {
      let j = i;
      while (j < n) {
        const c = text.charCodeAt(j);
        if (c === d || c === LF || c === CR) break;
        j++;
      }
      row.push(text.slice(i, j));
      i = j;
    }
    if (i < n && text.charCodeAt(i) === d) {
      i++;
      continue;
    }
    // End of a row: a line end or the end of the text.
    if (row.length === 1 && row[0] === '' && !quoted) {
      if (i < n) blankLines++;
    } else {
      rows.push(row);
      if (rows.length >= maxRows) break;
    }
    row = [];
    quoted = false;
    if (i >= n) break;
    i += text.charCodeAt(i) === CR && text.charCodeAt(i + 1) === LF ? 2 : 1;
    if (i >= n) break;
  }
  return { rows, blankLines, strayQuotes };
}

/**
 * The delimiter the text most likely uses: the one that splits the first rows into the same
 * number (2 or more) of columns most consistently. `preferred` wins ties.
 */
export function sniffDelimiter(text, preferred = ',') {
  let sample = text.slice(0, 65536);
  if (sample.length < text.length) {
    const cut = Math.max(sample.lastIndexOf('\n'), sample.lastIndexOf('\r'));
    if (cut > 0) sample = sample.slice(0, cut);
  }
  const order = [preferred, ',', '\t', ';', '|'].filter((c, k, all) => all.indexOf(c) === k);
  let best = { delimiter: preferred, score: 0, width: 1 };
  for (const delimiter of order) {
    const { rows } = parseCsv(sample, { delimiter, maxRows: 50, partial: true });
    if (!rows.length) continue;
    const counts = new Map();
    for (const r of rows) counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
    let width = 1;
    let often = 0;
    for (const [w, c] of counts) if (c > often || (c === often && w > width)) [width, often] = [w, c];
    if (width < 2) continue;
    const score = often / rows.length;
    if (score > best.score + 1e-9 || (Math.abs(score - best.score) <= 1e-9 && width > best.width && best.score > 0)) {
      best = { delimiter, score, width };
    }
  }
  return best.delimiter;
}

const needsQuotes = new Map();
function quoteTest(d) {
  let re = needsQuotes.get(d);
  if (!re) {
    re = new RegExp(`[${d === '\t' ? '\\t' : d === '|' ? '\\|' : d}"\\r\\n]`);
    needsQuotes.set(d, re);
  }
  return re;
}

/** One cell as CSV text, quoted when it has to be. */
export function csvCell(s, delimiter = ',') {
  return quoteTest(delimiter).test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows of strings -> CSV text, CRLF line ends (as RFC 4180 and Excel want), ending in a line end. */
export function writeCsv(rows, delimiter = ',') {
  const re = quoteTest(delimiter);
  const lines = new Array(rows.length);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    let line = '';
    for (let c = 0; c < row.length; c++) {
      const s = row[c];
      if (c) line += delimiter;
      line += re.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }
    lines[r] = line;
  }
  return lines.length ? `${lines.join('\r\n')}\r\n` : '';
}
