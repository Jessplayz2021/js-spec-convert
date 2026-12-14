// JS SPEC // CONVERT - HTML to plain text and to Markdown, without a DOM. Also the small helpers the
// text converters share: entity decoding, HTML escaping, the link safety check, a plain-text
// table layout and the standalone page wrapper.
//
// The tokenizer is forgiving in the way browsers are: unclosed <p>, <li>, <td> and friends close
// themselves, stray end tags are ignored, and script, style, head, template (and other things a
// reader never sees) are dropped with their contents.

// ---------------------------------------------------------------------------------------------
// Entities

const LATIN1 = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'.split(' ');
const GREEK_UPPER = 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho'.split(' ');
const GREEK_UPPER2 = 'Sigma Tau Upsilon Phi Chi Psi Omega'.split(' ');
const GREEK_LOWER = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega'.split(' ');
const OTHER =
  'quot:22 QUOT:22 amp:26 AMP:26 apos:27 lt:3c LT:3c gt:3e GT:3e COPY:a9 REG:ae Tab:9 NewLine:a excl:21 num:23 dollar:24 percnt:25 ' +
  'lpar:28 rpar:29 ast:2a plus:2b comma:2c period:2e sol:2f colon:3a semi:3b equals:3d quest:3f commat:40 lsqb:5b lbrack:5b ' +
  'bsol:5c rsqb:5d rbrack:5d Hat:5e lowbar:5f grave:60 lcub:7b lbrace:7b verbar:7c vert:7c rcub:7d rbrace:7d ' +
  'OElig:152 oelig:153 Scaron:160 scaron:161 Yuml:178 fnof:192 circ:2c6 tilde:2dc thetasym:3d1 upsih:3d2 piv:3d6 ' +
  'ensp:2002 emsp:2003 thinsp:2009 zwnj:200c zwj:200d lrm:200e rlm:200f ZeroWidthSpace:200b hyphen:2010 dash:2010 ndash:2013 mdash:2014 ' +
  'lsquo:2018 rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e dagger:2020 Dagger:2021 bull:2022 hellip:2026 ' +
  'permil:2030 prime:2032 Prime:2033 lsaquo:2039 rsaquo:203a oline:203e frasl:2044 euro:20ac image:2111 weierp:2118 ' +
  'real:211c trade:2122 alefsym:2135 larr:2190 uarr:2191 rarr:2192 darr:2193 harr:2194 crarr:21b5 lArr:21d0 uArr:21d1 ' +
  'rArr:21d2 dArr:21d3 hArr:21d4 forall:2200 part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220b ' +
  'prod:220f sum:2211 minus:2212 lowast:2217 radic:221a prop:221d infin:221e ang:2220 and:2227 or:2228 cap:2229 cup:222a ' +
  'int:222b there4:2234 sim:223c cong:2245 asymp:2248 ne:2260 equiv:2261 le:2264 ge:2265 sub:2282 sup:2283 nsub:2284 ' +
  'sube:2286 supe:2287 oplus:2295 otimes:2297 perp:22a5 sdot:22c5 lceil:2308 rceil:2309 lfloor:230a rfloor:230b ' +
  'lang:27e8 rang:27e9 loz:25ca spades:2660 clubs:2663 hearts:2665 diams:2666 check:2713 cross:2717 star:2606 starf:2605';

const ENTITIES = new Map();
LATIN1.forEach((name, i) => ENTITIES.set(name, String.fromCodePoint(160 + i)));
GREEK_UPPER.forEach((name, i) => ENTITIES.set(name, String.fromCodePoint(913 + i)));
GREEK_UPPER2.forEach((name, i) => ENTITIES.set(name, String.fromCodePoint(931 + i)));
GREEK_LOWER.forEach((name, i) => ENTITIES.set(name, String.fromCodePoint(945 + i)));
for (const pair of OTHER.split(' ')) {
  const [name, hex] = pair.split(':');
  ENTITIES.set(name, String.fromCodePoint(parseInt(hex, 16)));
}
/** Names HTML decodes even without the closing semicolon. */
const LEGACY = new Set([...LATIN1, 'quot', 'QUOT', 'amp', 'AMP', 'lt', 'LT', 'gt', 'GT', 'COPY', 'REG']);

// What browsers do with numeric references in 0x80-0x9F: they mean Windows-1252.
const C1 = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x2c6,
  0x89: 0x2030, 0x8a: 0x160, 0x8b: 0x2039, 0x8c: 0x152, 0x8e: 0x17d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x2dc, 0x99: 0x2122, 0x9a: 0x161, 0x9b: 0x203a,
  0x9c: 0x153, 0x9e: 0x17e, 0x9f: 0x178,
};

/** A code point from a numeric reference, the way browsers read it. */
export function fromCodePoint(cp) {
  if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(C1[cp] ?? cp);
}

/** The character for a named entity (without & and ;), or undefined. */
export function namedEntity(name) {
  return ENTITIES.get(name);
}

/**
 * Decodes character references the forgiving HTML way: numeric ones of any length, named ones with
 * a semicolon, and the old Latin-1 names without one. In an attribute (`inAttribute`), a name
 * without a semicolon followed by a letter, digit or "=" is left alone, as browsers do.
 */
export function decodeEntities(s, inAttribute = false) {
  const str = String(s);
  if (!str.includes('&')) return str;
  return str.replace(/&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([A-Za-z][A-Za-z0-9]*)(;?))/g, (m, hex, dec, name, semi, at) => {
    if (hex !== undefined) return fromCodePoint(hex.length > 8 ? Infinity : parseInt(hex, 16));
    if (dec !== undefined) return fromCodePoint(dec.length > 9 ? Infinity : parseInt(dec, 10));
    if (semi && ENTITIES.has(name)) return ENTITIES.get(name);
    // No semicolon (or an unknown name): the longest legacy name at the start, if any.
    for (let len = Math.min(name.length, 6); len >= 2; len--) {
      const head = name.slice(0, len);
      if (!LEGACY.has(head)) continue;
      const next = len < name.length ? name[len] : semi ? ';' : str[at + m.length] ?? '';
      if (inAttribute && /[A-Za-z0-9=]/.test(next)) return m;
      return ENTITIES.get(head) + name.slice(len) + semi;
    }
    return m;
  });
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text made safe for HTML text and for quoted attribute values. */
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

// ---------------------------------------------------------------------------------------------
// Link safety

// Characters browsers ignore or strip inside a URL's scheme: controls, spaces, soft hyphens,
// zero-width and direction marks, byte-order marks.
const INVISIBLE = /[\u0000-\u0020\u007f-\u00a0\u00ad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]/g;

function percentDecode(s) {
  return s.replace(/%([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/**
 * True when a link or image address is safe to put in a page: http:, https:, mailto: or relative.
 * Anything else with a scheme (javascript:, vbscript:, data:, file: ...) is refused. The check
 * runs on the address with invisible characters stripped, and again after decoding entities and
 * %-escapes (a few rounds), so encoded tricks are caught too. Errs on the side of refusing.
 */
export function isSafeUrl(url) {
  let s = String(url ?? '');
  for (let round = 0; round < 4; round++) {
    const bare = s.replace(INVISIBLE, '');
    const scheme = /^([^/?#]*?):/.exec(bare);
    if (scheme && !/^(?:https?|mailto)$/i.test(scheme[1])) return false;
    const next = percentDecode(decodeEntities(s));
    if (next === s) break;
    s = next;
  }
  return true;
}

/**
 * True when an address points at another site: http:, https:, or protocol-relative ("//host",
 * which browsers also accept as "/\host" or "\\host"). Loading a picture from such an address tells
 * that site the page was opened. Decodes like isSafeUrl does, and errs towards "remote".
 */
export function isRemoteUrl(url) {
  let s = String(url ?? '');
  for (let round = 0; round < 4; round++) {
    const bare = s.replace(INVISIBLE, '');
    if (/^https?:/i.test(bare) || /^[/\\]{2}/.test(bare)) return true;
    const next = percentDecode(decodeEntities(s));
    if (next === s) break;
    s = next;
  }
  return false;
}

/** An address percent-encoded where it must be (spaces, non-ASCII, stray %), ready to escape. */
export function encodeUrl(url) {
  return String(url).replace(/%(?![0-9A-Fa-f]{2})|[^\w\-.~:/?#[\]@!$&'()*+,;=%]/gu, (c) => {
    try {
      return encodeURIComponent(c);
    } catch {
      return '%EF%BF%BD';
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Shared output helpers

/** How wide a string looks in a monospaced font (one column per character). */
export const textWidth = (s) => [...s].length;

// No regexes with open-ended whitespace at the end here: "[ \t]+$" backtracks in quadratic time on
// long runs of spaces. And no Math.max(...big array): spreading 100,000+ values overflows the stack.

/** The string without trailing spaces and tabs. */
export function trimEndSpaces(s) {
  let end = s.length;
  while (end > 0 && (s.charCodeAt(end - 1) === 32 || s.charCodeAt(end - 1) === 9)) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** Every line of the text without trailing spaces and tabs. */
export function trimLineEnds(text) {
  return text.split('\n').map(trimEndSpaces).join('\n');
}

/** Lines joined into one, the whitespace around each break becoming a single space. */
export function oneLine(text) {
  return text.split('\n').map((l) => l.trim()).join(' ').trim();
}

/** The longest run of `ch` in the text (0 when there is none). */
export function longestRun(text, ch) {
  let best = 0;
  let run = 0;
  for (let k = 0; k < text.length; k++) {
    if (text[k] === ch) {
      run++;
      if (run > best) best = run;
    } else run = 0;
  }
  return best;
}

/**
 * Rows of cell strings laid out as aligned plain-text columns. With `header`, a line of dashes
 * goes under the first row. `aligns` ('left' | 'right' | 'center' | '' per column) is optional.
 */
export function alignTable(rows, { header = false, aligns = [] } = {}) {
  let cols = 0;
  for (const r of rows) if (r.length > cols) cols = r.length;
  if (!cols) return '';
  const widths = new Array(cols).fill(1);
  for (const r of rows) {
    for (let c = 0; c < r.length; c++) {
      const w = textWidth(r[c] ?? '');
      if (w > widths[c]) widths[c] = w;
    }
  }
  const pad = (s, w, a) => {
    const gap = w - textWidth(s);
    if (a === 'right') return ' '.repeat(gap) + s;
    if (a === 'center') return ' '.repeat(Math.floor(gap / 2)) + s + ' '.repeat(Math.ceil(gap / 2));
    return s + ' '.repeat(gap);
  };
  const line = (r) => widths.map((w, c) => pad(r[c] ?? '', w, aligns[c])).join('  ').trimEnd();
  const out = [];
  rows.forEach((r, i) => {
    out.push(line(r));
    if (header && i === 0) out.push(widths.map((w) => '-'.repeat(w)).join('  '));
  });
  return out.join('\n');
}

const PAGE_STYLE = `:root { color-scheme: light dark; }
body { margin: 0; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #1f2328; background: #fff; }
main { max-width: 46rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; overflow-wrap: break-word; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.6em 0 0.6em; }
h1 { font-size: 2em; } h2 { font-size: 1.5em; } h1, h2 { padding-bottom: 0.25em; border-bottom: 1px solid #d1d9e0; }
p, ul, ol, pre, blockquote, table { margin: 0 0 1em; }
a { color: #0969da; }
img { max-width: 100%; height: auto; }
code, pre { font: 0.9em/1.5 ui-monospace, "Cascadia Mono", Consolas, monospace; background: #f3f4f6; border-radius: 6px; }
code { padding: 0.1em 0.35em; }
pre { padding: 0.9em 1em; overflow: auto; }
pre code { padding: 0; background: none; font-size: 1em; }
pre.text { white-space: pre-wrap; background: none; padding: 0; font-size: 0.95em; }
blockquote { margin-left: 0; padding: 0 1em; color: #59636e; border-left: 0.25em solid #d1d9e0; }
table { border-collapse: collapse; display: block; overflow: auto; }
th, td { border: 1px solid #d1d9e0; padding: 0.35em 0.75em; }
th { background: #f6f8fa; }
hr { border: 0; border-top: 1px solid #d1d9e0; margin: 2em 0; }
li.task-list-item { list-style: none; }
li.task-list-item input { margin: 0 0.4em 0 -1.4em; }
@media (prefers-color-scheme: dark) {
  body { color: #e6edf3; background: #0d1117; }
  a { color: #4493f8; }
  code, pre { background: #161b22; }
  h1, h2, th, td, hr, blockquote { border-color: #3d444d; }
  th { background: #161b22; }
  blockquote { color: #9198a1; }
}`;

/**
 * A standalone HTML page around a body of already-safe HTML. Its content security policy lets the
 * page show its styles and run nothing. Pictures load only from beside the page, unless
 * `remoteImages` also allows pictures from the web.
 */
export function htmlPage(title, body, { remoteImages = false } = {}) {
  const img = remoteImages ? "'self' data: https: http:" : "'self' data:";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${img}; style-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>
${PAGE_STYLE}
</style>
</head>
<body>
<main>
${body.trimEnd()}
</main>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------------------------
// Tokenizer and tree

const VOID = new Set('area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr'.split(' '));
/** Elements whose contents are raw text up to their end tag (no tags inside). */
const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'textarea', 'title']);
/** Raw-text elements whose contents still have entities decoded. */
const RCDATA = new Set(['textarea', 'title']);
const HEAD_OK = new Set(['title', 'meta', 'link', 'style', 'script', 'base', 'noscript', 'template', 'basefont', 'bgsound']);
/** Start tags that close an open <p>. */
const CLOSES_P = new Set('address article aside blockquote center details dialog dir div dl dd dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main menu nav ol p pre section summary table ul'.split(' '));
const P_SCOPE = new Set(['applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template', 'button']);
const LI_SCOPE = new Set(['ul', 'ol', 'menu', 'dir', 'table', 'td', 'th']);
const DL_SCOPE = new Set(['dl', 'table', 'td', 'th']);
const ROW_SCOPE = new Set(['table', 'thead', 'tbody', 'tfoot']);
const CELL_SCOPE = new Set(['tr', 'table']);
const SECTION_SCOPE = new Set(['table']);
const SELECT_SCOPE = new Set(['select', 'datalist']);
const HEADING = /^h[1-6]$/;
/** Deeper elements than this are read as part of their parent (keeps the walk off the call stack's limit). */
const MAX_TREE_DEPTH = 128;

/**
 * HTML -> a tree of { name, attrs, children } elements and { text } nodes (entities decoded),
 * under a '#root' element. Comments, doctypes and processing instructions are dropped.
 */
export function parseHtml(html) {
  const s = String(html ?? '').replace(/\r\n?/g, '\n');
  const root = { name: '#root', attrs: Object.create(null), children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const n = s.length;

  const addText = (t) => {
    if (!t) return;
    const kids = top().children;
    const last = kids[kids.length - 1];
    if (last && last.text !== undefined) last.text += t;
    else kids.push({ text: t });
  };
  // Closes the nearest open element named in `names`, unless a `scope` element comes first.
  const closeNearest = (names, scope) => {
    for (let k = stack.length - 1; k > 0; k--) {
      const nm = stack[k].name;
      if (names.includes(nm)) {
        stack.length = k;
        return true;
      }
      if (scope.has(nm)) return false;
    }
    return false;
  };
  const isOpen = (name) => stack.some((e) => e.name === name);

  const open = (name, attrs) => {
    if (isOpen('head') && name !== 'head' && !HEAD_OK.has(name)) closeNearest(['head'], new Set());
    if (CLOSES_P.has(name)) closeNearest(['p'], P_SCOPE);
    if (name === 'li') closeNearest(['li'], LI_SCOPE);
    else if (name === 'dt' || name === 'dd') closeNearest(['dt', 'dd'], DL_SCOPE);
    else if (name === 'tr') closeNearest(['tr'], ROW_SCOPE);
    else if (name === 'td' || name === 'th') closeNearest(['td', 'th'], CELL_SCOPE);
    else if (name === 'thead' || name === 'tbody' || name === 'tfoot') closeNearest(['thead', 'tbody', 'tfoot'], SECTION_SCOPE);
    else if (name === 'option') closeNearest(['option'], SELECT_SCOPE);
    if (HEADING.test(name) && HEADING.test(top().name)) stack.pop();
    const el = { name, attrs, children: [] };
    top().children.push(el);
    if (!VOID.has(name) && stack.length < MAX_TREE_DEPTH) stack.push(el);
    return el;
  };

  let i = 0;
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      addText(decodeEntities(s.slice(i)));
      break;
    }
    if (lt > i) addText(decodeEntities(s.slice(i, lt)));
    i = lt;
    const c1 = s[i + 1];
    if (s.startsWith('<!--', i)) {
      const end = s.indexOf('-->', i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (c1 === '!' || c1 === '?') {
      const end = s.indexOf('>', i + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c1 === '/') {
      const m = /^<\/([A-Za-z][^\s/>]*)[^>]*>?/.exec(s.slice(i, i + 256)) ?? null;
      if (!m) {
        // "</>" is ignored, anything else odd is a bogus comment.
        const end = s.indexOf('>', i + 2);
        i = end < 0 ? n : end + 1;
        continue;
      }
      const name = m[1].toLowerCase();
      const end = s.indexOf('>', i + 2);
      i = end < 0 ? n : end + 1;
      if (name === 'br') open('br', Object.create(null));
      else if (name !== 'html' && name !== 'body') closeNearest([name], new Set());
      continue;
    }
    if (!/[A-Za-z]/.test(c1 ?? '')) {
      addText('<');
      i++;
      continue;
    }
    // A start tag: name, then attributes.
    let k = i + 1;
    while (k < n && !/[\s/>]/.test(s[k])) k++;
    const name = s.slice(i + 1, k).toLowerCase();
    const attrs = Object.create(null);
    for (;;) {
      while (k < n && /[\s/]/.test(s[k])) k++;
      if (k >= n || s[k] === '>') break;
      let a = k;
      k++; // an attribute name may start with "="
      while (k < n && !/[\s/>=]/.test(s[k])) k++;
      const an = s.slice(a, k).toLowerCase();
      while (k < n && /\s/.test(s[k])) k++;
      let value = '';
      if (s[k] === '=') {
        k++;
        while (k < n && /\s/.test(s[k])) k++;
        const q = s[k];
        if (q === '"' || q === "'") {
          const end = s.indexOf(q, k + 1);
          value = s.slice(k + 1, end < 0 ? n : end);
          k = end < 0 ? n : end + 1;
        } else {
          a = k;
          while (k < n && !/[\s>]/.test(s[k])) k++;
          value = s.slice(a, k);
        }
      }
      if (!(an in attrs)) attrs[an] = decodeEntities(value, true);
    }
    i = k + 1;
    const el = open(name, attrs);
    if (name === 'plaintext') {
      addText(s.slice(i));
      break;
    }
    if (RAW_TEXT.has(name)) {
      const re = new RegExp(`</${name}[\\s/>]`, 'ig');
      re.lastIndex = i;
      const m = re.exec(s);
      const end = m ? m.index : n;
      const body = s.slice(i, end);
      if (body) el.children.push({ text: RCDATA.has(name) ? decodeEntities(body) : body });
      if (top() === el) stack.pop();
      if (m) {
        const close = s.indexOf('>', end);
        i = close < 0 ? n : close + 1;
      } else i = n;
    }
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// Rendering (shared walk, two styles)

/** Elements that start a new block of text. */
const BLOCK = new Set('address article aside blockquote body caption center dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr html legend li listing main menu nav ol p pre section summary table tbody td tfoot th thead tr ul #root'.split(' '));
/** Elements dropped with everything inside: nothing a reader sees on the page. */
const SKIP = new Set('head script style template noscript iframe object embed svg math canvas noembed noframes select datalist audio video textarea title meta link base param source track area map'.split(' '));

const blockCache = new WeakMap();
function hasBlock(el) {
  if (!el.children) return false;
  let v = blockCache.get(el);
  if (v === undefined) {
    v = el.children.some((c) => c.children && !SKIP.has(c.name) && (BLOCK.has(c.name) || hasBlock(c)));
    blockCache.set(el, v);
  }
  return v;
}

/** The text under an element as-is (for <pre> and code), with <br> as a line break. */
function rawText(el) {
  let out = '';
  const walk = (node) => {
    for (const c of node.children) {
      if (c.text !== undefined) out += c.text;
      else if (c.name === 'br') out += '\n';
      else if (!SKIP.has(c.name)) walk(c);
    }
  };
  walk(el);
  return out;
}

const piece = (text, gap) => (text ? [{ text, before: gap, after: gap }] : []);

function joinPieces(pieces) {
  let out = '';
  let after = 0;
  for (const p of pieces) {
    if (out) out += '\n'.repeat(Math.max(after, p.before));
    out += p.text;
    after = p.after;
  }
  return out;
}

const indentRest = (text, width) => text.replace(/\n(?=.)/g, `\n${' '.repeat(width)}`);
const prefixLines = (text, prefix) => text.split('\n').map((l) => (l ? prefix + l : prefix.trimEnd())).join('\n');
const collapse = (t) => t.replace(/[ \t\n\f\r]+/g, ' ');

/** The table's rows (not those of tables inside it): [{ cells: [element], header }]. */
function tableRows(table) {
  const rows = [];
  const visit = (node, section) => {
    for (const c of node.children) {
      if (!c.children) continue;
      if (c.name === 'tr') {
        const cells = c.children.filter((x) => x.name === 'td' || x.name === 'th');
        rows.push({ cells, header: section === 'thead' || (cells.length > 0 && cells.every((x) => x.name === 'th')) });
      } else if (c.name === 'thead' || c.name === 'tbody' || c.name === 'tfoot') visit(c, c.name);
    }
  };
  visit(table, '');
  return rows;
}

const alignOf = (cell) => {
  const a = (cell.attrs.align ?? /text-align\s*:\s*(left|right|center)/i.exec(cell.attrs.style ?? '')?.[1] ?? '').toLowerCase();
  return ['left', 'right', 'center'].includes(a) ? a : '';
};

class Renderer {
  constructor(md, { links = false } = {}) {
    this.md = md;
    this.links = links;
    this.listDepth = 0;
    this.inlineGap = 1; // Markdown blocks all ask for a blank line themselves
    this.containerGap = md ? 2 : 1;
    this.depth = 0;
  }

  pieces(children) {
    const out = [];
    let inline = '';
    const flush = () => {
      const t = this.finishInline(inline);
      inline = '';
      if (t) out.push({ text: t, before: this.inlineGap, after: this.inlineGap });
    };
    for (const ch of children) {
      if (ch.text !== undefined) inline += this.text(ch.text);
      else if (SKIP.has(ch.name)) continue;
      else if (BLOCK.has(ch.name) || hasBlock(ch)) {
        flush();
        if (this.depth > 200) inline += this.inlineChildren(ch);
        else {
          this.depth++;
          for (const p of this.block(ch)) out.push(p);
          this.depth--;
        }
      } else inline += this.inline(ch);
    }
    flush();
    return out;
  }

  joined(el) {
    return joinPieces(this.pieces(el.children));
  }

  inlineChildren(el) {
    let out = '';
    for (const c of el.children) {
      if (c.text !== undefined) out += this.text(c.text);
      else if (!SKIP.has(c.name)) out += this.inline(c);
    }
    return out;
  }

  /** One line of inline content (for headings and table cells). */
  oneLine(el) {
    const parts = this.joined(el).split('\n');
    // In Markdown a line ending in "\" is a hard break: that marker goes too.
    if (this.md) for (let k = 0; k < parts.length - 1; k++) if (parts[k].endsWith('\\')) parts[k] = parts[k].slice(0, -1);
    return oneLine(parts.join('\n'));
  }

  // --- text and inline ---

  text(t) {
    const c = collapse(t);
    return this.md ? escapeMd(c) : c;
  }

  finishInline(s) {
    // Runs of spaces are single after the first replace, so " *\n *" can't backtrack far.
    let t = trimNewlines(s.replace(/ {2,}/g, ' ').replace(/ *\n */g, '\n')).trim();
    if (!this.md) return t.replace(/\u00a0/g, ' ');
    if (!t) return '';
    return t.split('\n').map(escapeLineStart).join('\\\n');
  }

  inline(el) {
    const name = el.name;
    if (name === 'br') return '\n';
    if (name === 'wbr') return '';
    if (name === 'img') return this.image(el);
    if (name === 'input') {
      if ((el.attrs.type ?? '').toLowerCase() !== 'checkbox') return '';
      return 'checked' in el.attrs ? '[x] ' : '[ ] ';
    }
    if (name === 'a') return this.link(el);
    if (name === 'q') return `"${this.inlineChildren(el)}"`;
    if (!this.md) return this.inlineChildren(el);
    switch (name) {
      case 'strong':
      case 'b':
        return emph('**', this.inlineChildren(el));
      case 'em':
      case 'i':
      case 'cite':
      case 'dfn':
      case 'var':
        return emph('*', this.inlineChildren(el));
      case 'del':
      case 's':
      case 'strike':
        return emph('~~', this.inlineChildren(el));
      case 'code':
      case 'kbd':
      case 'samp':
      case 'tt':
        return codeSpan(collapse(rawText(el)));
      default:
        return this.inlineChildren(el);
    }
  }

  link(el) {
    const inner = this.inlineChildren(el);
    const href = (el.attrs.href ?? '').trim();
    if (!href || !isSafeUrl(href) || href.startsWith('#') && !this.md) {
      return inner;
    }
    if (!this.md) {
      const shown = collapse(inner).trim();
      if (!this.links || !/^(?:https?|mailto):/i.test(href)) return inner;
      const bare = href.replace(/^mailto:/i, '');
      return shown === href || shown === bare ? inner : `${inner} (${bare})`;
    }
    const m = edges(inner);
    if (!m[2]) return inner;
    const title = el.attrs.title ? ` "${el.attrs.title.replace(/["\\]/g, '\\$&')}"` : '';
    const plain = collapse(rawText(el)).trim();
    if (!title && plain === href && /^https?:\/\/[^\s<>]+$/i.test(href)) return `${m[1]}<${href}>${m[3]}`;
    return `${m[1]}[${m[2]}](${mdDest(href)}${title})${m[3]}`;
  }

  image(el) {
    const alt = collapse(el.attrs.alt ?? '').trim();
    const src = (el.attrs.src ?? '').trim();
    if (!this.md) return alt;
    if (!src || !isSafeUrl(src)) return escapeMd(alt);
    const title = el.attrs.title ? ` "${el.attrs.title.replace(/["\\]/g, '\\$&')}"` : '';
    return `![${escapeMd(alt)}](${mdDest(src)}${title})`;
  }

  // --- blocks ---

  block(el) {
    const name = el.name;
    if (HEADING.test(name)) {
      const level = Number(name[1]);
      const t = this.oneLine(el);
      if (!t) return [];
      if (this.md) return piece(`${'#'.repeat(level)} ${t.replace(/#$/, '\\#')}`, 2);
      if (level <= 2) return piece(`${t}\n${(level === 1 ? '=' : '-').repeat(textWidth(t))}`, 2);
      return piece(t, 2);
    }
    switch (name) {
      case 'p':
        return piece(this.joined(el), 2);
      case 'pre':
      case 'listing':
        return piece(this.pre(el), 2);
      case 'blockquote': {
        const inner = this.joined(el);
        return piece(inner && prefixLines(inner, '> '), 2);
      }
      case 'ul':
      case 'ol':
      case 'menu':
      case 'dir':
        return piece(this.list(el, name === 'ol'), this.listDepth > 0 ? 1 : 2);
      case 'li':
        return piece(this.listItem(el, '- '), 1);
      case 'table':
        return this.table(el);
      case 'hr':
        return piece(this.md ? '---' : '----------', 2);
      case 'dt':
        return piece(this.md ? emph('**', this.oneLine(el)) : this.joined(el), this.md ? 2 : 1);
      case 'dd':
        return piece(this.md ? this.joined(el) : prefixLines(this.joined(el), '  '), this.md ? 2 : 1);
      case 'dl':
      case 'figure':
        return wrapGap(this.pieces(el.children), 2);
      default:
        return wrapGap(this.pieces(el.children), this.containerGap);
    }
  }

  pre(el) {
    let text = rawText(el);
    if (text.startsWith('\n')) text = text.slice(1);
    let end = text.length;
    while (end > 0 && text[end - 1] === '\n') end--;
    text = text.slice(0, end);
    if (!this.md) return text.replace(/\u00a0/g, ' ');
    if (!text.trim()) return '';
    const code = el.children.find((c) => c.name === 'code');
    const cls = `${el.attrs.class ?? ''} ${code?.attrs.class ?? ''}`;
    const lang = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/.exec(cls)?.[1] ?? '';
    const longest = longestRun(text, '`');
    const fence = '`'.repeat(Math.max(3, longest + 1));
    return `${fence}${lang}\n${text}\n${fence}`;
  }

  listItem(li, marker) {
    const body = this.joined(li);
    return body ? indentRest(marker + body, marker.length) : marker.trimEnd();
  }

  list(el, ordered) {
    let n = ordered ? parseInt(el.attrs.start ?? '1', 10) : 0;
    if (!Number.isFinite(n)) n = 1;
    this.listDepth++;
    const items = [];
    for (const c of el.children) {
      if (c.text !== undefined) {
        if (c.text.trim()) items.push(this.finishInline(this.text(c.text)));
        continue;
      }
      if (SKIP.has(c.name)) continue;
      if (c.name === 'ul' || c.name === 'ol') {
        // A list straight inside a list (not in an <li>): indent it under the previous item.
        const inner = this.list(c, c.name === 'ol');
        if (inner) items.push(prefixLines(inner, '  '));
        continue;
      }
      if (c.name === 'li' && c.attrs.value !== undefined && Number.isFinite(parseInt(c.attrs.value, 10))) n = parseInt(c.attrs.value, 10);
      const marker = ordered ? `${n++}. ` : '- ';
      items.push(this.listItem(c, marker));
    }
    this.listDepth--;
    const loose = this.md && items.some((t) => t.includes('\n\n'));
    return items.join(loose ? '\n\n' : '\n');
  }

  table(el) {
    const rows = tableRows(el);
    const caption = el.children.find((c) => c.name === 'caption');
    const out = caption ? piece(this.oneLine(caption), 2) : [];
    if (!rows.length) return out.concat(wrapGap(this.pieces(el.children.filter((c) => c !== caption)), 2));
    const simple = rows.every((r) => r.cells.every((c) => !(parseInt(c.attrs.rowspan, 10) > 1) && !c.children.some(complexBlock)));
    if (this.md && !simple) return out.concat(wrapGap(this.pieces(el.children.filter((c) => c !== caption)), 2));
    const grid = rows.map((r) => {
      const cells = [];
      for (const c of r.cells) {
        let t = this.oneLine(c);
        if (this.md) t = t.replace(/\|/g, '\\|');
        cells.push(t);
        const span = Math.min(parseInt(c.attrs.colspan, 10) || 1, 100);
        for (let k = 1; k < span; k++) cells.push('');
      }
      return cells;
    });
    let cols = 1;
    for (const r of grid) if (r.length > cols) cols = r.length;
    const aligns = Array.from({ length: cols }, (_, k) => (rows[0].cells[k] ? alignOf(rows[0].cells[k]) : ''));
    if (!this.md) return out.concat(piece(alignTable(grid, { header: rows[0].header, aligns }), 2));
    const line = (r) => `| ${Array.from({ length: cols }, (_, k) => r[k] ?? '').join(' | ')} |`;
    const sep = `| ${aligns.map((a) => (a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---')).join(' | ')} |`;
    const lines = [line(grid[0]), sep].concat(grid.slice(1).map(line));
    return out.concat(piece(lines.join('\n'), 2));
  }
}

function wrapGap(pieces, gap) {
  if (pieces.length) {
    pieces[0] = { ...pieces[0], before: Math.max(pieces[0].before, gap) };
    const last = pieces.length - 1;
    pieces[last] = { ...pieces[last], after: Math.max(pieces[last].after, gap) };
  }
  return pieces;
}

const COMPLEX = new Set(['table', 'ul', 'ol', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dl', 'hr']);
function complexBlock(node) {
  if (!node.children || SKIP.has(node.name)) return false;
  return COMPLEX.has(node.name) || node.children.some(complexBlock);
}

// --- Markdown escaping ---

function escapeMd(t) {
  return t
    .replace(/[\\`*[\]<>~]/g, '\\$&')
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, '\\&')
    .replace(/_/g, (m, at, s) => (/[A-Za-z0-9]/.test(s[at - 1] ?? '') && /[A-Za-z0-9]/.test(s[at + 1] ?? '') ? '_' : '\\_'));
}

/** A backslash before anything at the start of a line that Markdown would read as a block. */
function escapeLineStart(line) {
  return line
    .replace(/^(#{1,6})(?=\s|$)/, '\\$1')
    .replace(/^([-+=])/, '\\$1')
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
}

/** [whole, leading whitespace, the rest, trailing whitespace], found with loops (no backtracking). */
function edges(s) {
  let a = 0;
  while (a < s.length && /\s/.test(s[a])) a++;
  let b = s.length;
  while (b > a && /\s/.test(s[b - 1])) b--;
  return [s, s.slice(0, a), s.slice(a, b), s.slice(b)];
}

function trimNewlines(s) {
  let a = 0;
  while (a < s.length && s[a] === '\n') a++;
  let b = s.length;
  while (b > a && s[b - 1] === '\n') b--;
  return s.slice(a, b);
}

function emph(marker, inner) {
  const m = edges(inner);
  if (!m[2]) return inner;
  return `${m[1]}${marker}${m[2]}${marker}${m[3]}`;
}

function codeSpan(text) {
  if (!text.trim()) return text ? ' ' : '';
  const longest = longestRun(text, '`');
  const ticks = '`'.repeat(longest + 1);
  const pad = /^[` ]|[` ]$/.test(text) ? ' ' : '';
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

function mdDest(href) {
  return encodeUrl(href).replace(/[()\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------------------------
// Public conversions

/** HTML -> readable plain text. `links` adds each link's web address after its text. */
export function htmlToText(html, { links = false } = {}) {
  const root = parseHtml(html);
  const text = joinPieces(new Renderer(false, { links }).pieces(root.children));
  return text ? `${trimLineEnds(text)}\n` : '';
}

/** HTML -> Markdown (CommonMark with GitHub tables, strikethrough and task lists). */
export function htmlToMarkdown(html) {
  const root = parseHtml(html);
  const text = joinPieces(new Renderer(true).pieces(root.children));
  return text ? `${trimLineEnds(text)}\n` : '';
}
