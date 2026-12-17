// The picked folder is a stand-in for a FileSystemDirectoryHandle. All writes stay in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveJob } from '../public/archive-view.js';
import { saveToFolder } from '../public/extract-folder.js';
import { MANIFEST, fixture, rar5ClaimSize, rar5Rename, sha256 } from './archive-helpers.mjs';

const file = (name) => ({ name, bytes: new TextEncoder().encode(name) });
const refuses = (operation, message) => assert.rejects(operation, { name: 'ConvertError', message });

function directory() {
  const children = new Map();
  return {
    children,
    async getDirectoryHandle(name, { create } = {}) {
      if (!children.has(name)) {
        if (!create) throw new DOMException('Missing', 'NotFoundError');
        children.set(name, directory());
      }
      const child = children.get(name);
      if (!child.children) throw new DOMException('A file', 'TypeMismatchError');
      return child;
    },
    async getFileHandle(name, { create } = {}) {
      assert.equal(create, true);
      assert.equal(children.has(name), false);
      children.set(name, new Uint8Array());
      return {
        name,
        getFile: async () => ({ size: children.get(name).length }),
        async createWritable({ mode }) {
          assert.equal(mode, 'exclusive');
          let pending;
          return {
            write: async (bytes) => { pending = bytes.slice(); },
            close: async () => { children.set(name, pending); },
            abort: async () => { pending = null; },
          };
        },
      };
    },
  };
}

function hashes(folder, prefix = '') {
  const result = {};
  for (const [name, child] of folder.children) {
    if (child.children) Object.assign(result, hashes(child, prefix + name + '/'));
    else result[prefix + name] = sha256(child);
  }
  return result;
}

test('ZIP and RAR extracts have the expected paths and bytes, without links or unselected files', async () => {
  const destination = directory();
  for (const name of ['zip-winrar.zip', 'rar4-unicode.rar', 'rar4-stored-links.rar', 'rar5-solid.rar']) {
    const source = new Blob([fixture(name)]);
    const expected = MANIFEST[name].files;
    const only = name === 'rar5-solid.rar' ? ['c/c.txt'] : undefined;
    const paths = only ?? Object.keys(expected);
    const events = [];
    const result = await archiveJob({ op: 'folder', source, name: '../../Pictures.zip', only, destination }, (p) => events.push(p));
    assert.match(result.name, /^Pictures-[0-9a-f]{8}$/);
    assert.equal(result.count, paths.length);
    assert.equal(result.bytes, undefined, 'the worker need not post the extracted bytes to the page');
    assert.deepEqual(hashes(destination.children.get(result.name)), Object.fromEntries(paths.map((path) => [path, expected[path]])));
    if (name === 'rar4-stored-links.rar') assert.match(result.notes.join(' '), /link .*left out/);
    const saving = events.filter((p) => p.saving);
    assert.equal(saving.length, paths.length + 1);
    assert.ok(saving.every((p, i) => p.done === i && p.total === paths.length && p.folder === result.name && paths.includes(p.name)));
  }
  assert.equal(destination.children.size, 4, 'each extraction has a new folder');
});

test('folder jobs use the reader’s safe names and validate all data before creating anything', async () => {
  const destination = directory();
  const run = (source, only) => archiveJob({ op: 'folder', source, name: 'CON.rar', only, destination });
  const rar = fixture('rar5-stored.rar');
  await refuses(run(rar, []), /Nothing picked/);
  await refuses(run(fixture('rar5-password.rar')), /locked with a password/);
  await refuses(run(rar5ClaimSize(rar, 'hello.txt', 10)), /damaged/);
  assert.equal(destination.children.size, 0);
  const result = await run(rar5Rename(rar, 'hello.txt', '../../test/CON.txt'), ['test/_CON.txt']);
  assert.match(result.name, /^_CON-/);
  assert.deepEqual(hashes(destination.children.get(result.name)), { 'test/_CON.txt': MANIFEST['rar5-stored.rar'].files['hello.txt'] });
});

test('path, case, Unicode and file/folder conflicts are rejected together before any disk changes', async () => {
  const destination = directory();
  const run = (...names) => saveToFolder(destination, 'x.zip', names.map(file));
  for (const name of ['../a', 'a/../b', '/x', 'C:/x', 'a\\b', 'x:y', 'NUL.txt', 'a/CON .txt', 'a./b']) {
    await refuses(run('valid.txt', name), /unsafe file name/);
  }
  for (const pair of [['Photos', 'photos/a'], ['docs/readme', 'docs'], ['A.txt', 'a.txt'], ['café', 'cafe\u0301']]) {
    await refuses(run(...pair), /conflicts with another name/);
  }
  // Six short entries can still ask for more than ten thousand implicit directories.
  await refuses(run(...Array.from({ length: 6 }, (_, i) => i + '/' + 'd/'.repeat(1800) + 'a')), /too many folders/);
  assert.equal(destination.children.size, 0);
});

test('an existing directory or file is never reused, and denied access offers Download', async () => {
  const run = (getDirectoryHandle) => saveToFolder({ getDirectoryHandle }, 'x.zip', [file('a.txt')]);
  const existing = directory();
  await refuses(run(async () => existing), /already exists/);
  assert.equal(existing.children.size, 0);
  await refuses(run(async () => { throw new DOMException('File', 'TypeMismatchError'); }), /already exists/);
  await refuses(run(async () => { throw new DOMException('Denied', 'NotAllowedError'); }), /blocked.*Download/);
});

function withSubfolder(root) {
  const destination = directory();
  destination.getDirectoryHandle = async (name, { create } = {}) => {
    if (!create) throw new DOMException('Missing', 'NotFoundError');
    return root;
  };
  return destination;
}

test('data that appeared between checking a path and opening its writer is left intact', async () => {
  const root = directory();
  const original = root.getFileHandle;
  const other = file('created by another process');
  root.getFileHandle = async (name, options) => {
    const handle = await original(name, options);
    root.children.set(name, other.bytes);
    return handle;
  };
  await refuses(saveToFolder(withSubfolder(root), 'photos.zip', [file('a')]), /already has data/);
  assert.deepEqual(root.children.get('a'), other.bytes);
});

test('a write failure aborts the stream and reports the partial folder without removing completed files', async () => {
  const root = directory();
  const original = root.getFileHandle;
  let aborted = false;
  root.getFileHandle = async (name, options) => {
    const handle = await original(name, options);
    if (name === 'b') handle.createWritable = async () => ({
      write: async () => { throw new DOMException('Disk full', 'QuotaExceededError'); },
      abort: async () => { aborted = true; },
    });
    return handle;
  };
  await refuses(saveToFolder(withSubfolder(root), 'photos.zip', [file('a'), file('b'), file('c')]), /photos-.*incomplete.*1 of 3/);
  assert.equal(aborted, true);
  assert.deepEqual(root.children.get('a'), file('a').bytes);
  assert.equal(root.children.has('c'), false);
});
