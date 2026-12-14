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
