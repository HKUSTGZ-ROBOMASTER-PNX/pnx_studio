// Workbench shell: tab groups, sidebar/activity bar, splitters, overlays.
import { brandMark } from './lib/brand.js';
import { h, icon, iconButton } from './lib/dom.js';
import { Emitter } from './lib/emitter.js';
import { t } from './i18n.js';

const LAYOUT_KEY = 'studio.layout.v1';
function loadLayout() { try { return JSON.parse(localStorage.getItem(LAYOUT_KEY)) || {}; } catch { return {}; } }
function saveLayout(patch) { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ...loadLayout(), ...patch })); } catch { /* storage unavailable */ } }

function enableTabScrolling(tabs) {
  let drag = null;
  let suppressClick = false;
  tabs.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || event.target.closest('button') || tabs.scrollWidth <= tabs.clientWidth) return;
    drag = { pointerId: event.pointerId, x: event.clientX, scrollLeft: tabs.scrollLeft, moved: false };
  });
  tabs.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const delta = event.clientX - drag.x;
    if (!drag.moved && Math.abs(delta) < 5) return;
    if (!drag.moved) { drag.moved = true; tabs.setPointerCapture(event.pointerId); tabs.classList.add('dragging'); }
    tabs.scrollLeft = drag.scrollLeft - delta;
    event.preventDefault();
  });
  const finish = event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (drag.moved) { suppressClick = true; setTimeout(() => { suppressClick = false; }, 0); }
    drag = null;
    tabs.classList.remove('dragging');
  };
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  tabs.addEventListener('lostpointercapture', finish);
  tabs.addEventListener('click', event => {
    if (suppressClick) { event.preventDefault(); event.stopPropagation(); suppressClick = false; }
  }, true);
  tabs.addEventListener('wheel', event => {
    if (tabs.scrollWidth <= tabs.clientWidth || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const before = tabs.scrollLeft;
    tabs.scrollLeft += event.deltaY;
    if (tabs.scrollLeft !== before) event.preventDefault();
  }, { passive: false });
}

/**
 * A strip of tabs over a stack of views. A view spec is
 *   { id, title, icon?, closable?, create(): { el, onShow?, onHide?, dispose?, title? } }
 */
export class TabGroup extends Emitter {
  constructor(root, { compact = false, actions = [], empty = null } = {}) {
    super();
    this.root = root;
    this.items = new Map();
    this.order = [];
    this.closed = [];
    this.active = null;
    root.classList.toggle('compact', compact);
    this.tabs = h('div', { class: 'tabs', role: 'tablist' });
    enableTabScrolling(this.tabs);
    this.actions = h('div', { class: 'actions' }, actions);
    this.body = h('div', { class: 'tabbody' });
    this.emptyEl = empty ? h('div', { class: 'view' }, empty) : null;
    root.append(h('div', { class: 'tabstrip' }, this.tabs, this.actions), this.body);
    if (this.emptyEl) this.body.append(this.emptyEl);
  }

  open(spec, { activate = true } = {}) {
    if (this.items.has(spec.id)) { if (activate) this.activate(spec.id); return this.items.get(spec.id).view; }
    const view = spec.create();
    this.closed = this.closed.filter(entry => entry.id !== spec.id);
    const container = h('div', { class: 'view', hidden: true, dataset: { view: spec.id } }, view.el);
    const close = spec.closable === false ? null : iconButton('close', t('Close'), event => { event.stopPropagation(); this.close(spec.id); }, { class: 'small close' });
    const badge = h('span', { class: 'badge', hidden: true });
    const tab = h('div', {
      class: 'tab', role: 'tab', title: spec.tooltip || spec.title,
      onclick: () => this.activate(spec.id),
      onauxclick: event => { if (event.button === 1 && close) this.close(spec.id); },
    }, spec.icon ? icon(spec.icon) : null, h('span', { class: 'name' }, spec.title), badge, close);
    this.items.set(spec.id, { spec, view, tab, container, badge });
    this.order.push(spec.id);
    this.tabs.append(tab);
    this.body.append(container);
    if (activate || !this.active) this.activate(spec.id, { reveal: activate });
    this.updateEmpty();
    this.emit('change');
    return view;
  }

  activate(id, { reveal = true } = {}) {
    const item = this.items.get(id);
    if (!item) return;
    if (this.active && this.active !== id) {
      const previous = this.items.get(this.active);
      if (previous) { previous.tab.classList.remove('active'); previous.tab.setAttribute('aria-selected', 'false'); previous.container.hidden = true; if (!this.root.classList.contains('collapsed')) previous.view.onHide?.(); }
    }
    this.active = id;
    item.tab.classList.add('active');
    item.tab.setAttribute('aria-selected', 'true');
    item.container.hidden = false;
    if (this.root.classList.contains('collapsed')) {
      if (reveal) toggleRegion(this.root.id, true);
    } else {
      item.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      item.view.onShow?.();
    }
    this.emit('activate', id);
    if (reveal && ['panel', 'inspector'].includes(this.root.id)) saveLayout({ ['active.' + this.root.id]: id });
  }

  close(id) {
    const item = this.items.get(id);
    if (!item) return;
    if (item.view.canClose && item.view.canClose() === false) return;
    if (this.root.id === 'editor') {
      // Keep factories and small view settings only. In particular, a closed
      // chart must release its sample buffers and subscription immediately.
      const spec = item.view.reopenSpec ? item.view.reopenSpec() : item.spec;
      if (spec) {
        this.closed.push(spec);
        if (this.closed.length > 12) this.closed.shift();
      }
    }
    item.view.dispose?.();
    item.tab.remove();
    item.container.remove();
    this.items.delete(id);
    const index = this.order.indexOf(id);
    this.order.splice(index, 1);
    if (this.active === id) {
      this.active = null;
      const next = this.order[Math.min(index, this.order.length - 1)];
      if (next) this.activate(next);
    }
    this.updateEmpty();
    this.emit('change');
    this.emit('close', id);
  }

  reopen() {
    const spec = this.closed.at(-1);
    if (!spec) return notify(t('No recently closed tabs'));
    const view = this.open(spec);
    view.onReopen?.();
    return view;
  }

  has(id) { return this.items.has(id); }
  get(id) { return this.items.get(id)?.view; }
  setTitle(id, title) {
    const item = this.items.get(id);
    if (!item) return;
    item.tab.querySelector('.name').textContent = title;
    item.tab.title = item.spec.tooltip || title;
    this.emit('change');
  }
  setBadge(id, value) {
    const item = this.items.get(id);
    if (!item) return;
    item.badge.hidden = !value;
    item.badge.textContent = value || '';
  }
  updateEmpty() { if (this.emptyEl) this.emptyEl.hidden = this.items.size > 0; }
}

// ---------------------------------------------------------------- sidebar
const sidebarViews = new Map();
let activeSidebar = null;
let sidebarEl, activityEl;

export function registerSidebar(spec) {
  // Icon plus a short caption so every activity is recognizable without hovering.
  const button = h('button', { class: 'activity-item', title: spec.title, 'aria-label': spec.title, onclick: () => toggleSidebarView(spec.id) },
    icon(spec.icon), h('span', { class: 'caption' }, spec.label || spec.title));
  button.dataset.id = spec.id;
  (spec.bottom ? activityEl.querySelector('.bottom') : activityEl.querySelector('.top')).append(button);
  sidebarViews.set(spec.id, { spec, button, view: null, el: null });
}

function toggleSidebarView(id) {
  if (activeSidebar === id && !sidebarEl.classList.contains('collapsed')) return toggleRegion('sidebar', false);
  showSidebar(id);
}

export function showSidebar(id) {
  const entry = sidebarViews.get(id);
  if (!entry) return false;
  if (!entry.view) {
    entry.view = entry.spec.create();
    entry.el = h('div', { class: 'pane-view' },
      h('div', { class: 'pane-header' }, h('span', { class: 'title' }, entry.spec.title), entry.view.actions || []),
      h('div', { class: 'pane-body' }, entry.view.el));
    sidebarEl.append(entry.el);
  }
  if (activeSidebar !== id && !sidebarEl.classList.contains('collapsed')) sidebarViews.get(activeSidebar)?.view?.onHide?.();
  for (const [otherId, other] of sidebarViews) if (other.el) other.el.hidden = otherId !== id;
  activeSidebar = id;
  if (sidebarEl.classList.contains('collapsed')) toggleRegion('sidebar', true);
  else {
    entry.view.onShow?.();
    refreshActivity();
    saveLayout({ sidebar: id });
  }
  return true;
}

function refreshActivity() {
  const open = !sidebarEl.classList.contains('collapsed');
  for (const [id, entry] of sidebarViews) entry.button.classList.toggle('active', open && id === activeSidebar);
}

// ---------------------------------------------------------------- splitters
function initSplitters() {
  const layout = loadLayout();
  for (const splitter of document.querySelectorAll('.splitter')) {
    const target = document.getElementById(splitter.dataset.target);
    const edge = splitter.dataset.edge;
    const horizontal = edge === 'bottom';
    const saved = layout[`size.${target.id}`];
    if (Number.isFinite(saved) && saved > 0) target.style[horizontal ? 'height' : 'width'] = `${saved}px`;
    splitter.addEventListener('pointerdown', event => {
      event.preventDefault();
      splitter.setPointerCapture(event.pointerId);
      splitter.classList.add('dragging');
      const start = horizontal ? event.clientY : event.clientX;
      const initial = horizontal ? target.offsetHeight : target.offsetWidth;
      const sign = edge === 'left' ? 1 : -1;
      const move = moveEvent => {
        const delta = ((horizontal ? moveEvent.clientY : moveEvent.clientX) - start) * sign;
        const size = Math.max(horizontal ? 80 : 180, Math.min(initial + delta, (horizontal ? window.innerHeight : window.innerWidth) * 0.7));
        target.style[horizontal ? 'height' : 'width'] = `${size}px`;
        window.dispatchEvent(new Event('studio:layout'));
      };
      const up = () => {
        splitter.removeEventListener('lostpointercapture', up);
        splitter.classList.remove('dragging');
        splitter.removeEventListener('pointermove', move);
        saveLayout({ [`size.${target.id}`]: horizontal ? target.offsetHeight : target.offsetWidth });
      };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('lostpointercapture', up, { once: true });
    });
  }
}

const regions = [
  ['sidebar', 'Toggle sidebar', 'Ctrl+B'],
  ['panel', 'Toggle bottom panel', 'Ctrl+J'],
  ['inspector', 'Toggle inspector', 'Ctrl+Alt+B'],
];

export function regionVisible(id) {
  return !document.getElementById(id).classList.contains('collapsed');
}

// Focus is temporary. Reloading, opening Watch or leaving focus must not
// overwrite the user's normal layout with three hidden panels.
let beforeFocus;
export function toggleFocus() {
  const previous = beforeFocus;
  beforeFocus = previous ? null : new Map(regions.map(([id]) => [id, regionVisible(id)]));
  for (const [id] of regions) toggleRegion(id, previous?.get(id) ?? false, true);
  workbench.focusButton.classList.toggle('active', !!beforeFocus);
  workbench.focusButton.setAttribute('aria-pressed', String(!!beforeFocus));
}

export function toggleRegion(id, force, temporary = false) {
  const open = force ?? !regionVisible(id);
  if (!temporary && beforeFocus) toggleFocus();
  const el = document.getElementById(id);
  const wasOpen = regionVisible(id);
  el.classList.toggle('collapsed', !open);
  document.querySelector(`.splitter[data-target="${id}"]`)?.classList.toggle('hidden', !open);
  if (id === 'sidebar') refreshActivity();
  if (open !== wasOpen) {
    const group = workbench[id];
    const view = id === 'sidebar' ? sidebarViews.get(activeSidebar)?.view : group?.get(group.active);
    if (open) {
      group?.items.get(group.active)?.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      view?.onShow?.();
    } else view?.onHide?.();
  }
  if (!temporary) saveLayout({ [`collapsed.${id}`]: !open, ...(id === 'sidebar' ? { sidebar: activeSidebar } : {}) });
  window.dispatchEvent(new Event('studio:layout'));
}

export function resetLayout() {
  if (beforeFocus) toggleFocus();
  for (const [id] of regions) {
    document.getElementById(id).style.removeProperty(id === 'panel' ? 'height' : 'width');
    toggleRegion(id, true);
  }
  saveLayout({ 'size.sidebar': null, 'size.panel': null, 'size.inspector': null });
}

// Keep the first screen free of empty panes. User choices, including an
// explicitly hidden inspector, always take precedence over these defaults.
export function welcomeLayout(hasProject) {
  const layout = loadLayout();
  if (!hasProject && layout.sidebar === 'explorer' && layout['collapsed.sidebar'] == null) toggleRegion('sidebar', false, true);
  for (const id of ['panel', 'inspector']) {
    if (layout['collapsed.' + id] == null && !layout['active.' + id]) toggleRegion(id, false, true);
  }
}

export function revealDefaultInspector() {
  if (!beforeFocus && !regionVisible('inspector') && loadLayout()['collapsed.inspector'] == null) {
    toggleRegion('inspector', true, true);
  }
}

export function createLayoutControls() {
  const buttons = regions.map(([id, label, keys]) => {
    const button = iconButton(id, `${t(label)} (${keys})`, () => toggleRegion(id));
    button.setAttribute('aria-controls', id);
    return button;
  });
  const sync = () => buttons.forEach((button, i) => {
    const open = regionVisible(regions[i][0]);
    button.setAttribute('aria-pressed', String(open));
    button.classList.toggle('active', open);
  });
  sync();
  window.addEventListener('studio:layout', sync);
  return h('div', { class: 'toolbar-group region-controls', oncontextmenu: event => {
    event.preventDefault();
    menu({ x: event.clientX, y: event.clientY }, [{ label: t('Reset layout'), icon: 'layout', run: resetLayout }]);
  } }, buttons);
}

// ---------------------------------------------------------------- overlays
const overlay = () => document.getElementById('overlay');

export function modal({ title, body, footer = [], width, onClose }) {
  const invoker = document.activeElement;
  const close = () => {
    if (!backdrop.isConnected) return;
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    if (invoker?.isConnected) invoker.focus({ preventScroll: true });
    onClose?.();
  };
  const onKey = event => {
    if (event.key !== 'Escape' || [...overlay().querySelectorAll('.backdrop, .menu')].at(-1) !== backdrop) return;
    event.stopImmediatePropagation();
    close();
  };
  const dialog = h('div', { class: 'modal', role: 'dialog', 'aria-label': title, style: width ? { width } : null },
    h('header', null, h('h2', null, title), iconButton('close', t('Close'), () => close())),
    h('div', { class: 'body' }, body),
    footer.length ? h('footer', null, footer) : null);
  const backdrop = h('div', { class: 'backdrop', onmousedown: event => { if (event.target === backdrop) close(); } }, dialog);
  overlay().append(backdrop);
  document.addEventListener('keydown', onKey, true);
  queueMicrotask(() => dialog.querySelector('input, select, button.primary')?.focus());
  return close;
}

let dismissMenu;
export function menu(anchor, items) {
  dismissMenu?.();
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, bottom: anchor.y, top: anchor.y };
  const el = h('div', { class: 'menu', role: 'menu' }, items.map(item => item === '-' ? h('div', { class: 'sep' }) : h('div', {
    class: 'item', role: 'menuitem', tabindex: -1, onclick: async () => {
      dismiss();
      try { await item.run(); } catch (error) { notify(error.message, 'error'); }
    },
  }, item.icon ? icon(item.icon) : null, item.label, item.hint ? h('span', { class: 'hint' }, item.hint) : null)));
  const dismiss = () => {
    el.remove();
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', key, true);
    dismissMenu = null;
  };
  dismissMenu = dismiss;
  const outside = event => { if (!el.contains(event.target)) dismiss(); };
  const key = event => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); anchor.focus?.({ preventScroll: true }); }
      dismiss();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
    event.stopPropagation();
    event.preventDefault();
    const rows = [...el.querySelectorAll('[role=menuitem]')];
    if (event.key === 'Enter') { (rows.find(row => row === document.activeElement) || rows[0])?.click(); return; }
    const index = rows.indexOf(document.activeElement);
    const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? -1 : index - 1;
    rows[(next + rows.length) % rows.length]?.focus();
  };
  overlay().append(el);
  const width = el.offsetWidth, height = el.offsetHeight;
  el.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
  el.style.top = `${Math.max(8, rect.bottom + height + 8 > window.innerHeight ? rect.top - height - 4 : rect.bottom + 4)}px`;
  document.addEventListener('mousedown', outside, true);
  document.addEventListener('keydown', key, true);
  return dismiss;
}

let toastBox;
export function notify(text, level = 'info', timeout = level === 'error' ? 8000 : 4000) {
  if (!toastBox) { toastBox = h('div', { class: 'toasts', 'aria-live': 'polite' }); overlay().append(toastBox); }
  const iconName = { error: 'warn', warn: 'warn', ok: 'check' }[level] || 'info';
  const toast = h('div', { class: `toast ${level}` }, icon(iconName), h('div', { class: 'text' }, text), iconButton('close', t('Close'), () => toast.remove(), { class: 'small' }));
  toastBox.append(toast);
  if (timeout) setTimeout(() => toast.remove(), timeout);
  while (toastBox.children.length > 5) toastBox.firstChild.remove();
}

let tip;
export function showTooltip(x, y, text) {
  if (!tip) { tip = h('div', { class: 'tooltip' }); overlay().append(tip); }
  tip.hidden = false;
  tip.textContent = text;
  const width = tip.offsetWidth, height = tip.offsetHeight;
  tip.style.left = `${Math.min(x + 12, window.innerWidth - width - 8)}px`;
  tip.style.top = `${y + 16 + height > window.innerHeight ? y - height - 8 : y + 16}px`;
}
export function hideTooltip() { if (tip) tip.hidden = true; }

// ---------------------------------------------------------------- init
export const workbench = {};

export function initShell() {
  sidebarEl = document.getElementById('sidebar');
  activityEl = document.getElementById('activitybar');
  activityEl.append(h('div', { class: 'top', style: { display: 'contents' } }), h('div', { class: 'bottom' }));
  const reopen = () => workbench.editor.reopen();
  const restoreButton = h('button', { class: 'btn', hidden: true, title: 'Ctrl+Shift+T', onclick: reopen }, icon('refresh'), t('Reopen closed tab'));
  workbench.editor = new TabGroup(document.getElementById('editor'), { empty: h('div', { class: 'empty-state' }, brandMark('logo-big'), h('p', { class: 'muted' }, t('Open a source file, a plot or the welcome page.')), restoreButton) });
  workbench.editor.on('change', () => { restoreButton.hidden = !workbench.editor.closed.length; });
  workbench.editor.tabs.parentElement.addEventListener('contextmenu', event => {
    if (!workbench.editor.closed.length) return;
    event.preventDefault();
    menu({ x: event.clientX, y: event.clientY }, [{ icon: 'refresh', label: t('Reopen closed tab'), hint: 'Ctrl+Shift+T', run: reopen }]);
  });
  workbench.focusButton = iconButton('zoomFit', t('Toggle editor focus') + ' (Ctrl+Alt+Enter)', toggleFocus, { class: 'small' });
  workbench.editor.actions.append(workbench.focusButton);
  workbench.panel = new TabGroup(document.getElementById('panel'), { compact: true, actions: [iconButton('close', t('Hide panel'), () => toggleRegion('panel', false), { class: 'small' })] });
  workbench.inspector = new TabGroup(document.getElementById('inspector'), { compact: true, actions: [iconButton('close', t('Hide inspector'), () => toggleRegion('inspector', false), { class: 'small' })] });
  initSplitters();
  const layout = loadLayout();
  for (const id of ['panel', 'inspector']) if (layout[`collapsed.${id}`]) toggleRegion(id, false);
  return layout;
}
