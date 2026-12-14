// public/convert/core.js and the registry (public/convert/index.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../public/convert/core.js';
import { CONVERTERS, convertersFor, readableKinds, converterById } from '../public/convert/index.js';

const t8 = (s) => new TextEncoder().encode(s);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

test('detectKind: magic bytes beat the extension for images', () => {
  assert.equal(core.detectKind('photo.jpg', PNG), 'png');
  assert.equal(core.detectKind('x', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  assert.equal(core.detectKind('x', t8('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  assert.equal(core.detectKind('x', t8('GIF89a......')), 'gif');
  assert.equal(core.detectKind('x', new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16])), 'ico');
  assert.equal(core.detectKind('x', new Uint8Array([0, 0, 0, 0x1c, ...t8('ftypavif')])), 'avif');
});

test('detectKind: text kinds by extension, then by a look at the text', () => {
  assert.equal(core.detectKind('a.csv', t8('a,b\n1,2')), 'csv');
  assert.equal(core.detectKind('a.YML', t8('a: 1')), 'yaml');
  assert.equal(core.detectKind('notes.md', t8('# Hi')), 'md');
  assert.equal(core.detectKind('pasted', t8('  {"a": 1}')), 'json');
  assert.equal(core.detectKind('pasted', t8('<!DOCTYPE html><p>x')), 'html');
  assert.equal(core.detectKind('pasted', t8('<?xml version="1.0"?>\n<svg xmlns="x"></svg>')), 'svg');
  assert.equal(core.detectKind('pasted', t8('hello')), 'txt');
  // A binary file with a text extension isn't text.
  assert.equal(core.detectKind('a.csv', new Uint8Array([1, 0, 2, 0])), 'any');
  assert.equal(core.detectKind('blob.bin', new Uint8Array([1, 0, 2])), 'any');
});

test('detectKind: binary kinds go by extension (xlsx, War Thunder replays)', () => {
  assert.equal(core.detectKind('book.xlsx', t8('PK\u0003\u0004rest')), 'xlsx');
  assert.equal(core.detectKind('archive.zip', t8('PK\u0003\u0004rest')), 'zip', 'a zip that is not an Office file opens as an archive');
  assert.equal(core.detectKind('#2026.12.13 20.16.38.wrpl', new Uint8Array([0xe5, 0xac, 0, 0x10, 0, 0])), 'wrpl');
  assert.equal(core.detectKind('replays.wdb', new Uint8Array([1, 0, 0, 0])), 'wdb');
});

test('looksLikeText: UTF-8 without NULs, even when the 64 KB cut lands mid-character', () => {
  assert.ok(core.looksLikeText(t8('héllo wörld')));
  assert.ok(!core.looksLikeText(new Uint8Array([0x68, 0, 0x69])));
  assert.ok(!core.looksLikeText(new Uint8Array([0xff, 0xfe, 0x41])));
  const big = t8(`${'a'.repeat(65535)}é and more`); // é starts at byte 65535: the cut splits it
  assert.ok(core.looksLikeText(big));
});

test('names: no folders, no reserved characters, never empty, extension swapped', () => {
  assert.equal(core.safeName('../../etc/passwd'), 'passwd');
  assert.equal(core.safeName('C:\\Users\\x\\a<b>:c?.txt'), 'a_b__c_.txt');
  assert.equal(core.safeName('  ..  '), 'file');
  assert.equal(core.safeName('bad\u0000name\u0007.png'), 'bad_name_.png');
  const long = core.safeName(`${'x'.repeat(200)}.jpeg`);
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('.jpeg'));
  assert.equal(core.outputName('photo.final.PNG', 'jpeg'), 'photo.final.jpg');
  assert.equal(core.outputName('README', 'html'), 'README.html');
  // A leading dot is dropped, so a download never becomes a hidden file.
  assert.equal(core.outputName('.env', 'json'), 'env.json');
  assert.equal(core.extensionOf('a.tar.GZ'), 'gz');
  assert.equal(core.extensionOf('noext'), '');
});

test('makeInput: decodes text once, without a BOM', () => {
  const input = core.makeInput('a.txt', 'text/plain', new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]));
  assert.equal(input.text(), 'hi');
  assert.equal(input.size, 5);
  assert.throws(() => core.makeInput('a', '', 'not bytes'), TypeError);
});

test('readOptions: defaults for anything missing or wrong, numbers clamped', () => {
  const c = {
    options: [
      { id: 'mode', label: 'Mode', type: 'select', default: 'a', choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      { id: 'size', label: 'Size', type: 'number', default: 10, min: 1, max: 100 },
      { id: 'on', label: 'On', type: 'checkbox', default: true },
      { id: 'name', label: 'Name', type: 'text', default: 'x', maxLength: 5 },
      { id: 'bg', label: 'Background', type: 'color', default: '#ffffff' },
    ],
  };
  assert.deepEqual(core.readOptions(c, {}), { mode: 'a', size: 10, on: true, name: 'x', bg: '#ffffff' });
  assert.deepEqual(core.readOptions(c, { mode: 'b', size: '500', on: false, name: 'toolongname', bg: '#ABCDEF' }), { mode: 'b', size: 100, on: false, name: 'toolo', bg: '#abcdef' });
  assert.deepEqual(core.readOptions(c, { mode: 'z', size: 'abc', on: 'maybe', name: 7, bg: 'red' }), { mode: 'a', size: 10, on: true, name: 'x', bg: '#ffffff' });
  assert.equal(core.readOptions(c, { size: '' }).size, 10, 'an empty box means the default');
  assert.equal(core.readOptions(c, { size: -5 }).size, 1);
});

test('checkConverter / checkOption catch broken definitions', () => {
  const ok = { id: 'x-to-y', group: 'data', from: ['csv'], to: 'json', label: 'JSON', hint: 'Fine.', run() {} };
  assert.deepEqual(core.checkConverter(ok), []);
  assert.ok(core.checkConverter({ ...ok, id: 'Bad Id' }).length);
  assert.deepEqual(core.checkConverter({ ...ok, to: 'any' }), [], "'any' means run() decides the output");
  assert.ok(core.checkConverter({ ...ok, to: 'nope' }).length);
  assert.ok(core.checkConverter({ ...ok, from: ['nope'] }).length);
  assert.ok(core.checkConverter({ ...ok, hint: 'no full stop' }).length);
  assert.ok(core.checkConverter({ ...ok, options: [{ id: 'n', label: 'N', type: 'number', default: 9, min: 0, max: 5 }] }).length);
  assert.ok(core.checkConverter({ ...ok, options: [{ id: 'a', label: 'A', type: 'checkbox', default: true }, { id: 'a', label: 'A', type: 'checkbox', default: true }] }).length);
});

test('convert(): refuses the wrong kind with a plain message, honours "Read it as", fills in the output', async () => {
  const c = { id: 'test-upper', group: 'text', from: ['txt'], to: 'txt', label: 'Shout', hint: 'Upper case.', run: async (input) => ({ bytes: core.encodeText(input.text().toUpperCase()), notes: ['Loud.'] }) };
  const csv = core.makeInput('a.csv', 'text/csv', t8('a,b'));
  await assert.rejects(core.convert(c, csv), (err) => err instanceof core.ConvertError && /needs Plain text, and this is CSV/.test(err.message));
  const out = await core.convert(c, csv, {}, {}, 'txt');
  assert.equal(core.decodeText(out.bytes), 'A,B');
  assert.equal(out.name, 'a.txt');
  assert.equal(out.mime, 'text/plain');
  assert.deepEqual(out.notes, ['Loud.']);
  await assert.rejects(core.convert({ ...c, run: async () => ({}) }, csv, {}, {}, 'txt'), /returned no bytes/);
  // A converter that decides its own output must say what it made.
  await assert.rejects(core.convert({ ...c, to: 'any' }, csv, {}, {}, 'txt'), /returned no name and mime/);
  const decided = await core.convert({ ...c, to: 'any', run: async (input, o, env) => ({ bytes: input.bytes, name: 'x.csv', mime: 'text/csv', notes: [env.kind] }) }, csv, {}, {}, 'txt');
  assert.deepEqual([decided.name, decided.mime, decided.notes[0]], ['x.csv', 'text/csv', 'txt'], 'run() is told the kind it was read as');
});

test('formatBytes', () => {
  assert.equal(core.formatBytes(0), '0 B');
  assert.equal(core.formatBytes(1023), '1023 B');
  assert.equal(core.formatBytes(1536), '1.5 KB');
  assert.equal(core.formatBytes(50 * 1024 * 1024), '50 MB');
  assert.equal(core.formatBytes(-1), '?');
});

test('the registry: every converter checks out, ids are unique, and each group has some', () => {
  assert.ok(CONVERTERS.length > 0);
  assert.deepEqual(CONVERTERS.flatMap(core.checkConverter), []);
  assert.equal(new Set(CONVERTERS.map((c) => c.id)).size, CONVERTERS.length);
  assert.ok(Object.isFrozen(CONVERTERS));
  assert.equal(converterById(CONVERTERS[0].id), CONVERTERS[0]);
  assert.equal(converterById('nope'), null);
  assert.deepEqual(convertersFor('nope'), []);
  // Every kind something reads is offered under "Read it as".
  for (const k of new Set(CONVERTERS.flatMap((c) => c.from))) assert.ok(readableKinds().includes(k), k);
  // 'any' alone takes everything; 'any' beside named kinds only adds unrecognised files.
  assert.ok(core.takesKind({ from: ['any'] }, 'png'));
  assert.ok(!core.takesKind({ from: ['txt', 'any'] }, 'png'));
  assert.ok(core.takesKind({ from: ['txt', 'any'] }, 'any'));
});
