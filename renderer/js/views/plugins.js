// Plugins sidebar: installed plugins, their views, enable/disable, errors.
import { h, icon, iconButton } from '../lib/dom.js';
import { notify } from '../shell.js';
import { pluginViews, commandEvents } from '../plugin-api.js';
import { language, t } from '../i18n.js';

const host = window.host;

export function createPluginsView(getDescription) {
  const list = h('div', { class: 'plugin-list' });
  let dirty = false;
  const changes = new Map();
  const reloadBar = h('div', { class: 'reload-bar', hidden: true }, h('span', { class: 'grow' }, t('Reload to apply plugin changes.')), h('button', { class: 'btn small primary', onclick: () => host.reload() }, t('Reload')));

  const render = () => {
    const description = getDescription();
    if (!description) return;
    const cards = description.plugins.map(plugin => {
      const localized = plugin.locales?.[language()] || plugin.locales?.[language().split('-')[0]];
      const name = String(localized?.name || plugin.name);
      const desc = String(localized?.description || plugin.description || '');
      const enabled = changes.get(plugin.id) ?? plugin.enabled;
      const toggle = h('input', { type: 'checkbox', checked: enabled, title: t('Enabled'), 'aria-label': name, onchange: async () => {
        toggle.disabled = true;
        try {
          await host.plugins.setEnabled(plugin.id, toggle.checked);
          if (plugin.enabled === toggle.checked) changes.delete(plugin.id);
          else changes.set(plugin.id, toggle.checked);
          dirty = !!changes.size;
          reloadBar.hidden = !dirty;
          render();
        } catch (error) { toggle.checked = enabled; notify(error.message, 'error'); }
        finally { toggle.disabled = false; }
      } });
      const views = [...pluginViews.values()].filter(view => view.pluginId === plugin.id);
      const single = views.length === 1 ? views[0] : null;
      const details = [plugin.id, 'v' + plugin.version, plugin.source === 'builtin' ? t('built-in') : t('user'),
        plugin.hasMain && 'main', plugin.renderer && 'renderer', plugin.contributes.adapters?.length && t('debug core')].filter(Boolean).join(' · ');
      return h('div', { class: `plugin-card${enabled ? '' : ' disabled'}`, title: details },
        h('div', { class: 'row' },
          h(single ? 'button' : 'div', { class: 'row plugin-name grow', onclick: single ? () => single.open() : null },
            icon(single?.icon || 'plugin'), h('b', null, name), single ? icon('chevronRight') : null), toggle),
        desc ? h('div', { class: 'muted desc' }, desc) : null,
        views.length > 1 ? h('div', { class: 'row wrap' }, views.map(view => h('button', { class: 'btn small', onclick: () => view.open() }, icon(view.icon), view.title))) : null);
    });
    const errors = (description.errors || []).map(item => h('div', { class: 'plugin-card error' }, icon('warn'), h('div', { class: 'grow err-text' }, item.error)));
    list.replaceChildren(...cards, ...errors, ...(cards.length ? [] : [h('div', { class: 'tree-msg muted' }, t('No plugins installed.'))]));
  };

  commandEvents.on('changed', render);
  return {
    el: h('div', { class: 'plugins' }, reloadBar, list),
    actions: [
      iconButton('folderOpen', t('Open user plugin folder'), () => host.plugins.openFolder().catch(error => notify(error.message, 'error')), { class: 'small' }),
      iconButton('refresh', t('Reload window'), () => host.reload(), { class: 'small' }),
    ],
    onShow: render,
    render,
    get dirty() { return dirty; },
  };
}
