// Read-only CSV review uses the live plot's rendering, zoom and cursors.
// It deliberately owns no subscriptions and never saves to a live plot layout.
import { h, iconButton, basename } from '../lib/dom.js';
import { readPage } from '../lib/recording.js';
import { workbench, notify } from '../shell.js';
import { workspace } from '../workspace.js';
import { t } from '../i18n.js';
import { PlotView, Channel, CAPACITY } from './plot.js';
import { ScopeTools } from './scope-tools.js';

const host = window.host;

class RecordingView {
  constructor(file) {
    this.file = file;
    this.index = 0;
    this.checkpoints = [{}];
    this.plot = new PlotView(basename(file), {}, {
      recording: true, onPersist: () => {},
      onMark: (plot, time) => this.scope.mark(plot, time),
      onSignals: () => { if (this.scope?.measuring) this.scope.render(); },
    });
    this.plots = new Map([['recording', this.plot]]);
    this.scope = new ScopeTools(this);
    this.stats = h('span', { class: 'recording-stats muted mono', title: file });
    this.prev = iconButton('chevronRight', t('Previous page'), () => this.load(this.index - 1), { class: 'recording-prev' });
    this.next = iconButton('chevronRight', t('Next page'), () => this.load(this.index + 1));
    this.fit = iconButton('zoomFit', t('Fit recording'), () => this.plot.fitRecording());
    this.image = iconButton('image', t('Export PNG'), () => this.plot.exportPng());
    this.refresh = iconButton('refresh', t('Refresh'), () => this.load(0));
    this.el = h('div', { class: 'plot-board recording' },
      h('div', { class: 'view-toolbar board-toolbar' }, this.prev, this.next, this.stats, h('span', { class: 'grow' }),
        this.fit, this.scope.cursorButton, this.image, this.refresh),
      this.scope.strip, this.plot.el);
    this.load(0);
  }

  async load(index) {
    if (this.loading || !this.checkpoints[index]) return;
    this.loading = true;
    this.stats.textContent = t('Loading…');
    this.prev.disabled = this.next.disabled = this.refresh.disabled = this.fit.disabled = this.image.disabled = true;
    try {
      const page = await readPage(async offset => {
        if (this.disposed) throw new Error('closed');
        return host.fs.readRecording(this.file, offset);
      }, () => new Channel(), this.checkpoints[index], CAPACITY);
      if (this.disposed) return;
      this.index = index;
      this.checkpoints.length = index + 1;
      if (page.next) this.checkpoints.push(page.next);
      this.scope.reset();
      this.plot.showRecording(page);
      this.stats.textContent = [
        (index || page.next) ? t('Page {n}', { n: index + 1 }) : null,
        t('{n} rows', { n: page.rows.toLocaleString() }),
        Number((page.end - page.start).toPrecision(6)) + ' s',
        page.gaps ? t('Sequence gaps · {n}', { n: page.gaps.toLocaleString() }) : null,
      ].filter(Boolean).join(' · ');
    } catch (error) {
      if (this.disposed) return;
      this.stats.textContent = t('Could not open recording');
      notify(this.stats.textContent + ' · ' + error.message, 'error');
    } finally {
      this.loading = false;
      this.refresh.disabled = false;
      this.fit.disabled = this.image.disabled = !this.plot.channels.size;
      this.prev.hidden = this.next.hidden = this.checkpoints.length < 2;
      this.prev.disabled = this.index === 0;
      this.next.disabled = !this.checkpoints[this.index + 1];
    }
  }

  onShow() { this.plot.onShow(); }
  onHide() { this.plot.onHide(); }
  dispose() { this.disposed = true; this.plot.dispose(); }
}

export async function openRecording(file) {
  try {
    if (!file) file = await host.dialog.openFile({
      title: t('Open recording'), defaultPath: workspace.root || undefined,
      filters: [{ name: 'CSV / TSV', extensions: ['csv', 'tsv'] }],
    });
    if (!file) return;
    const id = 'recording:' + file;
    const existing = workbench.editor.has(id);
    const view = workbench.editor.open({ id, title: basename(file), tooltip: file, icon: 'waves', create: () => new RecordingView(file) });
    if (existing) await view.load(0);
  } catch (error) { notify(error.message, 'error'); }
}
