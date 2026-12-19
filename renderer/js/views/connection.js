// Toolbar (connection pill + debug controls), connect dialog and status bar.
import { brandMark } from '../lib/brand.js';
import { h, icon, iconButton, basename, formatValue } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { modal, notify, menu, createLayoutControls } from '../shell.js';
import { session } from '../session.js';
import { workspace } from '../workspace.js';
import { resolveProfile } from '../auto-elf.js';
import { t } from '../i18n.js';

const host = window.host;
const PROFILE_KEY = 'studio.connection.v1';

function loadProfile() {
  try { return JSON.parse(localStorage.getItem(PROFILE_KEY)) || {}; } catch { return {}; }
}
function saveProfile(profile) { try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)); } catch { /* ignore */ } }

const toolbarExtras = h('div', { class: 'toolbar-group plugin-tools', hidden: true });
const tools = new Map();
let toolsButton;

export function addToolbarAction({ title, icon: iconName = 'plugin', run, inMenu = false }) {
  const button = iconButton(iconName, title, run);
  if (inMenu) {
    tools.set(button, iconName);
    toolsButton.hidden = false;
  } else toolbarExtras.append(button);
  toolbarExtras.hidden = false;
  return { button, dispose: () => {
    tools.delete(button);
    button.remove();
    toolsButton.hidden = !tools.size;
    toolbarExtras.hidden = !tools.size && toolbarExtras.childElementCount === 1;
  } };
}

export function connectionProfile() {
  return resolveProfile(loadProfile(), workspace.settings.connection, !!workspace.root);
}

// ---------------------------------------------------------------- connect dialog
export async function openConnectDialog({ mock = false, firmware } = {}) {
  const profile = { ...connectionProfile(), ...(firmware && session.connected ? session.options : {}), mock };
  if (firmware) {
    profile.elf = firmware;
    profile.flash = true;
    if (profile.mode === 'monitor') profile.mode = 'attach';
  }
  const project = workspace.root;
  let probes = [];
  const probeSelect = h('select', { class: 'grow' }, h('option', { value: 'auto' }, t('Auto (single probe)')));
  const probeStatus = h('span', { class: 'faint' });
  const chipInput = h('input', { type: 'text', value: profile.chip || '', placeholder: 'e.g. STM32F407VGTx', list: 'studio-targets', spellcheck: false, class: 'grow' });
  const chipList = h('datalist', { id: 'studio-targets' });
  const elfInput = h('input', { type: 'text', value: profile.elf || '', placeholder: t('Firmware with DWARF debug info (.elf / .axf)'), spellcheck: false, class: 'grow' });
  const elfMenuButton = iconButton('chevronDown', t('Recent builds in workspace'), async event => {
    const anchor = event.currentTarget;
    const files = workspace.root ? await host.workspace.findElfs(workspace.root) : [];
    if (!anchor.isConnected || project !== workspace.root) return;
    if (!files.length) { notify(t('No .elf/.axf files found in the workspace'), 'warn'); return; }
    menu(anchor, files.slice(0, 12).map(file => ({ label: file.slice((workspace.root || '').length).replace(/^[\\/]/, ''), icon: 'file', run: () => { elfInput.value = file; } })));
  });
  const speedInput = h('input', { type: 'number', value: profile.speedKHz, min: 1, max: 100000, step: 100 });
  const protocolSelect = h('select', null, ['swd', 'jtag'].map(value => h('option', { value, selected: profile.protocol === value }, value.toUpperCase())));
  const underReset = h('input', { type: 'checkbox', checked: !!profile.connectUnderReset });
  const flashBox = h('input', { type: 'checkbox', checked: !!profile.elf && profile.flash === true });
  const mockBox = h('input', { type: 'checkbox', checked: !!profile.mock });
  const adapterSelect = h('select', { class: 'grow' }, h('option', { value: 'builtin' }, t('Built-in Rust core (probe-rs)')));
  let profiles = [];
  const launch = h('select', { 'aria-label': t('VS Code configuration') }, h('option', { value: '' }, t('Manual configuration')));
  const launchField = h('label', { class: 'field', hidden: true }, h('span', null, t('VS Code configuration')), launch);
  const submit = h('button', { class: 'btn primary', onclick: () => connect() });

  let mode = profile.mode;
  const modes = [
    ['attach', t('Debug'), () => flashBox.checked ? t('Flash, reset, keep running') : t('Attach, keep running')],
    ['launch', t('Launch'), () => flashBox.checked ? t('Flash, reset, run to main') : t('Reset, run to main')],
    ['monitor', t('Monitor'), () => t('Read-only, never halts')],
  ];
  const hints = modes.map(([, , hint]) => h('small', { class: 'muted' }, hint()));
  const renderModes = () => {
    modeButtons.forEach((button, i) => button.classList.toggle('on', modes[i][0] === mode));
    hints.forEach((hint, i) => { hint.textContent = modes[i][2](); });
    flashRow.hidden = mode === 'monitor';
    underReset.disabled = mode === 'monitor';
    const program = flashBox.checked && mode !== 'monitor' && !mockBox.checked;
    submit.replaceChildren(icon(program ? 'flash' : 'plug'), t(program ? 'Flash and connect' : 'Connect'));
  };
  const modeButtons = modes.map(([value, label], i) => h('button', { type: 'button', class: value === mode ? 'on' : '', onclick: () => { mode = value; renderModes(); } }, h('b', null, label), hints[i]));
  const flashRow = h('label', { class: 'row', hidden: mode === 'monitor' }, flashBox, t('Flash firmware before starting'));
  flashBox.addEventListener('change', renderModes);
  renderModes();

  launch.onchange = () => {
    const selected = profiles[launch.value];
    chipInput.value = selected ? selected.chip || '' : profile.chip || '';
    elfInput.value = firmware || (selected ? selected.elf || '' : profile.elf || '');
    protocolSelect.value = selected?.protocol || profile.protocol;
    speedInput.value = selected?.speedKHz || profile.speedKHz;
    // A launch.json describes a target, not consent to program it.
    flashBox.checked = !!firmware || (!selected && !!profile.elf && profile.flash === true);
    mode = selected?.mode || profile.mode;
    renderModes();
  };

  const refreshProbes = async () => {
    probeStatus.textContent = t('Scanning…');
    try {
      probes = await host.probes.list();
      probeSelect.replaceChildren(h('option', { value: 'auto' }, t('Auto (single probe)')),
        ...probes.map(probe => h('option', { value: probe.selector, selected: probe.selector === profile.probe }, `${probe.family} · ${probe.identifier}${probe.serialNumber ? ` · ${probe.serialNumber}` : ''}`)));
      probeStatus.textContent = probes.length ? t('{n} probe(s) found', { n: probes.length }) : t('No probe found');
      probeStatus.className = probes.length ? 'muted' : 'err-text';
    } catch (error) { probeStatus.textContent = error.message; probeStatus.className = 'err-text'; }
  };

  const connect = async () => {
    if (project !== workspace.root) { close(); return; }
    const options = {
      mode, mock: mockBox.checked, chip: chipInput.value.trim(), elf: elfInput.value.trim(),
      probe: probeSelect.value, speedKHz: Number(speedInput.value) || 4000, protocol: protocolSelect.value,
      connectUnderReset: mode !== 'monitor' && underReset.checked, flash: mode !== 'monitor' && flashBox.checked, adapter: adapterSelect.value,
    };
    if (!options.mock && !options.chip) { notify(t('Choose the target chip first'), 'warn'); chipInput.focus(); return; }
    if (!options.mock && options.flash && !options.elf) { notify(t('Choose firmware'), 'warn'); elfInput.focus(); return; }
    if (mode === 'launch' && !options.elf) { notify(t('Launch needs a firmware ELF'), 'warn'); return; }
    const selected = profiles[launch.value];
    if (options.elf !== connectionProfile().elf) bus.emit('elf:selected', options.elf);
    saveProfile(options);
    workspace.saveSettings({
      connection: options,
      ...(selected?.svd ? { svd: selected.svd } : {}),
      ...(selected?.task ? { build: { ...workspace.settings.build, id: selected.task } } : {}),
    });
    if (selected?.svd) bus.emit('svd:load', selected.svd);
    if (selected?.task) bus.emit('build:select', selected.task);
    close();
    await connectWith(options);
  };

  const close = modal({
    title: t(firmware ? 'Flash firmware' : 'Connect to target'),
    width: '600px',
    body: [
      h('div', { class: 'segmented' }, modeButtons),
      launchField,
      h('div', { class: 'field' }, h('span', null, t('Probe')), h('div', { class: 'row' }, probeSelect, iconButton('refresh', t('Rescan probes'), refreshProbes)), probeStatus),
      h('div', { class: 'field' }, h('span', null, t('Target chip')), h('div', { class: 'row' }, chipInput), chipList),
      h('div', { class: 'field' }, h('span', null, t('Firmware ELF')), h('div', { class: 'row' }, elfInput, elfMenuButton,
        h('button', { class: 'btn', onclick: async () => { const file = await host.dialog.openFile({ title: t('Choose firmware'), defaultPath: workspace.root || undefined, filters: [{ name: 'ELF', extensions: ['elf', 'axf', 'out'] }, { name: 'All', extensions: ['*'] }] }); if (file) elfInput.value = file; } }, t('Browse…')))),
      flashRow,
      h('div', { class: 'row wrap' }, h('label', { class: 'row', title: t('Simulated target, no hardware needed') }, mockBox, t('Simulated target'))),
      h('details', { class: 'connect-advanced', open: !!profile.connectUnderReset || (profile.adapter && profile.adapter !== 'builtin') },
        h('summary', null, t('Connection options')),
        h('div', { class: 'grid-2' },
          h('label', { class: 'field' }, h('span', null, t('Protocol')), protocolSelect),
          h('label', { class: 'field' }, h('span', null, t('Clock (kHz)')), speedInput)),
        h('label', { class: 'row' }, underReset, t('Connect under reset')),
        h('label', { class: 'field' }, h('span', null, t('Debug core')), adapterSelect)),
    ],
    footer: [h('button', { class: 'btn ghost', onclick: () => close() }, t('Cancel')), submit],
  });
  chipInput.closest('.modal').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.target.matches('input[type=text], input[type=number]')) connect();
  });
  const updateMock = () => {
    probeSelect.closest('.field').hidden = mockBox.checked;
    if (!mockBox.checked) refreshProbes();
    renderModes();
  };
  mockBox.addEventListener('change', updateMock);
  updateMock();
  if (project) host.build.discover(project).then(result => {
    if (!launch.isConnected) return;
    profiles = result.profiles;
    launch.append(...profiles.map((item, i) => h('option', { value: String(i) }, item.label)));
    launchField.hidden = !profiles.length;
  }).catch(error => notify(error.message, 'warn'));
  let targets;
  // Filter before inserting datalist elements. The full chip database can
  // contain thousands of names and the simulated target never needs it.
  const suggest = async () => {
    if (mockBox.checked) return;
    try {
      const names = await (targets ??= host.probes.targets());
      const needle = chipInput.value.toLowerCase();
      if (chipInput.isConnected) chipList.replaceChildren(...names.filter(name => name.toLowerCase().includes(needle)).slice(0, 80).map(name => h('option', { value: name })));
    } catch { targets = null; }
  };
  chipInput.addEventListener('focus', suggest);
  chipInput.addEventListener('input', suggest);
  host.plugins.describe().then(({ adapters }) => adapterSelect.append(...adapters.map(item => h('option', { value: item.id, selected: item.id === profile.adapter }, item.label)))).catch(() => {});
}

export async function connectWith(options) {
  try {
    await session.connect(options);
    notify(options.mock ? t('Connected to simulated target') : t('Connected to {chip}', { chip: options.chip }), 'ok');
    return true;
  } catch (error) {
    notify(`${t('Connection failed')}: ${error.message}`, 'error', 12000);
    return false;
  }
}

export const connectMock = () => connectWith({ mock: true, mode: 'attach', flash: false, adapter: 'builtin' });

export async function quickConnect() {
  if (session.connected || session.status === 'connecting') return;
  const profile = connectionProfile();
  if (profile.mock || (profile.chip && (!workspace.root || workspace.settings.connection?.chip))) await connectWith(profile);
  else openConnectDialog();
}

/**
 * Flashing always (re)starts the session: programming under a live, possibly
 * halted debug session leaves stale breakpoints, frames and symbols behind.
 * Show the firmware and target together when the project or image has changed.
 */
export async function flashFirmware() {
  if (session.status === 'connecting') return;
  if (session.monitorOnly) { notify(t('Monitor-only session: writes are disabled'), 'warn'); return; }
  const project = workspace.root, generation = session.generation;
  const profile = connectionProfile();
  const base = session.connected ? session.options : profile;
  const elf = profile.elf || (!workspace.root && base.elf) || await host.dialog.openFile({ title: t('Choose firmware'), filters: [{ name: 'ELF', extensions: ['elf', 'axf', 'out'] }] });
  if (!elf || project !== workspace.root || generation !== session.generation || connectionProfile().elf !== profile.elf) return;
  if (!session.connected || base.elf !== elf || (profile.chip && profile.chip !== base.chip)) {
    return openConnectDialog({ mock: base.mock, firmware: elf });
  }
  const mode = base.mode !== 'monitor' ? base.mode : 'launch';
  notify(t('Flashing {file}…', { file: basename(elf) }));
  // startSession serializes stopping the previous adapter and starting its
  // replacement. An extra stop here would race a subsequent connection.
  if (await connectWith({ ...base, elf, mode, flash: true })) notify(t('Flash complete'), 'ok');
}

async function debugAction(command) {
  try { await session.debug(command); } catch (error) { notify(error.message, 'error'); }
}

// ---------------------------------------------------------------- toolbar
export function createToolbar(root, { onToggleTheme, onSettings, onBuild, onShowBuild, onPalette }) {
  const pill = h('button', { class: 'conn-pill', title: t('Connection'), onclick: event => pillMenu(event.currentTarget) },
    h('span', { class: 'dot' }), h('span', { class: 'label' }), h('span', { class: 'detail' }), icon('chevronDown'));
  const connectButton = h('button', { class: 'btn primary', onclick: quickConnect, title: 'F5' }, icon('plug'), t('Connect'));

  const buttons = {
    continue: iconButton('play', `${t('Continue')} (F5)`, () => debugAction('continue'), { class: 'go' }),
    pause: iconButton('pause', `${t('Pause')} (F6)`, () => debugAction('pause'), { class: 'hold' }),
    next: iconButton('stepOver', `${t('Step over')} (F10)`, () => debugAction('next'), { class: 'step' }),
    stepIn: iconButton('stepInto', `${t('Step into')} (F11)`, () => debugAction('stepIn'), { class: 'step' }),
    stepOut: iconButton('stepOut', `${t('Step out')} (Shift+F11)`, () => debugAction('stepOut'), { class: 'step' }),
    restart: iconButton('restart', `${t('Reset target')} (Ctrl+Shift+F5)`, () => debugAction('restart'), { class: 'reset' }),
    stop: iconButton('stop', `${t('Disconnect')} (Shift+F5)`, () => session.disconnect(), { class: 'reset' }),
  };
  const flashButton = h('button', { class: 'btn small ghost', title: t('Flash firmware'), onclick: flashFirmware }, icon('flash'), h('span', null, t('Flash')));
  const buildButton = h('button', { class: 'btn small ghost', title: t('Build') + ' (Ctrl+Shift+B)', onclick: () => onBuild() }, icon('build'), h('span', null, t('Build')));
  const buildMenu = iconButton('chevronDown', t('Build configuration'), event => menu(event.currentTarget, [
    { label: t('Build configuration'), icon: 'settings', run: onShowBuild },
    ...(!session.monitorOnly ? [{ label: t('Build and flash'), hint: 'Shift+F7', icon: 'flash', run: () => onBuild('flash') }] : []),
  ]), { class: 'small' });
  const themeButton = iconButton(document.documentElement.dataset.kind === 'light' ? 'moon' : 'sun', t('Toggle theme'), onToggleTheme);
  const debug = h('div', { class: 'toolbar-group debug' }, Object.values(buttons));
  toolsButton = h('button', { class: 'btn small ghost', hidden: true, title: t('Tools'), onclick: event => {
    menu(event.currentTarget, [...tools].filter(([button]) => !button.disabled && !button.hidden).map(([button, name]) =>
      ({ label: button.title, icon: name, run: () => button.click() })));
  } }, icon('plugin'), h('span', null, t('Tools')), icon('chevronDown'));
  toolbarExtras.append(toolsButton);

  root.append(
    h('div', { class: 'brand' }, brandMark('logo'), h('span', null, 'Embedded Studio')),
    pill, connectButton,
    debug,
    h('div', { class: 'toolbar-group build-group' }, buildButton, buildMenu, flashButton),
    toolbarExtras,
    h('div', { class: 'toolbar-spacer' }),
    iconButton('search', t('Command palette') + ' (Ctrl+Shift+P)', onPalette), createLayoutControls(), themeButton,
    iconButton('settings', t('Settings'), onSettings),
  );

  let building = false;
  const render = () => {
    const status = session.status;
    pill.dataset.status = status;
    const options = session.options;
    pill.querySelector('.label').textContent = {
      disconnected: t('Not connected'), connecting: t('Connecting…'), running: t('Running'), halted: t('Halted'),
    }[status];
    pill.querySelector('.detail').textContent = options ? [options.mock ? t('Simulated') : options.chip, options.elf ? basename(options.elf) : null, options.mode === 'monitor' ? t('monitor') : null].filter(Boolean).join(' · ') : '';
    connectButton.hidden = session.connected;
    debug.hidden = !session.connected;
    for (const button of Object.values(buttons)) button.hidden = session.monitorOnly && button !== buttons.stop;
    connectButton.disabled = status === 'connecting';
    pill.title = [t('Connection'), pill.querySelector('.detail').textContent].filter(Boolean).join(' · ');
    const canStep = session.halted && !session.monitorOnly;
    buttons.continue.disabled = !canStep;
    buttons.pause.disabled = status !== 'running' || session.monitorOnly;
    buttons.next.disabled = buttons.stepIn.disabled = buttons.stepOut.disabled = !canStep;
    buttons.restart.disabled = !session.connected || session.monitorOnly;
    buttons.stop.disabled = !session.connected;
    buildButton.disabled = building;
    flashButton.disabled = building || status === 'connecting' || session.monitorOnly;
  };
  session.on('status', render);
  session.on('connected', render);
  bus.on('build:busy', busy => { building = busy; render(); });
  render();
  bus.on('theme', theme => themeButton.replaceChildren(icon(theme.kind === 'light' ? 'moon' : 'sun')));
}

function pillMenu(anchor) {
  const items = session.connected
    ? [{ label: t('Disconnect'), icon: 'unplug', run: () => session.disconnect() }, { label: t('Reconnect…'), icon: 'plug', run: () => openConnectDialog({ mock: session.options?.mock }) }]
    : [{ label: t('Connect…'), icon: 'plug', hint: 'F5', run: () => openConnectDialog() }, { label: t('Connect to simulated target'), icon: 'chip', run: connectMock }];
  menu(anchor, items);
}

// ---------------------------------------------------------------- status bar
export function createStatusBar(root, hostInfo) {
  const state = h('button', { class: 'item clickable project-status', onclick: () => workspace.choose() });
  const rate = h('div', { class: 'item', title: t('Measured sample rate') });
  const dropped = h('div', { class: 'item' });
  const pc = h('div', { class: 'item mono' });
  const firmware = h('button', { class: 'item clickable project-status', onclick: () => bus.emit('elf:choose') });
  root.append(state, firmware, pc, rate, dropped, h('div', { class: 'spacer' }),
    h('div', { class: 'item', title: hostInfo.adapter || t('studio-adapter not found') }, icon('chip'), hostInfo.adapter ? t('Rust core ready') : h('span', { class: 'err-text' }, t('Rust core missing'))),
    h('div', { class: 'item' }, `${hostInfo.kind.toUpperCase()} ${hostInfo.arch}`),
    h('div', { class: 'item faint' }, `v${hostInfo.version}`));
  const render = () => {
    root.dataset.status = session.status;
    state.title = workspace.root || t('Open Folder');
    state.replaceChildren(icon('folderOpen'), h('span', null, workspace.root ? basename(workspace.root) : t('Open Folder')));
    const elf = connectionProfile().elf;
    state.hidden = !workspace.root;
    firmware.hidden = !elf;
    firmware.title = elf || t('Choose firmware');
    firmware.replaceChildren(icon('file'), h('span', null, elf ? basename(elf) : t('Choose firmware')));
    if (!session.connected || session.halted) { rate.textContent = ''; dropped.textContent = ''; pc.textContent = ''; }
  };
  session.on('status', render);
  session.on('connected', render);
  workspace.on('opened', render);
  workspace.on('saved', render);
  session.on('subscriptions', plan => {
    const groups = [[plan.ids.length, plan.rate], [plan.backgroundIds.length, plan.backgroundRate]];
    rate.title = groups.filter(([n]) => n).map(([n, hz]) => t('{n} signals', { n }) + ' × ' + hz + ' Hz').join(' · ');
    if (!plan.ids.length) rate.textContent = '';
  });
  session.on('coreState', coreState => {
    const sps = session.status === 'running' ? coreState.actualSamplesPerSecond || 0 : 0;
    rate.textContent = sps ? `${formatValue(Math.round(sps))} S/s` : '';
    dropped.textContent = coreState.droppedFrames ? t('{n} dropped', { n: coreState.droppedFrames }) : '';
  });
  session.on('frame', frame => { pc.textContent = frame?.instructionPointerReference ? `PC ${frame.instructionPointerReference}` : ''; });
  render();
}
