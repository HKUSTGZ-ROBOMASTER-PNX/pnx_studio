// Offline renderer regression. Never fetch or launch an installer in CI.
(async () => {
  const { checkUpdates } = await import(new URL('js/views/update.js', document.baseURI));
  const { t } = await import(new URL('js/i18n.js', document.baseURI));
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const host = { version: '1.0.0', canInstallUpdate: true };
  const progress = new Set();
  let checks = 0, installs = 0, transfer, finish, cancel, file;
  const api = {
    async check() {
      if (++checks === 1) throw new Error('fetch failed');
      return { current: host.version, latest: 'v1.2.3', available: true, package: 'windows-x64-studio.exe', size: 100, downloading: !!transfer, file };
    },
    onProgress(handler) { progress.add(handler); return () => progress.delete(handler); },
    download() {
      transfer ??= new Promise((resolve, reject) => { finish = resolve; cancel = reject; })
        .finally(() => { transfer = null; });
      return transfer;
    },
    async cancel() { cancel(new Error('Update download cancelled')); },
    async apply() { installs++; },
  };
  const open = async () => { checkUpdates(host, api); await tick(); };
  const click = async () => { [...document.querySelectorAll('.modal footer button.primary')].at(-1).click(); await tick(); };
  const close = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  const heading = () => document.querySelector('.update-state strong')?.textContent;
  await open();
  check(heading() === t('Update failed'), 'Offline check must offer retry');
  await click();
  check(heading().includes('v1.2.3'), 'Retry did not find the release');
  await click();
  await click();
  check(heading() === t('Cancelled'), 'Cannot cancel download');
  await click();
  close();
  check(!progress.size, 'Progress listener survived a closed dialog');
  await open();
  for (const listener of progress) listener({ received: 25, total: 100 });
  check(document.querySelector('.update-state progress')?.position === 0.25, 'Did not rejoin transfer');
  file = 'C:\\Studio\\updates\\windows-x64-studio.exe';
  finish({ path: file });
  await tick();
  check(heading() === t('Download verified'), 'Download did not show a verified result');
  await click();
  check(installs === 0 && document.querySelectorAll('.modal').length === 2, 'Install requires explicit confirmation');
  close();
  check(installs === 0 && !!heading(), 'Cancel confirmation must preserve the update');
  await click();
  await click();
  check(installs === 1, 'Expected one simulated install');
  close();
  host.canInstallUpdate = false;
  await open();
  check(document.querySelector('.modal footer .primary').textContent === t('Show downloaded file'), 'Manual mode offered automatic install');
  return { checks, installs, status: heading() };
})()
