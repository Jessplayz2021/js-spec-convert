// The initial view includes every file. Folder paths end with '/' so 'logs/' never
// matches 'logs-old/'. Keep the original rows and checkboxes, including hidden picks.
import { pickAll } from './archive-view.js';

export function archiveView(rows, folder, search) {
  const query = search.trim().toLowerCase();
  const visible = new Set();
  const children = new Set();
  for (const row of rows) {
    if (!row.folder.startsWith(folder) || (query && !row.name.toLowerCase().includes(query))) continue;
    visible.add(row);
    const rest = row.folder.slice(folder.length);
    if (rest) children.add(rest.slice(0, rest.indexOf('/')));
  }
  return { visible, children: [...children].sort(), filtered: Boolean(folder || query) };
}

export function viewSummary(rows, picked, view) {
  const count = view.visible.size;
  const hidden = rows.filter((r) => !view.visible.has(r) && picked.has(r.name)).length;
  const shown = count ? `Showing ${count.toLocaleString('en-GB')} of ${rows.length.toLocaleString('en-GB')} files` : 'No matching files';
  return hidden ? `${shown} · ${hidden.toLocaleString('en-GB')} selected outside this view` : shown;
}

export function createArchiveTools($, refreshSelection) {
  const search = $('archive-search');
  const path = $('archive-path');
  const children = $('archive-children');
  const only = $('archive-only');
  const reset = $('archive-reset');
  const list = $('archive-list');
  let archive, folder, view;

  function folderButton(label, target) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dir = 'auto';
    button.textContent = label;
    button.addEventListener('click', () => {
      folder = target;
      filter();
      path.lastElementChild.focus();
    });
    return button;
  }

  function breadcrumbs() {
    const parts = folder.split('/').filter(Boolean);
    const current = document.createElement('span');
    current.textContent = parts.pop() ?? 'All files';
    current.dir = 'auto';
    current.tabIndex = -1;
    current.setAttribute('aria-current', 'location');
    path.replaceChildren();
    if (folder) {
      path.append(folderButton('All files', ''));
      let target = '';
      for (const part of parts) {
        target += part + '/';
        path.append(folderButton(part, target));
      }
    }
    path.append(current);
  }

  function sync(a) {
    if (!a || a !== archive || !view) return;
    $('archive-showing').textContent = view.filtered ? viewSummary(a.rows, a.picked, view) : '';
    only.disabled = a.busy || ![...view.visible].some((r) => r.state === 'ok');
  }

  function filter() {
    if (!archive) return;
    view = archiveView(archive.rows, folder, search.value);
    archive.rows.forEach((row, i) => { list.children[i].hidden = !view.visible.has(row); });
    list.scrollTop = 0;
    reset.hidden = only.hidden = !view.filtered;
    $('archive-folders').hidden = !folder && !view.children.length;
    breadcrumbs();
    children.replaceChildren(...view.children.map((name) => {
      const button = folderButton(name, folder + name + '/');
      button.className = 'ghost-btn';
      button.title = folder + name + '/';
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const use = document.createElementNS(icon.namespaceURI, 'use');
      use.setAttribute('href', '#i-folder');
      icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('class', 'ico');
      icon.append(use);
      button.prepend(icon);
      return button;
    }));
    sync(archive);
  }

  search.addEventListener('input', filter);
  reset.addEventListener('click', () => {
    folder = search.value = '';
    filter();
    search.focus();
  });
  only.addEventListener('click', () => {
    if (!archive || archive.busy) return;
    archive.picked = pickAll([...view.visible]);
    archive.rows.forEach((row, i) => {
      list.children[i].querySelector('.entry-check').checked = archive.picked.has(row.name);
    });
    refreshSelection();
  });

  function open(a) {
    archive = a;
    folder = search.value = '';
    view = null;
    path.replaceChildren();
    children.replaceChildren();
    $('archive-tools').hidden = !a?.rows.length;
    if (a?.rows.length) filter();
  }

  return { open, sync };
}
