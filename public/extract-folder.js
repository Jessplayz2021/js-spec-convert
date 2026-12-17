// JS SPEC // CONVERT - save verified archive entries under a directory the user picked.
// A FileSystemDirectoryHandle can go straight to the module worker by structured clone.

import { baseName, ConvertError } from './convert/core.js';
import { ARCHIVE_LIMITS, refuse, safeEntryPath, short } from './convert/archive-safe.js';

// Validate the whole selection before touching disk. A file called "photos" and a file
// called "photos/a.jpg" are both legal in a ZIP but can't share a folder on disk.
// The list is in creation order, so each directory only needs to be opened once.
function plan(files) {
  const root = { children: new Map() };
  const entries = [];
  let directories = 0;
  for (const file of files) {
    const { name } = file;
    // Windows treats "CON .txt" like "CON.txt" when looking for reserved devices.
    const parts = name.split('/');
    if (!name || safeEntryPath(name).name !== name || parts.some(isDeviceAlias)) {
      throw refuse('An unsafe file name was found. Nothing was saved.');
    }
    let parent = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const key = part.normalize('NFC').toLowerCase();
      const leaf = i === parts.length - 1;
      let entry = parent.children.get(key);
      if (entry) {
        if (leaf || entry.file) throw refuse(`"${short(name)}" conflicts with another name. Pick the files separately.`);
      } else {
        if (!leaf && ++directories > ARCHIVE_LIMITS.maxEntries) throw refuse('This selection would create too many folders. Pick fewer files.');
        entry = { name: part, parent, file: leaf ? file : null, children: leaf ? null : new Map() };
        parent.children.set(key, entry);
        entries.push(entry);
      }
      parent = entry;
    }
  }
  return { root, entries };
}

function isDeviceAlias(part) {
  const dot = part.indexOf('.');
  if (dot < 1 || part[dot - 1] !== ' ') return false;
  const stem = part.slice(0, dot).trimEnd();
  return safeEntryPath(stem).name !== stem;
}

// create:true alone also returns existing entries. Refuse both kinds of collision, including
// aliases recognised only by the filesystem. Never descend into a pre-existing directory.
async function createChild(parent, name, file = false) {
  try {
    await parent.getDirectoryHandle(name);
  } catch (err) {
    if (err.name === 'NotFoundError') {
      return file ? parent.getFileHandle(name, { create: true }) : parent.getDirectoryHandle(name, { create: true });
    }
    if (err.name !== 'TypeMismatchError') throw err;
  }
  throw refuse(`"${short(name)}" already exists. Pick another location.`);
}

async function writeFile(handle, bytes) {
  const stream = await handle.createWritable({ mode: 'exclusive' });
  try {
    // Recheck after acquiring the writer in case another process created a file in between.
    if ((await handle.getFile()).size) throw refuse(`"${short(handle.name)}" already has data. It was left untouched.`);
    await stream.write(bytes);
    await stream.close();
  } catch (err) {
    await stream.abort().catch(() => {});
    throw err;
  }
}

export async function saveToFolder(destination, archiveName, files, onProgress) {
  if (!files.length) throw refuse('Nothing picked could be unpacked.');
  const { root, entries } = plan(files);
  // The filesystem API has no exclusive create. Independent windows can extract at the
  // same time, so start with an unpredictable new folder and still check every entry.
  const stem = safeEntryPath(baseName(archiveName ?? 'archive')).name || 'archive';
  const folder = `${isDeviceAlias(stem) ? '_' : ''}${stem}-${crypto.randomUUID().slice(0, 8)}`;
  let done = 0;
  try {
    onProgress?.({ saving: true, done, total: files.length, name: files[0].name, folder });
    root.handle = await createChild(destination, folder);
    for (const entry of entries) {
      const { file, name, parent } = entry;
      if (!file) {
        entry.handle = await createChild(parent.handle, name);
        continue;
      }
      await writeFile(await createChild(parent.handle, name, true), file.bytes);
      done++;
      onProgress?.({ saving: true, done, total: files.length, name: file.name, folder });
    }
    return folder;
  } catch (err) {
    const reason = err instanceof ConvertError ? err.message
      : err.name === 'NotAllowedError' ? 'Writing here was blocked. Try another folder or use Download.'
      : 'Could not save here. Check the names, disk space and folder permissions, or use Download.';
    throw refuse(root.handle ? `${reason} "${folder}" may be incomplete (${done} of ${files.length} files saved).` : reason);
  }
}
