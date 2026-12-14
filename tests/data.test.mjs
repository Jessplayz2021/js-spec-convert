// The data converters: the registry, CSV, JSON, tables and the table outputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConvertError, KINDS, checkConverter, convert, makeInput } from '../public/convert/core.js';
import { converters, isPlainNumber, locateJsonError, parseJson, uniqueHeaders, valueToTable } from '../public/convert/data.js';
import { csvCell, parseCsv, sniffDelimiter, writeCsv } from '../public/convert/csv.js';
import { readXlsx } from '../public/convert/xlsx.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const byId = (id) => {
  const c = converters.find((x) => x.id === id);
  assert.ok(c, `no converter ${id}`);
  return c;
};
/** Runs a converter on text (or bytes) named `name`. -> { text, bytes, notes, name } */
async function run(id, name, content, options = {}) {
  const bytes = content instanceof Uint8Array ? content : enc.encode(content);
  const out = await convert(byId(id), makeInput(name, '', bytes), options);
  return { ...out, text: dec.decode(out.bytes) };
}
const json = async (id, name, content, options) => JSON.parse((await run(id, name, content, options)).text);
const refuses = (p, re) => assert.rejects(p, (e) => e instanceof ConvertError && re.test(e.message));

// ---------------------------------------------------------------------------------------------
// Registry

test('every data converter passes checkConverter, has a unique data- id and real kinds', () => {
  assert.ok(converters.length >= 30);
  const ids = new Set();
  for (const c of converters) {
    assert.deepEqual(checkConverter(c), [], c.id);
    assert.equal(c.group, 'data');
    assert.match(c.id, /^data-/);
    assert.ok(!ids.has(c.id), `duplicate ${c.id}`);
    ids.add(c.id);
    for (const k of c.from) assert.ok(k in KINDS);
  }
  for (const kind of ['csv', 'tsv', 'json', 'ndjson', 'yaml', 'xlsx', 'xml']) assert.ok(converters.some((c) => c.from.includes(kind)), `nothing reads ${kind}`);
  for (const kind of ['csv', 'tsv', 'json', 'ndjson', 'yaml', 'xlsx', 'md', 'html', 'sql', 'xml']) assert.ok(converters.some((c) => c.to === kind), `nothing writes ${kind}`);
  // No converter turns a kind into itself, apart from Tidy JSON and CSV clean-up.
  for (const c of converters) if (c.from.includes(c.to)) assert.ok(['data-json-tidy', 'data-csv-to-csv'].includes(c.id), c.id);
});

test('option ids match what the page sends', () => {
  const c = byId('data-csv-to-xlsx');
  assert.deepEqual(c.options.map((o) => o.id), ['delimiter', 'headers', 'numbers', 'sheetName', 'bold', 'safe']);
  assert.equal(c.options.find((o) => o.id === 'safe').default, true);
  assert.deepEqual(byId('data-json-tidy').options.map((o) => o.id), ['indent']);
});

// ---------------------------------------------------------------------------------------------
// CSV parsing

test('CSV: quotes, doubled quotes, delimiters and line breaks inside quotes', () => {
  const { rows } = parseCsv('a,"b,c","say ""hi""","line1\nline2"\r\n1,2,3,4\n');
  assert.deepEqual(rows, [['a', 'b,c', 'say "hi"', 'line1\nline2'], ['1', '2', '3', '4']]);
});

test('CSV: CRLF, LF and lone CR line ends; no extra row for a final line end', () => {
  assert.deepEqual(parseCsv('a,b\r\nc,d\r\n').rows, [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(parseCsv('a,b\nc,d').rows, [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(parseCsv('a,b\rc,d\r').rows, [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(parseCsv('"a\r\nb",c\r\n').rows, [['a\r\nb', 'c']]);
});

test('CSV: empty fields, trailing delimiters, blank lines and quoted empties', () => {
  const r = parseCsv('a,,c,\n\n,\n""\n');
  assert.deepEqual(r.rows, [['a', '', 'c', ''], ['', ''], ['']]);
  assert.equal(r.blankLines, 1);
});

test('CSV: text after a closing quote is kept and counted; a quote mid-field is literal', () => {
  const r = parseCsv('"ab"cd,e"f\n');
  assert.deepEqual(r.rows, [['abcd', 'e"f']]);
  assert.equal(r.strayQuotes, 1);
});

test('CSV: an unclosed quote says which row and line', () => {
  assert.throws(() => parseCsv('a,b\n1,2\n3,"oops\n4,5\n'), (e) => e instanceof ConvertError && /Row 3 \(line 3\)/.test(e.message) && /never closed/.test(e.message));
});

test('CSV: delimiter sniffing for comma, semicolon, tab and pipe', () => {
  assert.equal(sniffDelimiter('a,b,c\n1,2,3\n'), ',');
  assert.equal(sniffDelimiter('a;b;c\n1,5;2,5;3\n4;5;6\n'), ';');
  assert.equal(sniffDelimiter('a\tb\n1\t2\n'), '\t');
  assert.equal(sniffDelimiter('a|b|c\n1|2|3\n'), '|');
  assert.equal(sniffDelimiter('"x,y";z\n"1,2";3\n'), ';');
  assert.equal(sniffDelimiter('just one column\nhere\n'), ',');
  assert.equal(sniffDelimiter('one\ntwo\n', '\t'), '\t');
  // A sample cut inside a quoted field doesn't break sniffing.
  const long = `a;b\n${'"x\ny";1\n'.repeat(20000)}`;
  assert.equal(sniffDelimiter(long), ';');
});

test('CSV writing quotes only what needs it, with CRLF line ends', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('a;b', ';'), '"a;b"');
  assert.equal(csvCell('a,b', ';'), 'a,b');
  assert.equal(csvCell('a|b', '|'), '"a|b"');
  assert.equal(csvCell('a\tb', '\t'), '"a\tb"');
  assert.equal(writeCsv([['a', 'b\nc'], ['1', '']]), 'a,"b\nc"\r\n1,\r\n');
  assert.equal(writeCsv([]), '');
});

test('a BOM at the start is dropped, so the first header is clean', async () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('name,age\nAnn,3\n')]);
  assert.deepEqual(await json('data-csv-to-json', 'p.csv', bytes), [{ name: 'Ann', age: 3 }]);
});

test('ragged rows are padded or get new columns, with notes', async () => {
  const out = await run('data-csv-to-json', 'r.csv', 'a,b,c\n1\n1,2,3,4\n1,2\n');
  assert.deepEqual(JSON.parse(out.text), [
    { a: 1, b: '', c: '', column4: '' },
    { a: 1, b: 2, c: 3, column4: 4 },
    { a: 1, b: 2, c: '', column4: '' },
  ]);
  assert.ok(out.notes.includes('2 rows had fewer columns than the header; the gaps are empty.'));
  assert.ok(out.notes.some((n) => /^1 row had more columns than the header/.test(n)));
});

test('headers off: lists of lists, and Column N in Markdown', async () => {
  assert.deepEqual(await json('data-csv-to-json', 'h.csv', 'a,b\n1,2\n', { headers: false }), [['a', 'b'], [1, 2]]);
  const md = (await run('data-csv-to-md', 'h.csv', 'a,b\n1,2\n', { headers: false })).text;
  assert.match(md, /^\| Column 1 \| Column 2 \|/);
});

test('empty and repeated headers are renamed', () => {
  const notes = [];
  assert.deepEqual(uniqueHeaders(['name', '', 'name', ' age ', 'name'], notes), ['name', 'column2', 'name_2', 'age', 'name_3']);
  assert.match(notes[0], /^3 headers were empty or repeated/);
});

test('numbers become numbers only when they are plain and safe', async () => {
  for (const s of ['0', '42', '-3.5', '0.25', '123456789012345']) assert.ok(isPlainNumber(s), s);
  for (const s of ['007', '1e5', '1E5', '+44', '+447700900123', '1.50', '1.0', '-0', '1234567890123456', '12345678901234567890', '1,000', ' 12', '12 ', '0x1F', '.5', '5.', 'NaN', 'Infinity', '']) assert.ok(!isPlainNumber(s), s);
  const rows = await json('data-csv-to-json', 'n.csv', 'id,phone,n,big\n007,+44 7700 900123,12,98765432109876543210\n');
  assert.deepEqual(rows, [{ id: '007', phone: '+44 7700 900123', n: 12, big: '98765432109876543210' }]);
  assert.deepEqual(await json('data-csv-to-json', 'n.csv', 'n\n12\n', { numbers: false }), [{ n: '12' }]);
});

test('delimiter can be forced, and TSV files default to tabs', async () => {
  assert.deepEqual(await json('data-csv-to-json', 'x.csv', 'a;b\n1;2\n', { delimiter: 'comma' }), [{ 'a;b': '1;2' }]);
  assert.deepEqual(await json('data-csv-to-json', 'x.tsv', 'a\tb\n1\t2\n'), [{ a: 1, b: 2 }]);
  const semi = await run('data-csv-to-json', 'x.csv', 'a;b\n1;2\n');
  assert.ok(semi.notes.includes('Columns are split by semicolons.'));
});

test('round trip: CSV -> JSON -> CSV keeps every cell', async () => {
  const csv = 'name,note,id\r\nAnn,"says ""hi"", then\nleaves",007\r\nBo,,42\r\n';
  const asJson = await run('data-csv-to-json', 'a.csv', csv, { numbers: false });
  const back = await run('data-json-to-csv', 'a.json', asJson.bytes);
  assert.equal(back.text, csv);
  const typed = await run('data-csv-to-json', 'a.csv', csv);
  assert.equal((await run('data-json-to-csv', 'a.json', typed.bytes)).text, csv);
});

test('CSV clean-up converts delimiters and TSV output', async () => {
  assert.equal((await run('data-csv-to-csv', 'a.csv', 'a;b\n"x;y";2\n', { outDelimiter: 'comma' })).text, 'a,b\r\nx;y,2\r\n');
  assert.equal((await run('data-csv-to-csv', 'a.tsv', 'a\tb\n1,5\t2\n', { outDelimiter: 'semicolon' })).text, 'a;b\r\n1,5;2\r\n');
  assert.equal((await run('data-csv-to-tsv', 'a.csv', 'a,b\n"x\ty",2\n')).text, 'a\tb\r\n"x\ty"\t2\r\n');
});

test('an empty file and a header-only file', async () => {
  await refuses(run('data-csv-to-json', 'e.csv', '  \n'), /empty/);
  assert.deepEqual(await json('data-csv-to-json', 'h.csv', 'a,b\n'), []);
});

// ---------------------------------------------------------------------------------------------
// Formula protection

test('formula protection adds an apostrophe in CSV and says how many cells changed', async () => {
  const csv = 'a,b,c,d,e\n=SUM(A1),+44 1,-5,@user,-\n=1,-x,+1,plain,\t=x\n';
  const out = await run('data-csv-to-csv', 'f.csv', csv);
  assert.equal(out.text, "a,b,c,d,e\r\n'=SUM(A1),'+44 1,-5,'@user,-\r\n'=1,'-x,+1,plain,'\t=x\r\n");
  assert.ok(out.notes.includes('6 cells started with = + - or @, so an apostrophe was added to stop them running as formulas in Excel.'));
  const off = await run('data-csv-to-csv', 'f.csv', csv, { safe: false });
  assert.ok(off.text.startsWith('a,b,c,d,e\r\n=SUM(A1),+44 1'));
  assert.ok(!off.notes.some((n) => /apostrophe/.test(n)));
});

test('formula protection leaves real numbers alone in JSON -> CSV', async () => {
  const out = await run('data-json-to-csv', 'f.json', '[{"n": -5, "s": "-5", "f": "=1+2"}]');
  assert.equal(out.text, "n,s,f\r\n-5,-5,'=1+2\r\n");
  assert.ok(out.notes.some((n) => /^1 cell started/.test(n)));
});

test('the BOM option adds a byte-order mark for Excel', async () => {
  const out = await run('data-json-to-csv', 'b.json', '[{"p":"£5"}]', { bom: true });
  assert.deepEqual([...out.bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const plain = await run('data-json-to-csv', 'b.json', '[{"p":"£5"}]');
  assert.notEqual(plain.bytes[0], 0xef);
});

// ---------------------------------------------------------------------------------------------
// JSON in

test('JSON errors say what and where, in plain words', async () => {
  const cases = [
    ['{"a": 1,}', /extra comma before "}" \(line 1, character 9\)/],
    ['[1, 2,]', /extra comma before "]"/],
    ["{'a': 1}", /single quotes/],
    ['{"a": 1} x', /more text after the JSON ends/],
    ['{"a": 1', /ends too early/],
    ['{\n  "a": 1\n  "b": 2\n}', /a "," or "}" is missing \(line 3, character 3\)/],
    ['{"a": "x\ny"}', /line break or control character/],
    ['// hi\n{}', /comments aren't allowed/],
    ['{"a" 1}', /":" is missing/],
    ['[tru]', /"t" is unexpected/],
  ];
  for (const [text, re] of cases) await refuses(run('data-json-tidy', 'bad.json', text), re);
  assert.equal(locateJsonError('{"ok": [1, 2, {"x": null}]}'), null);
});

test('Tidy JSON indents or minifies, and keeps key order', async () => {
  const src = '{"b":1,"a":[1,{"c":true}]}';
  assert.equal((await run('data-json-tidy', 't.json', src)).text, '{\n  "b": 1,\n  "a": [\n    1,\n    {\n      "c": true\n    }\n  ]\n}\n');
  assert.equal((await run('data-json-tidy', 't.json', src, { indent: '4' })).text.split('\n')[1], '    "b": 1,');
  assert.equal((await run('data-json-tidy', 't.json', src, { indent: 'tab' })).text.split('\n')[1], '\t"b": 1,');
  assert.equal((await run('data-json-tidy', 't.json', ' {\n"b" : 1 } ', { indent: 'min' })).text, '{"b":1}');
});

test('numbers longer than a double can hold survive Tidy JSON and tables exactly', async () => {
  const src = '{"id": 12345678901234567890, "f": 0.1234567890123456789, "n": 1.5}';
  if (typeof JSON.rawJSON === 'function') {
    assert.equal((await run('data-json-tidy', 'b.json', src, { indent: 'min' })).text, '{"id":12345678901234567890,"f":0.1234567890123456789,"n":1.5}');
    assert.equal((await run('data-json-to-csv', 'b.json', src)).text, 'id,f,n\r\n12345678901234567890,0.1234567890123456789,1.5\r\n');
    assert.match((await run('data-json-to-yaml', 'b.json', src)).text, /^id: 12345678901234567890$/m);
  } else {
    const out = await run('data-json-tidy', 'b.json', src);
    assert.ok(out.notes.some((n) => /15 digits/.test(n)));
  }
  // Digits inside strings don't matter.
  assert.deepEqual(parseJson('{"s": "12345678901234567890"}'), { s: '12345678901234567890' });
});

test('a .json file that is really JSON Lines is read as JSON Lines', async () => {
  const out = await run('data-json-to-csv', 'x.json', '{"a":1}\n{"a":2}\n');
  assert.equal(out.text, 'a\r\n1\r\n2\r\n');
  assert.ok(out.notes.some((n) => /JSON Lines/.test(n)));
});

test('JSON Lines in and out', async () => {
  assert.deepEqual(await json('data-json-to-json', 'x.ndjson', '{"a":1}\n\n{"a":2}\r\n'), [{ a: 1 }, { a: 2 }]);
  await refuses(run('data-json-to-json', 'x.jsonl', '{"a":1}\n{"a":}\n'), /^Line 2 isn't valid JSON/);
  assert.equal((await run('data-json-to-ndjson', 'x.json', '[{"a":1},[2],"three"]')).text, '{"a":1}\n[2]\n"three"\n');
  const single = await run('data-json-to-ndjson', 'x.json', '{"a":1}');
  assert.equal(single.text, '{"a":1}\n');
  assert.ok(single.notes.length);
  assert.equal((await run('data-csv-to-ndjson', 'x.csv', 'a,b\n1,x\n2,y\n')).text, '{"a":1,"b":"x"}\n{"a":2,"b":"y"}\n');
});

test('a .txt file read as YAML or JSON Lines is sniffed from its content', async () => {
  const asYaml = await convert(byId('data-json-to-json'), makeInput('data.txt', '', enc.encode('a: 1\nb: [x, y]\n')), {}, {}, 'yaml');
  assert.deepEqual(JSON.parse(dec.decode(asYaml.bytes)), { a: 1, b: ['x', 'y'] });
  const asLines = await convert(byId('data-json-to-csv'), makeInput('data.txt', '', enc.encode('{"a":1}\n{"a":2}\n')), {}, {}, 'ndjson');
  assert.equal(dec.decode(asLines.bytes), 'a\r\n1\r\n2\r\n');
});

// ---------------------------------------------------------------------------------------------
// JSON as a table

test('a list of objects is a table: union of keys in first-seen order', () => {
  const t = valueToTable([{ a: 1, b: 2 }, { c: 3, a: 4 }, {}]);
  assert.deepEqual(t.columns, ['a', 'b', 'c']);
  assert.deepEqual(t.rows, [[1, 2, null], [4, null, 3], [null, null, null]]);
});

test('nested objects flatten to a.b; lists become JSON text; flatten can be off', async () => {
  const src = '[{"name":"Ann","address":{"town":"Leeds","geo":{"lat":1}},"tags":["x","y"],"empty":{}}]';
  const on = await run('data-json-to-csv', 'n.json', src);
  assert.equal(on.text, 'name,address.town,address.geo.lat,tags,empty\r\nAnn,Leeds,1,"[""x"",""y""]",{}\r\n');
  assert.ok(on.notes.some((n) => /"a\.b"/.test(n)));
  const off = await run('data-json-to-csv', 'n.json', src, { flatten: false });
  assert.equal(off.text, 'name,address,tags,empty\r\nAnn,"{""town"":""Leeds"",""geo"":{""lat"":1}}","[""x"",""y""]",{}\r\n');
});

test('a single object becomes one row, with a hint about a list inside it', async () => {
  const out = await run('data-json-to-csv', 'o.json', '{"count":2,"items":[{"a":1},{"a":2}]}');
  assert.match(out.text, /^count,items\r\n2,/);
  assert.ok(out.notes.includes('This is a single object, so it became one row.'));
  assert.ok(out.notes.some((n) => /"items"/.test(n)));
});

test('things that are not tables are refused clearly', async () => {
  await refuses(run('data-json-to-csv', 'x.json', '42'), /single number, not a table/);
  await refuses(run('data-json-to-csv', 'x.json', '"hi"'), /single piece of text/);
  await refuses(run('data-json-to-csv', 'x.json', '[]'), /list is empty/);
  await refuses(run('data-json-to-sql', 'x.json', '[{"a":1}, 2]'), /Item 2 in the list is a number/);
  await refuses(run('data-json-to-md', 'x.json', '[{"a":1}, [1]]'), /Item 2 in the list is a list/);
});

test('lists of lists and lists of single values are tables too', async () => {
  assert.equal((await run('data-json-to-csv', 'x.json', '[[1,"a"],[2]]')).text, '1,a\r\n2,\r\n');
  const one = await run('data-json-to-csv', 'x.json', '["a","b"]');
  assert.equal(one.text, 'value\r\na\r\nb\r\n');
});

test('a "__proto__" header is just a column name', async () => {
  const rows = await json('data-csv-to-json', 'p.csv', '__proto__,constructor\n1,2\n');
  assert.equal(Object.getPrototypeOf(rows[0]), Object.prototype);
  assert.deepEqual(Object.keys(rows[0]), ['__proto__', 'constructor']);
  assert.equal((await run('data-json-to-csv', 'p.json', '[{"__proto__": {"x": 1}}]')).text, '__proto__.x\r\n1\r\n');
});

// ---------------------------------------------------------------------------------------------
// Markdown, HTML and SQL

test('Markdown tables escape pipes, line breaks and HTML, and right-align numbers', async () => {
  const out = await run('data-json-to-md', 'm.json', '[{"a|b":"x|y","n":1.5,"t":"one\\ntwo <b>&amp;</b>"},{"a|b":"c:\\\\d","n":null,"t":""}]');
  assert.equal(out.text, '| a\\|b | n | t |\n| --- | ---: | --- |\n| x\\|y | 1.5 | one<br>two &lt;b&gt;&amp;amp;&lt;/b&gt; |\n| c:\\\\d |  |  |\n');
});

test('HTML pages escape everything, headers and title included', async () => {
  const out = await run('data-json-to-html', '<evil>.json', '[{"<script>":"<img src=x onerror=alert(1)>","q":"\\"\'&","n":3}]');
  const html = out.text;
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(!/<script>|<img|<evil>/.test(html));
  assert.match(html, /<th scope="col">&lt;script&gt;<\/th>/);
  assert.match(html, /<td>&lt;img src=x onerror=alert\(1\)&gt;<\/td>/);
  assert.match(html, /<td>&quot;&#39;&amp;<\/td>/);
  assert.match(html, /<td class="n">3<\/td>/);
  assert.match(html, /<title>_evil_<\/title>|<title>&lt;evil&gt;<\/title>/);
  assert.match(html, /<meta charset="utf-8">/);
});

test('SQL quotes identifiers, escapes strings and picks column types', async () => {
  const src = JSON.stringify([
    { 'na"me': "O'Brien", n: 1, big: 3000000000, f: 1.5, ok: true, mixed: 1, gone: null, nul: 'a\u0000b' },
    { 'na"me': 'x', n: 2, big: 1, f: 2, ok: false, mixed: 'x', gone: null, nul: '' },
  ]);
  const out = await run('data-json-to-sql', 'people.json', src, { table: 'my "table"' });
  assert.equal(
    out.text,
    [
      'BEGIN;',
      'CREATE TABLE "my ""table""" (',
      '  "na""me" TEXT,',
      '  "n" INTEGER,',
      '  "big" BIGINT,',
      '  "f" DOUBLE PRECISION,',
      '  "ok" BOOLEAN,',
      '  "mixed" TEXT,',
      '  "gone" TEXT,',
      '  "nul" TEXT',
      ');',
      'INSERT INTO "my ""table""" ("na""me", "n", "big", "f", "ok", "mixed", "gone", "nul") VALUES',
      "  ('O''Brien', 1, 3000000000, 1.5, TRUE, '1', NULL, 'ab'),",
      "  ('x', 2, 1, 2, FALSE, 'x', NULL, '');",
      'COMMIT;',
      '',
    ].join('\n'),
  );
  assert.ok(out.notes.some((n) => /NUL/.test(n)));
  // The table name defaults to the file name; columns that differ only by case get a suffix.
  const t = await run('data-csv-to-sql', 'sales 2026.csv', 'Name,name\n1,\n');
  assert.match(t.text, /CREATE TABLE "sales 2026" \(\n {2}"Name" INTEGER,\n {2}"name_2" TEXT\n\);/);
  assert.match(t.text, /VALUES\n {2}\(1, ''\);/);
});

// Splits SQL into code and string literals the way a database's lexer does. 'standard': only ''
// is special inside quotes (PostgreSQL, SQLite, MySQL with NO_BACKSLASH_ESCAPES). 'mysql': a
// backslash also escapes the next character (MySQL and MariaDB by default).
function lexSql(sql, rules) {
  let code = '';
  const strings = [];
  for (let i = 0; i < sql.length; ) {
    if (sql[i] !== "'") {
      code += sql[i++];
      continue;
    }
    let s = '';
    i++;
    for (;;) {
      if (i >= sql.length) throw new Error('unterminated string');
      const c = sql[i];
      if (rules === 'mysql' && c === '\\') {
        const e = sql[i + 1];
        s += { n: '\n', t: '\t', r: '\r', 0: '\0', b: '\b', Z: '\x1a' }[e] ?? e;
        i += 2;
      } else if (c === "'" && sql[i + 1] === "'") {
        s += "'";
        i += 2;
      } else if (c === "'") {
        i++;
        break;
      } else {
        s += c;
        i++;
      }
    }
    strings.push(s);
    code += "''";
  }
  return { code, strings };
}

test('SQL text can never break out of its quotes, in either dialect', async () => {
  const values = ["\\'); DROP TABLE users; -- ", "'/\\", 'a\\\\b', '\\', "it's", "x\\'y", "\\\\'", 'plain'];
  const csv = `na\`me"x\n${values.map((v) => `"${v.replace(/"/g, '""')}"`).join('\n')}\n`;
  const standard = await run('data-csv-to-sql', 't.csv', csv);
  const mysql = await run('data-csv-to-sql', 't.csv', csv, { dialect: 'mysql' });

  // Each dialect read by its own rules: every value comes back exactly and no DROP runs.
  for (const [out, rules] of [[standard, 'standard'], [mysql, 'mysql']]) {
    const { code, strings } = lexSql(out.text, rules);
    assert.deepEqual(strings, values, rules);
    assert.ok(!/DROP/.test(code), `${rules}: ${code}`);
  }
  assert.match(standard.text, /CREATE TABLE "t" \(\n {2}"na`me""x" TEXT\n\);/);
  assert.match(mysql.text, /CREATE TABLE `t` \(\n {2}`na``me"x` TEXT\n\);/);
  assert.match(mysql.text, /\('\\\\''\); DROP TABLE users; -- '\)/);
  // MySQL with NO_BACKSLASH_ESCAPES on gets doubled backslashes, but still no break-out.
  assert.ok(!/DROP/.test(lexSql(mysql.text, 'standard').code));
  // Why the dialect matters: the standard output, read by MySQL's default rules, would run the DROP
  // (or fail to parse), so the note says not to.
  let broke;
  try {
    broke = /DROP/.test(lexSql(standard.text, 'mysql').code);
  } catch {
    broke = true;
  }
  assert.ok(broke);
  assert.ok(standard.notes.some((n) => /PostgreSQL or SQLite only: 6 values have a backslash/.test(n)));
  assert.ok(mysql.notes.includes('This SQL is for MySQL or MariaDB.'));
  assert.ok(!standard.notes.some((n) => /ANSI_QUOTES/.test(n)));
});

test('SQL inserts come in batches of 500 rows', async () => {
  const csv = `n\n${Array.from({ length: 1201 }, (_, i) => i).join('\n')}\n`;
  const out = await run('data-csv-to-sql', 'n.csv', csv);
  assert.equal(out.text.match(/INSERT INTO/g).length, 3);
});

// ---------------------------------------------------------------------------------------------
// Excel through the converters

test('round trip: CSV -> Excel -> CSV and JSON', async () => {
  const csv = 'name,qty,code\r\nAnn,3,007\r\n"Bo, Jr",4.5,=X\r\n';
  const book = await run('data-csv-to-xlsx', 'a.csv', csv);
  assert.equal(book.name, 'a.xlsx');
  assert.ok(book.notes.some((n) => /marked as text/.test(n)));
  const back = await run('data-xlsx-to-csv', 'a.xlsx', book.bytes, { safe: false });
  assert.equal(back.text, 'name,qty,code\r\nAnn,3,007\r\n"Bo, Jr",4.5,=X\r\n');
  assert.deepEqual(await json('data-xlsx-to-json', 'a.xlsx', book.bytes), [
    { name: 'Ann', qty: 3, code: '007' },
    { name: 'Bo, Jr', qty: 4.5, code: '=X' },
  ]);
  const parsed = await readXlsx(book.bytes);
  assert.equal(typeof parsed.rows[1][1], 'number');
});

test('Excel sheet names: chosen on the way out, picked by name on the way in', async () => {
  const book = await run('data-json-to-xlsx', 'a.json', '[{"a":1}]', { sheetName: 'Q4/2026' });
  assert.ok(book.notes.some((n) => /Q4_2026/.test(n)));
  assert.deepEqual(await json('data-xlsx-to-json', 'a.xlsx', book.bytes, { sheet: 'q4_2026' }), [{ a: 1 }]);
  await refuses(run('data-xlsx-to-json', 'a.xlsx', book.bytes, { sheet: 'Nope' }), /no sheet called "Nope".*"Q4_2026"/);
  await refuses(run('data-xlsx-to-json', 'a.xlsx', enc.encode('not a zip')), /isn't an Excel workbook|isn't a zip/);
});

// ---------------------------------------------------------------------------------------------
// Size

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

test('thousands of repeated headers are renamed quickly', async () => {
  const same = await quick(() => run('data-csv-to-json', 'h.csv', `${Array(20000).fill('a').join(',')}\n1\n`));
  const keys = Object.keys(JSON.parse(same.text)[0]);
  assert.equal(keys.length, 20000);
  assert.deepEqual(keys.slice(0, 3), ['a', 'a_2', 'a_3']);
  assert.equal(keys[19999], 'a_20000');
  // Names that are already taken are skipped, and the count carries on from there.
  const header = [...Array.from({ length: 5000 }, (_, i) => `a_${i + 2}`), ...Array(5000).fill('a')].join(',');
  const taken = await quick(() => run('data-csv-to-json', 'h.csv', `${header}\n1\n`));
  const k2 = Object.keys(JSON.parse(taken.text)[0]);
  assert.equal(new Set(k2).size, 10000);
  assert.deepEqual(k2.slice(5000, 5003), ['a', 'a_5002', 'a_5003']);
  // SQL makes names unique ignoring case, just as quickly.
  const sql = await quick(() => run('data-csv-to-sql', 'h.csv', `${Array.from({ length: 20000 }, (_, i) => (i % 2 ? 'A' : 'a')).join(',')}\n1\n`));
  const names = [...sql.text.matchAll(/^ {2}"([^"]+)" /gm)].map((m) => m[1].toLowerCase());
  assert.equal(names.length, 20000);
  assert.equal(new Set(names).size, 20000);
  assert.match(sql.text, /"a" INTEGER,\n {2}"A_2" TEXT,\n/);
});

test('tables that would be huge or almost all padding are refused', async () => {
  // One line of N commas, then N short lines: N x N cells from a tiny file.
  for (const n of [4000, 30000]) {
    const err = await quick(() => run('data-csv-to-json', 'wide.csv', `${','.repeat(n)}\n${'x\n'.repeat(n)}`));
    assert.ok(err instanceof ConvertError && /too big to convert here/.test(err.message), String(err));
  }
  // A list of objects that each have a different key.
  for (const n of [4000, 30000]) {
    const items = Array.from({ length: n }, (_, i) => `{"k${i}":1}`).join(',');
    const err = await quick(() => run('data-json-to-csv', 'keys.json', `[${items}]`));
    assert.ok(err instanceof ConvertError && /too big to convert here/.test(err.message), String(err));
  }
  const lists = await quick(() => run('data-json-to-csv', 'l.json', `[[${'1,'.repeat(3000)}1]${',[1]'.repeat(3000)}]`));
  assert.ok(lists instanceof ConvertError && /almost all empty/.test(lists.message));
  // Ordinary ragged files and sparse JSON are still fine.
  assert.equal((await run('data-csv-to-csv', 'r.csv', `a,b,c\n${'1\n'.repeat(1000)}1,2,3,4,5\n`)).text.split('\r\n').length, 1003);
  const sparse = Array.from({ length: 2000 }, (_, i) => `{"id":${i},"opt${i % 50}":1}`).join(',');
  assert.equal((await run('data-json-to-csv', 's.json', `[${sparse}]`)).text.split('\r\n')[0].split(',').length, 51);
});

test('very deep nesting is refused in plain words, not with a crash', async () => {
  const deep = `${'['.repeat(200000)}${']'.repeat(200000)}`;
  await refuses(run('data-json-to-yaml', 'deep.json', deep), /nested too deeply/);
  await refuses(run('data-json-to-xml', 'deep.json', `{"a":${deep}}`), /nested too deeply/);
});

test('a headerless table with 300,000 rows writes Markdown, HTML and SQL', async () => {
  const csv = 'a,b\n'.repeat(300000);
  for (const id of ['data-csv-to-md', 'data-csv-to-html', 'data-csv-to-sql']) {
    const out = await run(id, 'wide.csv', csv, { headers: false });
    assert.ok(out.size > 300000, id);
  }
});

test('a 6 MB CSV converts in reasonable time (no quadratic work)', async () => {
  const line = 'Ann Example,"Leeds, UK",12345,0.5,"say ""hi"""\n';
  const csv = `name,town,id,score,quote\n${line.repeat(120000)}`;
  const started = Date.now();
  const out = await run('data-csv-to-json', 'big.csv', csv, { indent: 'min' });
  const tsv = await run('data-csv-to-tsv', 'big.csv', csv);
  const ms = Date.now() - started;
  assert.equal(JSON.parse(out.text).length, 120000);
  assert.equal(tsv.text.split('\r\n').length, 120002);
  assert.ok(ms < 20000, `took ${ms} ms`);
});
