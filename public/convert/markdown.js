// JS SPEC // CONVERT - a small, safe Markdown renderer (CommonMark-ish, with GitHub tables, task
// lists, strikethrough and bare-link autolinks). No dependencies, no DOM.
//
// Safety rules, which the tests hold it to:
//   - Raw HTML in the source is never passed through: it is shown as text.
//   - Link and image addresses must be http:, https:, mailto: or relative (isSafeUrl checks after
//     decoding entities and stripping invisible characters). Anything else is dropped and only
//     the link text (or the image's description) is kept.
//   - Every attribute is quoted and escaped.
//
// parseMarkdown() builds a small tree; markdownToHtml() and markdownToText() render it.

import { escapeHtml, isSafeUrl, isRemoteUrl, encodeUrl, fromCodePoint, namedEntity, alignTable, textWidth, trimLineEnds, trimEndSpaces, oneLine } from './html-text.js';

/** How deep block quotes and lists may nest before the rest is read as plain paragraphs. */
const MAX_DEPTH = 48;
/** How deep emphasis, links and images may nest; deeper markers are left as text. */
const MAX_INLINE_DEPTH = 32;

// ---------------------------------------------------------------------------------------------
// Block structure

const isBlank = (l) => /^[ \t]*$/.test(l);
const indentOf = (l) => /^ */.exec(l)[0].length;
const RE_ATX = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/;
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_QUOTE = /^ {0,3}>/;
const RE_LIST = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)/;
const RE_SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;

// Regexes here are kept free of ambiguous whitespace runs ("[ \t]+$" and friends backtrack in
// quadratic time on long runs of spaces), so trimming is done with plain loops.

/** A GitHub table's delimiter row: | :--- | :---: | ---: | */
function isDelimRow(line) {
  if (indentOf(line) > 3) return false;
  let s = trimEndSpaces(line.trim());
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  if (!s.trim()) return false;
  return s.split('|').every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function fenceOpen(line) {
  const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m || (m[2][0] === '`' && m[3].includes('`'))) return null;
  return { indent: m[1].length, ch: m[2][0], len: m[2].length, info: m[3].trim() };
}

function fenceCloses(line, f) {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m && m[1][0] === f.ch && m[1].length >= f.len;
}

/** Leading tabs become spaces (tab stops of 4), so indentation can be counted. */
function expandLeadingTabs(line) {
  if (!/^ *\t/.test(line)) return line;
  let col = 0;
  let k = 0;
  let out = '';
  for (; k < line.length && (line[k] === ' ' || line[k] === '\t'); k++) {
    const w = line[k] === '\t' ? 4 - (col % 4) : 1;
    out += ' '.repeat(w);
    col += w;
  }
  return out + line.slice(k);
}

/** Cells of a table row: outer pipes dropped, split on pipes that aren't escaped. */
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '\\' && s[k + 1] === '|') {
      cur += '|';
      k++;
    } else if (c === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function parseAligns(line) {
  return splitRow(line).map((c) => {
    const l = c.startsWith(':');
    const r = c.endsWith(':');
    return l && r ? 'center' : r ? 'right' : l ? 'left' : '';
  });
}

function tableStarts(lines, i) {
  const line = lines[i];
  if (!line.includes('|') || i + 1 >= lines.length || !isDelimRow(lines[i + 1])) return false;
  // The header and the delimiter row must have the same number of cells ("a | b" over "---" is a heading).
  return splitRow(line).length === parseAligns(lines[i + 1]).length;
}

/** True when a line would start a new block and so ends a paragraph. */
function interrupts(line) {
  if (fenceOpen(line) || RE_ATX.test(line) || RE_HR.test(line) || RE_QUOTE.test(line)) return true;
  const m = RE_LIST.exec(line);
  if (!m) return false;
  if (isBlank(line.slice(m[0].length))) return false; // an empty item can't interrupt a paragraph
  if (/\d/.test(m[2][0]) && parseInt(m[2], 10) !== 1) return false;
  return true;
}

function normLabel(label) {
  return label.trim().replace(/\s+/g, ' ').toUpperCase().toLowerCase();
}

// Whitespace that may include one line break, written so a run of spaces can only match one way.
// The address must be followed by whitespace or the end, so it can't be backtracked into either.
const RE_REF = /^ {0,3}\[((?:[^\\[\]]|\\[\s\S]){1,999})\]:[ \t]*(?:\n[ \t]*)?(?:<([^<>\n]*)>|([^\s<][^\s]*))(?=\s|$)(?:(?=[ \t\n])[ \t]*(?:\n[ \t]*)?("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\((?:[^()\\]|\\[\s\S])*\)))?[ \t]*(?:\n|$)/;

/** Takes link reference definitions off the start of a paragraph into `refs`. */
function extractRefs(raw, refs) {
  let s = raw;
  for (;;) {
    const m = RE_REF.exec(s);
    if (!m || !m[1].trim()) return s;
    const key = normLabel(m[1]);
    if (!refs.has(key)) {
      refs.set(key, {
        dest: unescapeText(m[2] ?? m[3]),
        title: m[4] === undefined ? null : unescapeText(m[4].slice(1, -1)),
      });
    }
    s = s.slice(m[0].length);
  }
}

function parseBlocks(lines, refs, depth) {
  const out = [];
  const n = lines.length;
  let i = 0;
  let blankBefore = false;
  const push = (b) => {
    b.blankBefore = blankBefore && out.length > 0;
    out.push(b);
    blankBefore = false;
  };

  while (i < n) {
    const line = lines[i];
    if (isBlank(line)) {
      blankBefore = true;
      i++;
      continue;
    }

    // Indented code: 4+ spaces.
    if (indentOf(line) >= 4) {
      const buf = [];
      let end = i;
      for (let j = i; j < n && (isBlank(lines[j]) || indentOf(lines[j]) >= 4); j++) {
        buf.push(lines[j].slice(4));
        if (!isBlank(lines[j])) end = j + 1;
      }
      push({ t: 'code', lang: '', v: `${buf.slice(0, end - i).join('\n')}\n` });
      i = end;
      continue;
    }

    const f = fenceOpen(line);
    if (f) {
      const buf = [];
      i++;
      while (i < n && !fenceCloses(lines[i], f)) {
        const l = lines[i];
        buf.push(l.slice(Math.min(f.indent, indentOf(l))));
        i++;
      }
      if (i < n) i++; // the closing fence
      const lang = unescapeText(f.info.split(/\s+/)[0] ?? '');
      push({ t: 'code', lang, v: buf.length ? `${buf.join('\n')}\n` : '' });
      continue;
    }

    let m = RE_ATX.exec(line);
    if (m) {
      // Drop a closing run of #s, when it stands on its own after a space ("# Title ##").
      let raw = trimEndSpaces(m[2]);
      let k = raw.length;
      while (k > 0 && raw[k - 1] === '#') k--;
      if (k < raw.length && (k === 0 || raw[k - 1] === ' ' || raw[k - 1] === '\t')) raw = raw.slice(0, k);
      raw = raw.trim();
      push({ t: 'heading', level: m[1].length, raw });
      i++;
      continue;
    }

    if (RE_HR.test(line)) {
      push({ t: 'hr' });
      i++;
      continue;
    }

    if (RE_QUOTE.test(line) && depth < MAX_DEPTH) {
      const buf = [];
      while (i < n) {
        const l = lines[i];
        if (RE_QUOTE.test(l)) buf.push(expandLeadingTabs(l.replace(/^ {0,3}> ?/, '')));
        else if (!isBlank(l) && buf.length && !isBlank(buf[buf.length - 1]) && !interrupts(l)) buf.push(l);
        else break;
        i++;
      }
      push({ t: 'quote', c: parseBlocks(buf, refs, depth + 1) });
      continue;
    }

    if (RE_LIST.test(line) && depth < MAX_DEPTH) {
      const res = parseList(lines, i, refs, depth);
      push(res.block);
      i = res.end;
      continue;
    }

    if (tableStarts(lines, i)) {
      const aligns = parseAligns(lines[i + 1]);
      const head = splitRow(line);
      const rows = [];
      i += 2;
      while (i < n && !isBlank(lines[i]) && !interrupts(lines[i])) rows.push(splitRow(lines[i++]));
      push({ t: 'table', aligns, head, rows });
      continue;
    }

    // A paragraph, or a setext heading.
    const buf = [line];
    let setext = 0;
    i++;
    while (i < n) {
      const l = lines[i];
      if (isBlank(l)) break;
      const sm = RE_SETEXT.exec(l);
      if (sm) {
        setext = sm[1][0] === '=' ? 1 : 2;
        i++;
        break;
      }
      if (interrupts(l) || tableStarts(lines, i)) break;
      buf.push(l);
      i++;
    }
    const raw = extractRefs(buf.map((l) => l.replace(/^[ \t]+/, '')).join('\n'), refs);
    if (setext && raw.trim()) push({ t: 'heading', level: setext, raw: raw.trim() });
    else if (setext) push(setext === 2 ? { t: 'hr' } : { t: 'para', raw: lines[i - 1].trim() });
    else if (raw.trim()) push({ t: 'para', raw: trimEndSpaces(raw) });
  }
  return out;
}

function parseList(lines, start, refs, depth) {
  const first = RE_LIST.exec(lines[start]);
  const ordered = /\d/.test(first[2][0]);
  const kindOf = (mk) => (/\d/.test(mk[0]) ? `o${mk.slice(-1)}` : `b${mk}`);
  const kind = kindOf(first[2]);
  const n = lines.length;
  const items = [];
  let loose = false;
  let i = start;

  while (i < n) {
    const line = lines[i];
    const m = RE_LIST.exec(line);
    if (!m || kindOf(m[2]) !== kind || RE_HR.test(line)) break;
    const markerEnd = m[1].length + m[2].length;
    const after = line.slice(markerEnd);
    let contentIndent;
    let firstContent;
    if (isBlank(after)) {
      contentIndent = markerEnd + 1;
      firstContent = '';
    } else if (m[3].includes('\t')) {
      contentIndent = markerEnd + 1;
      firstContent = after.replace(/^[ \t]+/, '');
    } else if (m[3].length > 4) {
      contentIndent = markerEnd + 1;
      firstContent = after.slice(1); // starts with indented code
    } else {
      contentIndent = markerEnd + m[3].length;
      firstContent = after.slice(m[3].length);
    }

    const buf = [firstContent];
    let j = i + 1;
    while (j < n) {
      const l = lines[j];
      if (isBlank(l)) {
        if (firstContent === '' && buf.length === 1) break; // an empty item ends at a blank line
        buf.push('');
        j++;
        continue;
      }
      if (indentOf(l) >= contentIndent) {
        buf.push(l.slice(contentIndent));
        j++;
        continue;
      }
      const prev = buf[buf.length - 1];
      if (!isBlank(prev) && !interrupts(l) && !RE_LIST.test(l) && !fenceOpen(prev.trimStart())) {
        buf.push(l); // lazy continuation of a paragraph
        j++;
        continue;
      }
      break;
    }
    let trailing = 0;
    while (buf.length > 1 && isBlank(buf[buf.length - 1])) {
      buf.pop();
      trailing++;
    }

    const children = parseBlocks(buf, refs, depth + 1);
    let task = null;
    const lead = children[0];
    if (lead?.t === 'para') {
      const tm = /^\[([ xX])\][ \t]+(?=\S)/.exec(lead.raw);
      if (tm) {
        task = tm[1] !== ' ';
        lead.raw = lead.raw.slice(tm[0].length);
      }
    }
    items.push({ task, c: children });
    if (children.some((b, k) => k > 0 && b.blankBefore)) loose = true;

    i = j;
    if (trailing) {
      const next = i < n ? RE_LIST.exec(lines[i]) : null;
      if (next && kindOf(next[2]) === kind && !RE_HR.test(lines[i])) loose = true;
      else {
        i = j - trailing;
        break;
      }
    }
  }
  const startNo = ordered ? parseInt(first[2], 10) : 1;
  return { block: { t: 'list', ordered, start: startNo, tight: !loose, items }, end: i };
}

// ---------------------------------------------------------------------------------------------
// Inline content

const ASCII_PUNCT = /^[!-/:-@[-`{-~]$/;
const PUNCT = /[\p{P}\p{S}]/u;
const SPACE = /\s/u;
const RE_ENTITY = /&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/y;
const RE_AUTOLINK = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>\u0000-\u001f]*)>/y;
const RE_EMAIL = /<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/y;
const RE_BARE = /(?:https?:\/\/|www\.)[^\s<]*/iy;
const SPECIAL = new Set(['\\', '`', '*', '_', '~', '!', '[', ']', '<', '\n', '&', 'h', 'H', 'w', 'W']);

/** A reference like &amp; or &#38; -> its character, or null when it isn't one. */
function entityAt(s, i) {
  RE_ENTITY.lastIndex = i;
  const m = RE_ENTITY.exec(s);
  if (!m) return null;
  if (m[1] !== undefined) return { v: fromCodePoint(parseInt(m[1], 16)), end: i + m[0].length };
  if (m[2] !== undefined) return { v: fromCodePoint(parseInt(m[2], 10)), end: i + m[0].length };
  const v = namedEntity(m[3]);
  return v === undefined ? null : { v, end: i + m[0].length };
}

/** Backslash escapes and entity references resolved (for link addresses, titles, info strings). */
function unescapeText(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length && ASCII_PUNCT.test(s[i + 1])) {
      out += s[++i];
    } else if (c === '&') {
      const e = entityAt(s, i);
      if (e) {
        out += e.v;
        i = e.end - 1;
      } else out += c;
    } else out += c;
  }
  return out;
}

const charBefore = (s, i) => {
  if (i <= 0) return '\n';
  const c = s.charCodeAt(i - 1);
  return c >= 0xdc00 && c <= 0xdfff && i >= 2 ? s.slice(i - 2, i) : s[i - 1];
};
const charAfter = (s, i) => (i < s.length ? String.fromCodePoint(s.codePointAt(i)) : '\n');

function skipSpace(s, i) {
  let nl = false;
  while (i < s.length) {
    if (s[i] === ' ' || s[i] === '\t') i++;
    else if (s[i] === '\n' && !nl) {
      nl = true;
      i++;
    } else break;
  }
  return i;
}

/** After "]": an inline link's "(address "title")" -> { dest, title, end } or null. */
function linkTail(s, i) {
  if (s[i] !== '(') return null;
  const n = s.length;
  let j = skipSpace(s, i + 1);
  let dest;
  if (s[j] === '<') {
    let k = j + 1;
    while (k < n && s[k] !== '>' && s[k] !== '\n' && s[k] !== '<') k += s[k] === '\\' && k + 1 < n ? 2 : 1;
    if (s[k] !== '>') return null;
    dest = s.slice(j + 1, k);
    j = k + 1;
  } else {
    let parens = 0;
    let k = j;
    while (k < n) {
      const c = s[k];
      if (c === '\\' && k + 1 < n && ASCII_PUNCT.test(s[k + 1])) {
        k += 2;
        continue;
      }
      if (c === '(') {
        if (++parens > 32) return null;
      } else if (c === ')') {
        if (parens === 0) break;
        parens--;
      } else if (c <= ' ' || c === '\u007f') break;
      k++;
    }
    if (parens) return null;
    dest = s.slice(j, k);
    j = k;
  }
  const afterDest = j;
  j = skipSpace(s, j);
  let title = null;
  if (j > afterDest && (s[j] === '"' || s[j] === "'" || s[j] === '(')) {
    const close = s[j] === '(' ? ')' : s[j];
    let k = j + 1;
    while (k < n && s[k] !== close) {
      if (s[k] === '\\' && k + 1 < n) k++;
      else if (close === ')' && s[k] === '(') return null;
      k++;
    }
    if (k >= n) return null;
    title = s.slice(j + 1, k);
    j = skipSpace(s, k + 1);
  }
  if (s[j] !== ')') return null;
  return { dest: unescapeText(dest), title: title === null ? null : unescapeText(title), end: j + 1 };
}

/** "[label]" at i -> { label, end } or null. */
function labelAt(s, i) {
  if (s[i] !== '[') return null;
  let k = i + 1;
  while (k < s.length && s[k] !== ']') {
    if (s[k] === '[') return null;
    if (s[k] === '\\') k++;
    k++;
    if (k - i > 1000) return null;
  }
  return k < s.length ? { label: s.slice(i + 1, k), end: k + 1 } : null;
}

const TRAILING_PUNCT = '?!.,:*_~\'"';

/** A GitHub-style bare link (www.x.y or http(s)://x.y) at i -> { text, href, end } or null. */
function bareLinkAt(s, i) {
  const b = charBefore(s, i);
  if (!(SPACE.test(b) || '*_~('.includes(b))) return null;
  RE_BARE.lastIndex = i;
  const m = RE_BARE.exec(s);
  if (!m) return null;
  let text = m[0];
  let host = /^(?:https?:\/\/)?([^/?#]*)/i.exec(text)[1];
  let h = host.length;
  while (h > 0 && (TRAILING_PUNCT.includes(host[h - 1]) || host[h - 1] === ')')) h--;
  host = host.slice(0, h);
  if (host.length > 253 || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+(?::\d+)?$/.test(host)) return null;
  // Trailing punctuation isn't part of the link; nor is a ")" without its "(", nor "&name;".
  let open = 0;
  let close = 0;
  for (let k = 0; k < text.length; k++) {
    if (text[k] === '(') open++;
    else if (text[k] === ')') close++;
  }
  let end = text.length;
  for (;;) {
    const last = text[end - 1];
    if (TRAILING_PUNCT.includes(last)) end--;
    else if (last === ')' && close > open) {
      end--;
      close--;
    } else if (last === ';') {
      let k = end - 2;
      while (k >= 0 && /[A-Za-z0-9]/.test(text[k])) k--;
      if (k >= 0 && k < end - 2 && text[k] === '&') end = k;
      else break;
    } else break;
  }
  text = text.slice(0, end);
  if (!/[A-Za-z0-9]\.[A-Za-z0-9]/.test(text)) return null;
  return { text, href: /^www\./i.test(text) ? `http://${text}` : text, end: i + text.length };
}

/** Inline Markdown -> a list of nodes ({ t: 'text'|'code'|'em'|'strong'|'del'|'link'|'img'|'br'|'softbr' }). */
export function parseInline(src, refs = new Map()) {
  const s = src;
  const n = s.length;
  const head = { t: 'head', prev: null, next: null };
  let tail = head;
  const append = (node) => {
    node.prev = tail;
    node.next = null;
    tail.next = node;
    tail = node;
    return node;
  };
  const text = (v) => {
    if (tail.t === 'text' && !tail.special) tail.v += v;
    else append({ t: 'text', v });
  };
  const unlink = (node) => {
    node.prev.next = node.next;
    if (node.next) node.next.prev = node.prev;
    if (tail === node) tail = node.prev;
  };

  const dhead = { prev: null, next: null };
  let lastDelim = dhead;
  const removeDelim = (d) => {
    d.prev.next = d.next;
    if (d.next) d.next.prev = d.prev;
    if (lastDelim === d) lastDelim = d.prev;
  };
  const brackets = [];
  let seq = 0; // each bracket's number, in order
  let linkFloor = 0; // non-image brackets numbered below this are spent (a link was made after them)
  let allFloor = 0; // every bracket numbered below this is spent (nesting got too deep)
  const noCloser = new Set();

  const processEmphasis = (bottom) => {
    const openersBottom = new Map();
    let closer = bottom.next;
    while (closer) {
      if (!closer.canClose) {
        closer = closer.next;
        continue;
      }
      const key = `${closer.ch}${closer.canOpen ? 1 : 0}${closer.orig % 3}`;
      const floor = openersBottom.get(key);
      let opener = closer.prev;
      let found = null;
      while (opener && opener !== bottom && opener !== floor) {
        if (opener.ch === closer.ch && opener.canOpen) {
          if (closer.ch === '~') {
            if (opener.count === closer.count) {
              found = opener;
              break;
            }
          } else if (!((opener.canClose || closer.canOpen) && (opener.orig + closer.orig) % 3 === 0 && !(opener.orig % 3 === 0 && closer.orig % 3 === 0))) {
            found = opener;
            break;
          }
        }
        opener = opener.prev;
      }
      if (!found) {
        openersBottom.set(key, closer.prev);
        const next = closer.next;
        if (!closer.canOpen) removeDelim(closer);
        closer = next;
        continue;
      }
      let depth = 0;
      for (let x = found.node.next; x && x !== closer.node; x = x.next) if (x.d > depth) depth = x.d;
      if (depth >= MAX_INLINE_DEPTH) {
        // Too deep: these markers stay as text, and so does every earlier one, since any pair
        // they could still make would wrap this one and be deeper still.
        const next = closer.next;
        bottom.next = next;
        if (next) next.prev = bottom;
        else lastDelim = bottom;
        closer = next;
        continue;
      }
      const use = closer.ch === '~' ? closer.count : closer.count >= 2 && found.count >= 2 ? 2 : 1;
      const type = closer.ch === '~' ? 'del' : use === 2 ? 'strong' : 'em';
      found.count -= use;
      closer.count -= use;
      found.node.v = found.node.v.slice(0, found.count);
      closer.node.v = closer.node.v.slice(0, closer.count);
      const children = [];
      for (let x = found.node.next; x && x !== closer.node; x = x.next) children.push(x);
      const wrap = { t: type, c: children, d: depth + 1, prev: found.node, next: closer.node };
      found.node.next = wrap;
      closer.node.prev = wrap;
      found.next = closer;
      closer.prev = found;
      if (found.count === 0) {
        unlink(found.node);
        removeDelim(found);
      }
      if (closer.count === 0) {
        const next = closer.next;
        unlink(closer.node);
        removeDelim(closer);
        closer = next;
      }
    }
  };

  let i = 0;
  while (i < n) {
    const c = s[i];

    if (c === '\\') {
      const d = s[i + 1];
      if (d === '\n') {
        append({ t: 'br' });
        i = skipLeading(s, i + 2);
      } else if (d !== undefined && ASCII_PUNCT.test(d)) {
        text(d);
        i += 2;
      } else {
        text('\\');
        i++;
      }
      continue;
    }

    if (c === '`') {
      let len = 1;
      while (s[i + len] === '`') len++;
      let close = -1;
      if (!noCloser.has(len)) {
        let k = i + len;
        while ((k = s.indexOf('`', k)) !== -1) {
          let r = 1;
          while (s[k + r] === '`') r++;
          if (r === len) {
            close = k;
            break;
          }
          k += r;
        }
        if (close < 0) noCloser.add(len);
      }
      if (close < 0) {
        text('`'.repeat(len));
        i += len;
      } else {
        let v = s.slice(i + len, close).replace(/\n/g, ' ');
        if (/^ [\s\S]* $/.test(v) && /[^ ]/.test(v)) v = v.slice(1, -1);
        append({ t: 'code', v });
        i = close + len;
      }
      continue;
    }

    if (c === '*' || c === '_' || c === '~') {
      let len = 1;
      while (s[i + len] === c) len++;
      const before = charBefore(s, i);
      const after = charAfter(s, i + len);
      const wsB = SPACE.test(before);
      const wsA = SPACE.test(after);
      const pB = PUNCT.test(before);
      const pA = PUNCT.test(after);
      const left = !wsA && (!pA || wsB || pB);
      const right = !wsB && (!pB || wsA || pA);
      const run = s.slice(i, i + len);
      i += len;
      if (c === '~' && len > 2) {
        text(run);
        continue;
      }
      const canOpen = c === '_' ? left && (!right || pB) : left;
      const canClose = c === '_' ? right && (!left || pA) : right;
      const node = append({ t: 'text', v: run, special: true });
      if (canOpen || canClose) {
        const d = { node, ch: c, count: len, orig: len, canOpen, canClose, prev: lastDelim, next: null };
        lastDelim.next = d;
        lastDelim = d;
      }
      continue;
    }

    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const image = c === '!';
      const node = append({ t: 'text', v: image ? '![' : '[', special: true });
      i += image ? 2 : 1;
      brackets.push({ node, image, seq: seq++, delim: lastDelim, pos: i });
      continue;
    }

    if (c === ']') {
      i++;
      const br = brackets[brackets.length - 1];
      // Links can't contain links: once one is made, every "[" before it is spent (images are not).
      // Watermarks instead of a loop over the open brackets keep this linear.
      const active = br && br.seq >= allFloor && (br.image || br.seq >= linkFloor);
      if (!active) {
        if (br) brackets.pop();
        text(']');
        continue;
      }
      let res = linkTail(s, i);
      if (!res) {
        const full = labelAt(s, i);
        let label;
        let end = i;
        if (full && full.label.trim()) {
          label = full.label;
          end = full.end;
        } else {
          label = i - 1 - br.pos <= 999 ? s.slice(br.pos, i - 1) : '';
          if (full) end = full.end;
        }
        const ref = label && label.length <= 999 && !/[[\]]/.test(label.replace(/\\./g, '')) ? refs.get(normLabel(label)) : undefined;
        if (ref) res = { dest: ref.dest, title: ref.title, end };
      }
      brackets.pop();
      if (!res) {
        text(']');
        continue;
      }
      processEmphasis(br.delim);
      br.delim.next = null;
      lastDelim = br.delim;
      const children = [];
      let depth = 0;
      for (let x = br.node.next; x; x = x.next) {
        children.push(x);
        if (x.d > depth) depth = x.d;
      }
      if (depth >= MAX_INLINE_DEPTH) {
        // Too deep: this and every bracket around it stay as text.
        allFloor = seq;
        text(']');
        continue;
      }
      const link = { t: br.image ? 'img' : 'link', c: children, d: depth + 1, href: res.dest, title: res.title };
      link.prev = br.node.prev;
      link.prev.next = link;
      link.next = null;
      tail = link;
      if (!br.image) linkFloor = seq;
      i = res.end;
      continue;
    }

    if (c === '<') {
      RE_AUTOLINK.lastIndex = i;
      let m = RE_AUTOLINK.exec(s);
      if (m) {
        append({ t: 'link', href: m[1], title: null, c: [{ t: 'text', v: m[1] }], auto: true });
        i += m[0].length;
        continue;
      }
      RE_EMAIL.lastIndex = i;
      m = RE_EMAIL.exec(s);
      if (m) {
        append({ t: 'link', href: `mailto:${m[1]}`, title: null, c: [{ t: 'text', v: m[1] }], auto: true });
        i += m[0].length;
        continue;
      }
      text('<');
      i++;
      continue;
    }

    if (c === '\n') {
      let hard = false;
      if (tail.t === 'text' && !tail.special) {
        let end = tail.v.length;
        while (end > 0 && tail.v.charCodeAt(end - 1) === 32) end--;
        const trimmed = tail.v.slice(0, end);
        hard = tail.v.length - trimmed.length >= 2;
        tail.v = trimmed;
      }
      append({ t: hard ? 'br' : 'softbr' });
      i = skipLeading(s, i + 1);
      continue;
    }

    if (c === '&') {
      const e = entityAt(s, i);
      if (e) {
        text(e.v);
        i = e.end;
      } else {
        text('&');
        i++;
      }
      continue;
    }

    if ((c === 'h' || c === 'H' || c === 'w' || c === 'W') && !brackets.length) {
      const b = bareLinkAt(s, i);
      if (b) {
        append({ t: 'link', href: b.href, title: null, c: [{ t: 'text', v: b.text }], auto: true });
        i = b.end;
        continue;
      }
    }

    // Plain text up to the next character that might mean something.
    let j = i + 1;
    while (j < n && !SPECIAL.has(s[j])) j++;
    text(s.slice(i, j));
    i = j;
  }

  processEmphasis(dhead);
  return finish(head.next);
}

function skipLeading(s, i) {
  while (s[i] === ' ' || s[i] === '\t') i++;
  return i;
}

/** The linked list -> plain arrays, adjacent text merged, empty text dropped. */
function finish(first) {
  const out = [];
  for (let x = first; x; x = x.next) push(out, x);
  return out;
}

function push(out, x) {
  if (x.t === 'text') {
    if (!x.v) return;
    const last = out[out.length - 1];
    if (last?.t === 'text') last.v += x.v;
    else out.push({ t: 'text', v: x.v });
    return;
  }
  const node = { t: x.t };
  if (x.v !== undefined) node.v = x.v;
  if (x.c) {
    node.c = [];
    for (const k of x.c) push(node.c, k);
  }
  if (x.href !== undefined) {
    node.href = x.href;
    node.title = x.title;
    if (x.auto) node.auto = true;
  }
  out.push(node);
}

function resolveInlines(blocks, refs) {
  for (const b of blocks) {
    if (b.t === 'para' || b.t === 'heading') b.c = parseInline(b.raw, refs);
    else if (b.t === 'table') {
      b.head = b.head.map((cell) => parseInline(cell, refs));
      b.rows = b.rows.map((r) => r.map((cell) => parseInline(cell, refs)));
    } else if (b.t === 'quote') resolveInlines(b.c, refs);
    else if (b.t === 'list') for (const it of b.items) resolveInlines(it.c, refs);
  }
}

const REPLACEMENT = String.fromCharCode(0xfffd);

/** Markdown source -> { blocks } (block tree with inline nodes resolved). */
export function parseMarkdown(src) {
  const text = String(src ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, REPLACEMENT);
  const lines = text.split('\n').map(expandLeadingTabs);
  const refs = new Map();
  const blocks = parseBlocks(lines, refs, 0);
  resolveInlines(blocks, refs);
  return { blocks };
}

// ---------------------------------------------------------------------------------------------
// HTML output

/** Inline nodes -> their plain text (for alt text, titles and heading ids). */
export function plainText(nodes) {
  let out = '';
  for (const x of nodes) {
    if (x.t === 'text' || x.t === 'code') out += x.v;
    else if (x.t === 'br' || x.t === 'softbr') out += x.t === 'br' ? '\n' : ' ';
    else if (x.c) out += plainText(x.c);
  }
  return out;
}

const RAW_TAG = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|<!--/g;

function inlineHtml(nodes, ctx) {
  let out = '';
  for (const x of nodes) {
    switch (x.t) {
      case 'text':
        if (x.v.includes('<')) ctx.rawHtml += (x.v.match(RAW_TAG) ?? []).length;
        out += escapeHtml(x.v);
        break;
      case 'code':
        out += `<code>${escapeHtml(x.v)}</code>`;
        break;
      case 'em':
      case 'strong':
      case 'del':
        out += `<${x.t}>${inlineHtml(x.c, ctx)}</${x.t}>`;
        break;
      case 'br':
        out += '<br>\n';
        break;
      case 'softbr':
        out += '\n';
        break;
      case 'link':
        if (isSafeUrl(x.href)) {
          const title = x.title ? ` title="${escapeHtml(x.title)}"` : '';
          out += `<a href="${escapeHtml(encodeUrl(x.href))}"${title}>${inlineHtml(x.c, ctx)}</a>`;
        } else {
          ctx.unsafe++;
          out += inlineHtml(x.c, ctx);
        }
        break;
      case 'img': {
        const alt = plainText(x.c);
        if (isSafeUrl(x.href) && isRemoteUrl(x.href) && !ctx.remoteImages) {
          // A picture from another site would tell that site when the page is opened.
          ctx.remote++;
          out += escapeHtml(alt);
        } else if (isSafeUrl(x.href)) {
          const title = x.title ? ` title="${escapeHtml(x.title)}"` : '';
          out += `<img src="${escapeHtml(encodeUrl(x.href))}" alt="${escapeHtml(alt)}"${title}>`;
        } else {
          ctx.unsafe++;
          out += escapeHtml(alt);
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function slug(text, ctx) {
  const base = text.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-') || 'section';
  const seen = ctx.ids.get(base) ?? 0;
  ctx.ids.set(base, seen + 1);
  return seen ? `${base}-${seen}` : base;
}

const ALIGN_STYLE = { left: ' style="text-align:left"', right: ' style="text-align:right"', center: ' style="text-align:center"', '': '' };

function blocksHtml(blocks, ctx, tight = false) {
  let out = '';
  for (const b of blocks) {
    switch (b.t) {
      case 'para':
        out += tight ? `${inlineHtml(b.c, ctx)}\n` : `<p>${inlineHtml(b.c, ctx)}</p>\n`;
        break;
      case 'heading': {
        const id = slug(plainText(b.c), ctx);
        if (!ctx.title) ctx.title = plainText(b.c).replace(/\s+/g, ' ').trim();
        out += `<h${b.level} id="${escapeHtml(id)}">${inlineHtml(b.c, ctx)}</h${b.level}>\n`;
        break;
      }
      case 'code': {
        const lang = b.lang.replace(/[^\w+#.-]/g, '');
        out += `<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(b.v)}</code></pre>\n`;
        break;
      }
      case 'quote':
        out += `<blockquote>\n${blocksHtml(b.c, ctx)}</blockquote>\n`;
        break;
      case 'hr':
        out += '<hr>\n';
        break;
      case 'list': {
        const tag = b.ordered ? 'ol' : 'ul';
        const start = b.ordered && b.start !== 1 ? ` start="${b.start}"` : '';
        const hasTasks = b.items.some((it) => it.task !== null);
        out += `<${tag}${start}${hasTasks ? ' class="contains-task-list"' : ''}>\n`;
        for (const it of b.items) {
          const box = it.task === null ? '' : `<input type="checkbox" disabled${it.task ? ' checked' : ''}> `;
          const cls = it.task === null ? '' : ' class="task-list-item"';
          let inner = blocksHtml(it.c, ctx, b.tight);
          if (inner && !(b.tight && it.c[0].t === 'para')) inner = `\n${inner}`;
          if (b.tight && it.c[it.c.length - 1]?.t === 'para') inner = inner.replace(/\n$/, '');
          out += `<li${cls}>${box}${inner}</li>\n`;
        }
        out += `</${tag}>\n`;
        break;
      }
      case 'table': {
        const cols = b.aligns.length;
        const cells = (row, tag) => Array.from({ length: cols }, (_, k) => `<${tag}${ALIGN_STYLE[b.aligns[k]]}>${inlineHtml(row[k] ?? [], ctx)}</${tag}>`).join('');
        out += `<table>\n<thead>\n<tr>${cells(b.head, 'th')}</tr>\n</thead>\n`;
        if (b.rows.length) out += `<tbody>\n${b.rows.map((r) => `<tr>${cells(r, 'td')}</tr>\n`).join('')}</tbody>\n`;
        out += '</table>\n';
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/**
 * Markdown -> HTML. -> { html, title, unsafe, remote, rawHtml }: `title` is the first heading's
 * text, `unsafe` how many links/images were dropped as unsafe, `remote` how many pictures from
 * the web were left out (their description kept; `remoteImages` keeps them), `rawHtml` how many
 * HTML tags were shown as text.
 */
export function markdownToHtml(src, { remoteImages = false } = {}) {
  const { blocks } = parseMarkdown(src);
  const ctx = { unsafe: 0, remote: 0, rawHtml: 0, ids: new Map(), title: '', remoteImages };
  const html = blocksHtml(blocks, ctx);
  return { html, title: ctx.title, unsafe: ctx.unsafe, remote: ctx.remote, rawHtml: ctx.rawHtml };
}

// ---------------------------------------------------------------------------------------------
// Plain text output

function inlineText(nodes) {
  let out = '';
  for (const x of nodes) {
    switch (x.t) {
      case 'text':
      case 'code':
        out += x.v;
        break;
      case 'br':
      case 'softbr':
        out += '\n';
        break;
      case 'link': {
        const inner = inlineText(x.c);
        const href = x.href.replace(/^mailto:/i, '');
        const show = !x.auto && isSafeUrl(x.href) && x.href && !x.href.startsWith('#') && inner.trim() !== href && inner.trim() !== x.href;
        out += show ? `${inner} (${href})` : inner;
        break;
      }
      case 'img':
        out += plainText(x.c);
        break;
      default:
        if (x.c) out += inlineText(x.c);
    }
  }
  return out;
}

const indentRest = (text, width) => text.replace(/\n(?=.)/g, `\n${' '.repeat(width)}`);

function blocksText(blocks, tight = false) {
  const parts = [];
  for (const b of blocks) {
    switch (b.t) {
      case 'para':
        parts.push(inlineText(b.c));
        break;
      case 'heading': {
        const t = oneLine(inlineText(b.c));
        parts.push(b.level <= 2 && t ? `${t}\n${(b.level === 1 ? '=' : '-').repeat(textWidth(t))}` : t);
        break;
      }
      case 'code':
        parts.push(b.v.replace(/\n$/, '').split('\n').map((l) => (l ? `    ${l}` : '')).join('\n'));
        break;
      case 'quote':
        parts.push(blocksText(b.c).split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n'));
        break;
      case 'hr':
        parts.push('----------');
        break;
      case 'list': {
        let n = b.start;
        const items = b.items.map((it) => {
          const marker = `${b.ordered ? `${n++}.` : '-'} ${it.task === null ? '' : it.task ? '[x] ' : '[ ] '}`;
          const body = blocksText(it.c, b.tight);
          return body ? indentRest(marker + body, b.ordered ? String(n - 1).length + 2 : 2) : marker.trimEnd();
        });
        parts.push(items.join(b.tight ? '\n' : '\n\n'));
        break;
      }
      case 'table': {
        const rows = [b.head].concat(b.rows).map((r) => Array.from({ length: b.aligns.length }, (_, k) => oneLine(inlineText(r[k] ?? []))));
        parts.push(alignTable(rows, { header: true, aligns: b.aligns }));
        break;
      }
      default:
        break;
    }
  }
  return parts.filter((p) => p !== '').join(tight ? '\n' : '\n\n');
}

/** Markdown -> readable plain text (no markup; links keep their address in brackets). */
export function markdownToText(src) {
  const text = blocksText(parseMarkdown(src).blocks);
  return text ? `${trimLineEnds(text)}\n` : '';
}
