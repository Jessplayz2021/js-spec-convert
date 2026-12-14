// JS SPEC // CONVERT - the page. Files are read, converted and saved here, in the browser: nothing
// is ever sent to the server (it has no route that would take a file). Everything the page shows
// is built with textContent, never innerHTML, so a file's name or contents can't become markup.
//
// The flow: 1 add files (drop, choose, paste) -> 2 pick what to convert them to, with options ->
// 3 download each result, share it (phone), or download them all as one .zip.
// The pure helpers at the top are exported for tests/app.test.mjs; main() only runs in a browser.

import { KINDS, GROUPS, MAX_FILE_BYTES, convert, detectKind, formatBytes, makeInput, readOptions, decodeText, safeName, extensionOf, baseName } from './convert/core.js';
import { CONVERTERS, convertersFor, readableKinds, converterById } from './convert/index.js';

const OPTIONS_KEY = 'convert.options.v1';
const LAST_TARGET_KEY = 'convert.lastTarget.v1';
const HEAD_BYTES = 65536;
const PREVIEW_TEXT = 1200;
const GROUP_LABEL = Object.freeze({ image: 'Images', data: 'Data', text: 'Text and documents' });
const GROUP_ICON = Object.freeze({ image: 'i-image', data: 'i-table', text: 'i-doc' });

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

/** Each group's conversions as plain sentences for "What it can do". */
export function catalogue(list = CONVERTERS) {
  return GROUPS.map((g) => {
    const byTo = new Map();
    for (const c of list.filter((x) => x.group === g)) {
      const froms = c.from.map((k) => (k === 'any' ? 'any file' : KINDS[k].exts[0]?.toUpperCase() ?? KINDS[k].label));
      const to = KINDS[c.to].exts[0]?.toUpperCase() ?? c.label;
      byTo.set(to, new Set([...(byTo.get(to) ?? []), ...froms]));
    }
    const lines = [...byTo].map(([to, froms]) => `${[...froms].join(', ')} → ${to}`);
    return { group: g, label: GROUP_LABEL[g], lines, count: list.filter((x) => x.group === g).length };
  });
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
    nextId: 1,
  };
  // Image converters draw through this (public/convert/image-env.js), loaded the first time it's needed.
  let imageEnv = null;

  // ----- files -----

  async function addFiles(list) {
    for (const file of list) {
      const entry = { id: state.nextId++, file, name: safeName(file.name || 'file'), size: file.size, kind: 'any', asKind: null, error: null };
      if (file.size > MAX_FILE_BYTES) entry.error = `Too big: ${formatBytes(file.size)}. The most is ${formatBytes(MAX_FILE_BYTES)}.`;
      else {
        try {
          const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
          entry.kind = detectKind(entry.name, head);
        } catch {
          entry.error = 'This file couldn\'t be read.';
        }
      }
      state.files.push(entry);
    }
    renderFiles();
    renderTargets();
  }

  function renderFiles() {
    const list = $('file-list');
    list.replaceChildren();
    const kinds = readableKinds();
    for (const f of state.files) {
      const node = $('file-item').content.firstElementChild.cloneNode(true);
      const kind = f.asKind ?? f.kind;
      node.classList.add(`g-${KINDS[kind].group}`);
      if (f.error) node.classList.add('bad');
      node.querySelector('.file-ico use').setAttribute('href', `#${f.error ? 'i-warn' : GROUP_ICON[KINDS[kind].group] ?? 'i-file'}`);
      node.querySelector('.file-name').textContent = f.name;
      node.querySelector('.file-name').title = f.name;
      node.querySelector('.file-meta').textContent = f.error ?? `${formatBytes(f.size)} · ${KINDS[f.kind].label}${f.asKind ? `, read as ${KINDS[f.asKind].label}` : ''}`;
      const select = node.querySelector('.kind-select');
      if (f.error) select.closest('label').hidden = true;
      const options = kinds.includes(f.kind) ? kinds : [f.kind, ...kinds];
      for (const k of options) select.append(el('option', { value: k, text: KINDS[k].label, selected: k === kind }));
      select.setAttribute('aria-label', `Read ${f.name} as`);
      select.addEventListener('change', () => {
        f.asKind = select.value === f.kind ? null : select.value;
        renderFiles();
        renderTargets();
      });
      const remove = node.querySelector('.remove');
      remove.setAttribute('aria-label', `Remove ${f.name}`);
      remove.addEventListener('click', () => {
        const at = state.files.indexOf(f);
        state.files.splice(at, 1);
        renderFiles();
        renderTargets();
        // Keep keyboard focus in the list (or on the drop zone when it's empty).
        const buttons = $('file-list').querySelectorAll('.remove');
        (buttons[Math.min(at, buttons.length - 1)] ?? $('file-input')).focus();
      });
      list.append(node);
    }
    $('clear-files').hidden = state.files.length === 0;
  }

  // ----- targets and options -----

  const usable = () => state.files.filter((f) => !f.error);

  function renderTargets() {
    const files = usable();
    $('target-panel').hidden = state.files.length === 0;
    const kinds = [...new Set(files.map((f) => f.asKind ?? f.kind))];
    const list = commonConverters(kinds);
    const box = $('targets');
    box.replaceChildren();
    const empty = $('target-empty');
    empty.hidden = list.length > 0 || files.length === 0;
    if (!list.length && files.length) {
      empty.textContent = kinds.length > 1
        ? `These files have nothing in common to convert to (${kinds.map((k) => KINDS[k].label).join(', ')}). Convert them in separate batches.`
        : `CONVERT can't convert ${KINDS[kinds[0]].label} files yet. If it's really another kind, pick it under the file's name.`;
    }
    if (!list.some((c) => c.id === state.targetId)) {
      const last = readStore(LAST_TARGET_KEY, {})[kinds.join(',')];
      state.targetId = list.some((c) => c.id === last) ? last : null;
    }
    for (const g of groupConverters(list)) {
      const row = el('div', { class: 'target-row' });
      for (const c of g.items) {
        const btn = el('button', { type: 'button', class: 'target', role: 'radio', text: c.label, title: c.hint });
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
    $('convert-label').textContent = c ? `Convert ${files.length === 1 ? '1 file' : `${files.length} files`} to ${c.label}` : 'Convert';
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

  function saveOptions() {
    const c = converterById(state.targetId);
    if (!c) return;
    state.store[c.id] = formValues(c);
    writeStore(OPTIONS_KEY, state.store);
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
      state.results.unshift(result);
      renderResults();
      // Let the page breathe between big files.
      await new Promise((r) => setTimeout(r, 0));
    }
    status.textContent = failed
      ? `Converted ${done} of ${files.length}. ${failed === 1 ? '1 file' : `${failed} files`} couldn't be converted: see below.`
      : `Converted ${done === 1 ? '1 file' : `${done} files`} to ${c.label}.`;
    state.busy = false;
    renderOptions();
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

  // ----- wiring -----

  $('file-input').addEventListener('change', (e) => {
    addFiles([...e.target.files]);
    e.target.value = '';
  });
  $('convert').addEventListener('click', run);
  $('clear-files').addEventListener('click', () => {
    state.files = [];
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
    drop.classList.add('over');
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) drop.classList.remove('over');
  });
  window.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.types ?? [])].includes('Files')) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    depth = 0;
    drop.classList.remove('over');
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

  renderCatalogue();
  fetch('/health', { headers: { accept: 'application/json' } })
    .then((r) => r.json())
    .then((h) => { $('version').textContent = h.version ? `v${h.version}` : ''; })
    .catch(() => {});
  import('./pwa.js').then((m) => m.initPwa()).catch(() => {});
}

// Only for naming a pasted picture: several kinds share application/octet-stream, so only image
// types (which are unique) are mapped.
function detectKindFromType(type) {
  return Object.keys(KINDS).find((k) => KINDS[k].group === 'image' && KINDS[k].mime === type) ?? 'any';
}

function renderCatalogue() {
  const box = document.getElementById('catalogue');
  box.replaceChildren();
  for (const g of catalogue()) {
    const card = el('div', { class: `cat g-${g.group}` });
    const h = el('h3');
    h.append(icon(GROUP_ICON[g.group]), document.createTextNode(`${g.label} (${g.count})`));
    card.append(h);
    for (const line of g.lines) card.append(el('p', { text: line }));
    box.append(card);
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main, { once: true });
  else main();
}
