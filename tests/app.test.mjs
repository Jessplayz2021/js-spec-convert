// The page's pure helpers (public/app.js), the offline copy (public/sw.js) and the icons.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';
import { commonConverters, groupConverters, uniqueNames, sizeChange, pastedName, savedOptions, catalogue } from '../public/app.js';
import { CONVERTERS, convertersFor } from '../public/convert/index.js';
import { GROUPS } from '../public/convert/core.js';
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

test('catalogue: one card per group, and every converter is counted', () => {
  const cards = catalogue();
  assert.deepEqual(cards.map((c) => c.group), ['image', 'data', 'text']);
  assert.equal(cards.reduce((n, c) => n + c.count, 0), CONVERTERS.length);
  for (const c of cards) for (const line of c.lines) assert.match(line, / → /);
});

test('the page never builds markup from strings', () => {
  // Comments may name what's never used; the code may not.
  const src = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(src, /\bfetch\([^)]*(POST|method)/, 'nothing is ever sent');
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
