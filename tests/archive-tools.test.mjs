import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveRows, pickAll } from '../public/archive-view.js';
import { archiveView, viewSummary } from '../public/archive-tools.js';

const rows = archiveRows([
  { name: 'readme.txt' },
  { name: 'photos/IMG_01.jpg' },
  { name: 'photos/Trip 2/lake.jpg' },
  { name: 'photos/Trip 2/hotel[1].PNG' },
  { name: 'photos-old/lake.jpg' },
  { name: 'photos/hidden.bin', encrypted: true },
  { name: 'photos/link', link: true },
]);
const picked = pickAll(rows);

test('the root shows all rows in archive order and only immediate folder buttons', () => {
  const root = archiveView(rows, '', '  ');
  assert.deepEqual([...root.visible], rows);
  assert.deepEqual(root.children, ['photos', 'photos-old']);
  assert.equal(root.filtered, false);
});

test('a folder includes its descendants, keeping similarly named siblings separate', () => {
  const photos = archiveView(rows, 'photos/', '');
  assert.deepEqual(photos.children, ['Trip 2']);
  assert.equal(photos.visible.size, 5);
  assert.ok(!photos.visible.has(rows[4]));
  assert.equal(viewSummary(rows, picked, photos), 'Showing 5 of 7 files · 2 selected outside this view');
  assert.deepEqual(pickAll([...photos.visible]), new Set(['photos/IMG_01.jpg', 'photos/Trip 2/lake.jpg', 'photos/Trip 2/hotel[1].PNG']));
  assert.equal(picked.size, 5, 'browsing leaves picks intact');
});

test('search filters paths and filenames as case-insensitive text within the selected folder', () => {
  const folder = archiveView(rows, 'photos/', '  LAKE  ');
  assert.deepEqual([...folder.visible], [rows[2]]);
  assert.deepEqual(folder.children, ['Trip 2']);
  const path = archiveView(rows, '', 'TRIP 2/');
  assert.deepEqual([...path.visible], [rows[2], rows[3]]);
  assert.deepEqual([...archiveView(rows, '', '[1].png').visible], [rows[3]]);
  assert.equal(viewSummary(rows, new Set(), folder), 'Showing 1 of 7 files');
});

test('empty results still report selected files that would be extracted', () => {
  const missing = archiveView(rows, 'photos/', '.*');
  assert.equal(missing.visible.size, 0);
  assert.deepEqual(missing.children, []);
  assert.equal(viewSummary(rows, picked, missing), 'No matching files · 5 selected outside this view');
  assert.equal(viewSummary(rows, new Set(), missing), 'No matching files');
});
