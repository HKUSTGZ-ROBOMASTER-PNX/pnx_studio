// Welcome page: start actions, recent folders, host/probe setup hints, shortcuts.
import { brandMark } from '../lib/brand.js';
import { h, icon, basename } from '../lib/dom.js';
import { workspace } from '../workspace.js';
import { connectMock } from './connection.js';
import { session } from '../session.js';
import { openRecording } from './recording.js';
import { chooseElf } from './symbols.js';
import { openPlot } from './plot-board.js';
import { t } from '../i18n.js';
import { workbench, showSidebar } from '../shell.js';
import { checkUpdates } from './update.js';

const SHORTCUTS = [
  ['Ctrl+Shift+B', 'Build'], ['Shift+F7', 'Build and flash'], ['F5', 'Connect / Continue'], ['Ctrl+P', 'Quick open'],
  ['Ctrl+Alt+B', 'Toggle inspector'], ['Ctrl+Shift+T', 'Reopen closed tab'], ['Ctrl+Alt+Enter', 'Toggle editor focus'], ['Ctrl+Shift+P', 'Command palette'],
];

async function showDemo() {
  if (session.status === 'connecting' || (session.connected && !session.options?.mock)) return;
  if (!session.connected && !await connectMock()) return;
  if (!session.options?.mock) return;
  const traces = ['mock.sine', 'mock.cosine'].map(id => session.variable(id)).filter(Boolean)
    .map(item => ({ key: item.expression }));
  const board = openPlot('demo', { temporary: true, title: t('Simulated target'), rate: 5000, windowSec: 0.2, traces });
  if (!board.traces.length) board.addTraces(traces.map(trace => ({ expression: trace.key })));
  showSidebar('symbols');
}

// The same step response as the app mark, with a small reference trace.
const wave = '<svg viewBox="0 0 240 80" fill="none" aria-hidden="true"><path d="M0 63H42V32H240" stroke="var(--info)" opacity=".7" stroke-dasharray="4 4"/><path d="M0 63H41C62 63 66 9 89 9S119 48 141 48S167 25 187 25S213 36 240 36" stroke="currentColor" stroke-width="2"/><circle cx="89" cy="9" r="4" fill="var(--bg-1)" stroke="currentColor" stroke-width="2"/></svg>';

export function createWelcome(hostInfo) {
  const recent = h('div', { class: 'welcome-list' });
  const recentBlock = h('section', null, h('h3', null, t('Recent')), recent);
  const action = (name, label, run) => h('button', { class: 'welcome-action', onclick: run }, icon(name), h('b', null, t(label)));
  const project = action('folderOpen', 'Open project', () => workspace.root ? workbench.panel.activate('build') : workspace.choose());
  const demo = action('chip', 'Try the simulated target', showDemo);
  const symbols = action('symbol', 'Load symbols from ELF', async () => {
    const file = await chooseElf();
    if (file) showSidebar('symbols');
  });
  const updateActions = () => {
    const realTarget = session.connected && !session.options?.mock;
    demo.disabled = session.status === 'connecting' || realTarget;
    demo.title = realTarget ? t('Disconnect the current target first.') : t('No hardware needed — explore every view');
    symbols.disabled = session.connected;
    symbols.title = session.connected ? t('Disconnect the current target first.') : t('Load symbols from ELF');
    project.replaceChildren(icon(workspace.root ? 'build' : 'folderOpen'), h('b', null, t(workspace.root ? 'Build configuration' : 'Open project')));
    project.title = workspace.root || t('Open Folder');
  };
  const renderRecent = () => {
    updateActions();
    recentBlock.hidden = !workspace.recent.length;
    recent.replaceChildren(...workspace.recent.map(folder => h('button', {
      class: 'welcome-link', title: folder,
      onclick: () => folder === workspace.root ? showSidebar('explorer') : workspace.open(folder).catch(error => workspace.emit('config:error', { folder, error })),
    }, icon('folder'), h('span', null, basename(folder)), h('span', { class: 'faint path' }, folder))));
  };
  const offs = [workspace.on('opened', renderRecent), session.on('status', updateActions)];
  renderRecent();
  const os = { windows: 'Windows', macos: 'macOS', linux: 'Linux', wsl: 'WSL 2' }[hostInfo.kind] || hostInfo.kind;
  const el = h('div', { class: 'welcome' },
    h('div', { class: 'welcome-inner' },
      h('div', { class: 'welcome-hero' }, brandMark('logo-big'),
        h('div', null, h('h1', null, 'Embedded Studio'), h('p', { class: 'muted' }, t('Build, debug and measure on Cortex-M'))),
        h('div', { class: 'welcome-wave', html: wave })),
      h('div', { class: 'welcome-actions' },
        project, symbols, demo, action('waves', 'Open recording', () => openRecording())),
      h('div', { class: 'welcome-grid' }, recentBlock, h('section', null,
        h('h3', null, t('Keyboard')),
        h('div', { class: 'shortcuts' }, SHORTCUTS.map(([keys, label]) =>
          h('div', { class: 'row' }, h('span', { class: 'grow muted' }, t(label)), h('kbd', null, keys)))))),
      h('div', { class: 'welcome-heading' },
        h('details', { class: 'host-card', open: !hostInfo.adapter },
          h('summary', null, t('This machine'), h('span', { class: 'faint' }, ' · ' + os + ' ' + hostInfo.arch)),
          h('div', { class: 'row' }, icon(hostInfo.adapter ? 'check' : 'warn'),
            hostInfo.adapter ? h('span', { class: 'muted mono path' }, hostInfo.adapter) : h('span', { class: 'err-text' }, t('Rust core not found — run `npm run build:native`.'))),
          h('ul', { class: 'hints' }, hostInfo.hints.map(hint => h('li', null, hint)))),
        h('button', { class: 'welcome-update', onclick: () => checkUpdates(hostInfo) }, icon('refresh'), t('Check for updates')))));
  return { el, dispose: () => offs.forEach(off => off()) };
}
