// Project discovery is read-only. Preview the exact tool invocations before
// running each configuration for the first time in this window.
import { h, icon, iconButton } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { workbench, modal, notify } from '../shell.js';
import { workspace } from '../workspace.js';
import { session } from '../session.js';
import { t } from '../i18n.js';
import { openConnectDialog, connectionProfile } from './connection.js';

const host = window.host;
const steps = (plan, configure) => configure ? [plan.configure] : plan.commands;
const commands = (plan, configure) => steps(plan, configure)
  .map(args => args.map(s => /\s/.test(s) ? JSON.stringify(s) : s).join(' ')).join('\n');

export async function openCode(path = workspace.root, line, column) {
  try {
    if (!path) path = await workspace.choose();
    if (path) await host.shell.openCode(path, line, column);
  } catch (error) { notify(t('Could not open VS Code') + ' · ' + error.message, 'error'); }
}

function confirmBuild(root, plans, current, configure) {
  return new Promise(resolve => {
    const preview = h('pre', { class: 'command-preview mono' }, commands(current, configure));
    const choose = h('select', { 'aria-label': t('Build configuration'), onchange: () => {
      current = plans.find(plan => plan.id === choose.value);
      preview.textContent = commands(current, configure);
    } }, plans.filter(plan => !configure || plan.configure).map(plan =>
      h('option', { value: plan.id, selected: plan.id === current.id }, plan.label)));
    const close = modal({
      title: t('Run project build scripts?'), width: '540px',
      body: [
        h('div', { class: 'field' }, h('code', { class: 'mono path' }, root), choose),
        preview, h('div', { class: 'muted' }, t('Build scripts can run local commands. Only build projects you trust.')),
      ],
      footer: [h('button', { class: 'btn ghost', onclick: () => close() }, t('Cancel')),
        h('button', { class: 'btn primary', onclick: () => { resolve(current); close(); } }, icon('build'), t(configure ? 'Configure' : 'Build'))],
      onClose: () => resolve(null),
    });
  });
}

function chooseArtifact(root, files) {
  if (files.length === 1) return files[0];
  return new Promise(resolve => {
    const choose = h('select', { 'aria-label': t('Firmware ELF') }, files.map(file =>
      h('option', { value: file }, file.slice(root.length).replace(/^[\\/]/, ''))));
    const close = modal({
      title: t('Choose firmware'),
      body: h('label', { class: 'field' }, h('span', null, t('Firmware ELF')), choose),
      footer: [h('button', { class: 'btn ghost', onclick: () => close() }, t('Cancel')),
        h('button', { class: 'btn primary', onclick: () => { resolve(choose.value); close(); } }, t('Select'))],
      onClose: () => resolve(null),
    });
  });
}

export function createBuild() {
  let plans = [], generation = 0, busy = false, loading, pending = false;
  const trusted = new Set();
  const out = h('div', { class: 'console-out mono build-log', role: 'log' });
  const status = h('span', { class: 'build-status muted', role: 'status' });
  const select = h('select', { 'aria-label': t('Build configuration'), onchange: () => { savePlan(); render(); } });
  const configure = iconButton('settings', t('Configure'), () => run('configure'));
  const refresh = iconButton('refresh', t('Refresh build configurations'), () => discover());
  const cancel = iconButton('stop', t('Cancel build'), () => host.build.cancel().catch(error => notify(error.message, 'error')));
  const code = iconButton('external', t('Open in VS Code'), () => openCode());
  const build = h('button', { class: 'btn small', title: 'Ctrl+Shift+B', onclick: () => run() }, icon('build'), t('Build'));
  const flash = h('button', { class: 'btn small', title: 'Shift+F7', onclick: () => run('flash') }, icon('flash'), t('Build and flash'));
  const toolbar = h('div', { class: 'view-toolbar build-toolbar' }, select, refresh, configure, build, flash, cancel, h('span', { class: 'grow' }), status, code);

  function savePlan() {
    if (select.value && select.value !== workspace.settings.build?.id) workspace.saveSettings({ build: { ...workspace.settings.build, id: select.value } });
  }

  function render() {
    const plan = plans.find(item => item.id === select.value);
    select.disabled = busy || !plan;
    select.title = plan ? commands(plan, false) : '';
    configure.hidden = !plan?.configure;
    refresh.disabled = busy || !workspace.root;
    configure.disabled = build.disabled = busy || (!plan && !!workspace.root);
    flash.disabled = build.disabled || session.monitorOnly || session.status === 'connecting';
    cancel.hidden = !busy;
    code.hidden = !workspace.root;
  }

  function setStatus(text, kind = '') {
    status.textContent = text;
    status.dataset.kind = kind;
  }

  function append(lines) {
    const stick = out.scrollHeight - out.scrollTop - out.clientHeight < 12;
    const frag = document.createDocumentFragment();
    for (const { text, diagnostic: d } of lines) {
      const kind = d?.severity === 'warning' ? 'warn' : d?.severity || (text.startsWith('›') ? 'input' : '');
      const open = event => event.ctrlKey || event.metaKey ? openCode(d.path, d.line, d.column) : bus.emit('source:open', d);
      frag.append(h('div', { class: 'log ' + kind, ...(d?.path ? {
        role: 'link', tabindex: 0, title: t('Open source · Ctrl+click for VS Code'),
        onclick: open, onkeydown: event => { if (event.key === 'Enter') open(event); },
      } : {}) }, text));
    }
    out.append(frag);
    while (out.childElementCount > 3000) out.firstChild.remove();
    if (stick) out.scrollTop = out.scrollHeight;
  }

  function discover({ keepLog = false } = {}) {
    const root = workspace.root;
    const current = ++generation;
    const previous = keepLog && select.value;
    plans = [];
    if (!keepLog) out.replaceChildren();
    select.replaceChildren();
    if (!keepLog) setStatus('');
    render();
    if (!root) {
      out.append(h('button', { class: 'btn ghost small', onclick: () => workspace.choose() }, icon('folderOpen'), t('Open folder…')));
      return;
    }
    loading = host.build.discover(root).then(result => {
      if (current !== generation) return;
      plans = result.plans;
      const selected = plans.find(plan => plan.id === (previous || workspace.settings.build?.id))?.id ?? result.preferred;
      select.replaceChildren(...plans.map(plan => h('option', { value: plan.id, selected: plan.id === selected }, plan.label)));
      if (!keepLog) append(result.warnings.map(text => ({ text, diagnostic: { severity: 'warning' } })));
      if (!plans.length) append([{ text: t('No supported CMake, Make, Ninja or VS Code build task found.') }]);
      render();
    }).catch(error => { if (current === generation) setStatus(error.message, 'error'); });
    return loading;
  }

  async function run(action = 'build') {
    if (busy || pending) return;
    pending = true;
    workbench.panel.activate('build');
    const target = session.options;
    const flashing = action === 'flash', configuring = action === 'configure';
    let current;
    try {
      if (flashing && session.monitorOnly) { notify(t('Monitor-only session: writes are disabled'), 'warn'); return; }
      if (!workspace.root && !await workspace.choose()) return;
      const root = workspace.root;
      current = generation;
      await loading;
      if (current !== generation || !root) return;
      let plan = plans.find(item => item.id === select.value);
      if (!plan || (configuring && !plan.configure)) return;
      const approvals = plan => steps(plan, configuring).map(command => JSON.stringify([root, plan.id, command]));
      if (!approvals(plan).every(key => trusted.has(key))) {
        plan = await confirmBuild(root, plans, plan, configuring);
        if (!plan || current !== generation) return;
        for (const key of approvals(plan)) trusted.add(key);
        select.value = plan.id;
      }
      savePlan();
      busy = true;
      render();
      bus.emit('build:busy', true);
      out.replaceChildren();
      setStatus(t('Building…'), 'busy');
      const result = await host.build.run(root, plan.signature, configuring);
      if (current !== generation) return;
      const label = result.cancelled ? 'Cancelled' : !result.success ? 'Build failed' : configuring ? 'Configured' : 'Build succeeded';
      setStatus(t(label) + ' · ' + (result.duration / 1000).toFixed(2) + ' s', result.success ? 'ok' : result.cancelled ? '' : 'error');
      bus.emit('source:refresh');
      if (!result.success || configuring) return;
      if (!result.artifacts.length) {
        append([{ text: t('No ELF found in this output directory. Select the firmware manually.') }]);
        return;
      }
      const file = await chooseArtifact(root, result.artifacts);
      if (!file || current !== generation) return;
      append([{ text: '› ' + file }]);
      bus.emit('elf:selected', file);
      if (flashing && target === session.options && !session.monitorOnly && session.status !== 'connecting') {
        // The target and image are reviewed together, even after a successful build.
        await openConnectDialog({ firmware: file, mock: target?.mock ?? connectionProfile().mock });
      }
    } catch (error) {
      if (current !== undefined && current !== generation) return;
      setStatus(t('Build failed'), 'error');
      append([{ text: error.message, diagnostic: { severity: 'error' } }]);
    } finally {
      pending = false;
      if (busy) {
        busy = false;
        render();
        bus.emit('build:busy', false);
        if (current === generation) discover({ keepLog: true });
      }
    }
  }

  host.build.onOutput(({ root, lines }) => { if (root === workspace.root) append(lines); });
  bus.on('build:select', id => { if (plans.some(plan => plan.id === id)) { select.value = id; render(); } });
  session.on('status', render);
  workspace.on('closing', () => {
    generation++;
    trusted.clear();
    if (busy) host.build.cancel().catch(() => {});
  });
  workspace.on('opened', discover);
  discover();
  return { el: h('div', { class: 'console build-view' }, toolbar, out), run };
}
