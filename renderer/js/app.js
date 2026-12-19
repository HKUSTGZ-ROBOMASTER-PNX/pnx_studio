// Bootstrap: build the shell, register built-in views and commands, load plugins.
import { h, icon, iconButton, basename } from './lib/dom.js';
import { bus } from './lib/emitter.js';
import { initShell, workbench, registerSidebar, showSidebar, toggleRegion, toggleFocus, regionVisible, resetLayout, welcomeLayout, revealDefaultInspector, notify, modal } from './shell.js';
import { session } from './session.js';
import { workspace } from './workspace.js';
import { t, setLanguage, language } from './i18n.js';
import { createToolbar, createStatusBar, openConnectDialog, quickConnect, flashFirmware, connectMock } from './views/connection.js';
import { createExplorer } from './views/explorer.js';
import { createSymbols, loadOfflineSymbols, clearOfflineSymbols, chooseElf } from './views/symbols.js';
import { createElfResolver, withFirmware } from './auto-elf.js';
import { createPeripherals } from './views/peripherals.js';
import { createRegisters } from './views/registers.js';
import { createWatch } from './views/watch.js';
import { createCallStack } from './views/callstack.js';
import { createConsole } from './views/console.js';
import { createBuild, openCode } from './views/build.js';
import { createMemory } from './views/memory.js';
import { openDisassembly } from './views/disassembly.js';
import { createWelcome } from './views/welcome.js';
import { checkUpdates } from './views/update.js';
import { createPluginsView } from './views/plugins.js';
import { openPalette, quickOpen } from './views/palette.js';
import { THEMES, applyTheme, currentTheme, toggleTheme, restoreTheme } from './themes.js';
import { initSourceRouting } from './views/source.js';
import { initPlots, openPlot } from './views/plot-board.js';
import { createPlotsPane } from './views/plots-pane.js';
import { openRecording } from './views/recording.js';
import { registerCommand, loadRendererPlugins, executeCommand } from './plugin-api.js';

const host = window.host;
const runBuild = action => workbench.panel.items.get('build').view.run(action);

/** Theme cards apply immediately, like VS Code's color theme picker. */
function themePicker() {
  const cards = THEMES.map(theme => {
    const [frame, surface, pane, accent, keyword, string] = theme.preview;
    const lines = [[keyword, 30], [string, 55], [accent, 40], [keyword, 22]];
    return h('button', { type: 'button', class: 'theme-card', dataset: { id: theme.id }, title: theme.label, onclick: () => { applyTheme(theme.id); mark(); } },
      h('span', { class: 'theme-preview', style: { background: frame } },
        h('span', { class: 'theme-preview-side', style: { background: pane } }, h('i', { style: { background: accent } })),
        h('span', { class: 'theme-preview-main', style: { background: surface } }, ...lines.map(([color, width]) => h('i', { style: { background: color, width: `${width}%` } })))),
      h('span', { class: 'theme-name' }, theme.label),
      h('span', { class: 'theme-kind faint' }, theme.kind === 'light' ? t('Light') : t('Dark')));
  });
  const mark = () => cards.forEach(card => card.classList.toggle('on', card.dataset.id === currentTheme().id));
  mark();
  return h('div', { class: 'theme-grid' }, cards);
}

function openSettings(hostInfo) {
  const lang = h('select', null, [['auto', t('Follow system')], ['en', 'English'], ['zh', '简体中文']].map(([value, label]) => h('option', { value, selected: (localStorage.getItem('studio.language') || 'auto') === value }, label)));
  const close = modal({
    title: t('Settings'),
    width: '640px',
    body: [
      h('div', { class: 'field' }, h('span', null, t('Color theme')), themePicker()),
      h('label', { class: 'field' }, h('span', null, t('Language')), lang),
      h('div', { class: 'field' }, h('span', null, t('Data folder')), h('code', { class: 'mono muted path' }, hostInfo.userData)),
      h('div', { class: 'field' }, h('span', null, t('Rust core')), h('code', { class: 'mono muted path' }, hostInfo.adapter || t('not found'))),
      h('div', { class: 'row' },
        h('div', { class: 'field grow' }, h('span', null, t('Versions')),
          h('span', { class: 'muted' }, [`Embedded Studio ${hostInfo.version}`, hostInfo.electron ? `Electron ${hostInfo.electron}` : 'Web', `${hostInfo.kind}/${hostInfo.arch}`].join(' · '))),
        h('button', { class: 'btn small', onclick: () => checkUpdates(hostInfo) }, icon('refresh'), t('Check for updates'))),
    ],
    footer: [h('button', { class: 'btn primary', onclick: () => {
      const changedLanguage = lang.value !== (localStorage.getItem('studio.language') || 'auto');
      try { localStorage.setItem('studio.language', lang.value); } catch { /* ignore */ }
      close();
      if (changedLanguage) location.reload();
    } }, t('Save'))],
  });
}

function bindKeys() {
  window.addEventListener('keydown', event => {
    const mod = event.ctrlKey || event.metaKey;
    const run = (fn) => { event.preventDefault(); Promise.resolve().then(fn).catch(error => notify(error.message, 'error')); };
    if (event.defaultPrevented || event.isComposing || document.querySelector('#overlay .backdrop, #overlay .menu')) return;
    if (mod && event.altKey && event.key === 'Enter') return run(toggleFocus);
    if (mod && event.altKey && event.key.toLowerCase() === 'b') return run(() => toggleRegion('inspector'));
    if (mod && ['PageUp', 'PageDown'].includes(event.key)) return run(() => {
      const { editor } = workbench;
      if (!editor.order.length) return;
      const i = editor.order.indexOf(editor.active);
      editor.activate(editor.order[(i + (event.key === 'PageUp' ? -1 : 1) + editor.order.length) % editor.order.length]);
    });
    if (mod && event.shiftKey && event.key.toLowerCase() === 'p') return run(openPalette);
    if (mod && !event.altKey && event.key.toLowerCase() === 'p') return run(quickOpen);
    if (mod && event.shiftKey && event.key.toLowerCase() === 't') return run(() => workbench.editor.reopen());
    if (mod && event.shiftKey && event.key.toLowerCase() === 'b') return run(() => runBuild());
    if (mod && !event.shiftKey && event.key.toLowerCase() === 'b') return run(() => toggleRegion('sidebar'));
    if (mod && !event.shiftKey && event.key.toLowerCase() === 'j') return run(() => toggleRegion('panel'));
    if (mod && event.shiftKey && event.key === 'F5') return run(() => session.debug('restart'));
    switch (event.key) {
      case 'F5': return run(() => event.shiftKey ? session.disconnect() : session.halted ? session.debug('continue') : quickConnect());
      case 'F6': return run(() => session.debug('pause'));
      case 'F7': return run(() => runBuild(event.shiftKey ? 'flash' : 'build'));
      case 'F10': return run(() => session.halted && session.debug('next'));
      case 'F11': return run(() => session.halted && session.debug(event.shiftKey ? 'stepOut' : 'stepIn'));
      default: return undefined;
    }
  });
}

function registerCoreCommands(hostInfo) {
  const commands = [
    ['studio.quickOpen', t('Quick open'), quickOpen],
    ['studio.connect', t('Connect to target…'), () => openConnectDialog()],
    ['studio.connectMock', t('Connect to simulated target'), connectMock],
    ['studio.chooseElf', t('Load symbols from ELF'), chooseElf],
    ['studio.disconnect', t('Disconnect'), () => session.disconnect()],
    ['studio.flash', t('Flash firmware'), flashFirmware],
    ['studio.build', t('Build'), () => runBuild()],
    ['studio.configure', t('Configure'), () => runBuild('configure')],
    ['studio.buildFlash', t('Build and flash'), () => runBuild('flash')],
    ['studio.showBuild', t('Build configuration'), () => workbench.panel.activate('build')],
    ['studio.openCode', t('Open in VS Code'), () => openCode()],
    ['studio.continue', t('Continue'), () => session.debug('continue')],
    ['studio.pause', t('Pause'), () => session.debug('pause')],
    ['studio.stepOver', t('Step over'), () => session.debug('next')],
    ['studio.stepIn', t('Step into'), () => session.debug('stepIn')],
    ['studio.stepOut', t('Step out'), () => session.debug('stepOut')],
    ['studio.reset', t('Reset target'), () => session.debug('restart')],
    ['studio.disassembly', t('Disassembly'), openDisassembly],
    ['studio.newPlot', t('New plot'), () => openPlot()],
    ['studio.openRecording', t('Open recording'), () => openRecording()],
    ['studio.openFolder', t('Open folder…'), () => workspace.choose()],
    ['studio.welcome', t('Show welcome page'), () => openWelcome(hostInfo)],
    ['studio.reopen', t('Reopen closed tab'), () => workbench.editor.reopen()],
    ['studio.toggleSidebar', t('Toggle sidebar'), () => toggleRegion('sidebar')],
    ['studio.togglePanel', t('Toggle bottom panel'), () => toggleRegion('panel')],
    ['studio.resetLayout', t('Reset layout'), resetLayout],
    ['studio.focus', t('Toggle editor focus'), toggleFocus],
    ['studio.showWatch', t('Show watch'), () => workbench.inspector.activate('watch')],
    ['studio.showRegisters', t('Show registers'), () => workbench.inspector.activate('registers')],
    ['studio.showSymbols', t('Variables'), () => showSidebar('symbols')],
    ['studio.toggleInspector', t('Toggle inspector'), () => toggleRegion('inspector')],
    ['studio.toggleTheme', t('Toggle theme'), toggleTheme],
    ...THEMES.map(theme => [`studio.theme.${theme.id}`, `${t('Color theme')}: ${theme.label}`, () => applyTheme(theme.id)]),
    ['studio.settings', t('Settings'), () => openSettings(hostInfo)],
    ['studio.checkUpdates', t('Check for updates'), () => checkUpdates(hostInfo)],
    ['studio.reload', t('Reload window'), () => host.reload()],
  ];
  for (const [id, title, run] of commands) registerCommand(id, title, run);
}

function openWelcome(hostInfo) {
  workbench.editor.open({ id: 'welcome', title: t('Welcome'), icon: 'info', create: () => createWelcome(hostInfo) });
}

async function main() {
  restoreTheme();
  setLanguage(localStorage.getItem('studio.language') || 'auto');
  document.documentElement.lang = language();

  const hostInfo = await host.info();
  const layout = initShell();
  createToolbar(document.getElementById('toolbar'), {
    onPalette: openPalette,
    onBuild: runBuild,
    onShowBuild: () => workbench.panel.activate('build'),
    onToggleTheme: toggleTheme,
    onSettings: () => openSettings(hostInfo),
  });
  createStatusBar(document.getElementById('statusbar'), hostInfo);

  let pluginDescription = null;
  const pluginsView = { current: null };
  registerSidebar({ id: 'explorer', title: t('Explorer'), label: t('Files'), icon: 'files', create: createExplorer });
  registerSidebar({ id: 'symbols', title: t('Variables'), label: t('Variables'), icon: 'symbol', create: createSymbols });
  registerSidebar({ id: 'plots', title: t('Plots'), label: t('Plots'), icon: 'waves', create: createPlotsPane });
  registerSidebar({ id: 'peripherals', title: t('Peripherals'), label: t('Periph.'), icon: 'chip', create: createPeripherals });
  registerSidebar({ id: 'plugins', title: t('Plugins'), label: t('Plugins'), icon: 'plugin', bottom: true, create: () => (pluginsView.current = createPluginsView(() => pluginDescription)) });

  const newPlot = iconButton('chartAdd', t('New plot'), () => openPlot(), { class: 'small new-plot' });
  workbench.editor.actions.prepend(newPlot);
  workbench.editor.on('activate', id => { newPlot.hidden = id === 'welcome'; });
  workbench.editor.on('change', () => { if (!workbench.editor.active) newPlot.hidden = false; });

  workbench.inspector.open({ id: 'registers', title: t('Registers'), closable: false, create: createRegisters }, { activate: false });
  workbench.inspector.open({ id: 'watch', title: t('Watch'), closable: false, create: createWatch }, { activate: false });
  workbench.inspector.open({ id: 'callstack', title: t('Call Stack'), closable: false, create: createCallStack }, { activate: false });
  workbench.panel.open({ id: 'console', title: t('Console'), closable: false, create: createConsole }, { activate: false });
  workbench.panel.open({ id: 'build', title: t('Build'), closable: false, create: createBuild }, { activate: false });
  workbench.panel.open({ id: 'memory', title: t('Memory'), closable: false, create: createMemory }, { activate: false });

  initSourceRouting();
  initPlots();
  bus.on('recording:open', openRecording);
  bus.on('disassembly:open', openDisassembly);
  openWelcome(hostInfo);
  registerCoreCommands(hostInfo);
  bindKeys();

  // Inspector follows the debug state: registers when halted.
  session.on('connected', revealDefaultInspector);
  session.on('stopped', () => {
    if (regionVisible('inspector') && workbench.inspector.active !== 'watch' && workbench.inspector.active !== 'callstack') workbench.inspector.activate('registers');
  });
  const revealWatch = () => workbench.inspector.activate('watch');
  bus.on('watch:add', revealWatch);
  bus.on('watch:add-many', revealWatch);
  session.on('subscriptionError', info => notify(t('Cannot sample {count} channels. Limit: {limit}. Remove signals to resume.', info), 'error'));
  workspace.on('config:error', ({ folder, error }) => notify(`${t('Workspace configuration error')}: ${folder}: ${error.message}`, 'error', 0));
  bus.on('elf:choose', chooseElf);
  bus.on('elf:selected', elf => {
    clearOfflineSymbols();
    if (elf) loadOfflineSymbols(elf);
    workspace.saveSettings({ connection: withFirmware(workspace.settings.connection, elf) });
    if (elf) notify(t('Firmware set to {file}', { file: basename(elf) }), 'ok', 2500);
  });
  const resolveWorkspaceElf = createElfResolver({
    workspace, host, loadSymbols: loadOfflineSymbols, clearSymbols: clearOfflineSymbols,
    onDetected: (elf, count) => notify(t(count > 1 ? 'Detected firmware {file} (newest of {n})' : 'Detected firmware {file}', { file: basename(elf), n: count }), 'ok', 3500),
  });
  workspace.on('opened', ({ quiet, folder }) => {
    workbench.editor.closed.length = 0;
    workbench.editor.emit('change');
    document.title = `${basename(workspace.root)} — Embedded Studio`;
    if (!quiet) showSidebar('explorer');
    resolveWorkspaceElf(folder);
  });

  const restored = showSidebar(layout.sidebar || 'explorer');
  if (!restored) showSidebar('explorer');
  if (layout.sidebar === null || layout['collapsed.sidebar']) toggleRegion('sidebar', false);
  await workspace.init();
  welcomeLayout(!!workspace.root);

  try { pluginDescription = await loadRendererPlugins(); pluginsView.current?.render(); }
  catch (error) { notify(`${t('Plugins')}: ${error.message}`, 'error'); }
  if (!restored && layout.sidebar && !layout['collapsed.sidebar']) showSidebar(layout.sidebar);
  for (const id of ['panel', 'inspector']) {
    const selected = layout['active.' + id];
    if (selected) workbench[id].activate(selected, { reveal: false });
  }
  await session.adoptExisting();

  // Handle for devtools and scripts/smoke.mjs; not part of the plugin API.
  window.studioDebug = { session, workbench, workspace, bus, openPlot, showSidebar, applyTheme, executeCommand };

  if (!hostInfo.adapter) notify(t('Rust core not found — run `npm run build:native`.'), 'error', 0);
  if (hostInfo.startMock && !session.connected) connectMock();
}

main().catch(error => {
  document.body.append(h('pre', { class: 'fatal' }, `Embedded Studio failed to start:\n${error.stack || error.message}`));
});
