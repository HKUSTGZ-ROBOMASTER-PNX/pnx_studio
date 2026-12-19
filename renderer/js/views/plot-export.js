import { h, basename } from '../lib/dom.js';
import { csvChunks } from '../lib/csv.js';
import { notify } from '../shell.js';
import { t } from '../i18n.js';

// One IPC or HTTP request at a time bounds memory and yields to input, frame
// rendering and live acquisition. Never read a moving ring after the first await.
export async function exportSignals(id, series) {
  if (!series.length) { notify(t('Nothing to export yet'), 'warn'); return; }
  const { dialog, fs } = window.host;
  let ticket, progress, cancelled = false;
  try {
    const file = await dialog.saveFile({ title: t('Export CSV'), defaultPath: id + '.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (!file) return;
    const snapshot = series.filter(item => item.channel.length).map(({ label, channel }) => ({ label, channel: channel.snapshot() }));
    if (!snapshot.length) { notify(t('Nothing to export yet'), 'warn'); return; }
    const status = h('span', { class: 'grow mono' });
    const cancel = h('button', { class: 'btn small', onclick: () => { cancelled = true; cancel.disabled = true; } }, t('Cancel'));
    const row = h('div', { class: 'row', title: basename(file) }, status, cancel);
    const start = performance.now();
    ticket = await fs.openCsv(file);
    for (const chunk of csvChunks(snapshot)) {
      if (cancelled) return;
      await fs.appendCsv(ticket, chunk.data);
      if (!progress && performance.now() - start > 200) {
        notify(row, 'info', 0);
        progress = row.closest('.toast');
      }
      if (progress) status.textContent = t('Export CSV') + ' · ' + Math.round(chunk.progress * 100) + '%';
    }
    if (cancelled) return;
    cancel.disabled = true;
    await fs.closeCsv(ticket, true);
    ticket = null;
    notify(t('Saved {file}', { file: basename(file) }), 'ok');
  } catch (error) {
    notify(t(error.message), 'error');
  } finally {
    progress?.remove();
    if (ticket) await fs.closeCsv(ticket, false).catch(() => {});
  }
}
