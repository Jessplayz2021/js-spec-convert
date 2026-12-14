// The page's archive side: telling zips, RARs and Office files apart (core.js), the archive view's
// logic (public/archive-view.js: rows, picking, notes, names, refusals), its jobs (open, unpack,
// make a zip) and the worker that runs them (public/archive-worker.js). Synthetic files only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConvertError, KINDS, archiveKind, convert, decodeText, detectKind, encodeText, makeInput } from '../public/convert/core.js';
import { converterById, convertersFor } from '../public/convert/index.js';
import { archiveFormat, extractArchive, listArchive, makeArchive } from '../public/convert/archive.js';
import { ROW_STATE, archiveJob, archiveRows, archiveSummary, downloadLabel, isArchiveKind, listingNotes, mergeNotes, pickAll, plainMessage, selectionInfo, unpackedZipName, zipNameFor } from '../public/archive-view.js';
import { MANIFEST, fixture, sha256 } from './archive-helpers.mjs';
import { ROOT } from './helpers.mjs';
import { SECURITY_HEADERS, STATIC } from '../server.mjs';

const t8 = (s) => new TextEncoder().encode(s);
const FILES = MANIFEST['zip-winrar.zip'].files;
const rejectsPlainly = (promise, re) => assert.rejects(promise, (err) => err instanceof ConvertError && re.test(err.message));

test('detection: zips and RARs by their first bytes, Office files as before', async () => {
  for (const name of Object.keys(MANIFEST)) {
    const bytes = fixture(name);
    const want = name.endsWith('.zip') ? 'zip' : 'rar';
    assert.equal(detectKind(name, bytes.subarray(0, 65536)), want, name);
    // The same signatures as the engine's own sniffing, whatever the file is called.
    assert.equal(archiveKind(bytes), archiveFormat(bytes) === 'zip' ? 'zip' : 'rar', name);
    assert.equal(detectKind('renamed.bin', bytes), want, `${name}, renamed`);
  }
  const zip = await makeArchive([{ name: 'a.txt', bytes: t8('hi') }]);
  assert.equal(detectKind('pack.zip', zip), 'zip');
  assert.equal(detectKind('pack.jar', zip), 'zip', 'other zip-based files open as archives');
  assert.equal(detectKind('report.docx', zip), 'any', 'a Word file stays a plain file, as before');
  assert.equal(detectKind('slides.pptx', zip), 'any');
  assert.equal(detectKind('empty.zip', await makeArchive([])), 'zip', 'an empty zip starts with its end record');
  // RAR 1.4 and older are still RARs, so the page can say they aren't supported.
  assert.equal(detectKind('old.rar', new Uint8Array([0x52, 0x45, 0x7e, 0x5e, 7, 0, 0, 0])), 'rar');
  // The name alone never makes an archive: a text file called .zip is text.
  assert.equal(detectKind('notes.zip', t8('just some words')), 'txt');
  assert.equal(detectKind('nope.rar', new Uint8Array([1, 0, 2])), 'any');
  assert.equal(archiveKind(t8('Rar!\x1a\x07\x02')), null, 'an unknown RAR version byte');
  assert.ok(isArchiveKind('zip') && isArchiveKind('rar') && !isArchiveKind('xlsx') && !isArchiveKind('any'));
});

test('detection: an Excel workbook (a zip inside) still converts as data, exactly as before', async () => {
  const book = await convert(converterById('data-csv-to-xlsx'), makeInput('t.csv', 'text/csv', t8('name,score\nAda,3\n')));
  assert.equal(detectKind('t.xlsx', book.bytes), 'xlsx');
  assert.ok(convertersFor('xlsx').some((c) => c.id === 'data-xlsx-to-csv'));
  const back = await convert(converterById('data-xlsx-to-csv'), makeInput('t.xlsx', '', book.bytes));
  assert.match(decodeText(back.bytes), /^name,score\r?\nAda,3/);
  // The same bytes called .zip open as an archive (its sheets are files inside).
  assert.equal(detectKind('t.zip', book.bytes), 'zip');
  const { entries } = await listArchive(book.bytes);
  assert.ok(entries.some((e) => e.name === 'xl/workbook.xml'));
});

test('archive kinds: offered Base64 and hex, never "Fix encoding", and not on the format map', () => {
  for (const kind of ['zip', 'rar']) {
    assert.equal(KINDS[kind].group, 'archive');
    const ids = convertersFor(kind).map((c) => c.id);
    assert.ok(ids.includes('text-base64-encode') && ids.includes('text-hex-dump'), kind);
    assert.ok(!ids.includes('text-fix-encoding'), kind);
  }
});

test('the archive view lists files with their folders, and picks everything that can be unpacked', async () => {
  const { format, entries } = await listArchive(fixture('zip-winrar.zip'));
  const rows = archiveRows(entries);
  assert.deepEqual(rows.map((r) => r.name).sort(), Object.keys(FILES).sort(), 'files only: folders show in the paths');
  const deep = rows.find((r) => r.name === 'notes/deeper/random.bin');
  assert.equal(deep.folder, 'notes/deeper/');
  assert.equal(deep.base, 'random.bin');
  assert.equal(rows.find((r) => r.name === 'hello.txt').folder, '');
  assert.ok(rows.every((r) => r.state === 'ok'));
  assert.match(archiveSummary(format, rows), /^ZIP · 7 files · [\d.]+ [KMG]?B unpacked$/);
  assert.match(archiveSummary('rar5', rows), /^RAR 5 · /);

  const picked = pickAll(rows);
  let info = selectionInfo(rows, picked);
  assert.deepEqual([info.count, info.of, info.all, info.none], [7, 7, true, false]);
  assert.equal(info.bytes, rows.reduce((n, r) => n + r.size, 0));
  assert.match(info.text, /^7 of 7 files picked · /);
  picked.delete('hello.txt');
  info = selectionInfo(rows, picked);
  assert.deepEqual([info.count, info.all, info.none], [6, false, false], 'some picked: the select-all box is half-ticked');
  picked.clear();
  picked.add('hello.txt');
  info = selectionInfo(rows, picked);
  assert.equal(info.count, 1);
  assert.equal(info.bytes, 63);
  info = selectionInfo(rows, new Set(['not/in/the/archive.txt']));
  assert.equal(info.count, 0, 'names that aren\'t rows never count');
  assert.equal(downloadLabel(0), 'Download selected');
  assert.equal(downloadLabel(1), 'Download 1 file');
  assert.equal(downloadLabel(7), 'Download 7 files (.zip)');
  assert.equal(downloadLabel(1200), 'Download 1,200 files (.zip)');
});

test('the archive view: locked files and links show but can\'t be picked, and the notes say why', async () => {
  const locked = await listArchive(fixture('rar5-password.rar'));
  const rows = archiveRows(locked.entries);
  assert.ok(rows.length > 0 && rows.every((r) => r.state === 'locked'));
  assert.equal(pickAll(rows).size, 0);
  const info = selectionInfo(rows, pickAll(rows));
  assert.equal(info.text, 'Nothing in here can be unpacked');
  assert.ok(info.none && !info.all);
  assert.equal(ROW_STATE.locked, 'Locked with a password');
  assert.ok(listingNotes(locked.entries).some((n) => /locked with a password.*aren't supported yet/.test(n)));

  const links = await listArchive(fixture('rar4-stored-links.rar'));
  const linkRows = archiveRows(links.entries);
  assert.ok(linkRows.some((r) => r.state === 'link'));
  assert.ok(!pickAll(linkRows).has(linkRows.find((r) => r.state === 'link').name));
  const notes = listingNotes(links.entries);
  assert.ok(notes.some((n) => /^1 link .* is left out\.$/.test(n)), notes.join(' | '));
  assert.ok(notes.some((n) => /^1 empty folder isn't included\.$/.test(n)), notes.join(' | '));

  const normal = await listArchive(fixture('rar5-normal.rar'));
  assert.deepEqual(listingNotes(normal.entries), ["1 empty folder isn't included."]);
  // Unpacking adds its own notes; each one shows once.
  assert.deepEqual(mergeNotes(['a', 'b'], ['b', '1 file had no checksum to check against.']), ['a', 'b', '1 file had no checksum to check against.']);
});

test('unpacking: one picked file comes as it is, several (or all) as a zip with their folders', async () => {
  const source = new Blob([fixture('rar5-normal.rar')]);
  const progress = [];
  const one = await archiveJob({ op: 'extract', source, name: 'stuff.rar', only: ['notes/frost.txt'] }, (p) => progress.push(p));
  assert.equal(one.name, 'frost.txt', 'saved under its own name, without the folder');
  assert.equal(one.count, 1);
  assert.equal(sha256(one.bytes), FILES['notes/frost.txt']);
  assert.ok(progress.some((p) => p.done === 1 && p.total === 1 && p.name === 'notes/frost.txt'));

  const names = Object.keys(FILES);
  const seen = [];
  const all = await archiveJob({ op: 'extract', source, name: 'stuff.rar', only: names }, (p) => seen.push(p));
  assert.equal(all.name, 'stuff (7 files).zip');
  assert.equal(all.count, 7);
  assert.equal(archiveFormat(all.bytes), 'zip');
  assert.ok(seen.some((p) => p.done === 7) && seen.at(-1).zipping, 'progress for each file, then the zipping');
  const back = await extractArchive(all.bytes);
  assert.deepEqual(back.files.map((f) => f.name).sort(), names.sort());
  for (const f of back.files) assert.equal(sha256(f.bytes), FILES[f.name], f.name);

  const two = await archiveJob({ op: 'extract', source: fixture('zip-powershell.zip'), name: 'p.zip', only: ['hello.txt', 'unicode/Ελληνικά.txt'] });
  assert.equal(two.name, 'p (2 files).zip');
  assert.deepEqual((await extractArchive(two.bytes)).files.map((f) => f.name).sort(), ['hello.txt', 'unicode/Ελληνικά.txt']);
  assert.equal(unpackedZipName('../../evil.rar', 3), 'evil (3 files).zip');
});

test('refusals come back as the engine\'s plain message (passwords, parts, not an archive)', async () => {
  await rejectsPlainly(archiveJob({ op: 'list', source: fixture('rar5-header-password.rar') }), /password/);
  await rejectsPlainly(archiveJob({ op: 'list', source: fixture('rar5-multivolume.part1.rar') }), /several parts/);
  const locked = await listArchive(fixture('rar5-password.rar'));
  await rejectsPlainly(archiveJob({ op: 'extract', source: fixture('rar5-password.rar'), name: 'x.rar', only: [locked.entries.find((e) => !e.dir).name] }), /locked with a password/);
  await rejectsPlainly(archiveJob({ op: 'list', source: new Blob([t8('not an archive')]) }), /isn't a zip or RAR archive/);
  await rejectsPlainly(archiveJob({ op: 'list', source: new Uint8Array([0x52, 0x45, 0x7e, 0x5e, 7, 0, 0, 0, 0, 0]) }), /RAR 1\.4 or older/);
  await rejectsPlainly(archiveJob({ op: 'extract', source: fixture('zip-winrar.zip'), name: 'x.zip', only: ['nothing-by-this-name'] }), /Nothing picked could be unpacked/);
  await rejectsPlainly(archiveJob({ op: 'list', source: null }), /no file to read/);
  // What the page shows: a refusal as it is, anything else kept short.
  assert.equal(plainMessage(new ConvertError('This RAR archive is damaged.')), 'This RAR archive is damaged.');
  assert.equal(plainMessage(new TypeError('x is undefined')), 'Something went wrong opening this archive (x is undefined).');
  assert.equal(plainMessage(null, 'making the zip'), 'Something went wrong making the zip.');
});

test('making a zip: several files (same names too) or just one, named sensibly, read back exactly', async () => {
  const when = new Date(2026, 11, 14, 9, 30, 0);
  const files = [
    { name: 'photo.png', source: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])]), mtime: when },
    { name: 'notes.txt', source: new Blob([t8('hello '.repeat(200))]), mtime: when },
    { name: 'Notes.txt', source: t8('second one'), mtime: null },
  ];
  const out = await archiveJob({ op: 'pack', files });
  assert.equal(out.name, 'files.zip');
  assert.equal(out.count, 3);
  assert.ok(out.notes.some((n) => /^3 files packed into one zip/.test(n)));
  assert.ok(out.notes.some((n) => /^1 file had the same name as another/.test(n)));
  const back = await extractArchive(out.bytes);
  assert.deepEqual(back.files.map((f) => f.name), ['photo.png', 'notes.txt', 'Notes (2).txt']);
  assert.equal(decodeText(back.files[1].bytes), 'hello '.repeat(200));
  assert.equal(decodeText(back.files[2].bytes), 'second one');
  assert.equal(back.files[0].mtime.getTime(), when.getTime(), 'times are kept');
  assert.ok(out.bytes.length < 600, 'compressed where that helps');

  const single = await archiveJob({ op: 'pack', files: [{ name: 'report.final.csv', source: encodeText('a,b\n') }] });
  assert.equal(single.name, 'report.final.zip');
  assert.deepEqual(single.notes, ['1 file packed into one zip, each compressed where that made it smaller.']);
  await rejectsPlainly(archiveJob({ op: 'pack', files: [] }), /no files to zip/);

  assert.equal(zipNameFor(['photo.png']), 'photo.zip');
  assert.equal(zipNameFor(['photo.png', 'photo.jpg']), 'photo.zip', 'one picture in two formats');
  assert.equal(zipNameFor(['a.png', 'b.png']), 'files.zip');
  assert.equal(zipNameFor(['../../x.txt']), 'x.zip');
  assert.equal(zipNameFor([]), 'files.zip');
});

test('the worker: runs a job, reports progress, hands back the bytes, and turns errors into plain words', async (t) => {
  const posted = [];
  let listener = null;
  const saved = globalThis.self;
  globalThis.self = {
    addEventListener: (type, fn) => { if (type === 'message') listener = fn; },
    postMessage: (data, transfer) => posted.push({ data, transfer }),
  };
  t.after(() => { globalThis.self = saved; });
  await import('../public/archive-worker.js');
  assert.equal(typeof listener, 'function');

  await listener({ data: { id: 1, job: { op: 'extract', source: new Blob([fixture('zip-winrar.zip')]), name: 'w.zip', only: ['hello.txt'] } } });
  const progress = posted.filter((p) => p.data.id === 1 && p.data.progress);
  assert.ok(progress.length >= 1);
  const done = posted.find((p) => p.data.id === 1 && p.data.result);
  assert.equal(sha256(done.data.result.bytes), FILES['hello.txt']);
  assert.ok(done.transfer.length <= 1, 'the bytes are handed over, not copied, when they can be');

  await listener({ data: { id: 2, job: { op: 'list', source: fixture('rar5-header-password.rar') } } });
  const refused = posted.find((p) => p.data.id === 2);
  assert.equal(refused.data.plain, true);
  assert.match(refused.data.error, /password/);

  const quiet = t.mock.method(console, 'error', () => {});
  await listener({ data: { id: 3, job: { op: 'nonsense' } } });
  const broken = posted.find((p) => p.data.id === 3);
  assert.equal(broken.data.plain, false);
  assert.match(broken.data.error, /^Something went wrong opening this archive/);
  assert.equal(quiet.mock.callCount(), 1, 'a bug is logged, not shown in full');
});

test('the page: the archive view and make-zip are wired in, with no inline styles or scripts, and the worker is allowed', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const id of ['archive-panel', 'archive-list', 'archive-all', 'archive-download', 'archive-error', 'archive-meter', 'archive-notes', 'archive-item', 'make-zip']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.doesNotMatch(html, /\sstyle=|<style|\son[a-z]+=/i);
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /new Worker\(new URL\('\.\/archive-worker\.js', import\.meta\.url\), \{ type: 'module' \}\)/);
  assert.ok(STATIC['/archive-worker.js'] && STATIC['/archive-view.js'], 'both are served');
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /worker-src 'self'/);
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /script-src 'self';/, 'still no inline scripts');
});

test('the wording: zips and RARs open, zips are made, and RARs are never said to be made', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const text of [readme, html]) {
    assert.match(text, /zips? and RARs?/i);
    assert.doesNotMatch(text, /\b(make|makes|making|create|creates|creating|pack|packs)\b[^.]{0,30}\bRARs?\b/i);
  }
  assert.match(readme, /never writes them/);
});
