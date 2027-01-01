// The page's pure helpers (public/app.js), the offline copy (public/sw.js) and the icons.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';
import { commonConverters, groupConverters, uniqueNames, sizeChange, pastedName, savedOptions, FAMILIES, familyOf, shortName, becomes, formatMap, machineSteps, boardRow, sizeLine } from '../public/app.js';
import { fitName } from '../public/belt.js';
import { CONVERTERS, convertersFor } from '../public/convert/index.js';
import { GROUPS, KINDS } from '../public/convert/core.js';
import { STATIC } from '../server.mjs';
import { SIZES, draw } from '../tools/make-icons.mjs';

test('commonConverters: what every file in the batch can become', () => {
  assert.deepEqual(commonConverters([]), []);
  assert.deepEqual(commonConverters(['png']).map((c) => c.id), convertersFor('png').map((c) => c.id));
  const both = commonConverters(['png', 'jpeg']).map((c) => c.id);
  assert.ok(both.length > 0, 'PNG and JPEG share image targets');
  for (const id of both) assert.ok(convertersFor('png').some((c) => c.id === id) && convertersFor('jpeg').some((c) => c.id === id));
  // An image and a spreadsheet share only the "any file" ones (Base64, hex), if any.
  for (const c of commonConverters(['png', 'csv'])) assert.deepEqual(c.from, ['any'], c.id);
});

test('groupConverters: in group order, empty groups left out', () => {
  const groups = groupConverters(CONVERTERS);
  assert.deepEqual(groups.map((g) => g.group), GROUPS.filter((g) => CONVERTERS.some((c) => c.group === g)));
  assert.equal(groups.reduce((n, g) => n + g.items.length, 0), CONVERTERS.length);
  assert.deepEqual(groupConverters(CONVERTERS.filter((c) => c.group === 'image')).map((g) => g.group), ['image']);
});

test('uniqueNames: duplicates get (2), (3), whatever the case', () => {
  assert.deepEqual(uniqueNames(['a.png', 'b.png', 'A.png', 'a.png', 'README', 'README']), ['a.png', 'b.png', 'A (2).png', 'a (3).png', 'README', 'README (2)']);
  assert.deepEqual(uniqueNames(['../x.txt']), ['x.txt']);
});

test('sizeChange', () => {
  assert.equal(sizeChange(2048, 1024), '2 KB → 1 KB (50% smaller)');
  assert.equal(sizeChange(1024, 2048), '1 KB → 2 KB (100% bigger)');
  assert.equal(sizeChange(1000, 1000), '1000 B → 1000 B (same size)');
  assert.equal(sizeChange(0, 10), '10 B');
});

test('pastedName: from what the text looks like', () => {
  assert.equal(pastedName('{"a":1}'), 'pasted.json');
  assert.equal(pastedName('<!doctype html><p>hi'), 'pasted.html');
  assert.equal(pastedName('just words'), 'pasted.txt');
});

test('savedOptions: old or broken saved values fall back to the defaults', () => {
  const c = CONVERTERS.find((x) => x.options?.length);
  assert.ok(c, 'some converter has options');
  const defaults = savedOptions({}, c);
  for (const o of c.options) assert.deepEqual(defaults[o.id], o.default, o.id);
  const junk = Object.fromEntries(c.options.map((o) => [o.id, { evil: true }]));
  assert.deepEqual(savedOptions({ [c.id]: junk }, c), defaults);
  assert.deepEqual(savedOptions(null, c), defaults);
});

test('formatMap: every format a converter reads or writes, once, in its family', () => {
  const map = formatMap();
  assert.deepEqual(map.map((f) => f.family), FAMILIES);
  const ids = map.flatMap((f) => f.kinds.map((k) => k.id));
  assert.equal(new Set(ids).size, ids.length, 'no format twice');
  const used = new Set(CONVERTERS.flatMap((c) => [...c.from, c.to]));
  assert.deepEqual([...ids].sort(), [...used].sort());
  for (const f of map) for (const k of f.kinds) assert.equal(familyOf(k.id), f.family, k.id);
  // War Thunder's replays get their own family; the rest follow their converter group.
  assert.equal(familyOf('wrpl'), 'replay');
  assert.equal(familyOf('wdb'), 'replay');
  assert.equal(familyOf('csv'), 'data');
  assert.equal(familyOf('png'), 'image');
  assert.equal(familyOf('any'), 'text');
  assert.equal(shortName('xlsx'), 'XLSX');
  assert.equal(shortName('jpeg'), 'JPG');
  assert.equal(shortName('any'), 'ANY');
});

test('becomes: what a format lights up, straight from the registry', () => {
  for (const kind of Object.keys(KINDS)) {
    const b = becomes(kind);
    const takes = convertersFor(kind);
    assert.equal(b.count, takes.length, kind);
    assert.deepEqual(new Set(b.formats), new Set(takes.filter((c) => c.to !== 'any').map((c) => c.to)), kind);
    assert.equal(b.formats.length, new Set(b.formats).size, `${kind}: no repeats`);
    assert.deepEqual(b.tools, takes.filter((c) => c.to === 'any').map((c) => c.label), kind);
  }
  assert.ok(becomes('csv').formats.includes('json'));
  assert.ok(becomes('csv').formats.includes('xlsx'));
  assert.ok(!becomes('png').formats.includes('csv'));
});

test('machineSteps: the rail lights up one step at a time', () => {
  const states = (o) => machineSteps(o).map((s) => s.state);
  assert.deepEqual(states({}), ['active', 'locked', 'locked']);
  assert.equal(machineSteps({}).at(0).note, 'Waiting for files');
  assert.deepEqual(states({ files: 1, usable: 0 }), ['active', 'locked', 'locked']);
  assert.deepEqual(states({ files: 2, usable: 2, bytes: 2048 }), ['done', 'active', 'locked']);
  assert.equal(machineSteps({ files: 2, usable: 2, bytes: 2048 })[0].note, '2 files · 2 KB');
  assert.deepEqual(states({ files: 1, usable: 1, target: 'JSON' }), ['done', 'done', 'active']);
  assert.equal(machineSteps({ files: 1, usable: 1, target: 'JSON' })[1].note, '→ JSON');
  assert.deepEqual(states({ files: 1, usable: 1, target: 'JSON', busy: true }), ['done', 'done', 'active']);
  assert.deepEqual(states({ files: 1, usable: 1, target: 'JSON', ready: 1 }), ['done', 'done', 'done']);
  assert.equal(machineSteps({ ready: 1 })[2].note, '1 file ready');
});

test('boardRow: what the departure board says about a file, from dropped to done', () => {
  const jpeg = CONVERTERS.find((c) => c.to === 'jpeg');
  const file = { id: 1, kind: 'png', size: 2048, error: null };
  assert.deepEqual(boardRow(file), { to: '', size: '2 KB', status: 'Waiting', tone: '' });
  assert.deepEqual(boardRow(file, jpeg), { to: 'JPG', size: '2 KB', status: 'Ready', tone: 'good' });
  assert.equal(boardRow(file, jpeg, 1).status, 'Scanning');
  assert.equal(boardRow(file, jpeg, 2).status, 'Waiting', 'another file is going through');
  assert.deepEqual(boardRow({ ...file, done: { id: jpeg.id, size: 1024 } }, jpeg), { to: 'JPG', size: '1 KB', status: 'Done', tone: 'good' });
  assert.equal(boardRow({ ...file, done: { id: jpeg.id, size: null } }, jpeg).status, 'Failed');
  assert.equal(boardRow({ ...file, done: { id: 'something-else', size: 1024 } }, jpeg).status, 'Ready', 'done as another format');
  assert.equal(boardRow({ ...file, error: 'Too big' }, jpeg).status, 'Refused');
  assert.equal(boardRow({ ...file, kind: 'zip' }).to, 'Open');
  // Everything it can say fits its flaps (6 for the format, 8 for the status).
  for (const c of CONVERTERS) assert.ok((c.to === 'any' ? 'Text' : shortName(c.to)).length <= 6, c.id);
});

test('fitName: long names keep their ending', () => {
  assert.equal(fitName('runs.csv', 17), 'runs.csv');
  assert.equal(fitName('a-really-long-holiday-photo.jpeg', 17), 'a-really-lo….jpeg');
  assert.equal([...fitName('no-ending-but-a-very-long-name', 17)].length, 17);
});

test('the page has nothing the CSP would block: no inline scripts, styles or handlers', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\sstyle=|<style|\son[a-z]+=/i);
  for (const tag of html.match(/<script\b[^>]*>/g) ?? []) assert.match(tag, /\ssrc="\/[^"]+"/, tag);
  assert.doesNotMatch(html, /(src|href)="(https?:)?\/\/(?!github\.com\/Jessplayz2021\/)/, 'nothing external but the source link');
});

test('the page never builds markup from strings', () => {
  // Comments may name what's never used; the code may not.
  for (const file of ['app.js', 'belt.js', 'archive-view.js', 'archive-worker.js', 'pwa.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'public', file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, file);
    assert.doesNotMatch(src, /\bfetch\([^)]*(POST|method)/, `${file}: nothing is ever sent`);
    assert.doesNotMatch(src, /\.style\b|setAttribute\(\s*'style'/, `${file}: no inline styles (the CSP allows none)`);
  }
});

test('no converter or page script talks to the network', () => {
  const dir = path.join(ROOT, 'public');
  const files = Object.values(STATIC).map(([f]) => f).filter((f) => f.endsWith('.js') && f !== 'public/sw.js');
  for (const f of new Set(files)) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /XMLHttpRequest|WebSocket|sendBeacon|EventSource/, f);
    const fetches = src.match(/\bfetch\(/g) ?? [];
    if (f === 'public/app.js') assert.equal(fetches.length, 1, 'only /health, for the version number');
    else assert.equal(fetches.length, 0, f);
  }
  assert.ok(fs.existsSync(dir));
});

test('the service worker caches exactly what the server serves', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
  const shell = JSON.parse(src.match(/const SHELL = (\[[\s\S]*?\]);/)[1].replace(/'/g, '"').replace(/,\s*\]/, ']'));
  const served = Object.keys(STATIC).filter((p) => p !== '/index.html' && p !== '/sw.js');
  assert.deepEqual([...shell].sort(), served.sort());
});

test('the manifest and icons: installable, and the PNGs match tools/make-icons.mjs', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.name, 'JS SPEC // CONVERT');
  assert.equal(manifest.display, 'standalone');
  for (const size of SIZES) {
    const onDisk = fs.readFileSync(path.join(ROOT, 'public', 'icons', `icon-${size}.png`));
    assert.ok(onDisk.equals(draw(size)), `icon-${size}.png is out of date: run npm run icons`);
    assert.ok(manifest.icons.some((i) => i.sizes === `${size}x${size}`));
  }
});

test('sizeLine: the resolution in and out, only where a format has sizes', () => {
  const jpeg = CONVERTERS.find((c) => c.to === 'jpeg');
  const ico = CONVERTERS.find((c) => c.to === 'ico');
  const pixels = { width: 4032, height: 3024 };
  assert.equal(sizeLine(pixels, jpeg, { longSide: 1920 }), '4032 × 3024 now, 1920 × 1440 after.');
  assert.equal(sizeLine(pixels, jpeg, { longSide: 1920, maxBytes: 500000 }), '4032 × 3024 now, up to 1920 × 1440 after.');
  assert.equal(sizeLine(pixels, jpeg, {}), '4032 × 3024, and it stays that size.');
  assert.equal(sizeLine(pixels, ico, {}), '');
  assert.equal(sizeLine(null, jpeg, {}), '');
});
