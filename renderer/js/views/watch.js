// Watch list: polled values of chosen globals, editable in place. Structs and
// arrays expand in place; only the visible scalar members are polled.
// Variables live in groups; a group or a single variable can be paused, which
// keeps it listed (with its last value) but stops polling it, so long lists do
// not slow the probe down.
import { h, icon, iconButton, hex, formatValue } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { session } from '../session.js';
import { workspace } from '../workspace.js';
import { notify, menu, workbench } from '../shell.js';
import { pickVariables, currentCatalog, isScalar, isAggregate, VAR_MIME } from './symbols.js';
import { catalogIndex, scalarMembers, variableKey } from '../lib/variables.js';
import { t } from '../i18n.js';

const WATCH_MIME = 'application/x-studio-watch';
const MAX_POLLED = 256;

let groupCounter = 0;
const newGroupId = () => `g${Date.now().toString(36)}${(groupCounter++).toString(36)}`;

/** Settings → groups; earlier versions stored a flat list of keys. */
export function loadGroups(saved) {
  const valid = value => typeof value === 'string' && !!value.trim();
  const source = Array.isArray(saved) ? [{ name: t('Watch'), items: saved }] : saved?.groups;
  const groups = [], ids = new Set();
  for (const group of Array.isArray(source) ? source : []) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    const id = valid(group.id) && !ids.has(group.id) ? group.id : newGroupId();
    ids.add(id);
    const items = [], keys = new Set();
    for (const item of Array.isArray(group.items) ? group.items : []) {
      const key = typeof item === 'string' ? item : item?.key;
      if (!valid(key) || keys.has(key)) continue;
      keys.add(key);
      items.push({ key, enabled: item.enabled !== false });
    }
    groups.push({ id, name: valid(group.name) ? group.name : t('Group'), enabled: group.enabled !== false, collapsed: !!group.collapsed, items });
  }
  if (!groups.length) groups.push({ id: newGroupId(), name: t('Watch'), enabled: true, collapsed: false, items: [] });
  return { groups, active: ids.has(saved?.active) ? saved.active : null };
}

export function createWatch() {
  let groups = loadGroups([]).groups;
  let activeId = groups[0].id;
  let values = new Map();
  let previous = new Map();
  let visible = !workbench.inspector;
  let displayed = new WeakMap();
  let timer = null;
  let period = 200;
  let pollGeneration = 0;
  const expanded = new Set(); // Each expanded path belongs to one group and top-level entry.
  const entryRows = new WeakMap();
  // Some actions first add the item, then restore the inspector and rebuild
  // its rows in the same event. Scroll only after both steps have finished.
  const reveal = item => queueMicrotask(() => {
    if (visible && item) entryRows.get(item)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  const list = h('div', { class: 'watch-list' });
  const limit = h('div', { class: 'tree-msg watch-limit', hidden: true, role: 'status' });
  let polled = [];
  let valueUpdaters = [];

  const activeGroup = () => groups.find(group => group.id === activeId) || groups[0];
  const persist = () => workspace.saveSettings({ watch: { groups, active: activeId } });
  const sampled = (group, item) => group.enabled && item.enabled;
  // The same scalar can appear in several groups. A paused copy keeps its
  // own last visible value even if another group still polls that address.
  function displayValue(item, id, live) {
    let snapshot = displayed.get(item);
    if (!snapshot) { snapshot = new Map(); displayed.set(item, snapshot); }
    if (live) snapshot.set(id, values.get(id));
    return snapshot.get(id);
  }

  const resolve = key => session.connected ? session.variable(key) : catalogIndex(currentCatalog()).byKey.get(key);
  const addMany = (items, group = activeGroup()) => {
    const keys = new Set(group.items.map(item => item.key));
    for (const item of items) {
      const key = variableKey(item);
      if (!key || keys.has(key)) continue;
      if (isAggregate(item)) expanded.add(`${group.id}\0${key}`);
      group.items.push({ key, enabled: true });
      keys.add(key);
    }
    activeId = group.id;
    group.collapsed = false;
    persist(); render(); poll();
    reveal(items.length === 1 ? group.items.find(item => item.key === variableKey(items[0])) : group.items.at(-1));
  };
  const add = (item, group) => addMany([item], group);
  const choose = (anchor, group = activeGroup()) => pickVariables(anchor, items => addMany(items, group), {
    aggregates: true, exclude: group.items.map(item => item.key),
  });
  const plotGroup = group => {
    const members = scalarMembers(group.items.filter(item => item.enabled).map(item => resolve(item.key)));
    if (members.length) bus.emit('plot:new-many', members);
    else notify(t('No enabled signals in this group.'), 'warn');
  };
  const move = (fromId, key, to) => {
    const from = groups.find(group => group.id === fromId);
    const item = from?.items.find(entry => entry.key === key);
    if (!item || from === to) return;
    from.items = from.items.filter(entry => entry !== item);
    const existing = to.items.find(entry => entry.key === key);
    if (!existing) to.items.push(item);
    to.collapsed = false;
    activeId = to.id;
    persist(); render(); poll();
    reveal(existing || item);
  };

  const edit = (cell, name, variable) => {
    if (!session.connected) return;
    if (!variable?.writable) { notify(t('{name} is read-only', { name }), 'warn'); return; }
    if (session.monitorOnly) { notify(t('Monitor-only session: writes are disabled'), 'warn'); return; }
    const input = h('input', { type: 'text', value: String(values.get(variable.id) ?? ''), class: 'mono inline-edit' });
    const commit = async () => {
      try { await session.request('studio/writeValue', { id: variable.id, value: input.value.trim() }); notify(t('{name} written', { name }), 'ok', 1500); }
      catch (error) { notify(error.message, 'error'); }
      render(); poll();
    };
    input.addEventListener('keydown', event => { if (event.key === 'Enter') commit(); if (event.key === 'Escape') render(); });
    input.addEventListener('blur', () => render());
    cell.replaceChildren(input);
    input.select();
  };

  const rename = (label, group) => {
    const input = h('input', { type: 'text', value: group.name, class: 'inline-edit' });
    const finish = save => {
      input.removeEventListener('blur', commit);
      if (save) { group.name = input.value.trim() || group.name; persist(); }
      label.textContent = group.name;
    };
    const commit = () => finish(true);
    input.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); finish(event.key === 'Enter'); }
    });
    input.addEventListener('blur', commit);
    input.addEventListener('click', event => event.stopPropagation());
    label.replaceChildren(input);
    input.select();
  };

  const removeGroup = group => {
    if (groups.length === 1) { group.items = []; persist(); render(); poll(); return; }
    groups = groups.filter(entry => entry !== group);
    if (activeId === group.id) activeId = groups[0].id;
    persist(); render(); poll();
  };

  const groupMenu = (anchor, group) => menu(anchor, [
    { label: t('Add variables here'), icon: 'plus', run: () => { activeId = group.id; choose(anchor, group); } },
    { label: t('Plot group on new tab'), icon: 'chartAdd', run: () => plotGroup(group) },
    { label: t('Copy variable names'), icon: 'link', run: () => navigator.clipboard.writeText(group.items.map(item => item.key).join('\n')).catch(error => notify(error.message, 'error')) },
    { label: t('Rename'), icon: 'edit', run: () => rename(anchor.closest('.watch-group-head').querySelector('.group-name'), group) },
    '-',
    { label: t('Resume all variables'), icon: 'play', run: () => { group.items.forEach(item => { item.enabled = true; }); group.enabled = true; persist(); render(); poll(); } },
    { label: t('Pause all variables'), icon: 'pause', run: () => { group.items.forEach(item => { item.enabled = false; }); persist(); render(); poll(); } },
    '-',
    { label: groups.length > 1 ? t('Delete group') : t('Clear group'), icon: 'close', run: () => removeGroup(group) },
  ]);

  /** A group's header and body both accept variables (add) and watch rows (move). */
  const dropTarget = (el, group) => {
    el.addEventListener('dragover', event => {
      const types = event.dataTransfer.types;
      if (!types.includes(WATCH_MIME) && !types.includes(VAR_MIME)) return;
      event.preventDefault();
      el.closest('.watch-group').classList.add('drop');
    });
    el.addEventListener('dragleave', event => { if (!el.contains(event.relatedTarget)) el.closest('.watch-group').classList.remove('drop'); });
    el.addEventListener('drop', event => {
      el.closest('.watch-group').classList.remove('drop');
      const moved = event.dataTransfer.getData(WATCH_MIME);
      const variable = event.dataTransfer.getData(VAR_MIME);
      if (!moved && !variable) return;
      event.preventDefault();
      if (moved) { const { group: from, key } = JSON.parse(moved); move(from, key, group); }
      else add(JSON.parse(variable), group);
    });
  };

  const render = () => {
    valueUpdaters = [];
    // Construct the read list alongside the rendered rows. Polling never
    // has to traverse the whole DWARF tree or read collapsed members.
    const ids = new Set(), skipped = new Set();
    list.replaceChildren(...groups.map(group => {
      const total = group.items.length;
      const live = group.enabled ? group.items.filter(item => item.enabled).length : 0;
      const label = h('span', { class: 'group-name', title: t('Double-click to rename') }, group.name);
      label.ondblclick = event => { event.stopPropagation(); rename(label, group); };
      const head = h('div', {
        class: `watch-group-head${group.id === activeId ? ' active' : ''}${group.enabled ? '' : ' paused'}`,
        title: t('Click to make this the group new variables go to'),
        onclick: () => {
          // Replacing the clicked node here swallows its subsequent dblclick.
          if (activeId === group.id) return;
          activeId = group.id;
          list.querySelector('.watch-group-head.active')?.classList.remove('active');
          head.classList.add('active');
          persist();
        },
      },
      iconButton(group.collapsed ? 'chevronRight' : 'chevronDown', group.collapsed ? t('Expand') : t('Collapse'), event => { event.stopPropagation(); group.collapsed = !group.collapsed; persist(); render(); poll(); }, { class: 'small' }),
      label,
      h('span', { class: 'faint group-count' }, !group.enabled ? t('paused · {total}', { total }) :
        session.connected && !group.collapsed ? t('{live}/{total} sampled', { live, total }) : String(total)),
      h('span', { class: 'grow' }),
      iconButton(group.enabled ? 'pause' : 'play', group.enabled ? t('Pause sampling this group') : t('Resume sampling this group'), event => { event.stopPropagation(); group.enabled = !group.enabled; persist(); render(); poll(); }, { class: `small${group.enabled ? '' : ' active'}` }),
      iconButton('settings', t('Group actions'), event => { event.stopPropagation(); groupMenu(event.currentTarget, group); }, { class: 'small' }));

      const rows = [];
      const row = (variable, depth, item) => {
        let live = sampled(group, item);
        const name = depth ? variable.name : item.key;
        const expression = depth ? variable.expression || variable.name : item.key;
        const aggregate = isAggregate(variable);
        const scalar = isScalar(variable);
        if (live && scalar && session.connected && !ids.has(variable.id)) {
          if (ids.size < MAX_POLLED) ids.add(variable.id);
          else { skipped.add(variable.id); live = false; }
        }
        const openKey = `${group.id}\0${item.key}` + (depth ? `\0${variable.id}` : '');
        const open = aggregate && expanded.has(openKey);
        const value = scalar ? displayValue(item, variable.id, live) : undefined;
        const changed = live && scalar && previous.has(variable.id) && previous.get(variable.id) !== value;
        const text = !session.connected ? '—' : !variable ? t('not found') : aggregate ? (open ? '' : '{…}') : scalar ? (value === undefined ? '—' : formatValue(value, 8)) : '';
        const valueCell = h('span', { class: `watch-value mono${changed ? ' changed' : ''}${aggregate ? ' faint' : ''}`, title: scalar ? t('Double-click to edit') : '' }, text);
        if (scalar) valueUpdaters.push(() => {
          if (valueCell.querySelector('input')) return;
          const current = displayValue(item, variable.id, live);
          const next = !session.connected || current === undefined ? '—' : formatValue(current, 8);
          if (valueCell.textContent !== next) valueCell.textContent = next;
          valueCell.classList.toggle('changed', live && previous.has(variable.id) && previous.get(variable.id) !== current);
        });
        if (scalar) valueCell.ondblclick = () => edit(valueCell, expression, variable);
        const toggle = () => { open ? expanded.delete(openKey) : expanded.add(openKey); render(); poll(); };
        const sampling = depth ? null : iconButton(item.enabled ? 'pause' : 'play', item.enabled ? t('Pause sampling (keep in list)') : t('Resume sampling'),
          () => { item.enabled = !item.enabled; persist(); render(); poll(); }, { class: `small${item.enabled ? '' : ' active'}` });
        rows.push(h('div', {
          class: `watch-row${live ? '' : ' paused'}`, draggable: scalar || aggregate || !variable || !depth, onclick: aggregate ? toggle : null,
          ondragstart: event => {
            if (scalar || aggregate || !variable) event.dataTransfer.setData(VAR_MIME, JSON.stringify(variable || { expression }));
            if (!depth) event.dataTransfer.setData(WATCH_MIME, JSON.stringify({ group: group.id, key: item.key }));
          },
        },
        h('span', { class: 'watch-name mono', style: { paddingLeft: `${depth * 14}px` }, title: variable ? `${expression}\n${variable.typeName}${variable.address != null ? ` @ ${hex(variable.address)}` : ''}` : item.key },
          aggregate ? icon(open ? 'chevronDown' : 'chevronRight', 'twisty') : depth ? h('span', { class: 'twisty-spacer' }) : null, name),
        valueCell,
        h('span', { class: 'row-actions', onclick: event => event.stopPropagation(), ondragstart: event => event.preventDefault(), ondblclick: event => event.stopPropagation() },
          sampling,
          aggregate ? iconButton('chart', t('Plot all members'), () => bus.emit('plot:add-many', scalarMembers([variable])), { class: 'small' })
            : scalar || !variable ? iconButton('chart', t('Plot'), () => bus.emit('plot:add', { id: variable?.id, expression }), { class: 'small' }) : null,
          depth ? null : iconButton('close', t('Remove'), () => { group.items = group.items.filter(entry => entry !== item); expanded.delete(openKey); persist(); render(); poll(); }, { class: 'small' }))));
        if (!depth) entryRows.set(item, rows.at(-1));
        if (open) for (const child of variable.children.slice(0, 1000)) row(child, depth + 1, item);
      };
      if (!group.collapsed) for (const item of group.items) row(resolve(item.key), 0, item);
      const body = h('div', { class: 'watch-group-body', hidden: group.collapsed },
        rows.length ? rows : h('div', { class: 'tree-msg muted' }, t('Add variables from Symbols (eye icon) or with +, or drag them here.')));
      const el = h('div', { class: 'watch-group' }, head, body);
      dropTarget(head, group);
      dropTarget(body, group);
      return el;
    }));
    polled = [...ids];
    limit.hidden = !skipped.size;
    limit.textContent = skipped.size ? t('Watching {max} signals. Collapse a group to refresh {n} more.', { max: MAX_POLLED, n: skipped.size }) : '';
  };

  const poll = async () => {
    const generation = ++pollGeneration;
    clearTimeout(timer);
    if (!visible || !session.connected) return;
    const ids = polled;
    if (!ids.length) return;
    try {
      const next = await session.watchValues(ids, Math.min(period, 150));
      // A reconnect or another poll may have replaced these symbols while the
      // target was busy. Do not apply old values or start another polling loop.
      if (generation !== pollGeneration || !session.connected) return;
      // Paused entries keep their last value.
      previous = values;
      values = new Map(values);
      for (const [id, value] of next) values.set(id, value);
      valueUpdaters.forEach(update => update());
    } catch { /* target busy; next tick retries */ }
    if (generation === pollGeneration && session.connected) timer = setTimeout(poll, session.halted ? 1000 : period);
  };

  const rateSelect = h('select', { title: t('Polling rate of sampled variables'), onchange: event => { period = Number(event.target.value); poll(); } },
    [[100, '10 Hz'], [200, '5 Hz'], [500, '2 Hz'], [1000, '1 Hz']].map(([value, label]) => h('option', { value, selected: value === period }, label)));

  const addGroup = () => {
    const group = { id: newGroupId(), name: t('Group {n}', { n: groups.length + 1 }), enabled: true, collapsed: false, items: [] };
    groups.push(group);
    activeId = group.id;
    persist(); render();
    rename(list.querySelector('.watch-group:last-child .group-name'), group);
  };

  bus.on('watch:add', item => add(item));
  bus.on('watch:add-many', items => addMany(items));
  bus.on('symbols:offline', () => { if (!session.connected) render(); });
  workspace.on('opened', () => {
    expanded.clear();
    displayed = new WeakMap();
    values.clear();
    previous.clear();
    const loaded = loadGroups(workspace.settings.watch);
    groups = loaded.groups;
    activeId = loaded.active && groups.some(group => group.id === loaded.active) ? loaded.active : groups[0].id;
    render(); poll();
  });
  // Rows capture the current symbol descriptors, so rebuild them when symbols
  // arrive or change; value-only updates cannot repair an unresolved row.
  session.on('catalog', () => { render(); poll(); });
  session.on('connected', () => { render(); poll(); });
  session.on('stopped', () => { previous = values; poll(); });
  session.on('status', status => {
    if (status === 'disconnected' || status === 'connecting') {
      pollGeneration++;
      clearTimeout(timer);
      values = new Map();
      displayed = new WeakMap();
      previous = new Map();
      render();
    }
  });
  render();
  return {
    el: h('div', { class: 'inspector-view' },
      h('div', { class: 'view-toolbar' },
        h('button', { class: 'btn small', title: t('Add to the highlighted group'), onclick: event => choose(event.currentTarget) }, icon('plus'), t('Add')),
        h('button', { class: 'btn small ghost', onclick: addGroup }, icon('folder'), t('New group')),
        h('span', { class: 'grow' }), rateSelect),
      limit, list),
    onShow: () => { if (!visible) { visible = true; render(); poll(); } },
    onHide: () => { visible = false; pollGeneration++; clearTimeout(timer); },
  };
}
