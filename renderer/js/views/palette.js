// Ctrl+Shift+P searches commands. Ctrl+P switches editors, projects and
// source files. Both accept @variable for a quick watch or plot.
import { h, icon, basename } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { commands, pluginViews, executeCommand } from '../plugin-api.js';
import { workbench, notify } from '../shell.js';
import { workspace } from '../workspace.js';
import { session } from '../session.js';
import { openProjectFile } from './explorer.js';
import { searchVariables } from './symbols.js';
import { t } from '../i18n.js';

let open = null;
export function openPalette() { show(false); }
export function quickOpen() { show(true); }

function commandEntries() {
  return [
    ...[...commands.values()].map(command => ({ label: command.title, hint: command.source === 'core' ? '' : command.source, icon: 'chevronRight', run: () => executeCommand(command.id) })),
    ...[...pluginViews.values()].map(view => ({ label: t('Open view') + ' · ' + view.title, hint: view.pluginId, icon: view.icon, run: () => view.open() })),
  ];
}

function quickEntries(project) {
  const { editor } = workbench;
  const entries = [...editor.items.values()].reverse().map(({ tab, spec, view }) => ({
    label: tab.querySelector('.name').textContent,
    hint: spec.tooltip || t('Open tabs'), icon: spec.icon || 'file', id: spec.id, file: spec.tooltip,
    keywords: view.traces?.map?.(trace => trace.key).join(' '),
    run: (_, line) => { editor.activate(spec.id); if (line) view.reveal?.(line); },
  }));
  const active = entries.findIndex(entry => entry.id === editor.active);
  if (active >= 0) entries.push(...entries.splice(active, 1));
  for (const folder of workspace.recent) {
    if (folder === project) continue;
    entries.push({ label: basename(folder), hint: folder, icon: 'folder', run: () => workspace.open(folder) });
  }
  entries.push({ label: t('Open folder…'), icon: 'folderOpen', run: () => workspace.choose() });
  return entries;
}

function show(quick) {
  if (open) return;
  const project = workspace.root;
  const entries = quick ? quickEntries(project) : commandEntries();
  const commandList = quick ? commandEntries() : entries;
  const fileEntries = [];
  let loading = quick && !!project;
  const placeholder = quick ? t('Find a file, plot, project or @variable') : t('Type a command…');
  const input = h('input', { type: 'search', placeholder, 'aria-label': placeholder, spellcheck: false, autocomplete: 'off' });
  const list = h('div', { class: 'palette-list', role: 'listbox' });
  let selected = 0, shown = [];
  const render = () => {
    const query = input.value.trim();
    if (query.startsWith('@')) {
      shown = searchVariables(query.slice(1).trim(), 50, { aggregates: true }).map(item => ({
        label: item.expression || item.id, hint: t('Enter · Watch    Shift+Enter · Plot'), icon: 'symbol',
        run: shift => bus.emit(shift ? 'plot:add' : 'watch:add', item),
      }));
    } else {
      const files = quick && !query.startsWith('>');
      const line = files ? Number(/:(\d+)$/.exec(query)?.[1]) || undefined : undefined;
      const needle = (line ? query.replace(/:\d+$/, '') : query).replace(/^>\s*/, '').toLowerCase();
      const words = needle.split(/\s+/).filter(Boolean);
      // Prefer an exact basename over matches in parent directories. Once
      // the first page is full there is no need to build more row objects.
      const exact = [], rest = [];
      for (const set of files ? [entries, fileEntries] : [commandList]) {
        for (const entry of set) {
          const label = entry.label.toLowerCase();
          if (label === needle) exact.push(entry);
          else if (rest.length < 50) {
            const text = label + ' ' + (entry.hint || '').toLowerCase() + ' ' + (entry.keywords || '').toLowerCase();
            if (words.every(word => text.includes(word))) rest.push(entry);
          }
          if (exact.length >= 50 || (!needle && rest.length >= 50)) break;
        }
      }
      shown = exact.concat(rest).slice(0, 50).map(entry => ({ ...entry, line }));
    }
    selected = Math.min(selected, Math.max(0, shown.length - 1));
    list.replaceChildren(...shown.map((entry, i) => h('div', {
      class: 'item', role: 'option', title: entry.hint || entry.label,
      onmousedown: event => { event.preventDefault(); run(entry, event.shiftKey); },
    }, icon(entry.icon), h('span', { class: 'grow' }, entry.label), entry.hint ? h('span', { class: 'hint' }, entry.hint) : null)));
    if (!shown.length) list.append(h('div', { class: 'tree-msg muted' }, t(loading ? 'Loading…' : 'No matches')));
    select(selected);
  };
  const select = index => {
    if (!shown.length) return;
    const old = list.children[selected];
    old?.classList.remove('selected');
    old?.setAttribute('aria-selected', 'false');
    selected = (index + shown.length) % shown.length;
    const row = list.children[selected];
    row.classList.add('selected');
    row.setAttribute('aria-selected', 'true');
    row.scrollIntoView({ block: 'nearest' });
  };
  const run = (entry, shift) => {
    close();
    Promise.resolve().then(() => entry.run(shift, entry.line)).catch(error => notify(error.message, 'error'));
  };
  const close = () => {
    backdrop.remove();
    offs.forEach(off => off());
    open = null;
  };
  const offs = [workspace.on('opened', close), session.on('catalog', render), bus.on('symbols:offline', render)];
  input.addEventListener('input', () => { selected = 0; render(); });
  input.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') close();
    else if (event.key === 'ArrowDown') select(selected + 1);
    else if (event.key === 'ArrowUp') select(selected - 1);
    else if (event.key === 'Enter' && shown[selected]) run(shown[selected], event.shiftKey);
    else return;
    event.preventDefault();
  });
  const backdrop = h('div', { class: 'backdrop palette-backdrop', onmousedown: event => { if (event.target === backdrop) close(); } }, h('div', { class: 'palette' }, input, list));
  document.getElementById('overlay').append(backdrop);
  open = close;
  render();
  input.focus();
  if (loading) workspace.files().then(paths => {
    if (open !== close || workspace.root !== project) return;
    const existing = new Set(entries.map(entry => entry.file).filter(Boolean));
    for (const path of paths) {
      if (existing.has(path)) continue;
      fileEntries.push({ label: basename(path), hint: path.slice(project.length).replace(/^[\\/]/, ''),
        icon: /\.(csv|tsv)$/i.test(path) ? 'waves' : 'file', run: (_, line) => openProjectFile(path, line) });
    }
    loading = false;
    render();
  }).catch(error => { if (open === close) { loading = false; render(); notify(error.message, 'warn'); } });
}
