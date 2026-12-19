// File explorer sidebar: lazily expanded folder tree of the workspace.
import { h, icon, iconButton, basename } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { workspace } from '../workspace.js';
import { notify, showSidebar } from '../shell.js';
import { t } from '../i18n.js';

const host = window.host;
const SOURCE_EXT = /\.(c|h|cc|cpp|cxx|hpp|hh|inl|inc|s|asm|ld|cmake|txt|md|json|py|rs|ini|cfg|yaml|yml|toml|svd|map|lst|ninja)$/i;

export function openProjectFile(path, line) {
  const name = basename(path);
  if (/\.(elf|axf|out)$/i.test(name)) bus.emit('elf:selected', path);
  else if (/\.(csv|tsv)$/i.test(name)) bus.emit('recording:open', path);
  else if (/\.svd$/i.test(name)) { showSidebar('peripherals'); bus.emit('svd:load', path); }
  else if (SOURCE_EXT.test(name) || !/\.[a-z0-9]+$/i.test(name)) bus.emit('source:open', { path, line });
  else notify(t('No viewer for {name}', { name }));
}

export function createExplorer() {
  const tree = h('div', { class: 'tree' });
  const expanded = new Set();
  const reads = new WeakMap();
  const el = h('div', { class: 'explorer' }, tree);

  async function renderDir(dir, container, depth) {
    const request = {};
    reads.set(container, request);
    let entries;
    try { entries = await host.fs.listDir(dir); } catch (error) {
      if (reads.get(container) === request) container.replaceChildren(h('div', { class: 'tree-msg err-text' }, error.message));
      return;
    }
    if (reads.get(container) !== request || !tree.contains(container)) return;
    container.replaceChildren(...entries.map(entry => {
      const row = h('div', { class: 'tree-row', style: { paddingLeft: `${8 + depth * 14}px` }, title: entry.path, draggable: !entry.dir },
        entry.dir ? icon(expanded.has(entry.path) ? 'chevronDown' : 'chevronRight', 'twisty') : h('span', { class: 'twisty-spacer' }),
        icon(entry.dir ? (expanded.has(entry.path) ? 'folderOpen' : 'folder') : 'file', entry.dir ? 'folder-icon' : 'file-icon'),
        h('span', { class: 'name' }, entry.name));
      const children = h('div', { class: 'tree-children' });
      if (entry.dir) {
        row.onclick = async () => {
          if (expanded.has(entry.path)) { expanded.delete(entry.path); reads.delete(children); children.replaceChildren(); }
          else { expanded.add(entry.path); await renderDir(entry.path, children, depth + 1); }
          row.querySelector('.twisty').replaceWith(icon(expanded.has(entry.path) ? 'chevronDown' : 'chevronRight', 'twisty'));
          row.querySelector('.folder-icon').replaceWith(icon(expanded.has(entry.path) ? 'folderOpen' : 'folder', 'folder-icon'));
        };
        if (expanded.has(entry.path)) renderDir(entry.path, children, depth + 1);
      } else {
        row.onclick = () => {
          tree.querySelectorAll('.tree-row.selected').forEach(item => item.classList.remove('selected'));
          row.classList.add('selected');
          openProjectFile(entry.path);
        };
      }
      return [row, children];
    }).flat());
  }

  const open = iconButton('folderOpen', t('Open Folder'), () => workspace.choose(), { class: 'small' });
  const refresh = iconButton('refresh', t('Refresh'), () => { workspace.fileIndex = null; render(); }, { class: 'small' });
  function render() {
    open.hidden = refresh.hidden = !workspace.root;
    if (!workspace.root) {
      tree.replaceChildren(h('div', { class: 'empty-pane' },
        h('button', { class: 'btn block', onclick: () => workspace.choose() }, icon('folderOpen'), t('Open Folder'))));
      return;
    }
    const rootRow = h('div', { class: 'tree-root', title: workspace.root }, icon('folderOpen'), h('span', null, basename(workspace.root)));
    const container = h('div');
    tree.replaceChildren(rootRow, container);
    renderDir(workspace.root, container, 0);
  }

  workspace.on('opened', () => { expanded.clear(); render(); });
  bus.on('source:refresh', render);
  render();
  return {
    el,
    actions: [open, refresh],
  };
}
