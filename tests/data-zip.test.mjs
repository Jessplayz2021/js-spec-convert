// zip.js (cross-checked with node:zlib) and xlsx.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { ConvertError } from '../public/convert/core.js';
import { crc32, makeZip, readZip } from '../public/convert/zip.js';
import { XLSX_MAX_CELL, cleanSheetName, columnName, readXlsx, serialToDate, writeXlsx } from '../public/convert/xlsx.js';
import { parseXml } from '../public/convert/xml.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const refuses = (p, re) => assert.rejects(p, (e) => e instanceof ConvertError && re.test(e.message));

/** The local entries of a zip, read by hand: [{ name, method, flags, crc, data, usize }]. */
function localEntries(zip) {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const out = [];
  for (let p = 0; v.getUint32(p, true) === 0x04034b50; ) {
    const flags = v.getUint16(p + 6, true);
    const method = v.getUint16(p + 8, true);
    const crc = v.getUint32(p + 14, true);
    const csize = v.getUint32(p + 18, true);
    const usize = v.getUint32(p + 22, true);
    const nlen = v.getUint16(p + 26, true);
    const xlen = v.getUint16(p + 28, true);
    const name = dec.decode(zip.subarray(p + 30, p + 30 + nlen));
    const start = p + 30 + nlen + xlen;
    out.push({ name, flags, method, crc, usize, data: zip.subarray(start, start + csize) });
    p = start + csize;
  }
  return out;
}

/** A zip built by hand, so tests can make broken and hostile ones. */
function rawZip(entries, { count, zip64 = false } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const data = e.data ?? new Uint8Array();
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, e.flags ?? 0x800, true);
    h.setUint16(8, e.method ?? 0, true);
    h.setUint32(14, e.crc ?? crc32(data), true);
    h.setUint32(18, data.length, true);
    h.setUint32(22, e.usize ?? data.length, true);
    h.setUint16(26, name.length, true);
    parts.push(new Uint8Array(h.buffer), name, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, e.flags ?? 0x800, true);
    c.setUint16(10, e.method ?? 0, true);
    c.setUint32(16, e.crc ?? crc32(data), true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, e.usize ?? data.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, count ?? entries.length, true);
  end.setUint16(10, count ?? entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  const tail = [];
  if (zip64) {
    const loc = new DataView(new ArrayBuffer(20));
    loc.setUint32(0, 0x07064b50, true);
    tail.push(new Uint8Array(loc.buffer));
  }
  return new Uint8Array(Buffer.concat([...parts, ...central, ...tail, new Uint8Array(end.buffer)]));
}

// ---------------------------------------------------------------------------------------------
// CRC and zip writing

test('crc32 matches node:zlib', () => {
  const samples = [new Uint8Array(), enc.encode('123456789'), enc.encode('hello world'.repeat(1000)), new Uint8Array(70000).map((_, i) => (i * 7919) & 255)];
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  if (typeof zlib.crc32 === 'function') for (const s of samples) assert.equal(crc32(s), zlib.crc32(s));
});

test('makeZip output inflates with node:zlib and every CRC checks out', async () => {
  const text = enc.encode('the same words again and again. '.repeat(5000));
  const noise = new Uint8Array(4096).map(() => Math.floor(Math.random() * 256));
  const zip = await makeZip([
    { name: 'words.txt', bytes: text },
    { name: 'noise.bin', bytes: noise },
    { name: 'empty.txt', bytes: new Uint8Array() },
    { name: 'folder/über €.txt', bytes: enc.encode('ü') },
  ]);
  const entries = localEntries(zip);
  assert.deepEqual(entries.map((e) => e.name), ['words.txt', 'noise.bin', 'empty.txt', 'folder/über €.txt']);
  for (const e of entries) {
    assert.ok(e.flags & 0x800, 'UTF-8 flag');
    const data = e.method === 8 ? new Uint8Array(zlib.inflateRawSync(e.data)) : e.data;
    assert.equal(data.length, e.usize);
    assert.equal(crc32(data), e.crc);
  }
  assert.equal(entries[0].method, 8, 'text is deflated');
  assert.ok(entries[0].data.length < text.length / 10);
  assert.equal(entries[1].method, 0, 'random bytes are stored');
  assert.equal(entries[2].method, 0);
  // And our reader agrees.
  const back = await readZip(zip);
  assert.deepEqual(back.map((e) => e.name), entries.map((e) => e.name));
  assert.deepEqual(back[0].bytes, text);
  assert.deepEqual(back[1].bytes, noise);
});

test('makeZip can store without compressing, and writes an empty zip', async () => {
  const zip = await makeZip([{ name: 'a.txt', bytes: enc.encode('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') }], { compress: false });
  assert.equal(localEntries(zip)[0].method, 0);
  const empty = await makeZip([]);
  assert.equal(empty.length, 22);
  assert.deepEqual(await readZip(empty), []);
});

test('makeZip cleans names and numbers repeats', async () => {
  const zip = await makeZip([
    { name: 'photo.png', bytes: enc.encode('1') },
    { name: 'PHOTO.png', bytes: enc.encode('2') },
    { name: 'photo.png', bytes: enc.encode('3') },
    { name: '../../etc/passwd', bytes: enc.encode('4') },
    { name: 'C:\\Users\\x\\a.txt', bytes: enc.encode('5') },
    { name: '/abs/b.txt', bytes: enc.encode('6') },
    { name: 'README', bytes: enc.encode('7') },
    { name: 'README', bytes: enc.encode('8') },
    { name: '', bytes: enc.encode('9') },
  ]);
  assert.deepEqual(localEntries(zip).map((e) => e.name), ['photo.png', 'PHOTO (2).png', 'photo (3).png', 'etc/passwd', 'Users/x/a.txt', 'abs/b.txt', 'README', 'README (2)', 'file']);
  assert.equal((await readZip(zip)).length, 9);
});

// ---------------------------------------------------------------------------------------------
// Zip reading: refusals

test('readZip refuses unsafe names', async () => {
  for (const name of ['../evil.txt', 'a/../../evil.txt', '/etc/passwd', 'C:/Windows/x.dll', 'C:\\Windows\\x.dll', '..\\evil.txt']) {
    await refuses(readZip(rawZip([{ name, data: enc.encode('x') }])), /unsafe name/);
  }
  const ok = await readZip(rawZip([{ name: 'dir/', data: new Uint8Array() }, { name: 'dir/a..b.txt', data: enc.encode('x') }]));
  assert.deepEqual(ok.map((e) => e.name), ['dir/a..b.txt']);
});

test('readZip refuses zip bombs: claimed size, real size and entry count', async () => {
  // Claims 300 MB.
  await refuses(readZip(rawZip([{ name: 'big.bin', data: enc.encode('x'), usize: 300 * 1024 * 1024 }])), /more than 200 MB/);
  // Claims 1 KB but really inflates to 8 MB of zeros.
  const zeros = new Uint8Array(8 * 1024 * 1024);
  const bomb = new Uint8Array(zlib.deflateRawSync(zeros));
  assert.ok(bomb.length < 20000);
  await refuses(readZip(rawZip([{ name: 'liar.bin', data: bomb, method: 8, usize: 1024, crc: crc32(zeros) }])), /unpacks to more than it should/);
  // A lower cap is honoured.
  const two = await makeZip([{ name: 'a', bytes: new Uint8Array(600) }, { name: 'b', bytes: new Uint8Array(600) }]);
  await refuses(readZip(two, { maxTotal: 1000 }), /too much to open/);
  assert.equal((await readZip(two, { maxTotal: 1200 })).length, 2);
  // Too many entries.
  await refuses(readZip(rawZip([{ name: 'a', data: enc.encode('x') }], { count: 20000 })), /20,000 entries/);
});

test('readZip refuses passwords, odd compression, bad checksums, Zip64 and non-zips', async () => {
  await refuses(readZip(rawZip([{ name: 'secret.txt', data: enc.encode('x'), flags: 0x801 }])), /password/);
  await refuses(readZip(rawZip([{ name: 'b.txt', data: enc.encode('x'), method: 12 }])), /compressed in a way/);
  await refuses(readZip(rawZip([{ name: 'c.txt', data: enc.encode('x'), crc: 1234 }])), /checksum/);
  await refuses(readZip(rawZip([{ name: 'd.txt', data: enc.encode('x') }], { zip64: true })), /very large archives/);
  await refuses(readZip(enc.encode('PK but not really a zip at all')), /isn't a zip/);
  await refuses(readZip(rawZip([{ name: 'e.txt', data: enc.encode('garbage!'), method: 8, usize: 10 }])), /damaged/);
  const z = await makeZip([{ name: 'a.txt', bytes: enc.encode('hello') }]);
  await refuses(readZip(z.subarray(0, z.length - 30)), /damaged|isn't a zip/);
});

// ---------------------------------------------------------------------------------------------
// Excel writing

test('an .xlsx has the parts Excel needs, all well-formed and linked', async () => {
  const { bytes } = await writeXlsx([['name', 'n'], ['Ann', 1]], { header: true });
  const files = new Map((await readZip(bytes)).map((e) => [e.name, dec.decode(e.bytes)]));
  for (const p of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml', 'xl/styles.xml', 'xl/sharedStrings.xml']) {
    assert.ok(files.has(p), p);
    assert.ok(files.get(p).startsWith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'), p);
    parseXml(files.get(p)); // throws when malformed
  }
  const types = files.get('[Content_Types].xml');
  for (const p of files.keys()) if (!p.endsWith('.rels') && p !== '[Content_Types].xml') assert.ok(types.includes(`PartName="/${p}"`), `content type for ${p}`);
  assert.match(files.get('_rels/.rels'), /Target="xl\/workbook.xml"/);
  for (const t of ['worksheets/sheet1.xml', 'styles.xml', 'sharedStrings.xml']) assert.match(files.get('xl/_rels/workbook.xml.rels'), new RegExp(`Target="${t}"`));
  assert.match(files.get('xl/workbook.xml'), /<sheet name="Sheet1" sheetId="1" r:id="rId1"\/>/);
  // Worksheet children in the order the schema demands.
  const sheet = files.get('xl/worksheets/sheet1.xml');
  const order = ['<dimension', '<sheetViews', '<sheetFormatPr', '<cols', '<sheetData'].map((t) => sheet.indexOf(t));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((i) => i > 0));
  assert.match(sheet, /<dimension ref="A1:B2"\/>/);
  assert.match(sheet, /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/);
  assert.match(sheet, /<c r="A1" t="s" s="1"><v>0<\/v><\/c>/); // bold header
  assert.match(sheet, /<c r="B2"><v>1<\/v><\/c>/); // a real number
});

test('xlsx cells: shared strings, numbers, booleans, escaping and formula marking', async () => {
  const rows = [
    ['a', 'a', 'x < y & "z"', 1.25, -3, true, false, null, ''],
    ['=HYPERLINK("http://evil")', '+1+1', '@SUM(A1)', '-5', '-', 'tab\tand\nnewline', 'cr\rhere', '_x0041_ stays', 'é漢😀'],
  ];
  const { bytes, notes } = await writeXlsx(rows);
  const files = new Map((await readZip(bytes)).map((e) => [e.name, dec.decode(e.bytes)]));
  const sst = files.get('xl/sharedStrings.xml');
  assert.equal((sst.match(/<si>/g) ?? []).length, 11, 'repeated "a" stored once');
  assert.ok(sst.includes('x &lt; y &amp; &quot;z&quot;'));
  assert.ok(sst.includes('cr_x000D_here'));
  assert.ok(sst.includes('_x005F_x0041_ stays'));
  const sheet = files.get('xl/worksheets/sheet1.xml');
  assert.match(sheet, /<c r="F1" t="b"><v>1<\/v><\/c><c r="G1" t="b"><v>0<\/v><\/c><\/row>/);
  for (const ref of ['A2', 'B2', 'C2']) assert.match(sheet, new RegExp(`<c r="${ref}" t="s" s="2">`));
  for (const ref of ['D2', 'E2']) assert.match(sheet, new RegExp(`<c r="${ref}" t="s"><v>`));
  assert.ok(notes.includes("3 cells started with = + - or @; they're marked as text so Excel won't run them as formulas."));
  const back = await readXlsx(bytes);
  assert.deepEqual(back.rows, [
    ['a', 'a', 'x < y & "z"', 1.25, -3, true, false],
    ['=HYPERLINK("http://evil")', '+1+1', '@SUM(A1)', '-5', '-', 'tab\tand\nnewline', 'cr\rhere', '_x0041_ stays', 'é漢😀'],
  ].map((r) => [...r, ...Array(9 - r.length).fill(null)]));
  const off = await writeXlsx(rows, { protect: false });
  assert.ok(!off.notes.some((n) => /formula/.test(n)));
});

test('xlsx drops characters XML forbids, cuts over-long cells, and checks its limits', async () => {
  const { bytes, notes } = await writeXlsx([['bell\u0007 and \u0000nul\uffff', 'x'.repeat(XLSX_MAX_CELL + 10)]]);
  assert.ok(notes.some((n) => /control characters/.test(n)));
  assert.ok(notes.some((n) => /cut short/.test(n)));
  const back = await readXlsx(bytes);
  assert.equal(back.rows[0][0], 'bell and nul');
  assert.equal(back.rows[0][1].length, XLSX_MAX_CELL);
  await assert.rejects(writeXlsx(new Array(1048577).fill([])), /1,048,576/);
  await assert.rejects(writeXlsx([new Array(16385).fill(1)]), /16,384/);
});

test('sheet names and column letters', () => {
  assert.equal(cleanSheetName('Q4/2026: [final]?'), 'Q4_2026_ _final__');
  assert.equal(cleanSheetName("'quoted'"), 'quoted');
  assert.equal(cleanSheetName(''), 'Sheet1');
  assert.equal(cleanSheetName('History'), 'History_');
  assert.equal(cleanSheetName('x'.repeat(40)).length, 31);
  assert.deepEqual([0, 25, 26, 27, 51, 52, 701, 702, 16383].map(columnName), ['A', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA', 'XFD']);
});

test('Excel date serials become dates', () => {
  assert.equal(serialToDate(1, 'date'), '1900-01-01');
  assert.equal(serialToDate(59, 'date'), '1900-02-28');
  assert.equal(serialToDate(60, 'date'), '1900-02-29');
  assert.equal(serialToDate(61, 'date'), '1900-03-01');
  assert.equal(serialToDate(45000, 'date'), '2023-03-15');
  assert.equal(serialToDate(46370.5, 'date'), '2026-12-14 12:00:00');
  assert.equal(serialToDate(0.75, 'time'), '18:00:00');
  assert.equal(serialToDate(0, 'date', true), '1904-01-01');
});

// ---------------------------------------------------------------------------------------------
// Excel reading of workbooks other programs make

const W = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
async function book({ sheets, sst = null, styles = null, workbookPr = '' }) {
  const files = [
    { name: '[Content_Types].xml', bytes: enc.encode('<Types/>') },
    { name: '_rels/.rels', bytes: enc.encode(`<Relationships><Relationship Id="rId1" Type="${R}/officeDocument" Target="/xl/workbook.xml"/></Relationships>`) },
    {
      name: 'xl/workbook.xml',
      bytes: enc.encode(`<workbook xmlns="${W}" xmlns:r="${R}">${workbookPr}<sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      bytes: enc.encode(
        `<Relationships>${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/s${i + 1}.xml"/>`).join('')}<Relationship Id="rS" Type="${R}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rT" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
      ),
    },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/s${i + 1}.xml`, bytes: enc.encode(`<worksheet xmlns="${W}"><sheetData>${s.data}</sheetData></worksheet>`) })),
  ];
  if (sst) files.push({ name: 'xl/sharedStrings.xml', bytes: enc.encode(`<sst xmlns="${W}">${sst}</sst>`) });
  if (styles) files.push({ name: 'xl/styles.xml', bytes: enc.encode(`<styleSheet xmlns="${W}">${styles}</styleSheet>`) });
  return makeZip(files);
}

test('reads shared strings with rich text, inline strings, booleans, errors, dates and formulas', async () => {
  const bytes = await book({
    sheets: [
      {
        name: 'Data',
        data:
          '<row r="3"><c r="A3" t="s"><v>0</v></c><c r="B3" t="s"><v>1</v></c><c r="C3" t="inlineStr"><is><t>inline &amp; more</t></is></c><c r="D3" t="b"><v>1</v></c></row>' +
          '<row r="4"><c r="A4" s="1"><v>45000</v></c><c r="B4" s="2"><v>46370.25</v></c><c r="C4" t="e"><v>#N/A</v></c><c r="D4"><f>A1+1</f></c><c r="F4" t="str"><f>"x"</f><v>from formula</v></c></row>' +
          '<row r="5"><c><v>1</v></c><c><v>2</v></c><c s="3"><v>0.5</v></c></row>',
      },
    ],
    sst: '<si><t>plain</t></si><si><r><rPr><b/></rPr><t>rich </t></r><r><t xml:space="preserve">text</t></r><rPh sb="0" eb="1"><t>PHONETIC</t></rPh></si>',
    styles: '<numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy\\ hh:mm"/></numFmts><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="21"/></cellXfs>',
  });
  const r = await readXlsx(bytes);
  assert.equal(r.sheetName, 'Data');
  assert.deepEqual(r.rows, [
    ['plain', 'rich text', 'inline & more', true, null, null],
    ['2023-03-15', '2026-12-14 06:00:00', '#N/A', null, null, 'from formula'],
    [1, 2, '12:00:00', null, null, null],
  ]);
  assert.ok(r.notes.some((n) => /first 2 rows/.test(n)));
  assert.ok(r.notes.some((n) => /3 date cells/.test(n)));
  assert.ok(r.notes.some((n) => /Excel error/.test(n)));
  assert.ok(r.notes.some((n) => /1 formula had no saved result/.test(n)));
});

test('reads prefixed XML, 1904 dates and picks sheets by name', async () => {
  const bytes = await book({
    sheets: [
      { name: 'First', data: '<row><c t="inlineStr"><is><t>one</t></is></c></row>' },
      { name: 'Second', data: '<x:row xmlns:x="w"><x:c r="B1" s="1"><x:v>0</x:v></x:c></x:row>' },
    ],
    styles: '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>',
    workbookPr: '<workbookPr date1904="1"/>',
  });
  const first = await readXlsx(bytes);
  assert.deepEqual(first.rows, [['one']]);
  assert.ok(first.notes.some((n) => /2 sheets; this is the first, "First"/.test(n)));
  assert.deepEqual((await readXlsx(bytes, { sheet: ' second ' })).rows, [[null, '1904-01-01']]);
  await refuses(readXlsx(bytes, { sheet: 'Third' }), /"First", "Second"/);
});

test('old .xls files and plain zips are refused with plain words', async () => {
  await refuses(readXlsx(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])), /old-style \.xls|password/);
  await refuses(readXlsx(await makeZip([{ name: 'hello.txt', bytes: enc.encode('hi') }])), /no workbook inside/);
});

// ---------------------------------------------------------------------------------------------
// Hostile workbooks: size caps and linear-time scanning

/** Runs fn and checks it finished within `ms`; -> what it returned, or the error it threw. */
async function quick(fn, ms = 1500) {
  const started = Date.now();
  let result;
  try {
    result = await fn();
  } catch (err) {
    result = err;
  }
  const took = Date.now() - started;
  assert.ok(took < ms, `took ${took} ms`);
  return result;
}
const isRefusal = (r, re) => r instanceof ConvertError && re.test(r.message);

test('a few cells far apart are refused before they fill memory', async () => {
  // A1, XFD1 and A<n>: n rows by 16,384 columns from an 800-byte file.
  for (const n of [1000, 1048576]) {
    const bytes = await book({ sheets: [{ name: 'S', data: `<row r="1"><c r="A1"><v>1</v></c><c r="XFD1"><v>1</v></c></row><row r="${n}"><c r="A${n}"><v>1</v></c></row>` }] });
    assert.ok(bytes.length < 2000);
    const r = await quick(() => readXlsx(bytes));
    assert.ok(isRefusal(r, /too big to convert here/), String(r));
  }
  // Far-apart cells that make a small table are fine, and empty cells don't widen it.
  const ok = await readXlsx(await book({ sheets: [{ name: 'S', data: '<row r="1"><c r="A1"><v>1</v></c><c r="XFD1" t="str"><v></v></c></row><row r="500"><c r="C500"><v>2</v></c></row>' }] }));
  assert.equal(ok.rows.length, 500);
  assert.equal(ok.rows[0].length, 3);
});

test('one long shared string repeated in many cells is refused', async () => {
  const big = 'x'.repeat(1 << 20);
  const bytes = await book({ sheets: [{ name: 'S', data: `<row r="1">${'<c t="s"><v>0</v></c>'.repeat(200)}</row>` }], sst: `<si><t>${big}</t></si>` });
  assert.ok(bytes.length < 5000);
  const r = await quick(() => readXlsx(bytes));
  assert.ok(isRefusal(r, /more than 100,000,000 characters/), String(r));
  // Fifty copies (50 million characters) are still read.
  const fifty = await book({ sheets: [{ name: 'S', data: `<row r="1">${'<c t="s"><v>0</v></c>'.repeat(50)}</row>` }], sst: `<si><t>${big}</t></si>` });
  assert.equal((await readXlsx(fifty)).rows[0].length, 50);
});

test('unfinished tags are scanned in linear time', async () => {
  const n = 80000;
  const cases = [
    { sheets: [{ name: 'S', data: `<row r="1">${'<c '.repeat(n)}</row>` }] },
    { sheets: [{ name: 'S', data: `<row r="1"><c>${'<v>'.repeat(n)}</c></row>` }] },
    { sheets: [{ name: 'S', data: `<row r="1"><c t="inlineStr"><is>${'<t>'.repeat(n)}</is></c></row>` }] },
    { sheets: [{ name: 'S', data: `${'<row '.repeat(n)}` }] },
    { sheets: [{ name: 'S', data: '<row r="1"><c t="s"><v>0</v></c></row>' }], sst: `<si>${'<rPh>'.repeat(n)}<t>a</t></si>` },
    { sheets: [{ name: 'S', data: '<row r="1"><c t="s"><v>0</v></c></row>' }], sst: `<si>${'<rPh'.repeat(n)}<t>a</t></si>` },
    { sheets: [{ name: 'S', data: '<row r="1"><c t="s"><v>0</v></c></row>' }], sst: `<si><t>${'<t>'.repeat(n)}` },
    { sheets: [{ name: 'S', data: '<row r="1"><c s="1"><v>1</v></c></row>' }], styles: `<cellXfs>${'<xf '.repeat(n)}` },
    { sheets: [{ name: 'S', data: '<row r="1"><c><v>1</v></c></row>' }], workbookPr: '<workbookPr '.repeat(n) },
    { sheets: [{ name: 'S', data: `<row r="1"><c ${'a'.repeat(n * 3)}><v>1</v></c></row>` }] },
  ];
  for (const c of cases) {
    const r = await quick(() => readXlsx(new Uint8Array(0)).catch(() => null).then(async () => readXlsx(await book(c))));
    assert.ok(r instanceof ConvertError || Array.isArray(r?.rows), String(r));
    if (r instanceof ConvertError) assert.match(r.message, /damaged/);
  }
});
