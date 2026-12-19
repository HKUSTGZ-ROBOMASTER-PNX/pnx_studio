import { h, icon } from '../lib/dom.js';
import { t } from '../i18n.js';
import { modal, notify } from '../shell.js';

const releases = 'https://github.com/HKUSTGZ-ROBOMASTER-PNX/pnx_studio/releases/latest';
const mib = bytes => `${(bytes / 1048576).toFixed(1)} MiB`;
let lastDialog;

function explain(error) {
  if (/HTTP (403|429)/.test(error.message)) return t('GitHub denied or rate-limited the request. Try again later.');
  if (/HTTP 404/.test(error.message)) return t('The release or package is not available on GitHub.');
  if (/ENOENT/.test(error.message)) return t('The downloaded file was moved or removed. Check again to download it.');
  if (/timeout|timed out/i.test(error.message)) return t('The update request timed out. Check your connection and retry.');
  if (/fetch failed|terminated/i.test(error.message)) return t('Cannot reach GitHub. Check your network or proxy settings.');
  return t(error.message);
}

function confirmInstall(api) {
  const install = h('button', { class: 'btn primary', onclick: async () => {
    install.disabled = true;
    try { await api.apply(); close(); }
    catch (error) { install.disabled = false; notify(explain(error), 'error'); }
  } }, t('Install and quit'));
  const close = modal({ title: t('Install update'),
    body: t('The application will close and install the update. Disconnect your target and save your work first.'),
    footer: [h('button', { class: 'btn', onclick: () => close() }, t('Cancel')), install],
  });
}

export function checkUpdates(hostInfo, api = window.host.update) {
  if (lastDialog?.isConnected) return;
  const title = h('strong', { role: 'status' });
  const percent = h('span', { class: 'mono muted' });
  const progress = h('progress', { 'aria-label': t('Check for updates') });
  const detail = h('div', { class: 'muted' });
  const path = h('code', { class: 'mono muted', hidden: true });
  const body = h('div', { class: 'update-state' },
    h('div', { class: 'row' }, title, h('span', { class: 'grow' }), percent), progress, detail, path);
  lastDialog = body;
  async function reveal() {
    try { await api.show(); } catch (error) { failed(error); }
  }
  const show = h('button', { class: 'btn', hidden: true, onclick: reveal }, t('Show downloaded file'));
  const action = h('button', { class: 'btn primary' });
  const open = h('button', { class: 'btn ghost small', onclick: async () => {
    try { await window.host.shell.openExternal(releases); } catch (error) { notify(error.message, 'error'); }
  } }, icon('external'), t('GitHub Releases'));
  const close = modal({ title: t('Check for updates'), width: '490px', body,
    footer: [open, h('span', { class: 'grow' }), show, action], onClose: () => off(),
  });
  const off = api.onProgress(({ received, total }) => {
    if (progress.hidden) return;
    if (total > 0) {
      progress.max = total;
      progress.value = received;
      percent.textContent = `${Math.floor(progress.position * 100)}%`;
    }
    detail.textContent = total ? `${mib(received)} / ${mib(total)}` : mib(received);
  });

  function render(heading, description, label, run, pending = false) {
    title.textContent = heading;
    detail.textContent = description;
    progress.hidden = !pending;
    progress.removeAttribute('value');
    progress.setAttribute('aria-label', heading);
    percent.textContent = '';
    path.hidden = show.hidden = true;
    action.textContent = t(label);
    action.disabled = false;
    // A double click on Download must not also activate the new Cancel action.
    action.onclick = event => { if (event.detail < 2) run(); };
  }
  function failed(error) {
    render(t('Update failed'), explain(error), 'Retry', check);
  }
  function ready(file) {
    const hint = hostInfo.canInstallUpdate ? t('Disconnect the target before installing an update') :
      file.endsWith('.AppImage') ? t('Move the AppImage to your applications folder and run it.') : t('Open the downloaded package to install it.');
    render(t('Download verified'), hint, hostInfo.canInstallUpdate ? 'Install update' : 'Show downloaded file',
      hostInfo.canInstallUpdate ? () => confirmInstall(api) : reveal);
    show.hidden = !hostInfo.canInstallUpdate;
    path.hidden = false;
    path.textContent = file;
  }
  async function download() {
    render(t('Downloading and verifying update…'), t('You can close this window while the download continues.'), 'Cancel download', async () => {
      action.disabled = true;
      try { await api.cancel(); } catch (error) { failed(error); }
    }, true);
    try {
      const file = await api.download();
      ready(file.path);
      if (lastDialog === body && !body.isConnected) notify(t('Download verified'), 'ok');
    } catch (error) {
      if (error.message === 'Update download cancelled') {
        render(t('Cancelled'), '', 'Download update', download);
      } else {
        failed(error);
        if (lastDialog === body && !body.isConnected) notify(explain(error), 'error');
      }
    }
  }
  async function check() {
    render(t('Checking for updates…'), `Embedded Studio ${hostInfo.version}`, 'Close', close, true);
    try {
      const info = await api.check();
      if (!body.isConnected) return;
      if (!info.available) {
        render(t('No newer release available.'), t('Current {current} · Latest {latest}', info), 'Close', close);
      } else if (info.file) ready(info.file);
      else if (info.downloading) download();
      else render(t('Update {latest} is available (current: {current}).', info),
        info.package + (info.size ? ` · ${mib(info.size)}` : ''), 'Download update', download);
    } catch (error) { failed(error); }
  }
  check();
}
