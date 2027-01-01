// JS SPEC // CONVERT - the page. Files are read, converted and saved here, in the browser: nothing
// is ever sent to the server (it has no route that would take a file). Everything the page shows
// is built with textContent, never innerHTML, so a file's name or contents can't become markup.
//
// The flow: 1 add files (drop, choose, paste) -> 2 pick what to convert them to, with options ->
// 3 download each result, share it (phone), or download them all as one .zip. Any files can also
// go into one zip, and a zip or RAR opens in the archive view: its files, picked and downloaded
// one by one or as a zip (archive-view.js, run off this thread by archive-worker.js). The departure board
// lists the files and the scanner shows them as suitcases (belt.js). Under it, "What can it become?" is a map of every format,
// built from the converter registry: pick (or hover) one and what it turns into lights up.
// The pure helpers at the top are exported for tests/app.test.mjs; main() only runs in a browser.

import { KINDS, GROUPS, MAX_FILE_BYTES, convert, detectKind, formatBytes, makeInput, readOptions, decodeText, safeName, extensionOf, baseName, takesKind } from './convert/core.js';
import { CONVERTERS, convertersFor, readableKinds, converterById } from './convert/index.js';
import { outputSize, shownSize } from './convert/image.js';
import { MAX_ARCHIVE_BYTES, ROW_STATE, archiveJob, archiveRows, archiveSummary, downloadLabel, isArchiveKind, listingNotes, mergeNotes, pickAll, plainMessage, selectionInfo, zipNameFor } from './archive-view.js';

import { initVideo } from './video-view.js';
import { createArchiveTools } from './archive-tools.js';
import { SAMPLE, drawBelt, fitName, setFlaps } from './belt.js';

const OPTIONS_KEY = 'convert.options.v1';
const LAST_TARGET_KEY = 'convert.lastTarget.v1';
const HEAD_BYTES = 65536;
const PREVIEW_TEXT = 1200;
const GROUP_LABEL = Object.freeze({ image: 'Images', data: 'Data', text: 'Text and documents' });
// The map's families: the converter groups, with War Thunder's replays pulled out of Data.
export const FAMILIES = Object.freeze(['image', 'data', 'text', 'replay']);
const FAMILY_LABEL = Object.freeze({ image: 'Images', data: 'Data', text: 'Text', replay: 'Replays' });
const FAMILY_ICON = Object.freeze({ image: 'i-image', data: 'i-table', text: 'i-doc', replay: 'i-replay', archive: 'i-zip' });

// ---------- pure helpers (tested in Node) ----------

/** Converters every one of these kinds can use, in CONVERTERS order. Empty kinds -> []. */
export function commonConverters(kinds) {
  if (!kinds.length) return [];
  const sets = kinds.map((k) => new Set(convertersFor(k).map((c) => c.id)));
  return CONVERTERS.filter((c) => sets.every((s) => s.has(c.id)));
}

/** Converters grouped for the "Convert to" buttons: [{ group, label, items }] with empty groups left out. */
export function groupConverters(list) {
  return GROUPS.map((g) => ({ group: g, label: GROUP_LABEL[g], items: list.filter((c) => c.group === g) })).filter((x) => x.items.length);
}

/** Names for a .zip: the same name twice becomes "name (2).ext". */
export function uniqueNames(names) {
  const seen = new Map();
  return names.map((raw) => {
    const name = safeName(raw);
    const key = name.toLowerCase();
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n === 1) return name;
    const ext = extensionOf(name);
    return ext ? `${baseName(name)} (${n}).${ext}` : `${name} (${n})`;
  });
}

/** "12 KB -> 4 KB (67% smaller)" style, or just the new size when there's no old one. */
export function sizeChange(before, after) {
  if (!Number.isFinite(before) || before <= 0) return formatBytes(after);
  const pct = Math.round((1 - after / before) * 100);
  const how = pct > 0 ? `${pct}% smaller` : pct < 0 ? `${-pct}% bigger` : 'same size';
  return `${formatBytes(before)} → ${formatBytes(after)} (${how})`;
}

/** A name for pasted text: "pasted.<ext>" from what the text looks like. */
export function pastedName(text) {
  const kind = detectKind('pasted', new TextEncoder().encode(text.slice(0, HEAD_BYTES)));
  const ext = KINDS[kind]?.exts[0];
  return ext ? `pasted.${ext}` : 'pasted.txt';
}

/** Saved option values for a converter, checked against its options (old or bad values fall back). */
export function savedOptions(store, converter) {
  return readOptions(converter, store?.[converter.id] ?? {});
}

/**
 * Which family of the map a kind sits in: its group, except that a kind only the game converters
 * (ids "game-...") read by name is a replay. 'any' (any file) sits with Text.
 */
export function familyOf(kind, list = CONVERTERS) {
  if (kind === 'any') return 'text';
  const named = list.filter((c) => c.from.includes(kind));
  if (named.length && named.every((c) => c.id.startsWith('game-'))) return 'replay';
  return KINDS[kind].group;
}

/** The short name a format goes by on the map: its first extension in capitals ("ANY" for any file). */
export function shortName(kind) {
  return kind === 'any' ? 'ANY' : (KINDS[kind].exts[0] ?? kind).toUpperCase();
}

/**
 * What a kind can turn into: `formats` (output kinds, in converter order, no repeats), `tools`
 * (labels of the converters whose output depends on the file, like "Tidy text") and `count`
 * (every converter that takes it).
 */
export function becomes(kind, list = CONVERTERS) {
  const usable = list.filter((c) => takesKind(c, kind));
  return {
    formats: [...new Set(usable.filter((c) => c.to !== 'any').map((c) => c.to))],
    tools: usable.filter((c) => c.to === 'any').map((c) => c.label),
    count: usable.length,
  };
}

/** The map: every kind a converter reads or writes, by family, each with what it becomes. */
export function formatMap(list = CONVERTERS) {
  const used = new Set(list.flatMap((c) => [...c.from, c.to]));
  const kinds = Object.keys(KINDS).filter((k) => used.has(k));
  return FAMILIES.map((family) => ({
    family,
    label: FAMILY_LABEL[family],
    kinds: kinds.filter((k) => familyOf(k, list) === family).map((k) => ({ id: k, name: shortName(k), label: KINDS[k].label, ...becomes(k, list) })),
  })).filter((f) => f.kinds.length);
}

/**
 * The three steps (files, make it, download), each { state: 'locked' | 'active' | 'done', note }.
 * Plain numbers in, so it can be tested: files (all added), usable (no error), bytes (of the usable
 * ones), target (the picked converter's label, or null), ready (converted files), busy.
 */
export function machineSteps({ files = 0, usable = 0, bytes = 0, target = null, ready = 0, busy = false } = {}) {
  const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const one = usable
    ? { state: 'done', note: `${plural(usable, 'file')} · ${formatBytes(bytes)}` }
    : { state: 'active', note: files ? 'Nothing usable yet' : 'Waiting for files' };
  let two;
  if (!usable) two = { state: 'locked', note: 'Then pick a format' };
  else if (target) two = { state: 'done', note: `→ ${target}` };
  else two = { state: 'active', note: 'Pick a format' };
  let three;
  if (busy) three = { state: 'active', note: 'Converting…' };
  else if (ready) three = { state: 'done', note: `${plural(ready, 'file')} ready` };
  else if (usable && target) three = { state: 'active', note: 'Hit Convert' };
  else three = { state: 'locked', note: 'Then download' };
  return [one, two, three];
}

// How many flaps each column of the departure board has.
const FLAPS = Object.freeze({ name: 17, to: 6, size: 8, status: 8 });

/**
 * One file's line on the departure board: { to, size, status, tone }. `scanning` is the id of the file
 * being converted now, or null. A file's `done` is { id, size }: the converter it last went
 * through and its new size (null when that failed).
 */
export function boardRow(file, target = null, scanning = null) {
  const row = (to, size, status, tone = '') => ({ to, size: formatBytes(size), status, tone });
  if (file.error) return row('', file.size, 'Refused', 'bad');
  if (!target || file.size > MAX_FILE_BYTES) return isArchiveKind(file.kind) ? row('Open', file.size, 'Ready', 'good') : row('', file.size, 'Waiting');
  const to = target.to === 'any' ? 'Text' : shortName(target.to);
  if (scanning === file.id) return row(to, file.size, 'Scanning', 'busy');
  if (file.done?.id === target.id) return file.done.size === null ? row(to, file.size, 'Failed', 'bad') : row(to, file.done.size, 'Done', 'good');
  return scanning === null ? row(to, file.size, 'Ready', 'good') : row(to, file.size, 'Waiting');
}

/** "4032 × 3024 now, 1920 × 1440 after", or '' when the size isn't known or the format has no sizes. */
export function sizeLine(pixels, converter, options) {
  if (!pixels || !converter?.options?.some((o) => o.id === 'longSide')) return '';
  const say = ({ width, height }) => `${width} × ${height}`;
  const after = outputSize(pixels.width, pixels.height, options);
  const limited = options.maxBytes > 0;
  return say(after) === say(pixels) ? `${say(pixels)}, and it stays that size${limited ? ' if it fits' : ''}.` : `${say(pixels)} now, ${limited ? 'up to ' : ''}${say(after)} after.`;
}

// ---------- browser ----------

function readStore(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null');
    return v ?? fallback;
  } catch {
    return fallback;
  }
}
function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // private mode or full: options just aren't remembered
  }
}

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('aria-') || k === 'role' || k === 'for') node.setAttribute(k, v);
    else node[k] = v;
  }
  for (const kid of kids) if (kid) node.append(kid);
  return node;
}

function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

function main() {
  const $ = (id) => document.getElementById(id);
  const state = {
    files: [], // { id, file, name, size, kind, asKind, error }
    targetId: null,
    results: [], // { name, mime, bytes, size, notes, before, error, url }
    store: readStore(OPTIONS_KEY, {}),
    busy: false,
    scanning: null, // the id of the file being converted
    nextId: 1,
    // The open archive: { id (its file's), name, file, kind, format, rows, picked, notes, error, status, busy, token }
    archive: null,
  };
  // Image converters draw through this (public/convert/image-env.js), loaded the first time it's needed.
  let imageEnv = null;

  const archiveTools = createArchiveTools($, renderArchiveBar);
  const video = initVideo();
  function renderNavigation() {
    const active = !$('video-panel').hidden;
    const archive = !active && !!state.archive;
    document.body.classList.toggle('archive-mode', archive);
    $('nav-archive').classList.toggle('active', archive);
    for (const link of document.querySelectorAll('.nav a')) {
      link.classList.toggle('active', !archive && link.hash === (location.hash || '#machine'));
    }
  }

  function showTool() {
    const active = location.hash === '#video';
    const wasVideo = !$('video-panel').hidden;
    if (wasVideo && !active && video.busy) {
      history.replaceState(null, '', '#video');
      $('video-status').textContent = 'Stop the export or wait for it to finish before leaving this view.';
      return;
    }
    document.body.classList.toggle('video-mode', active);
    $('video-panel').hidden = !active;
    if (!active) $('video-preview').pause();
    renderNavigation();
    if (active) {
      window.scrollTo(0, 0);
      $('video-heading').focus({ preventScroll: true });
    } else if (wasVideo) {
      (document.getElementById(location.hash.slice(1)) ?? $('main')).scrollIntoView();
    }
  }
  window.addEventListener('hashchange', showTool);

  // ----- files -----

  async function addFiles(list) {
    // Videos stream from a local URL. Don't buffer them as ordinary converter inputs.
    if (list.length && list.every((file) => file.type.startsWith('video/') || /\.(mp4|webm|mkv|mov|m4v|avi|ogv|mpeg|mpg)$/i.test(file.name))) {
      location.hash = 'video';
      video.open(list);
      return;
    }
    if (!list.length || video.busy) return;
    if (!$('video-panel').hidden) location.hash = 'machine';
    const added = [];
    for (const file of list) {
      const entry = { id: state.nextId++, file, name: safeName(file.name || 'file'), size: file.size, kind: 'any', asKind: null, error: null };
      try {
        const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
        entry.kind = detectKind(entry.name, head);
        if (KINDS[entry.kind]?.group === 'image') entry.pixels = shownSize(new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer()));
        const limit = isArchiveKind(entry.kind) ? MAX_ARCHIVE_BYTES : MAX_FILE_BYTES;
        if (file.size > limit) entry.error = `Too big: ${formatBytes(file.size)}. The most is ${formatBytes(limit)}.`;
      } catch {
        entry.error = 'This file couldn\'t be read.';
      }
      state.files.push(entry);
      added.push(entry);
    }
    renderFiles();
    renderTargets();
    // A zip or RAR opens straight away, like double-clicking it would.
    const archive = added.find((f) => !f.error && isArchiveKind(f.kind));
    if (archive) openArchive(archive);
  }

  function renderFiles() {
    const list = $('file-list');
    list.replaceChildren();
    const kinds = readableKinds();
    for (const f of state.files) {
      const node = $('file-item').content.firstElementChild.cloneNode(true);
      const kind = f.asKind ?? f.kind;
      if (f.error) node.classList.add('bad');
      node.querySelector('.file-name').title = f.name;
      const note = node.querySelector('.file-note');
      note.textContent = f.error ? `${f.name}: ${f.error}` : f.size > MAX_FILE_BYTES ? 'Too big to convert, but the archive tools can open it.' : '';
      note.hidden = !note.textContent;
      const select = node.querySelector('.kind-select');
      if (f.error || f.size > MAX_FILE_BYTES) select.closest('label').hidden = true;
      const options = kinds.includes(f.kind) ? kinds : [f.kind, ...kinds];
      for (const k of options) select.append(el('option', { value: k, text: KINDS[k].label, selected: k === kind }));
      select.setAttribute('aria-label', `Read ${f.name} as`);
      select.addEventListener('change', () => {
        f.asKind = select.value === f.kind ? null : select.value;
        f.done = null;
        renderFiles();
        renderTargets();
      });
      if (!f.error && isArchiveKind(f.kind)) {
        const open = node.querySelector('.open');
        open.hidden = false;
        open.setAttribute('aria-label', `Open ${f.name} and see what's inside`);
        open.addEventListener('click', () => openArchive(f));
      }
      const remove = node.querySelector('.remove');
      remove.setAttribute('aria-label', `Remove ${f.name}`);
      remove.addEventListener('click', () => {
        const at = state.files.indexOf(f);
        state.files.splice(at, 1);
        if (state.archive?.id === f.id) closeArchive();
        renderFiles();
        renderTargets();
        // Keep keyboard focus in the list (or on the drop zone when it's empty).
        const buttons = $('file-list').querySelectorAll('.remove');
        (buttons[Math.min(at, buttons.length - 1)] ?? $('file-input')).focus();
      });
      list.append(node);
    }
    $('clear-files').hidden = state.files.length < 2;
    // Blank rows keep the board three high until there are that many files.
    [...$('flights-empty').children].forEach((row, i) => { row.hidden = i < state.files.length; });
    renderBelt();
    renderMachine();
  }

  // ----- the machine: the departure board, the belt and what the scanner says -----

  function renderBoard() {
    const target = usable().length ? converterById(state.targetId) : null;
    [...$('file-list').children].forEach((node, i) => {
      const f = state.files[i];
      const row = boardRow(f, target, state.scanning);
      setFlaps(node.querySelector('.file-name'), f.name, FLAPS.name);
      for (const key of ['to', 'size', 'status']) setFlaps(node.querySelector(`.file-${key}`), row[key], FLAPS[key]);
      node.dataset.tone = row.tone;
    });
  }

  let onBelt = null;
  function renderBelt() {
    // The newest three. A file that was refused never gets on.
    const bags = state.files.filter((f) => !f.error).slice(-3).map((f) => {
      const kind = f.asKind ?? f.kind;
      return {
        id: f.id,
        family: isArchiveKind(kind) ? 'archive' : familyOf(kind),
        label: (kind === 'any' ? extensionOf(f.name) || 'file' : shortName(kind)).toUpperCase().slice(0, 6),
      };
    });
    const key = JSON.stringify(bags);
    if (key === onBelt) return;
    onBelt = key;
    drawBelt($('scene-painted'), $('scene-xray'), bags.length ? bags : SAMPLE);
  }

  function renderMachine() {
    const files = usable();
    const c = converterById(state.targetId);
    const ready = state.results.filter((r) => !r.error).length;
    const steps = machineSteps({
      files: state.files.length,
      usable: files.length,
      bytes: files.reduce((n, f) => n + f.size, 0),
      target: c && files.length ? c.label : null,
      ready,
      busy: state.busy,
    });
    ['files-panel', 'target-panel', 'results-panel'].forEach((id, i) => { $(id).dataset.state = steps[i].state; });
    $('machine-grid').classList.toggle('empty', state.files.length === 0);
    $('files-panel').classList.toggle('busy', state.busy);
    const n = (count) => (count === 1 ? '1 file' : `${count} files`);
    const [title, note] = state.busy ? ['Going through', 'Hang tight, nearly there.']
      : files.length ? [`${n(files.length)} on the belt`, 'Drop more anywhere. Nothing leaves this device.']
        : ready ? ['Drop your next bags here', `${n(ready)} ready to download below.`]
          : ['Drop your bags here', 'Or click to choose files. Nothing leaves this device.'];
    $('scan-title').textContent = title;
    $('scan-note').textContent = note;
    renderBoard();
  }

  // ----- targets and options -----

  const usable = () => state.files.filter((f) => !f.error && f.size <= MAX_FILE_BYTES);

  function renderTargets() {
    const files = usable();
    $('target-body').hidden = files.length === 0;
    $('console-idle').hidden = files.length > 0;
    $('target-heading').textContent = files.length === 0 ? 'What it takes' : `Turn ${files.length === 1 ? fitName(files[0].name, 24) : `${files.length} files`} into`;
    const kinds = [...new Set(files.map((f) => f.asKind ?? f.kind))];
    const list = commonConverters(kinds);
    const box = $('targets');
    box.replaceChildren();
    const empty = $('target-empty');
    empty.hidden = list.length > 0 || files.length === 0;
    if (!list.length && files.length) {
      empty.textContent = kinds.length > 1
        ? `These files have nothing in common to convert to (${kinds.map((k) => KINDS[k].label).join(', ')}). Convert them in separate batches, or zip them together below.`
        : `CONVERT can't convert ${KINDS[kinds[0]].label} files yet. If it's really another kind, pick it next to the file's name.`;
    }
    if (!list.some((c) => c.id === state.targetId)) {
      const last = readStore(LAST_TARGET_KEY, {})[kinds.join(',')];
      state.targetId = list.some((c) => c.id === last) ? last : null;
    }
    for (const g of groupConverters(list)) {
      const row = el('div', { class: 'target-row' });
      for (const c of g.items) {
        const btn = el('button', { type: 'button', class: 'target', role: 'radio', title: c.hint }, el('i'), el('span', { text: c.label }));
        btn.setAttribute('aria-checked', String(c.id === state.targetId));
        btn.dataset.id = c.id;
        btn.addEventListener('click', () => pickTarget(c.id));
        row.append(btn);
      }
      box.append(el('div', { class: 'target-group' }, el('h3', { text: g.label }), row));
    }
    // Roving tab stop: one radio in the tab order; arrow keys move between them.
    const radios = [...box.querySelectorAll('.target')];
    radios.forEach((r, i) => { r.tabIndex = (state.targetId ? r.dataset.id === state.targetId : i === 0) ? 0 : -1; });
    renderOptions();
  }

  function pickTarget(id) {
    state.targetId = id;
    const kinds = [...new Set(usable().map((f) => f.asKind ?? f.kind))];
    const last = readStore(LAST_TARGET_KEY, {});
    last[kinds.join(',')] = id;
    writeStore(LAST_TARGET_KEY, last);
    for (const b of $('targets').querySelectorAll('.target')) {
      b.setAttribute('aria-checked', String(b.dataset.id === id));
      b.tabIndex = b.dataset.id === id ? 0 : -1;
    }
    renderOptions();
  }

  $('targets').addEventListener('keydown', (e) => {
    const radios = [...$('targets').querySelectorAll('.target')];
    const at = radios.indexOf(document.activeElement);
    if (at < 0) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = radios[(at + step + radios.length) % radios.length];
    next.focus();
    pickTarget(next.dataset.id);
  });

  function renderOptions() {
    const c = converterById(state.targetId);
    const files = usable();
    $('target-hint').textContent = c ? c.hint : files.length ? 'Pick what to convert to.' : '';
    const button = $('convert');
    button.disabled = !c || state.busy || files.length === 0;
    button.classList.toggle('busy', state.busy);
    $('convert-label').textContent = state.busy ? 'Going through' : !c ? 'Pick a format' : files.length === 1 ? 'Send it through' : `Send ${files.length} files through`;
    const zip = $('make-zip');
    zip.hidden = files.length === 0;
    zip.disabled = state.busy;
    $('new-zip').disabled = $('zip-folder').disabled = state.busy;
    $('make-zip-label').textContent = files.length === 1 ? 'Make a zip of this file' : `Make a zip of these ${files.length} files`;
    renderMachine();
    renderSize();
    const details = $('options');
    const form = $('options-form');
    form.replaceChildren();
    details.hidden = !c?.options?.length;
    if (!c?.options?.length) return;
    const values = savedOptions(state.store, c);
    for (const o of c.options) {
      const id = `opt-${o.id}`;
      let input;
      if (o.type === 'select') {
        input = el('select', { id, name: o.id });
        for (const ch of o.choices) input.append(el('option', { value: String(ch.value), text: ch.label, selected: ch.value === values[o.id] }));
      } else if (o.type === 'checkbox') {
        input = el('input', { id, name: o.id, type: 'checkbox', checked: values[o.id] });
      } else if (o.type === 'number') {
        input = el('input', { id, name: o.id, type: 'number', inputMode: 'decimal', min: o.min, max: o.max, step: o.step ?? 1, value: String(values[o.id]) });
      } else if (o.type === 'color') {
        input = el('input', { id, name: o.id, type: 'color', value: values[o.id] });
      } else {
        input = el('input', { id, name: o.id, type: 'text', maxLength: o.maxLength, value: values[o.id], autocomplete: 'off', spellcheck: false });
      }
      input.addEventListener('change', saveOptions);
      const label = el('label', { class: `opt${o.type === 'checkbox' ? ' check' : ''}`, for: id });
      if (o.type === 'checkbox') label.append(input, el('span', { text: o.label }));
      else label.append(el('span', { text: o.label }), input);
      form.append(label);
    }
  }

  function formValues(c) {
    const raw = {};
    for (const o of c.options ?? []) {
      const input = $('options-form').elements.namedItem(o.id);
      if (!input) continue;
      if (o.type === 'checkbox') raw[o.id] = input.checked;
      else if (o.type === 'select') raw[o.id] = o.choices.find((ch) => String(ch.value) === input.value)?.value;
      else raw[o.id] = input.value;
    }
    return readOptions(c, raw);
  }

  function renderSize() {
    const c = converterById(state.targetId);
    const files = usable();
    // A picture read as something else (a PNG as text, say) has no size worth showing.
    const pixels = files.length === 1 && !files[0].asKind ? files[0].pixels : null;
    const text = c ? sizeLine(pixels, c, savedOptions(state.store, c)) : '';
    $('target-size').textContent = text;
    $('target-size').hidden = !text;
  }

  function saveOptions() {
    const c = converterById(state.targetId);
    if (!c) return;
    state.store[c.id] = formValues(c);
    writeStore(OPTIONS_KEY, state.store);
    for (const f of state.files) f.done = null; // converted with the old settings
    renderBoard();
    renderSize();
  }

  $('options-reset').addEventListener('click', () => {
    const c = converterById(state.targetId);
    if (!c) return;
    delete state.store[c.id];
    writeStore(OPTIONS_KEY, state.store);
    renderOptions();
  });

  // ----- converting -----

  async function run() {
    const c = converterById(state.targetId);
    const files = usable();
    if (!c || !files.length || state.busy) return;
    state.busy = true;
    renderOptions();
    const options = formValues(c);
    if (c.group === 'image' && !imageEnv) {
      const { createImageEnv } = await import('./convert/image-env.js');
      imageEnv = createImageEnv(window);
    }
    $('results-panel').hidden = false;
    const status = $('status');
    let done = 0;
    let failed = 0;
    for (const f of files) {
      status.textContent = `Converting ${done + failed + 1} of ${files.length}: ${f.name}`;
      state.scanning = f.id;
      renderBoard();
      let result;
      try {
        const bytes = new Uint8Array(await f.file.arrayBuffer());
        const out = await convert(c, makeInput(f.name, f.file.type, bytes), options, imageEnv ?? {}, f.asKind);
        result = { ...out, before: f.size, source: f.name };
        done++;
      } catch (err) {
        // A ConvertError's message is written for people; anything else is a bug, kept short.
        const message = err?.name === 'ConvertError' ? err.message : `Something went wrong converting this file${err?.message ? ` (${String(err.message).slice(0, 160)})` : ''}.`;
        if (err?.name !== 'ConvertError') console.error(err);
        result = { name: f.name, error: message, source: f.name };
        failed++;
      }
      f.done = { id: c.id, size: result.error ? null : result.size };
      state.results.unshift(result);
      renderResults();
      // Let the page breathe between big files.
      await new Promise((r) => setTimeout(r, 0));
    }
    status.textContent = failed
      ? `Converted ${done} of ${files.length}. ${failed === 1 ? '1 file' : `${failed} files`} couldn't be converted: see below.`
      : `Converted ${done === 1 ? '1 file' : `${done} files`} to ${c.label}.`;
    state.busy = false;
    state.scanning = null;
    renderOptions();
    $('results-panel').scrollIntoView({ block: 'nearest' });
  }

  function previewFor(r) {
    const box = el('div', { class: 'result-preview' });
    if (r.error) {
      box.append(icon('i-warn'));
      return box;
    }
    if (r.mime.startsWith('image/') && r.size < 30 * 1024 * 1024) {
      r.url ??= URL.createObjectURL(new Blob([r.bytes], { type: r.mime }));
      box.append(el('img', { src: r.url, alt: '' }));
      return box;
    }
    if (/^(text\/|application\/(json|x-ndjson|yaml|xml|sql))/.test(r.mime)) {
      box.append(el('pre', { text: decodeText(r.bytes.subarray(0, PREVIEW_TEXT)) }));
      return box;
    }
    box.append(icon('i-file'));
    return box;
  }

  function renderResults() {
    const list = $('results');
    list.replaceChildren();
    for (const r of state.results) {
      const node = $('result-item').content.firstElementChild.cloneNode(true);
      node.querySelector('.result-preview').replaceWith(previewFor(r));
      node.querySelector('.result-name').textContent = r.error ? r.source : r.name;
      node.querySelector('.result-name').title = r.error ? r.source : r.name;
      const meta = node.querySelector('.result-meta');
      const notes = node.querySelector('.result-notes');
      const actions = node.querySelector('.result-actions');
      if (r.error) {
        node.classList.add('failed');
        meta.textContent = 'Not converted';
        notes.append(el('li', { text: r.error }));
        actions.remove();
      } else {
        meta.textContent = sizeChange(r.before, r.size);
        for (const n of r.notes) notes.append(el('li', { text: n }));
        const dl = node.querySelector('.download');
        dl.setAttribute('aria-label', `Download ${r.name}`);
        dl.addEventListener('click', () => download(r.name, r.bytes, r.mime));
        const share = node.querySelector('.share');
        const file = new File([r.bytes], r.name, { type: r.mime });
        if (navigator.canShare?.({ files: [file] })) {
          share.hidden = false;
          share.setAttribute('aria-label', `Share ${r.name}`);
          share.addEventListener('click', () => navigator.share({ files: [file] }).catch(() => {}));
        }
      }
      list.append(node);
    }
    $('download-all').hidden = state.results.filter((r) => !r.error).length < 2;
    $('results-panel').hidden = state.results.length === 0;
    renderMachine();
  }

  function download(name, bytes, mime) {
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const a = el('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    // Long enough for the browser to start saving it.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  $('download-all').addEventListener('click', async () => {
    const ok = state.results.filter((r) => !r.error);
    if (ok.length < 2) return;
    const button = $('download-all');
    button.disabled = true;
    $('status').textContent = `Zipping ${ok.length} files…`;
    try {
      const { makeZip } = await import('./convert/zip.js');
      const names = uniqueNames(ok.map((r) => r.name).reverse());
      const zip = await makeZip(ok.slice().reverse().map((r, i) => ({ name: names[i], bytes: r.bytes })));
      download(`converted-${new Date().toISOString().slice(0, 10)}.zip`, zip, 'application/zip');
      $('status').textContent = `Zipped ${ok.length} files (${formatBytes(zip.length)}).`;
    } catch (err) {
      console.error(err);
      $('status').textContent = 'The .zip couldn\'t be made. Download the files one by one instead.';
    } finally {
      button.disabled = false;
    }
  });

  function clearResults() {
    for (const r of state.results) if (r.url) URL.revokeObjectURL(r.url);
    state.results = [];
    $('status').textContent = '';
    renderResults();
  }

  // ----- archive jobs: run in archive-worker.js, so a big archive never freezes the page -----

  let worker = null; // null: not started yet; false: can't start (jobs run on the page instead)
  let jobSeq = 0;
  const jobs = new Map(); // id -> { job, onProgress, resolve, reject }
  const STOPPED = Object.freeze({ name: 'Stopped' });

  const runHere = (entry) => archiveJob(entry.job, entry.onProgress).then(entry.resolve, entry.reject);

  function startWorker() {
    try {
      worker = new Worker(new URL('./archive-worker.js', import.meta.url), { type: 'module' });
    } catch {
      worker = false;
      return;
    }
    worker.addEventListener('message', (e) => {
      const { id, progress, result, error } = e.data ?? {};
      const entry = jobs.get(id);
      if (!entry) return;
      if (progress) {
        entry.onProgress?.(progress);
        return;
      }
      jobs.delete(id);
      // The worker's messages are already in plain words.
      if (error === undefined) entry.resolve(result);
      else entry.reject(Object.assign(new Error(error), { name: 'ConvertError' }));
    });
    // The worker couldn't start (a browser without module workers): the jobs run here instead.
    worker.addEventListener('error', (e) => {
      e.preventDefault();
      worker.terminate();
      worker = false;
      for (const [id, entry] of jobs) {
        jobs.delete(id);
        // Never replay writes after a worker failure.
        if (entry.job.op === 'folder') entry.reject(new Error('Folder extraction stopped.'));
        else runHere(entry);
      }
    });
  }

  function runJob(job, onProgress) {
    return new Promise((resolve, reject) => {
      const entry = { job, onProgress, resolve, reject };
      if (worker === null) startWorker();
      if (worker === false) {
        runHere(entry);
        return;
      }
      const id = ++jobSeq;
      jobs.set(id, entry);
      try {
        worker.postMessage({ id, job });
      } catch (error) {
        jobs.delete(id);
        reject(error);
      }
    });
  }

  function stopJobs() {
    if (!worker) return;
    worker.terminate();
    worker = null;
    for (const [id, entry] of jobs) {
      jobs.delete(id);
      entry.reject(STOPPED);
    }
  }

  // ----- making a zip of the files -----

  async function zipFiles(files = usable(), folder = false) {
    if (!files.length || state.busy) return;
    state.busy = true;
    renderOptions();
    $('results-panel').hidden = false;
    const status = $('status');
    status.textContent = `Zipping ${files.length === 1 ? '1 file' : `${files.length} files`}…`;
    const before = files.reduce((n, f) => n + f.size, 0);
    $('results-panel').scrollIntoView({ block: 'nearest' });
    let result;
    try {
      const out = await runJob({ op: 'pack', folder, files: files.map((f) => ({ name: f.name, source: f.file, mtime: f.file.lastModified ? new Date(f.file.lastModified) : null })) });
      result = { name: out.name, mime: 'application/zip', bytes: out.bytes, size: out.bytes.length, notes: out.notes, before, source: out.name };
      status.textContent = `Zipped ${files.length === 1 ? '1 file' : `${files.length} files`} into ${out.name}.`;
    } catch (err) {
      const message = err === STOPPED ? 'Stopped before the zip was finished.' : plainMessage(err, 'making the zip');
      result = { name: zipNameFor(files.map((f) => f.name)), error: message, source: zipNameFor(files.map((f) => f.name)) };
      status.textContent = "The zip couldn't be made: see below.";
    }
    state.results.unshift(result);
    state.busy = false;
    renderResults();
    renderOptions();
    $('results-panel').scrollIntoView({ block: 'nearest' });
  }

  // ----- the archive view: what's inside a zip or RAR, picked and downloaded -----

  async function openArchive(f) {
    if (state.archive?.busy) stopJobs();
    const a = { id: f.id, name: f.name, file: f.file, kind: f.kind, format: null, rows: [], picked: new Set(), notes: [], error: null, status: '', busy: false, token: 0 };
    state.archive = a;
    renderNavigation();
    $('archive-panel').hidden = false;
    $('archive-heading').textContent = f.name;
    $('archive-heading').title = f.name;
    renderArchiveList();
    window.scrollTo(0, 0);
    const listed = await archiveWork(a, { op: 'list', source: f.file }, 'Reading the list of files…');
    if (!listed) return;
    a.format = listed.format;
    a.rows = archiveRows(listed.entries);
    a.picked = pickAll(a.rows);
    a.notes = listingNotes(listed.entries);
    renderArchiveList();
    renderArchive();
  }

  function closeArchive() {
    if (state.archive?.busy) stopJobs();
    state.archive = null;
    renderNavigation();
    $('archive-panel').hidden = true;
    $('archive-list').replaceChildren();
    archiveTools.open(null);
  }

  /** Runs a job for the open archive, showing its progress. -> the result, or null (refused, stopped or closed). */
  async function archiveWork(a, job, startText) {
    const token = ++a.token;
    a.saving = job.op === 'folder';
    a.busy = true;
    a.error = null;
    a.status = '';
    showProgress(startText, null);
    let frame = 0;
    let latest = null;
    const onProgress = (p) => {
      latest = p;
      // Many small files report faster than the screen draws: show the latest once per frame.
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        if (state.archive !== a || a.token !== token || !a.busy) return;
        if (latest.saving) showProgress(`Saving ${latest.done} of ${latest.total} to ${latest.folder}…`, latest.done / Math.max(1, latest.total));
        else if (latest.zipping) showProgress(`Zipping ${latest.total.toLocaleString('en-GB')} files…`, null);
        else showProgress(`Unpacking ${latest.done.toLocaleString('en-GB')} of ${latest.total.toLocaleString('en-GB')}: ${latest.name}`, latest.done / Math.max(1, latest.total));
      });
    };
    const pending = runJob(job, onProgress);
    renderArchive();
    try {
      return await pending;
    } catch (err) {
      if (err !== STOPPED && state.archive === a && a.token === token) a.error = plainMessage(err) + (a.saving ? ' Check the destination for any files already saved.' : '');
      return null;
    } finally {
      if (state.archive === a && a.token === token) {
        a.busy = false;
        renderArchive();
      }
    }
  }

  function showProgress(text, fraction) {
    const bar = $('archive-meter');
    if (fraction === null) bar.removeAttribute('value');
    else bar.value = fraction;
    $('archive-status').textContent = text;
  }

  async function unpack(names) {
    const a = state.archive;
    if (!a || a.busy || !names.length) return;
    const result = await archiveWork(a, { op: 'extract', source: a.file, name: a.name, only: names }, names.length === 1 ? `Unpacking ${names[0]}…` : `Unpacking ${names.length.toLocaleString('en-GB')} files…`);
    if (!result || state.archive !== a) return;
    download(result.name, result.bytes, result.count > 1 ? 'application/zip' : 'application/octet-stream');
    a.notes = mergeNotes(a.notes, result.notes);
    a.status = result.count > 1
      ? `Saved ${result.count.toLocaleString('en-GB')} files as ${result.name} (${formatBytes(result.bytes.length)}).`
      : `Saved ${result.name} (${formatBytes(result.bytes.length)}).`;
    renderArchive();
  }

  async function extractToFolder() {
    const a = state.archive;
    if (!a || a.busy || !a.picked.size) return;
    const only = [...a.picked];
    const token = a.token;
    let destination;
    try {
      destination = await window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (error) {
      if (error.name !== 'AbortError' && state.archive === a && a.token === token) {
        a.error = 'Could not write to that folder. Choose another folder or use Download.';
        renderArchive();
      }
      return;
    }
    if (state.archive !== a || a.token !== token || a.busy) return;
    const result = await archiveWork(a, { op: 'folder', source: a.file, name: a.name, only, destination }, 'Unpacking…');
    if (!result || state.archive !== a) return;
    a.notes = mergeNotes(a.notes, result.notes);
    a.status = `Extracted ${result.count} ${result.count === 1 ? 'file' : 'files'} to ${destination.name}/${result.name}.`;
    renderArchive();
  }

  function renderArchiveList() {
    const a = state.archive;
    const list = $('archive-list');
    list.replaceChildren();
    if (!a) return;
    for (const r of a.rows) {
      const node = $('archive-item').content.firstElementChild.cloneNode(true);
      const box = node.querySelector('.entry-check');
      node.querySelector('.entry-folder').textContent = r.folder;
      node.querySelector('.entry-base').textContent = r.base;
      node.querySelector('.entry-pick').title = r.name;
      node.querySelector('.entry-size').textContent = formatBytes(r.size);
      const dl = node.querySelector('.entry-download');
      if (r.state === 'ok') {
        box.checked = a.picked.has(r.name);
        box.addEventListener('change', () => {
          if (box.checked) a.picked.add(r.name);
          else a.picked.delete(r.name);
          renderArchiveBar();
        });
        dl.setAttribute('aria-label', `Download ${r.name}`);
        dl.title = 'Download this file';
        dl.addEventListener('click', () => unpack([r.name]));
      } else {
        node.classList.add('off');
        box.disabled = true;
        dl.remove();
        const why = node.querySelector('.entry-state');
        why.hidden = false;
        why.textContent = ROW_STATE[r.state];
      }
      list.append(node);
    }
    archiveTools.open(a);
  }

  function renderArchiveBar() {
    const a = state.archive;
    if (!a) return;
    const info = selectionInfo(a.rows, a.picked);
    const all = $('archive-all');
    all.checked = info.all;
    all.indeterminate = !info.all && !info.none;
    all.disabled = a.busy || info.of === 0;
    $('archive-count').textContent = info.text;
    $('archive-download').disabled = a.busy || info.none;
    $('archive-download-label').textContent = downloadLabel(info.count);
    $('archive-extract').disabled = a.busy || info.none;
    $('archive-extract').hidden = !a.rows.length || typeof window.showDirectoryPicker !== 'function';
    archiveTools.sync(a);
  }

  function renderArchive() {
    const a = state.archive;
    if (!a) return;
    $('archive-meta').textContent = a.format ? archiveSummary(a.format, a.rows) : `${KINDS[a.kind].label} · ${formatBytes(a.file.size)}`;
    $('archive-error').hidden = !a.error;
    $('archive-error').textContent = a.error ?? '';
    $('archive-progress').hidden = !a.busy;
    $('archive-stop').hidden = !a.busy || !worker;
    if (!a.busy) $('archive-status').textContent = a.status;
    $('archive-notes').replaceChildren(...a.notes.map((n) => el('li', { text: n })));
    $('archive-bar-row').hidden = a.rows.length === 0;
    $('archive-download').hidden = a.rows.length === 0 && !a.busy;
    $('archive-panel').setAttribute('aria-busy', String(a.busy));
    for (const b of $('archive-list').querySelectorAll('.entry:not(.off) .entry-download, .entry:not(.off) .entry-check')) b.disabled = a.busy;
    renderArchiveBar();
  }

  $('archive-all').addEventListener('change', (e) => {
    const a = state.archive;
    if (!a) return;
    a.picked = e.target.checked ? pickAll(a.rows) : new Set();
    for (const box of $('archive-list').querySelectorAll('.entry:not(.off) .entry-check')) box.checked = e.target.checked;
    renderArchiveBar();
  });
  $('archive-download').addEventListener('click', () => {
    const a = state.archive;
    if (a) unpack(a.rows.filter((r) => r.state === 'ok' && a.picked.has(r.name)).map((r) => r.name));
  });
  $('archive-stop').addEventListener('click', () => {
    const a = state.archive;
    if (!a?.busy) return;
    a.token++;
    a.busy = false;
    stopJobs();
    a.status = a.saving ? 'Stopped. Files already extracted remain in the destination.' : 'Stopped. Nothing was saved.';
    renderArchive();
  });
  $('archive-close').addEventListener('click', () => {
    const id = state.archive?.id;
    closeArchive();
    // Back to the archive's Open button, so keyboard focus isn't lost.
    const at = state.files.findIndex((f) => f.id === id);
    ($('file-list').children[at]?.querySelector('.open') ?? $('file-input')).focus();
  });
  $('make-zip').addEventListener('click', () => zipFiles());
  $('archive-extract').addEventListener('click', extractToFolder);
  for (const id of ['nav-archive', 'open-archive']) {
    $(id).addEventListener('click', () => {
      if (!video.busy) $('archive-input').click();
    });
  }
  $('archive-input').addEventListener('change', (event) => {
    addFiles([...event.target.files]);
    event.target.value = '';
  });

  // Pack only the explicit selection. Folder picks can hold thousands of files, so skip
  // per-file conversion previews and read their bytes in the archive worker.
  $('zip-folder').hidden = !('webkitdirectory' in $('folder-input'));
  for (const [button, input] of [['new-zip', 'zip-input'], ['zip-folder', 'folder-input']]) {
    $(button).addEventListener('click', () => $(input).click());
    $(input).addEventListener('change', (event) => {
      const folder = input === 'folder-input';
      const files = [...event.target.files].map((file) => ({
        name: folder ? file.webkitRelativePath : file.name, file, size: file.size,
      }));
      event.target.value = '';
      zipFiles(files, folder);
    });
  }

  // ----- wiring -----

  $('file-input').addEventListener('change', (e) => {
    addFiles([...e.target.files]);
    e.target.value = '';
  });
  $('convert').addEventListener('click', run);
  $('clear-files').addEventListener('click', () => {
    state.files = [];
    closeArchive();
    renderFiles();
    renderTargets();
    $('file-input').focus();
  });
  $('clear-results').addEventListener('click', clearResults);

  const drop = $('drop');
  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
    depth++;
    ($('video-panel').hidden ? drop : $('video-drop')).classList.add('over');
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) for (const zone of [drop, $('video-drop')]) zone.classList.remove('over');
  });
  window.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.types ?? [])].includes('Files')) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    depth = 0;
    drop.classList.remove('over');
    $('video-drop').classList.remove('over');
    addFiles([...e.dataTransfer.files]);
  });

  // Paste: files (a copied picture) or text. Typing into an option box pastes as normal.
  document.addEventListener('paste', (e) => {
    if (e.target.closest?.('input, textarea, select')) return;
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length) {
      e.preventDefault();
      addFiles(files.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `pasted-${i + 1}.${KINDS[detectKindFromType(f.type)]?.exts[0] ?? 'bin'}`, { type: f.type }))));
      return;
    }
    const text = e.clipboardData?.getData('text/plain');
    if (text) {
      e.preventDefault();
      addFiles([new File([text], pastedName(text), { type: 'text/plain' })]);
    }
  });

  const choose = () => $('video-panel').hidden ? $('file-input').click() : video.choose();

  const blank = el('div', { class: 'flight' });
  for (const key of Object.keys(FLAPS)) {
    const cell = el('span', { class: `flaps file-${key}` });
    setFlaps(cell, key === 'name' ? 'Waiting for files' : '', FLAPS[key]);
    blank.append(cell);
  }
  $('flights-empty').append(blank, blank.cloneNode(true), blank.cloneNode(true));
  for (const tile of $('flights-empty').querySelectorAll('.flight + .flight i')) tile.textContent = ' ';

  renderStats();
  renderMap(choose);
  showTool();
  renderBelt();
  renderMachine();
  fetch('/health', { headers: { accept: 'application/json' } })
    .then((r) => r.json())
    .then((h) => {
      if (!h.version) return;
      $('version').textContent = `v${h.version}`;
    })
    .catch(() => {});
  import('./pwa.js').then((m) => m.initPwa({ onArchive: (file) => addFiles([file]) })).catch(() => {});
}

// Only for naming a pasted picture: several kinds share application/octet-stream, so only image
// types (which are unique) are mapped.
function detectKindFromType(type) {
  return Object.keys(KINDS).find((k) => KINDS[k].group === 'image' && KINDS[k].mime === type) ?? 'any';
}

// ---------- the numbers, the families and the map (all from the registry) ----------

function renderStats() {
  const $ = (id) => document.getElementById(id);
  const map = formatMap();
  const formats = map.flatMap((f) => f.kinds).filter((k) => k.id !== 'any');
  $('stat-conversions').textContent = String(CONVERTERS.length);
  $('stat-formats').textContent = String(formats.length);
  $('stat-max').textContent = formatBytes(MAX_FILE_BYTES);
  $('family-nav').replaceChildren(...map.map((f) => {
    const a = el('a', { class: `f-${f.family}`, href: `#fam-${f.family}` });
    a.append(icon(FAMILY_ICON[f.family]), el('span', { text: f.label }));
    a.setAttribute('aria-label', `${f.label}: ${f.kinds.length} formats`);
    return a;
  }));
}

/** "PNG image" already says PNG; "Excel workbook" gets "XLSX, " in front (the name says what's on the chip). */
function chipName(k) {
  return k.label.toUpperCase().includes(k.name) ? k.label : `${k.name}, ${k.label}`;
}

function renderMap(choose) {
  const $ = (id) => document.getElementById(id);
  const board = $('board');
  const byId = new Map();
  for (const fam of formatMap()) {
    const title = el('h3', { class: 'family-title', id: `fam-${fam.family}` });
    title.append(icon(FAMILY_ICON[fam.family]), el('span', { text: fam.label }), el('small', { text: `${fam.kinds.length} formats` }));
    const chips = el('div', { class: 'chips' });
    for (const k of fam.kinds) {
      byId.set(k.id, { ...k, family: fam.family });
      const b = el('button', { type: 'button', class: `fmt f-${fam.family}`, text: k.name, title: k.label });
      b.dataset.kind = k.id;
      b.setAttribute('aria-pressed', 'false');
      b.setAttribute('aria-label', chipName(k));
      chips.append(b);
    }
    board.append(el('div', { class: `family f-${fam.family}` }, title, chips));
  }

  let pinned = null;
  let shown;
  function show(kind) {
    if (kind === shown) return;
    shown = kind;
    const info = kind ? byId.get(kind) : null;
    const lit = new Set(info?.formats ?? []);
    board.classList.toggle('focused', Boolean(info));
    for (const b of board.querySelectorAll('.fmt')) {
      b.classList.toggle('src', b.dataset.kind === kind);
      b.classList.toggle('lit', b.dataset.kind !== kind && lit.has(b.dataset.kind));
    }
    renderReadout(info);
  }

  function renderReadout(info) {
    const box = $('readout');
    box.replaceChildren();
    box.classList.toggle('idle', !info);
    if (!info) {
      box.append(
        el('p', { class: 'readout-big', text: '?' }),
        el('p', { class: 'readout-lede', text: "Pick a format and I'll show you every way out of it. Hovering works too." }),
      );
      const legend = el('ul', { class: 'legend', 'aria-label': 'Families' });
      for (const fam of formatMap()) legend.append(el('li', { class: `f-${fam.family}` }, el('span', { class: 'dot' }), el('span', { text: fam.label }), el('b', { class: 'mono', text: String(fam.kinds.length) })));
      box.append(legend);
      return;
    }
    box.append(
      el('div', { class: 'readout-head' },
        el('p', { class: `readout-big f-${info.family}`, text: info.name }),
        el('p', { class: 'readout-label' }, el('span', { text: info.id === 'any' ? 'Any file at all' : info.label.toUpperCase() === info.name ? `${FAMILY_LABEL[info.family]} file` : info.label }), el('span', { class: 'readout-count', text: `${info.count} ${info.count === 1 ? 'way' : 'ways'} out` }))),
    );
    box.append(el('p', { class: 'readout-sub', text: 'Turns into' }));
    const outs = el('ul', { class: 'outs', 'aria-label': `${info.label} turns into` });
    for (const k of info.formats) {
      const li = el('li', { class: `out f-${familyOf(k)}`, title: KINDS[k].label });
      li.append(el('span', { class: 'dot', 'aria-hidden': 'true' }), document.createTextNode(shortName(k)));
      outs.append(li);
    }
    box.append(outs);
    if (info.tools.length) {
      box.append(el('p', { class: 'readout-sub', text: 'Also' }));
      box.append(el('ul', { class: 'tools' }, ...info.tools.map((t) => el('li', { text: t }))));
    }
    const go = el('button', { type: 'button', class: 'ghost-btn readout-go' }, icon('i-upload'), el('span', { text: info.id === 'any' ? 'Got a file? Bring it' : `${info.name} in hand? Bring it` }));
    go.addEventListener('click', choose);
    box.append(go);
  }

  board.addEventListener('click', (e) => {
    const b = e.target.closest('.fmt');
    if (!b) return;
    pinned = pinned === b.dataset.kind ? null : b.dataset.kind;
    for (const x of board.querySelectorAll('.fmt')) x.setAttribute('aria-pressed', String(x.dataset.kind === pinned));
    shown = undefined;
    show(pinned);
    const info = byId.get(pinned);
    $('map-live').textContent = info
      ? `${info.label}: ${info.count} ways out. Turns into ${info.formats.map(shortName).join(', ')}${info.tools.length ? `, plus ${info.tools.join(', ')}` : ''}.`
      : 'Nothing picked.';
  });
  // Hover previews (a mouse only: on a touch screen a tap is a pick); leaving shows the pick again.
  board.addEventListener('pointerover', (e) => {
    const b = e.target.closest('.fmt');
    if (b && e.pointerType === 'mouse') show(b.dataset.kind);
  });
  board.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') show(pinned); });
  board.addEventListener('focusin', (e) => {
    const b = e.target.closest('.fmt');
    if (b && b.matches(':focus-visible')) show(b.dataset.kind);
  });
  board.addEventListener('focusout', (e) => { if (!board.contains(e.relatedTarget)) show(pinned); });
  show(null);
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main, { once: true });
  else main();
}
