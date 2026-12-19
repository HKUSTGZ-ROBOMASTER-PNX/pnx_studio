// Symbols sidebar: global variables from the ELF's DWARF info, searchable,
// with quick actions to watch or plot. Works offline (ELF only) and online.
import { h, icon, iconButton, hex, basename, debounce } from '../lib/dom.js';
import { isScalar, isAggregate, scalarMembers, parseVariableList, resolveVariableList, searchCatalog, variableKey } from '../lib/variables.js';
import { workspace } from '../workspace.js';
import { bus } from '../lib/emitter.js';
import { session } from '../session.js';
import { connectionProfile } from './connection.js';
import { notify, menu } from '../shell.js';
import { t } from '../i18n.js';

const host = window.host;
export const VAR_MIME = 'application/x-studio-var';

let offline = { elf: null, catalog: [] };
let offlineRequest = 0;
let pendingSymbols;

export function clearOfflineSymbols() {
  offlineRequest++;
  pendingSymbols = null;
  offline = { elf: null, catalog: [] };
  bus.emit('symbols:offline', offline);
}

export { isScalar, isAggregate };
export function currentCatalog() { return session.connected ? session.catalog : offline.catalog; }
export function searchVariables(query, limit = 300, options = {}) {
  return searchCatalog(currentCatalog(), query, limit, options);
}

export async function chooseElf() {
  const project = workspace.root;
  const elf = await host.dialog.openFile({ title: t('Choose firmware'), defaultPath: workspace.root || undefined, filters: [{ name: 'ELF', extensions: ['elf', 'axf', 'out'] }] });
  if (project !== workspace.root) return;
  if (elf) bus.emit('elf:selected', elf);
  return elf;
}

let dismissPicker;
export function pickVariable(anchor, onPick, options = {}) {
  dismissPicker?.();
  const { multiple, exclude = [], maxItems = Infinity } = options;
  const excluded = new Set(exclude);
  const selected = new Map();
  let results = [], cursor = 0, rangeStart = null, closed = false, imported = null, review = null;
  const placeholder = t(multiple ? 'Search or paste variable names' : 'Search variables…');
  const input = h('input', { type: 'search', placeholder, spellcheck: false, 'aria-label': placeholder });
  const list = h('div', { class: 'picker-list' });
  const feedback = h('div', { class: 'picker-feedback muted', role: 'status', hidden: true });
  const submit = item => {
    if (closed || (!selected.size && !item)) return;
    const value = multiple ? (selected.size ? [...selected.values()] : [item]) : item;
    if (multiple && value.length > maxItems) return;
    if (options.canPick && !options.canPick(value)) return;
    close();
    onPick(value);
  };
  const addButton = multiple ? h('button', { class: 'btn small primary', disabled: true, onclick: () => submit() }) : null;
  const leaveReview = () => {
    if (!review) return;
    input.value = review.query;
    input.placeholder = placeholder;
    imported = review.imported;
    review = null;
  };
  const inspect = h('button', { class: 'btn small picker-review', onclick: () => {
    if (review) leaveReview();
    else {
      review = { query: input.value, imported };
      input.placeholder = t('Filter selection');
      input.value = '';
      imported = null;
    }
    render();
    input.focus();
  } });
  const clear = h('button', { class: 'btn small ghost', onclick: () => { selected.clear(); leaveReview(); render(); input.focus(); } }, t('Clear selection'));
  const all = h('button', { class: 'btn small', onclick: () => {
    for (const item of results) selected.set(variableKey(item), item);
    render();
  } }, t('Select visible'));
  const updateButton = () => {
    if (!multiple) return;
    inspect.hidden = clear.hidden = !selected.size;
    inspect.textContent = t(review ? 'All variables' : 'Selected only');
    inspect.setAttribute('aria-pressed', String(!!review));
    addButton.disabled = !selected.size || selected.size > maxItems;
    addButton.textContent = t('Add selected ({n})', { n: selected.size });
    all.disabled = !results.length;
    all.hidden = !!review;
    const over = selected.size - maxItems;
    feedback.textContent = over > 0 ? t('Deselect {n} to fit this plot.', { n: over }) : feedback.dataset.hint;
    feedback.classList.toggle('over-limit', over > 0);
    feedback.hidden = !feedback.textContent;
  };

  const setCursor = index => {
    list.children[cursor]?.classList.remove('current');
    cursor = Math.max(0, Math.min(index, results.length - 1));
    const row = list.children[cursor];
    if (results.length) { row?.classList.add('current'); row?.scrollIntoView({ block: 'nearest' }); }
  };
  const toggle = (index, checked, shift) => {
    const from = shift && rangeStart !== null ? rangeStart : index;
    for (let i = Math.min(from, index); i <= Math.max(from, index); i++) {
      const item = results[i];
      if (checked) selected.set(variableKey(item), item); else selected.delete(variableKey(item));
      list.children[i].querySelector('input').checked = checked;
    }
    rangeStart = index;
    if (review) {
      if (!selected.size) leaveReview();
      render(index);
      input.focus();
    } else {
      setCursor(index);
      updateButton();
    }
  };
  const render = (index = 0) => {
    if (closed) return;
    rangeStart = null;
    const catalog = currentCatalog();
    const filter = input.value.trim().toLowerCase().split(/\s+/);
    const found = review
      ? [...selected.values()].filter(item => filter.every(word => variableKey(item).toLowerCase().includes(word)))
      : imported?.items || searchVariables(input.value, 121 + excluded.size, options);
    const available = found.filter(item => !excluded.has(variableKey(item)));
    results = available.slice(0, 120);
    const message = !catalog.length ? t('No symbols — choose an ELF or connect first') : found.length ? t('Already added') : t('No match');
    list.replaceChildren(...(results.length ? results.map((item, i) => {
      const key = variableKey(item);
      const checkbox = multiple ? h('input', { type: 'checkbox', checked: selected.has(key),
        onclick: event => toggle(i, event.currentTarget.checked, event.shiftKey) }) : null;
      return h(multiple ? 'label' : 'button', {
        class: `picker-item${multiple ? ' picker-multi-item' : ''}`, title: key,
        onclick: multiple ? undefined : () => submit(item),
      }, checkbox, h('span', { class: 'mono' }, key), h('span', { class: 'muted' }, item.typeName || ''));
    }) : [h('div', { class: 'tree-msg muted' }, message,
      !catalog.length && !session.connected ? h('button', { class: 'btn small', onclick: async () => {
        close();
        try {
          const elf = await chooseElf();
          if (elf) await loadOfflineSymbols(elf);
          if (anchor.isConnected && !dismissPicker && !session.connected && (!elf || offline.elf === elf)) pickVariable(anchor, onPick, options);
        } catch (error) { notify(error.message, 'error'); }
      } }, t('Load symbols from ELF')) : null)]));
    feedback.dataset.hint = imported?.missing.length
      ? t('Unmatched ({n}): {names}', { n: imported.missing.length, names: imported.missing.slice(0, 6).join(', ') })
      : available.length > results.length ? t('Showing the first {n}. Narrow your search.', { n: results.length }) : '';
    if (multiple) updateButton();
    else { feedback.textContent = feedback.dataset.hint; feedback.hidden = !feedback.textContent; }
    setCursor(index);
  };
  const importNames = text => {
    if (closed) return;
    try {
      const matched = resolveVariableList(currentCatalog(), parseVariableList(text), options);
      leaveReview();
      imported = matched;
      for (const item of imported.items) if (!excluded.has(variableKey(item))) selected.set(variableKey(item), item);
      input.value = '';
      render();
    } catch (error) { notify(error.message, 'error'); }
  };
  const loadFile = async () => {
    try {
      const file = await host.dialog.openFile({ title: t('Import variables'), filters: [{ name: 'TXT / CSV / TSV / JSON', extensions: ['txt','csv','tsv','json'] }] });
      if (!file) return;
      if (/\.(csv|tsv)$/i.test(file)) {
        const part = await host.fs.readRecording(file, 0);
        // Import just the channel names even from a multi-gigabyte recording.
        if (/^\s*"?(?:time(?:stamp)?|时间)(?:_[mun]?s)?"?\s*[,;\t，；]/i.test(part.text)) {
          importNames(part.text.split('\n', 1)[0]);
          return;
        }
      }
      importNames((await host.fs.readText(file)).text);
    } catch (error) { notify(error.message, 'error'); }
  };
  const box = h('div', { class: 'menu picker', role: 'dialog', 'aria-label': t('Variables') },
    h('div', { class: 'row picker-search' }, input, multiple ? iconButton('import', t('Import variables'), loadFile) : null),
    feedback, list, multiple ? h('div', { class: 'picker-footer' }, all, inspect, clear, h('span', { class: 'grow' }), addButton) : null);
  function place() {
    const rect = anchor.getBoundingClientRect();
    const width = box.offsetWidth;
    box.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    // Keep the search field in place as results and feedback shrink or grow.
    const below = window.innerHeight - rect.bottom - 12;
    const top = below >= 280 ? rect.bottom + 4 : Math.max(8, Math.min(rect.top - box.offsetHeight - 4, window.innerHeight - 330));
    box.style.top = `${top}px`;
    box.style.maxHeight = `${window.innerHeight - top - 8}px`;
  }
  const offs = [session.on('catalog', () => close()), bus.on('symbols:offline', () => close())];
  const close = () => {
    if (closed) return;
    closed = true;
    box.remove();
    offs.forEach(off => off());
    document.removeEventListener('mousedown', outside, true);
    window.removeEventListener('resize', place);
    dismissPicker = undefined;
  };
  dismissPicker = close;
  const outside = event => {
    if (!box.contains(event.target) && [...document.querySelectorAll('#overlay .backdrop, #overlay .menu')].at(-1) === box) close();
  };
  input.addEventListener('input', () => { imported = null; render(); });
  if (multiple) input.addEventListener('paste', event => {
    const text = event.clipboardData.getData('text/plain');
    if (/[\n\r,;\t，；]/.test(text) || text.trim().startsWith('[')) { event.preventDefault(); importNames(text); }
  });
  box.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); anchor.focus?.(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setCursor(cursor + (event.key === 'ArrowDown' ? 1 : -1));
      input.focus();
    } else if (event.key === 'Enter' && event.target.tagName !== 'BUTTON') {
      event.preventDefault();
      if (event.shiftKey && multiple) list.children[cursor]?.querySelector('input')?.click();
      else submit(results[cursor]);
    }
  });
  document.getElementById('overlay').append(box);
  render();
  place();
  document.addEventListener('mousedown', outside, true);
  window.addEventListener('resize', place);
  input.focus();
  return close;
}

export function pickVariables(anchor, onPick, options = {}) { return pickVariable(anchor, onPick, { ...options, multiple: true }); }

export async function loadOfflineSymbols(elf) {
  if (!elf || offline.elf === elf) return;
  if (pendingSymbols?.elf === elf) return pendingSymbols.promise;
  if (offline.elf) clearOfflineSymbols();
  const request = ++offlineRequest;
  const promise = Promise.resolve().then(() => host.elf.inspect(elf)).then(catalog => {
    if (request !== offlineRequest) return;
    offline = { elf, catalog: Array.isArray(catalog) ? catalog : [] };
    bus.emit('symbols:offline', offline);
  }).catch(error => {
    if (request === offlineRequest) notify(`${t('Could not read symbols')}: ${error.message}`, 'error');
  }).finally(() => { if (request === offlineRequest) pendingSymbols = null; });
  pendingSymbols = { elf, promise };
  return promise;
}

export function createSymbols() {
  const search = h('input', { type: 'search', placeholder: t('Filter variables'), spellcheck: false });
  const source = h('div', { class: 'symbols-source muted' });
  const tree = h('div', { class: 'tree symbol-tree' });
  const rows = h('div', { class: 'symbol-rows' });
  const viewport = h('div', { class: 'symbol-viewport' }, rows);
  const ROW_HEIGHT = 26;
  let model = [], start = -1, end = -1, sorted = [], lastCatalog;
  const expanded = new Set();

  const row = (item, depth) => {
    const scalar = isScalar(item);
    const hasChildren = item.children?.length > 0;
    const el = h('div', {
      class: 'tree-row var-row', style: { paddingLeft: `${8 + depth * 14}px` }, draggable: scalar || hasChildren,
      title: `${item.expression || item.name}\n${item.typeName}${item.address != null ? ` @ ${hex(item.address)}` : ''}`,
      ondragstart: event => { event.dataTransfer.setData(VAR_MIME, JSON.stringify(item)); event.dataTransfer.effectAllowed = 'copy'; },
      oncontextmenu: event => { event.preventDefault(); if (scalar || hasChildren) rowMenu({ x: event.clientX, y: event.clientY }, item, scalar); },
    },
    hasChildren ? icon(expanded.has(item.id) ? 'chevronDown' : 'chevronRight', 'twisty') : h('span', { class: 'twisty-spacer' }),
    h('span', { class: 'name mono' }, depth ? item.name : (item.expression || item.name)),
    h('span', { class: 'type faint' }, item.typeName),
    scalar ? h('span', { class: 'row-actions', ondragstart: event => event.preventDefault(), ondblclick: event => event.stopPropagation() },
      iconButton('eye', t('Add to watch'), event => { event.stopPropagation(); bus.emit('watch:add', item); }, { class: 'small' }),
      iconButton('chart', t('Plot'), event => { event.stopPropagation(); bus.emit('plot:add', item); }, { class: 'small' }))
      : hasChildren ? h('span', { class: 'row-actions', ondragstart: event => event.preventDefault(), ondblclick: event => event.stopPropagation() },
        iconButton('eye', t('Add to watch'), event => { event.stopPropagation(); bus.emit('watch:add', item); }, { class: 'small' }),
        iconButton('chart', t('Plot all members'), event => { event.stopPropagation(); bus.emit('plot:add-many', scalarMembers([item])); }, { class: 'small' })) : null);
    if (hasChildren) el.onclick = () => { expanded.has(item.id) ? expanded.delete(item.id) : expanded.add(item.id); render(); };
    else if (scalar) el.ondblclick = () => bus.emit('watch:add', item);
    return el;
  };

  const rowMenu = (at, item, scalar) => menu(at, [
    { label: t('Add to watch'), icon: 'eye', run: () => bus.emit('watch:add', item) },
    scalar ? { label: t('Plot in active chart'), icon: 'chart', run: () => bus.emit('plot:add', item) }
      : { label: t('Plot all members'), icon: 'chart', run: () => bus.emit('plot:add-many', scalarMembers([item])) },
    { label: t('Plot on new tab'), icon: 'chartAdd', run: () => bus.emit('plot:new-many', scalarMembers([item])) },
    item.address != null ? { label: t('Show in memory view'), icon: 'memory', run: () => bus.emit('memory:show', { address: item.address, length: 64 }) } : null,
    '-',
    { label: t('Copy expression'), icon: 'link', run: () => navigator.clipboard.writeText(item.expression || item.name) },
  ].filter(Boolean));

  // Keep only the visible DOM rows, even with hundreds of thousands of DWARF
  // descriptors. The model contains references, never copies of subtrees.
  const paint = () => {
    const first = Math.max(0, Math.floor(tree.scrollTop / ROW_HEIGHT) - 8);
    const last = Math.min(model.length, Math.ceil((tree.scrollTop + tree.clientHeight) / ROW_HEIGHT) + 8);
    if (first === start && last === end) return;
    start = first;
    end = last;
    rows.style.top = `${start * ROW_HEIGHT}px`;
    rows.replaceChildren(...model.slice(start, end).map(({ item, depth }) => row(item, depth)));
  };
  const render = () => {
    start = end = -1;
    model = [];
    const catalog = currentCatalog();
    source.textContent = session.connected ? t('{n} globals · live target', { n: catalog.length }) : offline.elf ? t('{n} globals · {file} (offline)', { n: catalog.length, file: basename(offline.elf) }) : '';
    const query = search.value.trim();
    if (catalog !== lastCatalog) {
      sorted = [...catalog].sort((a, b) => variableKey(a).localeCompare(variableKey(b)));
      lastCatalog = catalog;
      expanded.clear();
      tree.scrollTop = 0;
    }
    if (!catalog.length) {
      tree.replaceChildren(h('div', { class: 'empty-pane' },
        session.connected ? h('p', { class: 'muted' }, t('No symbols in the connected target.')) :
          h('button', { class: 'btn', onclick: chooseElf }, icon('file'), t('Load symbols from ELF'))));
      return;
    }
    const walk = (items, depth) => {
      for (const item of items) {
        model.push({ item, depth });
        if (!query && item.children?.length && expanded.has(item.id)) walk(item.children, depth + 1);
      }
    };
    walk(query ? searchVariables(query, Infinity) : sorted, 0);
    if (!model.length) { tree.replaceChildren(h('div', { class: 'tree-msg muted' }, t('No match'))); return; }
    if (tree.firstChild !== viewport) tree.replaceChildren(viewport);
    viewport.style.height = `${model.length * ROW_HEIGHT}px`;
    paint();
  };

  tree.addEventListener('scroll', paint, { passive: true });
  new ResizeObserver(paint).observe(tree);
  search.addEventListener('input', debounce(() => { tree.scrollTop = 0; render(); }, 70));
  search.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || !search.value.trim()) return;
    const item = searchVariables(search.value, 1)[0];
    if (item) bus.emit(event.shiftKey ? 'plot:add' : 'watch:add', item);
  });
  const reload = iconButton('refresh', t('Reload symbols from ELF'), () => {
    const elf = connectionProfile().elf;
    if (!elf) return chooseElf();
    clearOfflineSymbols();
    loadOfflineSymbols(elf);
  }, { class: 'small' });
  const update = () => { reload.hidden = session.connected || !connectionProfile().elf; render(); };
  session.on('catalog', update);
  session.on('connected', update);
  bus.on('symbols:offline', update);
  update();
  return {
    el: h('div', { class: 'symbols' }, h('div', { class: 'pane-search' }, search), source, tree),
    actions: [
      iconButton('plus', t('Add to watch'), event => pickVariables(event.currentTarget, items => bus.emit('watch:add-many', items), { aggregates: true }), { class: 'small' }),
      iconButton('chart', t('Plot in active chart'), event => pickVariables(event.currentTarget, items => bus.emit('plot:add-many', items)), { class: 'small' }),
      reload,
    ],
    onShow: () => { if (!session.connected && !offline.elf && connectionProfile().elf) loadOfflineSymbols(connectionProfile().elf); },
  };
}
