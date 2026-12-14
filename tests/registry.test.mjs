// Which families the registry (public/convert/index.js) holds, and what each kind of file is offered.
// Each family's pull request adds its own lines here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONVERTERS, convertersFor } from '../public/convert/index.js';

const ids = (kind) => convertersFor(kind).map((c) => c.id);

test('images: every picture kind can become PNG, JPEG, WebP, BMP and ICO', () => {
  for (const kind of ['png', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'svg', 'avif']) {
    for (const id of ['img-to-png', 'img-to-jpeg', 'img-to-webp', 'img-to-bmp', 'img-to-ico']) assert.ok(ids(kind).includes(id), `${kind} -> ${id}`);
  }
});

test('data: tables and structured data', () => {
  assert.ok(ids('csv').includes('data-csv-to-json'));
  assert.ok(ids('csv').includes('data-csv-to-xlsx'));
  assert.ok(ids('xlsx').includes('data-xlsx-to-csv'));
  assert.ok(ids('json').includes('data-json-tidy'));
  assert.ok(ids('xml').includes('data-xml-to-json'));
  assert.ok(ids('yaml').includes('data-json-to-json'));
});

test('text: documents, Base64, hex and encodings', () => {
  assert.ok(ids('md').includes('text-md-to-html'));
  assert.ok(ids('html').includes('text-html-to-md'));
  // "any" alone takes every kind; Fix encoding takes text kinds and unrecognised files, never pictures.
  assert.ok(ids('png').includes('text-base64-encode'));
  assert.ok(ids('png').includes('text-hex-dump'));
  assert.ok(!ids('png').includes('text-fix-encoding'), 'no Fix encoding for pictures');
  assert.ok(ids('any').includes('text-fix-encoding'), 'but yes for an unrecognised file');
  assert.ok(ids('csv').includes('text-fix-encoding'), 'and for a CSV Excel saved in Windows-1252');
});

test('games: War Thunder replays and their index', () => {
  assert.ok(ids('wrpl').includes('game-wrpl-to-json'));
  assert.ok(ids('wrpl').includes('game-wrpl-to-csv'));
  assert.ok(ids('wdb').includes('game-wdb-to-csv'));
});

test('all four families, 58 conversions', () => {
  assert.equal(CONVERTERS.length, 58);
});
