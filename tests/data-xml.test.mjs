// xml.js and the XML converters: parsing, refusals (DOCTYPE / entities), JSON and table mapping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConvertError, convert, makeInput } from '../public/convert/core.js';
import { converters } from '../public/convert/data.js';
import { decodeXmlBytes, jsonToXml, parseXml, tableToXml, xmlName, xmlRows, xmlToJson } from '../public/convert/xml.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const refusesSync = (fn, re) => assert.throws(fn, (e) => e instanceof ConvertError && re.test(e.message));
async function run(id, name, content, options = {}) {
  const bytes = content instanceof Uint8Array ? content : enc.encode(content);
  const out = await convert(converters.find((c) => c.id === id), makeInput(name, '', bytes), options);
  return { ...out, text: dec.decode(out.bytes) };
}

test('XML -> JSON: attributes as @, repeated children as lists, mixed text as #text', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- people -->
<people source="hr &amp; co">
  <person id="1"><name>Ann</name><tag>a</tag><tag>b</tag></person>
  <person id="2"><name>Bo &lt;3</name><note>Hello <b>there</b> you</note><empty/><blank></blank></person>
  <code><![CDATA[if (a < b && c) {}]]></code>
  <char>&#65;&#x1F600;&quot;&apos;&gt;</char>
</people>`;
  assert.deepEqual(xmlToJson(parseXml(xml)), {
    people: {
      '@source': 'hr & co',
      person: [
        { '@id': '1', name: 'Ann', tag: ['a', 'b'] },
        { '@id': '2', name: 'Bo <3', note: { b: 'there', '#text': 'Hello  you' }, empty: '', blank: '' },
      ],
      code: 'if (a < b && c) {}',
      char: 'A😀"\'>',
    },
  });
});

test('DOCTYPE and entity declarations are refused, not expanded', async () => {
  const laughs = '<?xml version="1.0"?>\n<!DOCTYPE lolz [\n <!ENTITY lol "lol">\n <!ENTITY lol2 "&lol;&lol;&lol;&lol;">\n]>\n<lolz>&lol2;</lolz>';
  refusesSync(() => parseXml(laughs), /^Line 2: this XML has a DOCTYPE/);
  const xxe = '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><foo>&xxe;</foo>';
  refusesSync(() => parseXml(xxe), /DOCTYPE/);
  refusesSync(() => parseXml('<!doctype html><html/>'), /DOCTYPE/);
  refusesSync(() => parseXml('<a><!ENTITY x "y"></a>'), /entity declarations/);
  refusesSync(() => parseXml('<a>&nbsp;</a>'), /"&nbsp;" isn't one of XML's built-in entities/);
  refusesSync(() => parseXml('<a b="&custom;"/>'), /built-in entities/);
  await assert.rejects(run('data-xml-to-json', 'x.xml', laughs), (e) => e instanceof ConvertError && /DOCTYPE/.test(e.message));
});

test('malformed XML is refused with the line where it broke', () => {
  const cases = [
    ['<a>\n<b>\n</a>', /^Line 3: <\/a> closes <b> \(opened on line 2\)/],
    ['<a>\n  <b>', /^Line 2: <b> is never closed/],
    ['<a></a>\n<b></b>', /^Line 2: there is a second main element <b>/],
    ['<a>x & y</a>', /^Line 1: a "&" on its own/],
    ['<a>\n1 < 2</a>', /^Line 2: a "<" that doesn't start a tag/],
    ['<a x=1/>', /needs quotes/],
    ['<a x="1" x="2"/>', /attribute "x" twice/],
    ['<a x="1"y="2"/>', /something odd/],
    ['<a x="<"/>', /contains "<"/],
    ['</a>', /never opened/],
    ['text<a/>', /text outside the main element/],
    ['<a/>tail', /text outside the main element/],
    ['<a><!-- never', /comment .* never closed/],
    ['<a><![CDATA[ never', /CDATA section is never closed/],
    ['<a>&#0;</a>', /isn't a real character/],
    ['<a>&#xD800;</a>', /isn't a real character/],
    ['', /no elements/],
    ['<a', /never finished/],
  ];
  for (const [xml, re] of cases) refusesSync(() => parseXml(xml), re);
});

test('encodings: UTF-16 BOMs and declared single-byte encodings', () => {
  const utf16 = new Uint8Array([0xff, 0xfe, ...[...'<a>é</a>'].flatMap((c) => [c.charCodeAt(0), 0])]);
  assert.equal(decodeXmlBytes(utf16).text, '<a>é</a>');
  const latin1 = new Uint8Array([...enc.encode('<?xml version="1.0" encoding="ISO-8859-1"?><a>'), 0xe9, ...enc.encode('</a>')]);
  assert.deepEqual(xmlToJson(parseXml(decodeXmlBytes(latin1).text)), { a: 'é' });
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('<a>x</a>')]);
  assert.equal(decodeXmlBytes(bom).text, '<a>x</a>');
});

test('xmlRows finds repeated elements, going down through wrappers', () => {
  const a = xmlRows(parseXml('<feed><meta><t>x</t></meta><items><item id="1"><n>A</n></item><item id="2"><n>B</n><extra>z</extra></item></items></feed>'));
  assert.equal(a, null, 'two different children, neither repeated');
  const b = xmlRows(parseXml('<root><items><item id="1"><n>A</n></item><item id="2"><n>B</n></item></items></root>'));
  assert.deepEqual(b.rows, [{ '@id': '1', n: 'A' }, { '@id': '2', n: 'B' }]);
  const c = xmlRows(parseXml('<list><title>T</title><i>1</i><i>2</i><i>3</i></list>'));
  assert.deepEqual(c.rows, [{ i: '1' }, { i: '2' }, { i: '3' }]);
  assert.match(c.notes[0], /The 3 <i> elements became the rows; 1 other element was left out/);
  assert.equal(xmlRows(parseXml('<only>text</only>')), null);
});

test('XML -> CSV, Excel and SQL use the repeated elements as rows', async () => {
  const xml = '<orders><order id="7"><customer><name>Ann</name><town>Leeds</town></customer><total>9.50</total></order><order id="8"><customer><name>Bo</name></customer><total>=1+1</total></order></orders>';
  const csv = await run('data-xml-to-csv', 'o.xml', xml);
  // "@id" would start a formula in Excel too, so it is guarded like any other cell.
  assert.equal(csv.text, "'@id,customer.name,customer.town,total\r\n7,Ann,Leeds,9.50\r\n8,Bo,,'=1+1\r\n");
  assert.equal((await run('data-xml-to-csv', 'o.xml', xml, { safe: false })).text.split('\r\n')[0], '@id,customer.name,customer.town,total');
  const flatOff = await run('data-xml-to-csv', 'o.xml', xml, { flatten: false, safe: false });
  assert.match(flatOff.text, /^@id,customer,total\r\n7,"\{""name"":""Ann"",""town"":""Leeds""\}",9.50/);
  const sql = await run('data-xml-to-sql', 'o.xml', xml);
  assert.match(sql.text, /CREATE TABLE "o" \(\n {2}"@id" TEXT,\n {2}"customer.name" TEXT,/);
  const book = await run('data-xml-to-xlsx', 'o.xml', xml);
  assert.deepEqual(JSON.parse((await run('data-xlsx-to-json', 'o.xlsx', book.bytes)).text)[1], { '@id': '8', 'customer.name': 'Bo', 'customer.town': null, total: '=1+1' });
  const lines = await run('data-xml-to-ndjson', 'o.xml', xml);
  assert.equal(lines.text.split('\n').length, 3);
  assert.deepEqual(JSON.parse(lines.text.split('\n')[0]), { '@id': '7', customer: { name: 'Ann', town: 'Leeds' }, total: '9.50' });
  await assert.rejects(run('data-xml-to-csv', 'x.xml', '<config><a>1</a><b>2</b></config>'), (e) => e instanceof ConvertError && /isn't shaped like a table/.test(e.message));
});

test('XML names are sanitised and the original kept', () => {
  assert.equal(xmlName('first name'), 'first_name');
  assert.equal(xmlName('1st'), '_1st');
  assert.equal(xmlName('xmlThing'), '_xmlThing');
  assert.equal(xmlName('a.b-c_d'), 'a.b-c_d');
  assert.equal(xmlName('ns:tag'), 'ns_tag');
  assert.equal(xmlName(''), '_');
  assert.equal(xmlName('café'), 'café');
  const { text, notes } = tableToXml(['first name', 'ok', '<bad>'], [['Ann & "Bo"', 1, null], ['x\u0001y', true, '']]);
  assert.equal(
    text,
    '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n  <row>\n    <first_name original="first name">Ann &amp; "Bo"</first_name>\n    <ok>1</ok>\n    <_bad_ original="&lt;bad&gt;"/>\n  </row>\n  <row>\n    <first_name original="first name">xy</first_name>\n    <ok>true</ok>\n    <_bad_ original="&lt;bad&gt;"/>\n  </row>\n</rows>\n',
  );
  assert.ok(notes.some((n) => /2 names weren't valid XML names/.test(n)));
  assert.ok(notes.some((n) => /control characters/.test(n)));
  parseXml(text);
});

test('tables without headers use <col>, and CSV -> XML parses back', async () => {
  const out = await run('data-csv-to-xml', 'a.csv', 'a,b\n1,"x<y"\n', { headers: false });
  assert.equal(out.text, '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n  <row>\n    <col>a</col>\n    <col>b</col>\n  </row>\n  <row>\n    <col>1</col>\n    <col>x&lt;y</col>\n  </row>\n</rows>\n');
  const back = await run('data-xml-to-json', 'a.xml', (await run('data-csv-to-xml', 'a.csv', 'name,town\nAnn,"Leeds\r\nUK"\n')).bytes);
  assert.deepEqual(JSON.parse(back.text), { rows: { row: { name: 'Ann', town: 'Leeds\r\nUK' } } });
});

test('JSON -> XML -> JSON keeps the shape', async () => {
  const value = { catalogue: { '@lang': 'en', book: [{ '@id': 'b1', title: 'One', price: '9.99' }, { '@id': 'b2', title: 'Two & <Three>', price: '5' }], note: { '@kind': 'x', '#text': 'hi' } } };
  const xml = jsonToXml(value);
  assert.deepEqual(xmlToJson(parseXml(xml.text)), value);
  const viaConverters = await run('data-xml-to-json', 'c.xml', (await run('data-json-to-xml', 'c.json', JSON.stringify(value))).bytes);
  assert.deepEqual(JSON.parse(viaConverters.text), value);
});

test('JSON -> XML for lists, scalars and awkward keys', () => {
  assert.equal(jsonToXml([{ a: 1 }, 'x', [1, 2]]).text, '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n  <row>\n    <a>1</a>\n  </row>\n  <row>x</row>\n  <row>\n    <item>1</item>\n    <item>2</item>\n  </row>\n</rows>\n');
  assert.equal(jsonToXml(42).text, '<?xml version="1.0" encoding="UTF-8"?>\n<root>42</root>\n');
  const odd = jsonToXml({ 'two words': { '9lives': null, 'a\tb': 'tab\there', nested: [[1, 2], []] } });
  assert.equal(odd.text, '<?xml version="1.0" encoding="UTF-8"?>\n<two_words original="two words">\n  <_9lives original="9lives"/>\n  <a_b original="a&#9;b">tab\there</a_b>\n  <nested>\n    <item>1</item>\n    <item>2</item>\n  </nested>\n  <nested/>\n</two_words>\n');
  parseXml(odd.text);
  assert.equal(jsonToXml({ a: 1, b: 2 }).text, '<?xml version="1.0" encoding="UTF-8"?>\n<root>\n  <a>1</a>\n  <b>2</b>\n</root>\n');
});

test('a 5 MB XML file with 100,000 rows converts quickly (no quadratic work)', async () => {
  const xml = `<?xml version="1.0"?>\n<rows>\n${'  <row id="1"><name>Ann &amp; Bo</name><town>Leeds</town></row>\n'.repeat(100000)}</rows>\n`;
  const started = Date.now();
  const out = await run('data-xml-to-csv', 'big.xml', xml, { safe: false });
  const ms = Date.now() - started;
  assert.equal(out.text.split('\r\n').length, 100002);
  assert.ok(ms < 15000, `took ${ms} ms`);
  // A mistake near the end is still reported with the right line.
  assert.throws(() => parseXml(`${xml.slice(0, -8)}</rowz>\n`), /^ConvertError: Line 100003: <\/rowz> closes <rows> \(opened on line 2\)/);
});

test('YAML and Excel to XML', async () => {
  const y = await run('data-json-to-xml', 'c.yaml', 'shop:\n  item:\n    - apple\n    - pear\n');
  assert.equal(y.text, '<?xml version="1.0" encoding="UTF-8"?>\n<shop>\n  <item>apple</item>\n  <item>pear</item>\n</shop>\n');
  const book = await run('data-csv-to-xlsx', 'a.csv', 'n,s\n1,x\n');
  const x = await run('data-xlsx-to-xml', 'a.xlsx', book.bytes);
  assert.equal(x.text, '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n  <row>\n    <n>1</n>\n    <s>x</s>\n  </row>\n</rows>\n');
});

test('many attributes are checked for repeats in linear time', () => {
  let xml = '<r';
  for (let i = 0; i < 50000; i++) xml += ` a${i}=""`;
  const started = Date.now();
  const root = parseXml(`${xml}/>`);
  assert.ok(Date.now() - started < 1500);
  assert.equal(root.attrs.length, 50000);
  assert.throws(() => parseXml(`${xml} a49999="x"/>`), /attribute "a49999" twice/);
});
