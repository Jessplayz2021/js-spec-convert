// yaml.js: the writer's quoting and the reader's subset (and its refusals).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConvertError, convert, makeInput } from '../public/convert/core.js';
import { converters } from '../public/convert/data.js';
import { parseYaml, toYaml } from '../public/convert/yaml.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const refusesSync = (fn, re) => assert.throws(fn, (e) => e instanceof ConvertError && re.test(e.message));
const LS = String.fromCharCode(0x2028);

test('strings YAML would misread get quotes', () => {
  const quoted = ['yes', 'no', 'Yes', 'NO', 'on', 'off', 'y', 'n', 'true', 'False', 'null', 'Null', '~', '', ':', 'a: b', 'ends:', '- dash', '-', '? q', '#tag', 'a #b', '&anchor', '*alias', '!tag', '|', '>', '[x]', '{x}', '"q"', "'q'", '%x', '@x', '`x', ' lead', 'trail ', '\tt', '007', '1e5', '12', '-3.5', '.5', '0x1F', '0o17', '1_000', '.inf', '-.Inf', '.nan', '2026-12-14', '12:30', '1,000', '<<', '='];
  for (const s of quoted) {
    const y = toYaml({ k: s });
    assert.match(y, /^k: "/, `${JSON.stringify(s)} -> ${y}`);
    assert.deepEqual(parseYaml(y), { k: s }, s);
  }
  for (const s of ['plain', 'two words', 'a:b', 'a#b', 'yes please', 'C:\\path', 'naïve café', 'x-y', 'http://x.y/z?a=1']) {
    assert.equal(toYaml({ k: s }), `k: ${s}\n`, s);
    assert.deepEqual(parseYaml(toYaml({ k: s })), { k: s }, s);
  }
});

test('control characters, CR and line separators are escaped', () => {
  const y = toYaml(['a\u0001b', 'a\r\nb', `x${LS}y`, 'del\u007f', 'bom\ufeff']);
  assert.equal(y, '- "a\\u0001b"\n- "a\\r\\nb"\n- "x\\u2028y"\n- "del\\u007f"\n- "bom\\ufeff"\n');
  assert.deepEqual(parseYaml(y), ['a\u0001b', 'a\r\nb', `x${LS}y`, 'del\u007f', 'bom\ufeff']);
});

test('multi-line strings use | blocks when that keeps them exactly', () => {
  assert.equal(toYaml({ s: 'one\ntwo' }), 's: |-\n  one\n  two\n');
  assert.equal(toYaml({ s: 'one\ntwo\n' }), 's: |\n  one\n  two\n');
  assert.equal(toYaml({ s: 'one\n\n  indented\n' }), 's: |\n  one\n\n    indented\n');
  assert.equal(toYaml(['a\nb']), '- |-\n  a\n  b\n');
  // Leading spaces, several trailing breaks or whitespace-only lines fall back to quotes.
  assert.equal(toYaml({ s: '  lead\nx' }), 's: "  lead\\nx"\n');
  assert.equal(toYaml({ s: 'x\n\n' }), 's: "x\\n\\n"\n');
  assert.equal(toYaml({ s: 'x\n  \ny' }), 's: "x\\n  \\ny"\n');
  for (const s of ['one\ntwo', 'one\ntwo\n', 'one\n\n  indented\n', '# not a comment\n- not a list']) assert.deepEqual(parseYaml(toYaml({ s })), { s });
});

test('nested values, empty collections, numbers and keys', () => {
  const v = { list: [1, -0, 2.5, true, null, [], {}, ['x', ['y']], { a: 1, b: { c: [] } }], 'odd key: x': 1, '': 'empty key', 'yes': 'quoted key', '1': 'number-like key' };
  const y = toYaml(v);
  assert.equal(
    y,
    [
      '"1": number-like key',
      'list:',
      '  - 1',
      '  - 0',
      '  - 2.5',
      '  - true',
      '  - null',
      '  - []',
      '  - {}',
      '  - - x',
      '    - - "y"',
      '  - a: 1',
      '    b:',
      '      c: []',
      '"odd key: x": 1',
      '"": empty key',
      '"yes": quoted key',
      '',
    ].join('\n'),
  );
  assert.deepEqual(parseYaml(y), { ...v, list: [1, 0, 2.5, true, null, [], {}, ['x', ['y']], { a: 1, b: { c: [] } }] });
  assert.equal(toYaml('just text'), 'just text\n');
  assert.equal(toYaml([]), '[]\n');
  assert.equal(toYaml(null), 'null\n');
});

test('the reader: maps, lists, comments, quotes and scalars', () => {
  const y = `%YAML 1.2
---
# a comment
name: Ann Smith   # trailing comment
age: 42
height: 1.75
big: 12345678901234567890
zero: 007
hex: 0x1F
on: on
nothing:
tilde: ~
ok: True
url: http://example.com/a#b
quoted: "tab\\there \\u00e9 \\"q\\""
single: 'it''s'
hash: "a # b"
tags: [a, "b, c", 3, 'd']
point: {x: 1, y: two}
empty: []
list:
- a
- b: 1
  c: 2
-   deep: x
- - p
  - q
-
  - r
nested:
  list:
    - 1
  map:
    k: v
...
`;
  assert.deepEqual(parseYaml(y), {
    name: 'Ann Smith',
    age: 42,
    height: 1.75,
    big: '12345678901234567890',
    zero: '007',
    hex: 31,
    on: 'on',
    nothing: null,
    tilde: null,
    ok: true,
    url: 'http://example.com/a#b',
    quoted: 'tab\there é "q"',
    single: "it's",
    hash: 'a # b',
    tags: ['a', 'b, c', 3, 'd'],
    point: { x: 1, y: 'two' },
    empty: [],
    list: ['a', { b: 1, c: 2 }, { deep: 'x' }, ['p', 'q'], ['r']],
    nested: { list: [1], map: { k: 'v' } },
  });
});

test('the reader: | and > blocks with chomping', () => {
  const y = 'lit: |\n  line 1\n    indented\n\n  line 3\nstrip: |-\n  x\n\nkeep: |+\n  x\n\nfold: >\n  one\n  two\n\n  three\n    more\n  four\nexplicit: |2\n    two extra\nlast: 1\n';
  assert.deepEqual(parseYaml(y), {
    lit: 'line 1\n  indented\n\nline 3\n',
    strip: 'x',
    keep: 'x\n\n',
    fold: 'one two\nthree\n  more\nfour\n',
    explicit: '  two extra\n',
    last: 1,
  });
  assert.deepEqual(parseYaml('- |\n  a\n  b\n- c\n'), ['a\nb\n', 'c']);
  assert.deepEqual(parseYaml('k: |\nnext: 1\n'), { k: '', next: 1 });
});

test('the reader refuses what it does not support, with line numbers', () => {
  refusesSync(() => parseYaml('a: &x 1\nb: *x\n'), /^Line 1: anchors and aliases/);
  refusesSync(() => parseYaml('a: 1\nb: *x\n'), /^Line 2: anchors/);
  refusesSync(() => parseYaml('a: !!str 1\n'), /tags/);
  refusesSync(() => parseYaml('%TAG ! tag:x\n---\na: 1\n'), /tags/);
  refusesSync(() => parseYaml('? complex\n: key\n'), /complex keys/);
  refusesSync(() => parseYaml('a: [1, [2]]\n'), /lists inside/);
  refusesSync(() => parseYaml('a: [1,\n  2]\n'), /runs over several lines/);
  refusesSync(() => parseYaml('a: "open\n  close"\n'), /quoted text that runs over several lines/);
  refusesSync(() => parseYaml('a: 1\n---\nb: 2\n'), /^Line 2: this file holds more than one YAML document/);
  refusesSync(() => parseYaml('a:\n\tb: 1\n'), /^Line 2: indentation uses a tab/);
  refusesSync(() => parseYaml('a: 1\na: 2\n'), /^Line 2: the key "a" appears twice/);
  refusesSync(() => parseYaml('a: b: c\n'), /": " unless it's in quotes/);
  refusesSync(() => parseYaml('a: 1\n   b: 2\n'), /^Line 2: this line is indented more than expected/);
  refusesSync(() => parseYaml('a: plain\n  continued\n'), /^Line 2: .*needs quotes or a \| block/);
  refusesSync(() => parseYaml('<<: {a: 1}\n'), /merge keys/);
  refusesSync(() => parseYaml('a: "bad \\q escape"\n'), /escape/);
  refusesSync(() => parseYaml('- a\nb: 1\n'), /^Line 2: this line doesn't fit/);
});

test('round trip through the YAML converters', async () => {
  const value = { people: [{ name: 'Ann', note: 'yes', id: '007', bio: 'Line 1\nLine 2\n' }, { name: 'Bo', note: null, id: 7, tags: ['a: b', ' x'] }] };
  const run = async (id, name, text) => dec.decode((await convert(converters.find((c) => c.id === id), makeInput(name, '', enc.encode(text)), {})).bytes);
  const y = await run('data-json-to-yaml', 'p.json', JSON.stringify(value));
  assert.deepEqual(JSON.parse(await run('data-json-to-json', 'p.yaml', y)), value);
  const csv = await run('data-json-to-csv', 'p.yaml', 'a: 1\n');
  assert.equal(csv, 'a\r\n1\r\n');
  await assert.rejects(run('data-json-to-json', 'p.yaml', 'a: &x 1\n'), /anchors/);
});

test('long runs of spaces and very deep lists stay fast', () => {
  const started = Date.now();
  assert.deepEqual(parseYaml(`a: b${' '.repeat(2000000)}c   \n`), { a: `b${' '.repeat(2000000)}c` });
  assert.deepEqual(parseYaml(`a: b${' '.repeat(2000000)}\n`), { a: 'b' });
  refusesSync(() => parseYaml(`${'- '.repeat(20000)}x\n`), /^Line 1: the data is nested more than 500 levels deep/);
  let deepMap = '';
  for (let i = 0; i < 600; i++) deepMap += `${' '.repeat(i)}k:\n`;
  refusesSync(() => parseYaml(deepMap), /nested more than 500 levels/);
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  // 400 levels is fine.
  assert.equal(JSON.stringify(parseYaml(`${'- '.repeat(400)}x\n`)), `${'['.repeat(400)}"x"${']'.repeat(400)}`);
});
