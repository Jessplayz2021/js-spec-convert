import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveJob } from '../public/archive-view.js';
import { extractArchive } from '../public/convert/archive.js';
import { MAX_FILE_BYTES } from '../public/convert/core.js';

test('ZIP a folder keeps nested paths, duplicate basenames, Unicode and empty files', async () => {
  const names = ['Photos/été/a.txt', 'Photos/a.txt', 'Photos/notes/empty.txt'];
  const files = names.map((name, i) => ({ name, source: new Blob([i === 2 ? '' : String(i)]) }));
  const result = await archiveJob({ op: 'pack', folder: true, files });
  assert.equal(result.name, 'Photos.zip');
  const extracted = await extractArchive(result.bytes);
  assert.deepEqual(extracted.files.map((file) => file.name), names);
  assert.deepEqual(extracted.files.map((file) => new TextDecoder().decode(file.bytes)), ['0', '1', '']);
});

test('refuse unsafe, mixed or oversized folder picks before reading any bytes', async () => {
  const first = { name: 'folder/first.txt', source: { size: 1, arrayBuffer: () => assert.fail('read too early') } };
  const pack = (name, size = 1) => archiveJob({ op: 'pack', folder: true, files: [first, { name, source: { size } }] });
  for (const name of ['folder/../other', '/folder/x', 'folder/CON', 'folder/', 'elsewhere/other', 'loose.txt']) {
    await assert.rejects(pack(name), /path/);
  }
  await assert.rejects(pack('folder/large', MAX_FILE_BYTES + 1), /limit/);
  await assert.rejects(archiveJob({ op: 'pack', files: Array(10001).fill(first) }), /10,000/);
  await assert.rejects(archiveJob({ op: 'pack', files: Array(11).fill({ name: 'a', source: { size: MAX_FILE_BYTES } }) }), /1 GB/);
});
