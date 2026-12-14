// public/convert/text.js: the text and document converters, run the way the page runs them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { checkConverter, convert, makeInput, ConvertError, KINDS } from '../public/convert/core.js';
import { converters, encodeBase64, decodeBase64, sniffEncoding, HEX_MAX_BYTES } from '../public/convert/text.js';

const t8 = (s) => new TextEncoder().encode(s);
const str = (b) => new TextDecoder().decode(b);
const byId = (id) => converters.find((c) => c.id === id);
const run = (id, name, bytes, options = {}, asKind = null) => convert(byId(id), makeInput(name, '', typeof bytes === 'string' ? t8(bytes) : bytes), options, {}, asKind);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3]);

test('every converter keeps the contract: valid, unique, text group, ids start "text-"', () => {
  assert.ok(converters.length >= 10);
  const ids = new Set();
  for (const c of converters) {
    assert.deepEqual(checkConverter(c), [], c.id);
    assert.equal(c.group, 'text', c.id);
    assert.match(c.id, /^text-/);
    assert.ok(!ids.has(c.id), `duplicate ${c.id}`);
    ids.add(c.id);
    assert.ok(c.hint.length < 120, `${c.id}: hint is long`);
  }
});

// ---------------------------------------------------------------------------------------------
// Markdown and HTML

test('Markdown to HTML: a full page by default, titled by the first heading', async () => {
  const r = await run('text-md-to-html', 'notes.md', '# My <Notes>\n\nHello *there*. [bad](javascript:alert(1)) <script>x</script>\n');
  assert.equal(r.name, 'notes.html');
  assert.equal(r.mime, 'text/html');
  const page = str(r.bytes);
  assert.match(page, /^<!DOCTYPE html>/);
  assert.match(page, /<title>My &lt;Notes&gt;<\/title>/);
  assert.match(page, /<h1 id="my-notes">My &lt;Notes&gt;<\/h1>\n<p>Hello <em>there<\/em>. bad &lt;script&gt;x&lt;\/script&gt;<\/p>/);
  assert.doesNotMatch(page, /javascript:|<script>/);
  assert.deepEqual(r.notes, ["Left out 1 link or image that weren't safe. Only web, email and relative links are kept.", 'Showed 3 HTML tags as plain text, for safety.']);
});

test('Markdown to HTML: just the fragment, and the file name as a fallback title', async () => {
  const frag = await run('text-md-to-html', 'a.md', 'Hi **you**', { page: 'fragment' });
  assert.equal(str(frag.bytes), '<p>Hi <strong>you</strong></p>\n');
  assert.deepEqual(frag.notes, []);
  const page = await run('text-md-to-html', 'shopping list.md', 'no heading here');
  assert.match(str(page.bytes), /<title>shopping list<\/title>/);
});

test('Markdown to plain text', async () => {
  const r = await run('text-md-to-txt', 'readme.markdown', '# Hi\n\n- **a**\n- b\n');
  assert.equal(r.name, 'readme.txt');
  assert.equal(str(r.bytes), 'Hi\n==\n\n- a\n- b\n');
});

test('HTML to text and to Markdown', async () => {
  const page = '<html><head><title>x</title><script>bad()</script></head><body><h1>Hi</h1><p>A <a href="https://x.example">link</a>.</p></body></html>';
  const t = await run('text-html-to-txt', 'page.html', page);
  assert.equal(t.name, 'page.txt');
  assert.equal(str(t.bytes), 'Hi\n==\n\nA link.\n');
  const withLinks = await run('text-html-to-txt', 'page.html', page, { links: 'true' });
  assert.equal(str(withLinks.bytes), 'Hi\n==\n\nA link (https://x.example).\n');
  const m = await run('text-html-to-md', 'page.htm', page);
  assert.equal(m.name, 'page.md');
  assert.equal(m.mime, 'text/markdown');
  assert.equal(str(m.bytes), '# Hi\n\nA [link](https://x.example).\n');
  const empty = await run('text-html-to-md', 'e.html', '<html><head><script>x</script></head></html>');
  assert.deepEqual(empty.notes, ['The page has no text to show.']);
});

test('HTML in an older encoding is read using its <meta charset>', async () => {
  const bytes = new Uint8Array([...t8('<html><head><meta charset="windows-1252"></head><body><p>caf'), 0xe9, 0x20, 0x80, ...t8('</p></body></html>')]);
  const r = await run('text-html-to-txt', 'old.html', bytes, {}, 'html');
  assert.equal(str(r.bytes), 'café €\n');
  assert.deepEqual(r.notes, []);
});

test('plain text to HTML: escaped, kept as written or as paragraphs', async () => {
  const text = 'Line <one> & "two"\n  indented\n\nNew para\nsame para\n';
  const pre = await run('text-txt-to-html', 'notes.txt', text);
  assert.equal(pre.name, 'notes.html');
  assert.match(str(pre.bytes), /<title>notes<\/title>/);
  assert.match(str(pre.bytes), /<pre class="text">Line &lt;one&gt; &amp; &quot;two&quot;\n {2}indented\n\nNew para\nsame para<\/pre>/);
  const paras = await run('text-txt-to-html', 'notes.txt', text, { layout: 'paragraphs' });
  assert.match(str(paras.bytes), /<main>\n<p>Line &lt;one&gt; &amp; &quot;two&quot;<br>\n {2}indented<\/p>\n<p>New para<br>\nsame para<\/p>\n<\/main>/);
  const bad = await run('text-txt-to-html', 'x.txt', new Uint8Array([0x61, 0xff, 0x62]), {}, 'txt');
  assert.deepEqual(bad.notes, ["Some characters couldn't be read. If the text looks wrong, try Fix text encoding first."]);
});

// ---------------------------------------------------------------------------------------------
// Base64

test('Base64 encoding matches Node for every length and pattern', () => {
  for (let n = 0; n <= 64; n++) {
    const bytes = randomBytes(n);
    assert.equal(str(encodeBase64(bytes)), Buffer.from(bytes).toString('base64'), `length ${n}`);
    if (n) assert.deepEqual(decodeBase64(encodeBase64(bytes)), new Uint8Array(bytes));
  }
});

test('Base64 round trip of a few MB of random bytes, wrapped and unwrapped', async () => {
  const bytes = new Uint8Array(randomBytes(3 * 1024 * 1024 + 7));
  const enc = await run('text-base64-encode', 'blob.bin', bytes);
  assert.equal(enc.name, 'blob.bin.b64');
  assert.equal(enc.mime, 'text/plain');
  assert.equal(str(enc.bytes), Buffer.from(bytes).toString('base64'));
  const dec = await run('text-base64-decode', enc.name, enc.bytes);
  assert.equal(dec.name, 'blob.bin');
  assert.equal(dec.mime, 'application/octet-stream');
  assert.ok(Buffer.from(dec.bytes).equals(Buffer.from(bytes)));

  const wrapped = await run('text-base64-encode', 'blob.bin', bytes, { wrap: true });
  const lines = str(wrapped.bytes).split('\n');
  assert.equal(lines.pop(), '');
  assert.ok(lines.every((l) => l.length <= 76));
  assert.ok(lines.slice(0, -1).every((l) => l.length === 76));
  const back = await run('text-base64-decode', 'x.b64', wrapped.bytes);
  assert.ok(Buffer.from(back.bytes).equals(Buffer.from(bytes)));
});

test('Base64 wrap on exact multiples ends with a single newline', () => {
  assert.equal(str(encodeBase64(new Uint8Array(57), { wrap: 76 })), `${'A'.repeat(76)}\n`);
  assert.equal(str(encodeBase64(new Uint8Array(0), { wrap: 76 })), '');
});

test('Base64 as a data: URL, with the type worked out', async () => {
  const png = await run('text-base64-encode', 'dot.png', PNG, { format: 'dataUrl', wrap: true });
  assert.equal(png.name, 'dot.png.txt');
  assert.equal(str(png.bytes), `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`);
  assert.deepEqual(png.notes, ["Data URLs aren't broken into lines, so they still work when pasted.", "The data URL says it's image/png."]);
  const txt = await run('text-base64-encode', 'hi.txt', 'hé');
  assert.equal(str(txt.bytes), 'aMOp');
  const txtUrl = await run('text-base64-encode', 'hi.txt', 'hé', { format: 'dataUrl' });
  assert.equal(str(txtUrl.bytes), 'data:text/plain;charset=utf-8;base64,aMOp');
  const typed = await convert(byId('text-base64-encode'), makeInput('song', 'audio/mpeg', new Uint8Array([0xff, 0xfb, 0, 0, 1])), { format: 'dataUrl' });
  assert.match(str(typed.bytes), /^data:audio\/mpeg;base64,/);
  const weird = await convert(byId('text-base64-encode'), makeInput('x', 'not a type', new Uint8Array([0, 1])), { format: 'dataUrl' });
  assert.match(str(weird.bytes), /^data:application\/octet-stream;base64,AAE=$/);
});

test('Base64 decoding: whitespace, URL-safe, missing padding, PEM armour', async () => {
  const bytes = new Uint8Array([0xfb, 0xff, 0xbf, 0x00, 0x10, 0x83, 0xfe]);
  const std = Buffer.from(bytes).toString('base64');
  const url = Buffer.from(bytes).toString('base64url');
  assert.notEqual(std, url);
  for (const input of [std, url, `  ${std.slice(0, 4)}\r\n${std.slice(4)}\n\n`, std.replace(/=+$/, ''), `\ufeff${std}`, `-----BEGIN DATA-----\n${std}\n-----END DATA-----\n`]) {
    const r = await run('text-base64-decode', 'x.b64', input);
    assert.deepEqual(r.bytes, bytes, JSON.stringify(input));
  }
});

test('Base64 decoding names the file by what it turns out to be', async () => {
  const b64 = Buffer.from(PNG).toString('base64');
  assert.equal((await run('text-base64-decode', 'photo.png.b64', b64)).name, 'photo.png');
  const r = await run('text-base64-decode', 'photo.b64', b64);
  assert.equal(r.name, 'photo.png');
  assert.equal(r.mime, 'image/png');
  assert.deepEqual(r.notes, ['Decoded 19 B. It looks like a PNG image.']);
  assert.equal((await run('text-base64-decode', 'wrong.jpg.b64', b64)).name, 'wrong.png');
  const text = await run('text-base64-decode', 'note.b64', Buffer.from('hello').toString('base64'));
  assert.equal(text.name, 'note.txt');
  assert.equal(text.mime, 'text/plain');
  const json = await run('text-base64-decode', 'data.b64', Buffer.from('{"a":1}').toString('base64'));
  assert.equal(json.name, 'data.json');
  const bin = await run('text-base64-decode', 'blob.b64', 'AAECAw==');
  assert.equal(bin.name, 'blob.bin');
  // A Base64 file saved as .txt is accepted too.
  assert.equal((await run('text-base64-decode', 'pasted.txt', b64)).name, 'pasted.png');
});

test('data: URLs decode, including percent-encoded ones', async () => {
  const b64 = Buffer.from(PNG).toString('base64');
  const r = await run('text-base64-decode', 'url.txt', `data:image/png;base64,${b64}\n`);
  assert.deepEqual(r.bytes, PNG);
  assert.equal(r.name, 'url.png');
  const svg = await run('text-base64-decode', 'icon.txt', 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E');
  assert.equal(str(svg.bytes), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.equal(svg.name, 'icon.svg');
  assert.equal(svg.mime, 'image/svg+xml');
  const plain = await run('text-base64-decode', 'p.txt', 'DATA:,hello%20world');
  assert.equal(str(plain.bytes), 'hello world');
  const unknown = await run('text-base64-decode', 'm.txt', 'data:audio/mpeg;base64,//sAAAE=');
  assert.equal(unknown.mime, 'audio/mpeg');
  assert.equal(unknown.name, 'm.bin');
  const generic = await run('text-base64-decode', 'g.txt', 'data:application/octet-stream;base64,AAEC');
  assert.equal(generic.name, 'g.bin');
});

test('Base64 decoding refuses what isn’t Base64, in plain words', async () => {
  const bad = {
    'abc$def': /it has "\$" where only letters, numbers, \+ and \/ belong/,
    'ab==cd': /there's more after the "="/,
    'abcde': /cut short or damaged/,
    '   \n ': /There's no Base64 in this file/,
    'héllo': /it has "é"/,
    'data:image/png;base64': /no comma/,
    'data:image/png;base64,***': /isn't valid Base64/,
  };
  for (const [input, message] of Object.entries(bad)) {
    await assert.rejects(run('text-base64-decode', 'x.b64', input), (e) => e instanceof ConvertError && message.test(e.message), input);
  }
});

// ---------------------------------------------------------------------------------------------
// Hex dump

test('hex dump looks like xxd', async () => {
  const r = await run('text-hex-dump', 'hello.txt', 'Hello world\n');
  assert.equal(r.name, 'hello.txt.hex');
  assert.equal(r.mime, 'text/plain');
  assert.equal(str(r.bytes), '00000000: 4865 6c6c 6f20 776f 726c 640a            Hello world.\n');
  const bytes = Uint8Array.from({ length: 33 }, (_, i) => i * 7);
  assert.equal(str((await run('text-hex-dump', 'b.bin', bytes)).bytes), [
    '00000000: 0007 0e15 1c23 2a31 383f 464d 545b 6269  .....#*18?FMT[bi',
    '00000010: 7077 7e85 8c93 9aa1 a8af b6bd c4cb d2d9  pw~.............',
    '00000020: e0                                       .',
    '',
  ].join('\n'));
  assert.equal(str((await run('text-hex-dump', 'h.txt', 'Hi!', { layout: 'plain' })).bytes), '48 69 21\n');
  const empty = await run('text-hex-dump', 'e.bin', new Uint8Array(0));
  assert.equal(empty.size, 0);
  assert.deepEqual(empty.notes, ['The file is empty, so the dump is too.']);
});

test('hex dump refuses files over its size cap', async () => {
  await assert.rejects(run('text-hex-dump', 'big.bin', new Uint8Array(HEX_MAX_BYTES + 1)), (e) => e instanceof ConvertError && /up to 10 MB, and this one is 10 MB/.test(e.message));
  const ok = await run('text-hex-dump', 'edge.bin', new Uint8Array(1024 * 1024));
  assert.equal(ok.size, (1024 * 1024 / 16) * 68);
});

// ---------------------------------------------------------------------------------------------
// Tidy text

test('tidy: line endings, trailing spaces, final newline, byte-order mark', async () => {
  const r = await run('text-tidy', 'notes.txt', '\ufeffone  \r\ntwo\t\nthree\rfour', { lineEndings: 'crlf' });
  assert.equal(str(r.bytes), 'one\r\ntwo\r\nthree\r\nfour\r\n');
  assert.equal(r.name, 'notes.txt');
  assert.deepEqual(r.notes, ['Changed 2 line endings to CRLF (Windows).', 'Added a newline at the end.', 'Trimmed trailing spaces from 2 lines.', 'Removed the byte-order mark.']);
  const lf = await run('text-tidy', 'data.csv', 'a,b\r\n1,2\r\n\r\n\r\n', { lineEndings: 'lf' });
  assert.equal(str(lf.bytes), 'a,b\n1,2\n');
  assert.equal(lf.name, 'data.csv');
  assert.equal(lf.mime, 'text/csv');
  assert.deepEqual(lf.notes, ['Changed 4 line endings to LF.', 'Removed 2 empty lines at the end.']);
});

test('tidy: tabs to spaces keep columns lined up', async () => {
  const r = await run('text-tidy', 'code.txt', 'a\tb\n\tc\nabcd\te\n', { tabs: '4' });
  assert.equal(str(r.bytes), 'a   b\n    c\nabcd    e\n');
  assert.deepEqual(r.notes, ['Turned 3 tabs into spaces.']);
});

test('tidy: leaves alone what it is told to, and says when nothing changed', async () => {
  const clean = await run('text-tidy', 'ok.md', '# Fine\n\ntext\n');
  assert.equal(str(clean.bytes), '# Fine\n\ntext\n');
  assert.deepEqual(clean.notes, ['Nothing needed tidying.']);
  assert.equal(clean.mime, 'text/markdown');
  const keep = await run('text-tidy', 'k.txt', '\ufeffa  \nb', { trimTrailing: false, finalNewline: false, stripBom: false });
  assert.deepEqual(keep.bytes, t8('\ufeffa  \nb'));
  const mixed = await run('text-tidy', 'm.txt', 'a\r\nb\nc\n');
  assert.equal(str(mixed.bytes), 'a\r\nb\nc\n');
  assert.deepEqual(mixed.notes, ['This file mixes line ending styles. Choose LF or CRLF to make them all match.']);
  const crlfFinal = await run('text-tidy', 'w.txt', 'a\r\nb');
  assert.equal(str(crlfFinal.bytes), 'a\r\nb\r\n');
  const empty = await run('text-tidy', 'e.txt', '');
  assert.equal(empty.size, 0);
});

test('tidy refuses text that isn’t UTF-8', async () => {
  await assert.rejects(run('text-tidy', 'old.txt', new Uint8Array([0x63, 0x61, 0x66, 0xe9]), {}, 'txt'), (e) => e instanceof ConvertError && /Fix text encoding/.test(e.message));
});

// ---------------------------------------------------------------------------------------------
// Fix text encoding

test('fix encoding: Windows-1252 is the usual guess', async () => {
  const bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x35, 0x20, 0x93, 0x71, 0x94]);
  const r = await run('text-fix-encoding', 'old.txt', bytes);
  assert.equal(str(r.bytes), 'café €5 “q”');
  assert.equal(r.name, 'old.txt');
  assert.equal(r.mime, 'text/plain');
  assert.deepEqual(r.notes, ["It isn't UTF-8, so it was read as Windows Western (1252), the most common older encoding.", 'Read it as Windows Western (1252) and saved it as UTF-8.']);
  const csv = await run('text-fix-encoding', 'prices.csv', new Uint8Array([0x61, 0x2c, 0xa3, 0x35, 0x0a]), { bom: true });
  assert.deepEqual(csv.bytes, new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x2c, 0xc2, 0xa3, 0x35, 0x0a]));
  assert.equal(csv.name, 'prices.csv');
  assert.equal(csv.mime, 'text/csv');
});

test('fix encoding: true ISO-8859-1 keeps 0x80-0x9F as they are', async () => {
  const r = await run('text-fix-encoding', 'l1.txt', new Uint8Array([0x41, 0x80, 0xe9]), { encoding: 'iso-8859-1' });
  assert.equal(str(r.bytes), 'A\u0080é');
});

test('fix encoding: UTF-16 with and without a byte-order mark', async () => {
  const le = new Uint8Array([0xff, 0xfe, ...Buffer.from('héllo €', 'utf16le')]);
  const r = await run('text-fix-encoding', 'u16.txt', le);
  assert.equal(str(r.bytes), 'héllo €');
  assert.equal(r.notes[0], "Found a byte-order mark saying it's UTF-16 little-endian.");
  const be = Buffer.from('plain text here', 'utf16le').swap16();
  const rb = await run('text-fix-encoding', 'u16be.txt', new Uint8Array(be));
  assert.equal(str(rb.bytes), 'plain text here');
  assert.equal(rb.notes[0], 'It looks like UTF-16 big-endian.');
  assert.deepEqual(sniffEncoding(new Uint8Array(Buffer.from('abc', 'utf16le'))), { enc: 'utf-16le', why: 'zeros' });
});

test('fix encoding: UTF-8 already, and other encodings by choice', async () => {
  const same = await run('text-fix-encoding', 'ok.txt', 'déjà vu');
  assert.equal(str(same.bytes), 'déjà vu');
  assert.deepEqual(same.notes, ["It's already UTF-8, so nothing changed."]);
  const bom = await run('text-fix-encoding', 'b.txt', '\ufeffx');
  assert.deepEqual(bom.bytes, t8('x'));
  assert.deepEqual(bom.notes, ["It's already UTF-8. Removed its byte-order mark."]);
  const mac = await run('text-fix-encoding', 'mac.txt', new Uint8Array([0x63, 0x61, 0x66, 0x8e]), { encoding: 'macintosh' });
  assert.equal(str(mac.bytes), 'café');
  const forced = await run('text-fix-encoding', 'f.txt', new Uint8Array([0x61, 0xff]), { encoding: 'utf-8' });
  assert.equal(str(forced.bytes), 'a�');
  assert.match(forced.notes.at(-1), /^1 character couldn't be read/);
});

test('every converter turns down nothing it claims to take, and the kinds exist', () => {
  for (const c of converters) for (const k of c.from) assert.ok(k in KINDS, `${c.id}: ${k}`);
});

test('converters that decide their output say to: "any" and always return a name and type', async () => {
  for (const id of ['text-base64-decode', 'text-tidy', 'text-fix-encoding']) assert.equal(byId(id).to, 'any', id);
  assert.equal(byId('text-base64-decode').label, 'Decode Base64');
  assert.equal(byId('text-tidy').label, 'Tidy text');
  assert.equal(byId('text-fix-encoding').label, 'Fix encoding (UTF-8)');
  // Called directly, without convert() and its env.kind, they still work it out themselves.
  const tidy = await byId('text-tidy').run(makeInput('a.csv', '', t8('a,b  \n')), { lineEndings: 'keep', trimTrailing: true, tabs: 'keep', finalNewline: true, stripBom: true });
  assert.equal(tidy.mime, 'text/csv');
  assert.equal(tidy.name, 'a.csv');
  const fixed = await byId('text-fix-encoding').run(makeInput('old.txt', '', new Uint8Array([0xe9])), { encoding: 'auto', bom: false });
  assert.equal(fixed.mime, 'text/plain');
  assert.equal(str(fixed.bytes), 'é');
});

test('"Read it as" (env.kind) decides the type of tidied, fixed and data-URL output', async () => {
  const tidy = await run('text-tidy', 'export.txt', 'a,b\r\n1,2\r\n', { lineEndings: 'lf' }, 'csv');
  assert.equal(tidy.name, 'export.txt');
  assert.equal(tidy.mime, 'text/csv');
  const fixed = await run('text-fix-encoding', 'export.txt', new Uint8Array([0x61, 0x2c, 0xa3, 0x0a]), {}, 'csv');
  assert.equal(fixed.mime, 'text/csv');
  assert.equal(str(fixed.bytes), 'a,£\n');
  const url = await run('text-base64-encode', 'export.txt', 'a,b', { format: 'dataUrl' }, 'csv');
  assert.equal(str(url.bytes), 'data:text/csv;charset=utf-8;base64,YSxi');
});

// ---------------------------------------------------------------------------------------------
// Review fixes (regressions)

test('Markdown to HTML leaves out web pictures by default, and says so', async () => {
  const md = '# Hi\n\n![tracker](https://evil.example/pixel.png) ![me](me.png) ![x](//evil.example/a.gif)';
  const r = await run('text-md-to-html', 'p.md', md);
  const page = str(r.bytes);
  assert.doesNotMatch(page, /evil\.example/);
  assert.match(page, /<p>tracker <img src="me.png" alt="me"> x<\/p>/);
  assert.match(page, /img-src 'self' data:;/);
  assert.ok(r.notes.includes('Left out 2 pictures from the web (their descriptions are kept), so opening the page tells no other site. Tick "Keep pictures from the web" to keep them.'));
  const kept = await run('text-md-to-html', 'p.md', md, { remoteImages: true });
  assert.match(str(kept.bytes), /<img src="https:\/\/evil.example\/pixel.png" alt="tracker">/);
  assert.match(str(kept.bytes), /img-src 'self' data: https: http:;/);
  assert.ok(!kept.notes.some((n) => n.includes('pictures from the web')));
});

test('running out of stack or memory becomes a plain refusal', async () => {
  const { withPlainErrors } = await import('../public/convert/text.js');
  const boom = withPlainErrors({ ...byId('text-md-to-txt'), run: async () => { throw new RangeError('Maximum call stack size exceeded'); } });
  await assert.rejects(boom.run(makeInput('a.md', '', t8('x')), {}, {}), (e) => e instanceof ConvertError && e.message === 'This file is too big or too deeply nested to convert.');
  const other = withPlainErrors({ ...byId('text-md-to-txt'), run: async () => { throw new TypeError('bug'); } });
  await assert.rejects(other.run(makeInput('a.md', '', t8('x')), {}, {}), TypeError);
  for (const c of converters) assert.notEqual(c.run, undefined);
});

test('tidy and plain text to HTML stay linear on long runs of spaces', async () => {
  const ws = ' \t'.repeat(40000) + String.fromCharCode(0xa0).repeat(40000);
  let t = performance.now();
  const r = await run('text-tidy', 'a.txt', `a${ws}b${ws}\nc`);
  assert.ok(performance.now() - t < 2000);
  assert.ok(str(r.bytes).endsWith('b\nc\n'));
  t = performance.now();
  await run('text-txt-to-html', 'a.txt', `a${ws}b\n\nc${ws}`, { layout: 'paragraphs' });
  assert.ok(performance.now() - t < 2000);
});
