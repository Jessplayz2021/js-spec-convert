// JS SPEC // CONVERT - what the page's archive view knows, with no DOM: the rows it lists, what is
// picked, the notes and names it shows, and the jobs that run in archive-worker.js (opening,
// unpacking and zipping off the page's thread, so a big RAR doesn't freeze it). Zips and RARs
// are opened and zips are made; RARs are never written (RAR's licence forbids it).
//
//   archiveJob({ op: 'list', source })                    -> { format, entries }
//   archiveJob({ op: 'extract', source, name, only }, cb) -> { name, bytes, count, notes }
//                                                            (one file as it is, several as a zip)
//   archiveJob({ op: 'pack', files: [{ name, source, mtime }] }) -> { name, bytes, count, notes }
//
// `source` is a File or Blob (read where the job runs, so the bytes never pass through the
// page) or a Uint8Array. Every refusal is a ConvertError with a message for a person.

import { ConvertError, KINDS, baseName, formatBytes, safeName } from './convert/core.js';

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;

/** True for the kinds the page opens as archives. */
export const isArchiveKind = (kind) => KINDS[kind]?.group === 'archive';

/**
 * The archive view's rows: every file (folders aren't rows; their paths show in the names), with
 * `folder` ("notes/deeper/") and `base` ("random.bin") split for display, and `state`: 'ok', or
 * 'locked' (a password) or 'link' (a shortcut), which can't be picked.
 */
export function archiveRows(entries) {
  return entries.filter((e) => !e.dir).map((e) => {
    const cut = e.name.lastIndexOf('/') + 1;
    return {
      name: e.name,
      folder: e.name.slice(0, cut),
      base: e.name.slice(cut),
      size: e.size,
      mtime: e.mtime ?? null,
      state: e.link ? 'link' : e.encrypted ? 'locked' : 'ok',
    };
  });
}

/** What a row says instead of a download when it can't be picked. */
export const ROW_STATE = Object.freeze({ link: 'Link: left out', locked: 'Locked with a password' });

/** The names picked when an archive opens: every file that can be unpacked. */
export const pickAll = (rows) => new Set(rows.filter((r) => r.state === 'ok').map((r) => r.name));

/**
 * The selection, counted: `count` and `bytes` picked, `of` (how many could be), `all` / `none`
 * for the select-all box, and `text` ("3 of 7 files · 12 KB") for the bar.
 */
export function selectionInfo(rows, picked) {
  const ok = rows.filter((r) => r.state === 'ok');
  const chosen = ok.filter((r) => picked.has(r.name));
  const bytes = chosen.reduce((n, r) => n + r.size, 0);
  const count = chosen.length;
  return {
    count,
    bytes,
    of: ok.length,
    all: ok.length > 0 && count === ok.length,
    none: count === 0,
    text: ok.length ? `${count.toLocaleString('en-GB')} of ${plural(ok.length, 'file')} picked · ${formatBytes(bytes)}` : 'Nothing in here can be unpacked',
  };
}

/** The download button's words: several files come as one zip. */
export const downloadLabel = (count) => (count > 1 ? `Download ${plural(count, 'file')} (.zip)` : count === 1 ? 'Download 1 file' : 'Download selected');

/** The archive's line under its name: "ZIP · 7 files · 12 KB unpacked". */
export function archiveSummary(format, rows) {
  const total = rows.reduce((n, r) => n + r.size, 0);
  return `${format === 'zip' ? 'ZIP' : format === 'rar5' ? 'RAR 5' : 'RAR 4'} · ${plural(rows.length, 'file')} · ${formatBytes(total)} unpacked`;
}

/**
 * Notes shown as soon as an archive opens (before anything is unpacked): files locked with a
 * password, links left out, empty folders, names made safe. Unpacking adds its own (a file with no
 * checksum to check); mergeNotes joins them without repeats.
 */
export function listingNotes(entries) {
  const files = entries.filter((e) => !e.dir && !e.link);
  const holding = new Set();
  for (const f of files) {
    const parts = f.name.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) holding.add(parts.slice(0, i).join('/'));
  }
  const locked = files.filter((e) => e.encrypted).length;
  const links = entries.filter((e) => e.link).length;
  const folders = entries.filter((e) => e.dir && !holding.has(e.name.toLowerCase())).length;
  const renamed = files.filter((e) => e.renamed).length;
  const notes = [];
  if (locked) notes.push(`${plural(locked, 'file is', 'files are')} locked with a password, and password-protected archives aren't supported yet, so ${locked === 1 ? 'it' : 'they'} can't be unpacked.`);
  if (links) notes.push(`${plural(links, 'link')} (shortcuts to other files) ${links === 1 ? 'is' : 'are'} left out.`);
  if (folders) notes.push(`${plural(folders, 'empty folder')} ${folders === 1 ? "isn't" : "aren't"} included.`);
  if (renamed) notes.push(`${plural(renamed, 'name was', 'names were')} changed to be safe to save (no "..", drive letters, reserved names or control characters).`);
  return notes;
}

/** Note lists joined, each note once. */
export const mergeNotes = (...lists) => [...new Set(lists.flat())];

/**
 * A name for a zip made from these files: one file (or files sharing a name, like photo.png and
 * photo.jpg) -> "photo.zip"; anything else -> "files.zip".
 */
export function zipNameFor(names) {
  const bases = [...new Set(names.map((n) => baseName(n)))];
  return bases.length === 1 ? safeName(`${bases[0]}.zip`) : 'files.zip';
}

/** The zip several files picked from an archive come in: "photos (7 files).zip". */
export const unpackedZipName = (archiveName, count) => safeName(`${baseName(archiveName)} (${plural(count, 'file')}).zip`);

/** A plain message for anything a job throws: a ConvertError's own words, else a short "went wrong". */
export function plainMessage(err, what = 'opening this archive') {
  if (err?.name === 'ConvertError') return err.message;
  return `Something went wrong ${what}${err?.message ? ` (${String(err.message).slice(0, 160)})` : ''}.`;
}

async function bytesOf(source) {
  if (source instanceof Uint8Array) return source;
  if (source && typeof source.arrayBuffer === 'function') return new Uint8Array(await source.arrayBuffer());
  throw new ConvertError('There was no file to read.');
}

/** Runs one job (see the top of this file). Loads the archive engine the first time it's needed. */
export async function archiveJob(job, onProgress) {
  const { listArchive, extractArchive, makeArchive } = await import('./convert/archive.js');
  if (job?.op === 'list') {
    const { format, entries } = await listArchive(await bytesOf(job.source));
    return { format, entries };
  }
  if (job?.op === 'extract') {
    const { files, notes } = await extractArchive(await bytesOf(job.source), { only: job.only, onProgress });
    if (!files.length) throw new ConvertError('Nothing picked could be unpacked.');
    if (files.length === 1) return { name: safeName(files[0].name), bytes: files[0].bytes, count: 1, notes };
    onProgress?.({ zipping: true, total: files.length });
    const bytes = await makeArchive(files);
    return { name: unpackedZipName(job.name ?? 'archive', files.length), bytes, count: files.length, notes };
  }
  if (job?.op === 'pack') {
    const files = [];
    for (const f of job.files ?? []) files.push({ name: safeName(f.name), bytes: await bytesOf(f.source), mtime: f.mtime ?? undefined });
    if (!files.length) throw new ConvertError('There were no files to zip.');
    const bytes = await makeArchive(files);
    const seen = new Set();
    let repeats = 0;
    for (const f of files) {
      const key = f.name.toLowerCase();
      if (seen.has(key)) repeats++;
      seen.add(key);
    }
    const notes = [`${plural(files.length, 'file')} packed into one zip, each compressed where that made it smaller.`];
    if (repeats) notes.push(`${plural(repeats, 'file')} had the same name as another, so ${repeats === 1 ? 'it gets' : 'they get'} " (2)" and so on in the zip.`);
    return { name: zipNameFor(files.map((f) => f.name)), bytes, count: files.length, notes };
  }
  throw new Error(`unknown archive job ${job?.op}`);
}
