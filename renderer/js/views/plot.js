// Real-time chart: ring-buffered channels, min/max decimation, crosshair readout,
// pan/zoom, CSV/PNG export. Fed by the core's binary sample stream.
import { h, icon, iconButton, formatValue, cssVar, basename } from '../lib/dom.js';
import { bus } from '../lib/emitter.js';
import { session } from '../session.js';
import { workspace } from '../workspace.js';
import { notify, menu } from '../shell.js';
import { pickVariable, pickVariables, VAR_MIME } from './symbols.js';
import { t } from '../i18n.js';
import { scalarMembers, isAggregate } from '../lib/variables.js';
import { MAX_CHANNELS } from '../lib/subscriptions.js';
import { exportSignals } from './plot-export.js';
import { nearestSample } from '../lib/scope.js';

const host = window.host;
export const CAPACITY = 1 << 18; // samples per channel (~262k)
export const WINDOWS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120];
export function windowLabel(seconds) {
  const [factor, unit] = seconds < .001 ? [1e6, 'µs'] : seconds < 1 ? [1000, 'ms'] : [1, 's'];
  return Number((seconds * factor).toPrecision(3)) + ' ' + unit;
}
export function updateWindowSelect(select, seconds) {
  if (Number(select.value) === seconds) return;
  select.querySelector('[data-custom]')?.remove();
  if (!WINDOWS.includes(seconds)) select.append(h('option', { value: seconds, dataset: { custom: '1' } }, windowLabel(seconds)));
  select.value = String(seconds);
}
export const RATES = [50, 100, 500, 1000, 2000, 5000, 10000, 20000, 50000];
// Margins around the plot; each view computes its own legend height.
const PAD = { left: 58, right: 12, bottom: 26 };

// Aligned physical blocks remain valid across ring wrap. A partially overwritten
// block straddles the logical ends and is always read sample by sample.
const BLOCK = 32;
export class Channel {
  constructor() {
    this.start = this.length = 0;
    this.allocate(2048);
  }
  // Short runs and large imports should not reserve 4 MiB per trace up front.
  // Rings only wrap at their final capacity, so growing copies linear arrays.
  allocate(size) {
    const breaks = new Uint8Array(size / BLOCK);
    if (this.breaks) breaks.set(this.breaks);
    this.breaks = breaks;
    for (const field of ['t', 'v', 'lows', 'highs']) {
      const next = new Float64Array(field === 't' || field === 'v' ? size : size / BLOCK);
      if (this[field]) next.set(this[field]);
      this[field] = next;
    }
  }
  push(time, value) {
    if (this.length === this.t.length && this.length < CAPACITY) this.allocate(this.length * 2);
    const index = (this.start + this.length) % CAPACITY;
    this.t[index] = time; this.v[index] = value;
    const block = Math.floor(index / BLOCK);
    if (index % BLOCK === 0) {
      this.breaks[block] = 0;
      this.lows[block] = Infinity;
      this.highs[block] = -Infinity;
    }
    if (Number.isFinite(value)) {
      this.validSince ??= time;
      if (value < this.lows[block]) this.lows[block] = value;
      if (value > this.highs[block]) this.highs[block] = value;
    } else {
      this.validSince = null;
      this.breaks[block] = 1;
    }
    if (this.length < CAPACITY) this.length++; else this.start = (this.start + 1) % CAPACITY;
  }
  extrema(from, to, withBreaks = false) {
    let lo = Infinity, hi = -Infinity;
    let broken = false;
    for (let i = from; i < to;) {
      const index = (this.start + i) % CAPACITY;
      if (index % BLOCK === 0 && i + BLOCK <= to) {
        const block = index / BLOCK;
        if (this.breaks[block]) broken = true;
        lo = Math.min(lo, this.lows[block]);
        hi = Math.max(hi, this.highs[block]);
        i += BLOCK;
      } else {
        const value = this.v[index];
        if (Number.isFinite(value)) {
          lo = Math.min(lo, value);
          hi = Math.max(hi, value);
        } else broken = true;
        i++;
      }
    }
    return withBreaks ? [lo, hi, broken] : [lo, hi];
  }
  at(i) { const index = (this.start + i) % CAPACITY; return [this.t[index], this.v[index]]; }
  time(i) { return this.t[(this.start + i) % CAPACITY]; }
  value(i) { return this.v[(this.start + i) % CAPACITY]; }
  /** First index whose time >= target. */
  lowerBound(target) {
    let lo = 0, hi = this.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.time(mid) < target) lo = mid + 1; else hi = mid; }
    return lo;
  }
  clear() { this.start = 0; this.length = 0; this.gap = false; this.validSince = null; }
  get last() { return this.length ? this.value(this.length - 1) : NaN; }
  snapshot() {
    // Copy only occupied storage. Physical indices wrap only at full capacity.
    const { length, start } = this;
    const times = this.t.slice(0, length), values = this.v.slice(0, length);
    return { length, time: i => times[(start + i) % CAPACITY], value: i => values[(start + i) % CAPACITY] };
  }
}

function niceStep(span, target) {
  const raw = span / Math.max(1, target);
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  return (unit < 1.5 ? 1 : unit < 3.5 ? 2 : unit < 7.5 ? 5 : 10) * power;
}

/**
 * One chart. Standalone it persists itself; inside a board (see plot-board.js) `options` wires it up:
 *   clock        shared { t0, latest } so several plots use one time base
 *   onPersist()  the board saves the layout including this plot's `state()`
 *   onView(plot) / onHover(plot, time|null)  pan/zoom/pause and crosshair changes, for linked axes
 *   onClear(plot)  the clear button
 *   toolbarStart / toolbarEnd  extra toolbar nodes (drag grip, close)
 * In compact mode (subplots on a linked board) the toolbar is replaced by a small
 * hover toolbar and the board owns time window, pause, rate and export.
 */
export class PlotView {
  constructor(id, config = {}, options = {}) {
    this.id = id;
    this.options = options;
    this.clock = options.clock || { t0: null, latest: 0 };
    this.traces = [];       // { key, label, color, hidden }
    this.channels = new Map(); // variable id -> Channel
    this.windowSec = Number.isFinite(config.windowSec) && config.windowSec > 0 ? Math.max(1e-6, Math.min(600, config.windowSec)) : 10;
    this.rate = RATES.includes(config.rate) ? config.rate : 1000;
    this.paused = false;
    this.autoY = true;
    this.yRange = [-1, 1];
    this.viewEnd = 0;
    this.hoverX = null;
    this.linkedHoverTime = null; // crosshair driven by a linked plot
    this.showTimeAxis = true;    // a board hides it on subplots above the bottom row
    this.padBottom = PAD.bottom;
    this.padTop = 24;
    this.compact = false;
    this.canvas = h('canvas', { class: 'plot-canvas' });
    this.legend = h('div', { class: 'plot-legend' });
    this.empty = h('div', { class: 'plot-empty' }, icon('waves'), h('button', { class: 'btn', title: t('Drag variables here'), onclick: event => this.choose(event.currentTarget) }, icon('plus'), t('Add signal')));
    this.readout = h('div', { class: 'plot-readout mono', hidden: true });
    this.stage = h('div', { class: 'plot-stage' }, this.canvas, this.legend, this.readout, this.empty);
    this.pauseButton = iconButton('pause', `${t('Pause')} (Space)`, () => this.setPaused(!this.paused));
    this.autoButton = iconButton('zoomFit', t('Auto-scale Y'), () => this.setAutoY(true), { class: 'active' });
    const windowSelect = this.windowSelect = h('select', { title: t('Time window'), onchange: event => this.setWindow(Number(event.target.value)) },
      WINDOWS.map(value => h('option', { value, selected: value === this.windowSec }, windowLabel(value))));
    updateWindowSelect(windowSelect, this.windowSec);
    const rateSelect = this.rateSelect = h('select', { title: t('Requested sample rate'), onchange: event => this.setRate(Number(event.target.value)) },
      RATES.map(value => h('option', { value, selected: value === this.rate }, value >= 1000 ? `${value / 1000} kHz` : `${value} Hz`)));
    this.toolbar = h('div', { class: 'view-toolbar' },
      ...(options.toolbarStart || []),
      h('button', { class: 'btn small', onclick: event => this.choose(event.currentTarget) }, icon('plus'), t('Signal')),
      h('div', { class: 'sep' }), this.pauseButton, this.autoButton,
      iconButton('refresh', t('Clear data'), () => (options.onClear ? options.onClear(this) : this.clear())),
      h('div', { class: 'sep' }), h('span', { class: 'faint' }, t('Window')), windowSelect, h('span', { class: 'faint' }, t('Rate')), rateSelect,
      h('span', { class: 'grow' }),
      iconButton('download', t('Export CSV'), () => this.exportCsv()),
      iconButton('image', t('Export PNG'), () => this.exportPng()),
      ...(options.toolbarEnd || []));
    this.miniStart = h('span', { class: 'row' });
    this.miniEnd = h('span', { class: 'row' });
    this.miniAuto = iconButton('zoomFit', t('Auto-scale Y'), () => this.setAutoY(true), { class: 'small active' });
    this.miniToolbar = h('div', { class: 'plot-mini-toolbar' }, this.miniStart,
      this.miniAuto, this.miniEnd);
    this.el = h('div', { class: 'plot-view' }, this.toolbar, this.stage, this.miniToolbar);

    this.bindInput();
    this.offs = [bus.on('theme', () => this.renderLegend())];
    if (options.recording) {
      this.paused = true;
      this.toolbar.hidden = this.miniToolbar.hidden = this.empty.hidden = true;
    } else {
      if (!options.clock) this.offs.push(session.on('samples', batch => this.ingest(batch)));
      this.offs.push(
        session.on('gap', () => { for (const channel of this.channels.values()) channel.gap = true; }),
        session.on('catalog', () => { this.resolveTraces(); this.subscribe(); this.renderLegend(); }),
        session.on('connected', () => { this.clear(); this.resolveTraces(); this.setPaused(false, { silent: true }); this.subscribe(); this.renderLegend(); }),
      );
    }
    this.resizeObserver = new ResizeObserver(() => { this.invalidate(); });
    this.resizeObserver.observe(this.stage);
    const saved = Array.isArray(config.traces) ? config.traces.filter(trace => typeof trace?.key === 'string' && trace.key.trim()) : [];
    this.addTraces(saved.map(trace => ({ expression: trace.key })), saved);
    this.onShow();
  }

  // ------------------------------------------------------------ data
  showRecording(page) {
    const old = this.traces;
    this.channels.clear();
    this.traces = page.labels.map((label, index) => {
      const id = String(index);
      this.channels.set(id, page.channels[index]);
      return { key: id, id, label, hidden: old[index]?.hidden || false, color: old[index]?.color || 'var(--plot-' + (1 + index % 8) + ')' };
    });
    this.clock.latest = page.end;
    this.startTime = page.start;
    this.fitRecording();
    this.renderLegend();
  }

  fitRecording() {
    this.windowSec = Math.max(1e-6, this.latest - this.startTime);
    this.viewEnd = this.startTime + this.windowSec;
    this.setAutoY(true);
    this.invalidate();
  }

  choose(anchor) {
    const keys = this.traces.map(trace => trace.key);
    pickVariables(anchor, items => this.addTraces(items), {
      exclude: keys, maxItems: MAX_CHANNELS - keys.length,
      canPick: items => session.canSubscribe('plot:' + this.id, keys.concat(items.map(item => item.expression || item.id))),
    });
  }

  traceMenu(event, trace) {
    event.preventDefault();
    const anchor = event.currentTarget;
    menu({ x: event.clientX, y: event.clientY }, [
      { label: t('Replace signal'), icon: 'refresh', run: () => pickVariable(anchor, item => {
        if (this.disposed || !this.traces.includes(trace)) return;
        trace.id = null;
        trace.key = trace.label = item.expression || item.id;
        trace.hidden = false;
        this.revealTrace = trace;
        this.resolveTraces();
        this.subscribe();
        this.renderLegend();
        this.persist();
        this.hintPaused();
      }, {
        exclude: this.traces.map(item => item.key),
        canPick: item => session.canSubscribe('plot:' + this.id, this.traces.map(value => value === trace ? item.expression || item.id : value.key)),
      }) },
      { label: t('Add to watch'), icon: 'eye', run: () => bus.emit('watch:add', session.variable(trace.key) || { expression: trace.key }) },
      { label: t('Copy expression'), icon: 'link', run: () => navigator.clipboard.writeText(trace.key).catch(error => notify(error.message, 'error')) },
      '-',
      { label: t('Remove'), icon: 'close', run: () => this.removeTrace(trace.key) },
    ]);
  }

  hintPaused() {
    if (this.paused && session.connected) notify(t('Plot paused. Resume to see the new signal.'), 'info', 3000);
  }

  addTrace(item, saved) {
    this.addTraces([item], saved ? [saved] : []);
  }

  addTraces(items, savedItems = []) {
    const palette = Array.from({ length: 8 }, (_, i) => `var(--plot-${i + 1})`);
    if (this.disposed) return;
    if (items.some(isAggregate)) items = items.flatMap(item => isAggregate(item) ? scalarMembers([item]) : [item]);
    const keys = new Set(this.traces.map(trace => trace.key));
    if (!savedItems.length && new Set([...keys, ...items.map(item => item.expression || item.id)]).size > MAX_CHANNELS) {
      notify(t('Choose at most {n} signals per plot.', { n: MAX_CHANNELS }), 'warn');
      return;
    }
    let added = false;
    if (!savedItems.length && !session.canSubscribe('plot:' + this.id, [...keys, ...items.map(item => item.expression || item.id)])) return;
    items.forEach((item, index) => {
      const key = item.expression || item.id;
      if (!key || keys.has(key)) return;
      keys.add(key);
      const saved = savedItems[index] || {};
      const color = typeof saved.color === 'string' && saved.color ? saved.color : palette[this.traces.length % palette.length];
      const label = typeof saved.label === 'string' && saved.label ? saved.label : key;
      this.traces.push({ key, label, color, hidden: !!saved.hidden, id: null });
      added = true;
    });
    if (!added) {
      if (items.length === 1 && this.legend) {
        this.revealTrace = this.traces.find(trace => trace.key === (items[0].expression || items[0].id));
        this.invalidate();
      }
      return;
    }
    if (!savedItems.length) this.revealTrace = this.traces.at(-1);
    this.resolveTraces();
    this.subscribe();
    this.renderLegend();
    this.persist();
    if (!savedItems.length) this.hintPaused();
  }

  removeTrace(key) {
    this.traces = this.traces.filter(trace => trace.key !== key);
    this.updateChannels();
    this.subscribe();
    this.renderLegend();
    this.persist();
  }

  resolveTraces() {
    for (const trace of this.traces) {
      // A disconnect ends acquisition but should leave the last capture
      // available for inspection and export until the next session.
      const retained = !session.connected && this.channels.has(trace.id);
      trace.id = session.variable(trace.key)?.id || (retained ? trace.id : null);
    }
    this.updateChannels();
  }

  updateChannels() {
    this.wanted = new Set(this.traces.map(trace => trace.id).filter(Boolean));
    for (const id of this.channels.keys()) if (!this.wanted.has(id)) this.channels.delete(id);
  }

  subscribe() {
    session.setSubscription(`plot:${this.id}`, this.traces.map(trace => trace.key), this.rate);
  }

  get latest() { return this.clock.latest; }

  ingest(batch) {
    if (!batch.sampleCount || !this.wanted?.size || this.paused) return;
    const count = batch.channelIds.length;
    const t0ns = batch.startTimestampNs;
    const wanted = this.wanted;
    let matched = false;
    for (let c = 0; c < count; c++) {
      const id = batch.channelIds[c];
      if (!wanted.has(id)) continue;
      matched = true;
      if (this.clock.t0 === null) this.clock.t0 = t0ns;
      let channel = this.channels.get(id);
      if (!channel) { channel = new Channel(); this.channels.set(id, channel); }
      let first = 0;
      if (channel.length) {
        const last = channel.time(channel.length - 1);
        while (first < batch.sampleCount && (t0ns - this.clock.t0 + first * batch.samplePeriodNs) / 1e9 <= last) first++;
        if (first === batch.sampleCount) continue;
        if (first || channel.gap || channel.epoch !== batch.streamEpoch || channel.drops !== batch.droppedFrames) {
          const t = (t0ns - this.clock.t0 + first * batch.samplePeriodNs) / 1e9;
          channel.push((last + t) / 2, NaN);
        }
      }
      channel.epoch = batch.streamEpoch;
      channel.drops = batch.droppedFrames;
      channel.gap = false;
      for (let s = first; s < batch.sampleCount; s++) {
        const time = (t0ns - this.clock.t0 + s * batch.samplePeriodNs) / 1e9;
        channel.push(time, batch.values[s * count + c]);
      }
    }
    if (!matched) return;
    this.clock.latest = Math.max(this.clock.latest, (t0ns - this.clock.t0 + (batch.sampleCount - 1) * batch.samplePeriodNs) / 1e9);
    this.invalidate();
  }

  clear() {
    for (const channel of this.channels.values()) channel.clear();
    // A shared clock belongs to the board, which resets it for all of its plots at once.
    if (!this.options.clock) { this.clock.t0 = null; this.clock.latest = 0; }
    this.viewEnd = this.windowSec;
    this.invalidate();
  }

  setPaused(paused, { silent = false } = {}) {
    if (this.options?.recording) return;
    if (!paused && this.paused) for (const channel of this.channels.values()) channel.gap = true;
    this.paused = paused;
    if (paused) this.viewEnd = Math.max(this.latest, this.windowSec);
    this.pauseButton.title = t(paused ? 'Resume plot' : 'Pause plot') + ' (Space)';
    this.pauseButton.setAttribute('aria-label', this.pauseButton.title);
    this.pauseButton.replaceChildren(icon(paused ? 'play' : 'pause'));
    this.pauseButton.classList.toggle('active', paused);
    this.invalidate();
    if (!silent) this.emitView();
  }

  emitView() {
    if (!this.compact && !this.options.recording) updateWindowSelect(this.windowSelect, this.windowSec);
    this.options.onView?.(this);
  }

  setWindow(windowSec) {
    this.windowSec = windowSec;
    if (this.paused) this.viewEnd = this.clampEnd(this.viewEnd);
    this.invalidate();
    this.emitView();
    this.persist();
  }

  setAutoY(on) {
    this.autoY = on;
    for (const button of [this.autoButton, this.miniAuto]) button.classList.toggle('active', on);
    this.invalidate();
  }

  setRate(rate) {
    if (rate === this.rate) return;
    this.rate = rate;
    this.rateSelect.value = String(rate);
    this.subscribe();
    this.persist();
  }

  /** Subplot mode: hover toolbar instead of the full one; the grip and close nodes move along. */
  setCompact(compact) {
    this.compact = compact;
    this.el.classList.toggle('compact', compact);
    const start = this.options.toolbarStart || [], end = this.options.toolbarEnd || [];
    if (compact) { this.miniStart.replaceChildren(...start); this.miniEnd.replaceChildren(...end); }
    else { this.toolbar.prepend(...start); this.toolbar.append(...end); updateWindowSelect(this.windowSelect, this.windowSec); }
    this.invalidate();
  }

  setTimeAxis(show) {
    if (this.showTimeAxis === show) return;
    this.showTimeAxis = show;
    this.invalidate();
  }

  /** Follow a linked plot's time axis without echoing the change back. */
  applyView({ windowSec, paused, viewEnd }) {
    this.windowSec = windowSec;
    if (!this.compact) updateWindowSelect(this.windowSelect, windowSec);
    if (paused !== this.paused) this.setPaused(paused, { silent: true });
    this.viewEnd = viewEnd;
    this.invalidate();
  }

  state() {
    return { windowSec: this.windowSec, rate: this.rate, traces: this.traces.map(({ key, label, color, hidden }) => ({ key, label, color, hidden })) };
  }

  persist() {
    if (this.options.onPersist) { this.options.onPersist(); return; }
    const plots = { ...(workspace.settings.plots || {}) };
    plots[this.id] = this.state();
    workspace.saveSettings({ plots });
  }

  // ------------------------------------------------------------ legend
  renderLegend() {
    bus.emit('plots:changed');
    this.empty.hidden = this.options.recording || this.traces.length > 0;
    this.options.onSignals?.(this);
    this.legend.replaceChildren(...this.traces.map(trace => {
      const color = h('input', { type: 'color', class: 'swatch', title: t('Change curve color'),
        'aria-label': `${t('Change curve color')}: ${trace.label}`,
        value: this.resolveColor(trace.color),
        onpointerdown: event => { event.target.value = this.resolveColor(trace.color); },
        onclick: event => event.stopPropagation(),
        oninput: event => { trace.color = event.target.value; this.invalidate(); },
        onchange: event => { event.stopPropagation(); this.persist(); bus.emit('plots:changed'); } });
      const value = h('span', { class: 'value mono' });
      trace.valueEl = value;
      const missing = !trace.id && session.connected;
      return h('div', { class: `chip${trace.hidden ? ' off' : ''}${missing ? ' missing' : ''}`,
        title: missing ? t('Not found in current symbols') : this.options.recording ? trace.label : t('Click to show/hide · Right-click to replace'),
        oncontextmenu: this.options.recording ? null : event => this.traceMenu(event, trace),
        onclick: () => { trace.hidden = !trace.hidden; this.renderLegend(); this.invalidate(); this.persist(); } },
        color, h('span', { class: 'name mono' }, trace.label), value,
        this.options.recording ? null : iconButton('close', t('Remove'), event => { event.stopPropagation(); this.removeTrace(trace.key); }, { class: 'small' }));
    }));
    this.invalidate();
  }

  // ------------------------------------------------------------ input
  bindInput() {
    const stage = this.stage;
    stage.addEventListener('dragover', event => { if (!this.options.recording && event.dataTransfer.types.includes(VAR_MIME)) { event.preventDefault(); stage.classList.add('drop'); } });
    stage.addEventListener('dragleave', () => stage.classList.remove('drop'));
    stage.addEventListener('drop', event => {
      if (this.options.recording) return;
      stage.classList.remove('drop');
      const data = event.dataTransfer.getData(VAR_MIME);
      if (!data) return;
      event.preventDefault();
      try {
        const item = JSON.parse(data);
        if (item && (item.expression || item.id || item.children?.length)) this.addTrace(item);
      } catch { /* ignore unrelated drops */ }
    });
    this.canvas.addEventListener('mousemove', event => {
      this.hoverX = event.offsetX; this.invalidate();
      const plotW = this.canvas.clientWidth - PAD.left - PAD.right;
      if (this.frame && plotW > 0) this.options.onHover?.(this, this.frame.tStart + (event.offsetX - PAD.left) / plotW * this.windowSec);
    });
    this.canvas.addEventListener('mouseleave', () => { this.hoverX = null; this.readout.hidden = true; this.invalidate(); this.options.onHover?.(this, null); });
    if (this.options.preview) return;
    this.canvas.addEventListener('wheel', event => {
      event.preventDefault();
      const factor = event.deltaY > 0 ? 1.2 : 1 / 1.2;
      if (event.shiftKey || event.ctrlKey) {
        const [lo, hi] = this.yRange, mid = (lo + hi) / 2, half = (hi - lo) / 2 * factor;
        this.yRange = [mid - half, mid + half];
        this.setAutoY(false);
      } else {
        const old = this.windowSec;
        const duration = this.options.recording ? Math.max(1e-6, this.latest - this.startTime) : 600;
        this.windowSec = Math.min(duration, Math.max(1e-6, old * factor));
        if (this.paused) {
          const ratio = Math.max(0, Math.min(1, (event.offsetX - PAD.left) / Math.max(1, this.canvas.clientWidth - PAD.left - PAD.right)));
          this.viewEnd = this.clampEnd(this.viewEnd + (1 - ratio) * (this.windowSec - old));
        }
        this.emitView();
      }
      this.invalidate();
    }, { passive: false });
    this.canvas.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      const startX = event.clientX, startY = event.clientY;
      const startEnd = this.paused ? this.viewEnd : Math.max(this.latest, this.windowSec);
      const [lo, hi] = this.yRange;
      const plotWidth = this.canvas.clientWidth - PAD.left - PAD.right;
      const plotHeight = this.canvas.clientHeight - this.padTop - this.padBottom;
      let moved = false;
      this.canvas.setPointerCapture(event.pointerId);
      const move = moveEvent => {
        const dx = moveEvent.clientX - startX, dy = moveEvent.clientY - startY;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        if (!moved) { moved = true; if (!this.paused) this.setPaused(true); }
        this.viewEnd = this.clampEnd(startEnd - dx / Math.max(1, plotWidth) * this.windowSec);
        if (!this.autoY || moveEvent.shiftKey) {
          const shift = dy / plotHeight * (hi - lo);
          this.yRange = [lo + shift, hi + shift];
          this.setAutoY(false);
        }
        this.invalidate();
        this.emitView();
      };
      const end = up => {
        this.canvas.removeEventListener('pointerup', end);
        this.canvas.removeEventListener('lostpointercapture', end);
        this.canvas.removeEventListener('pointermove', move);
        if (up.type === 'pointerup' && !moved && plotWidth > 0 && this.frame && up.offsetX >= PAD.left && up.offsetX <= PAD.left + plotWidth) {
          this.options.onMark?.(this, this.frame.tStart + (up.offsetX - PAD.left) / plotWidth * this.windowSec);
        }
      };
      this.canvas.addEventListener('pointerup', end);
      this.canvas.addEventListener('lostpointercapture', end);
      this.canvas.addEventListener('pointermove', move);
    });
    this.canvas.addEventListener('dblclick', () => {
      if (this.markers?.length) return;
      if (this.options.recording) { this.fitRecording(); return; }
      this.setAutoY(true); this.setPaused(false);
    });
    this.el.tabIndex = 0;
    this.el.addEventListener('keydown', event => { if (event.code === 'Space' && event.target === this.el) { event.preventDefault(); this.setPaused(!this.paused); } });
  }

  clampEnd(value) {
    const earliestEnd = (this.startTime ?? 0) + this.windowSec;
    return Math.max(earliestEnd, Math.min(this.latest, value));
  }

  // ------------------------------------------------------------ rendering
  invalidate() {
    if (!this.visible || this.disposed || this.pendingFrame != null) return;
    this.pendingFrame = requestAnimationFrame(() => {
      this.pendingFrame = null;
      this.draw();
    });
  }

  draw() {
    const canvas = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const width = this.stage.clientWidth, height = this.stage.clientHeight;
    if (!width || !height) return;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const colors = { grid: cssVar('--line'), axis: cssVar('--line-strong'), text: cssVar('--fg-2'), cross: cssVar('--fg-2'), area: cssVar('--bg-2'), ring: cssVar('--bg-1') };
    // The legend wraps on narrow plots; push the plot area below however many rows it uses.
    this.padTop = Math.max(22, this.legend.offsetTop + this.legend.offsetHeight + 3);
    this.padBottom = this.showTimeAxis ? PAD.bottom : 8;
    const plotW = width - PAD.left - PAD.right, plotH = height - this.padTop - this.padBottom;
    if (plotW <= 0 || plotH <= 0) return;
    // Until the first window fills, anchor at t=0 so data grows from the left edge.
    const tEnd = this.paused ? this.viewEnd : Math.max(this.latest, this.windowSec);
    const tStart = tEnd - this.windowSec;
    this.frame = { tStart };
    const visible = this.traces.filter(trace => !trace.hidden && trace.id && this.channels.get(trace.id)?.length);

    // Y range
    if (this.autoY) {
      let lo = Infinity, hi = -Infinity;
      for (const trace of visible) {
        const channel = this.channels.get(trace.id);
        const from = Math.max(0, channel.lowerBound(tStart) - 1), to = channel.lowerBound(tEnd + 1e-9);
        const [min, max] = channel.extrema(from, to);
        lo = Math.min(lo, min);
        hi = Math.max(hi, max);
      }
      if (!Number.isFinite(lo)) { lo = -1; hi = 1; }
      if (hi - lo < 1e-12) { const pad = Math.abs(hi) * 0.1 || 1; lo -= pad; hi += pad; }
      const pad = (hi - lo) * 0.08;
      this.yRange = [lo - pad, hi + pad];
    }
    const [yLo, yHi] = this.yRange;
    const xOf = time => PAD.left + (time - tStart) / this.windowSec * plotW;
    const yOf = value => this.padTop + (1 - (value - yLo) / (yHi - yLo)) * plotH;

    // Plot area + grid + labels
    ctx.fillStyle = colors.area;
    ctx.beginPath(); ctx.roundRect(PAD.left, this.padTop, plotW, plotH, 6); ctx.fill();
    ctx.font = `10.5px ${cssVar('--font-mono')}`;
    ctx.lineWidth = 1;
    ctx.strokeStyle = colors.grid; ctx.fillStyle = colors.text;
    const yStep = niceStep(yHi - yLo, plotH / 40);
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    // Integer tick indices avoid accumulated float drift (e.g. 5.55e-17 instead of 0).
    const yDecimals = Math.max(0, -Math.floor(Math.log10(yStep)));
    for (let k = Math.ceil(yLo / yStep), n = 0; k * yStep <= yHi && n < 256; k++, n++) {
      const v = k * yStep;
      const y = Math.round(yOf(v)) + 0.5;
      ctx.beginPath(); ctx.moveTo(PAD.left, y); ctx.lineTo(width - PAD.right, y); ctx.stroke();
      ctx.fillText(Math.abs(v) >= 1e6 || (v !== 0 && yDecimals > 6) ? v.toExponential(2) : v.toFixed(yDecimals), PAD.left - 8, y);
    }
    const xStep = niceStep(this.windowSec, plotW / 90);
    const [scale, unit] = this.windowSec < .001 ? [1e6, 'µs'] : this.windowSec < 1 ? [1000, 'ms'] : [1, 's'];
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const xDecimals = Math.max(0, -Math.floor(Math.log10(xStep * scale) + 1e-9));
    for (let k = Math.ceil(tStart / xStep), n = 0; k * xStep <= tEnd && n < 256; k++, n++) {
      const time = k * xStep;
      const x = Math.round(xOf(time)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, this.padTop); ctx.lineTo(x, this.padTop + plotH); ctx.stroke();
      if (this.showTimeAxis) {
        const label = (time * scale).toFixed(xDecimals) + ' ' + unit;
        // Keep the last label fully inside the canvas, including after a long run.
        const half = ctx.measureText(label)?.width / 2 || 0;
        if (x >= half && x <= width - half) ctx.fillText(label, x, this.padTop + plotH + 8);
      }
    }
    if (yLo < 0 && yHi > 0) { ctx.strokeStyle = colors.axis; const y = Math.round(yOf(0)) + 0.5; ctx.beginPath(); ctx.moveTo(PAD.left, y); ctx.lineTo(width - PAD.right, y); ctx.stroke(); }

    // Traces
    ctx.save();
    ctx.beginPath(); ctx.rect(PAD.left, this.padTop, plotW, plotH); ctx.clip();
    ctx.lineWidth = 1.2; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const trace of visible) {
      const channel = this.channels.get(trace.id);
      ctx.strokeStyle = this.resolveColor(trace.color);
      const from = Math.max(0, channel.lowerBound(tStart) - 1), to = Math.min(channel.length, channel.lowerBound(tEnd) + 1);
      ctx.beginPath();
      if (to - from <= plotW * 3) {
        let pen = false;
        for (let i = from; i < to; i++) {
          const v = channel.value(i);
          if (!Number.isFinite(v)) { pen = false; continue; }
          const x = xOf(channel.time(i)), y = yOf(v);
          pen ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          pen = true;
        }
      } else {
        // Min/max per pixel column keeps spikes visible at any zoom.
        let column = -1, min = 0, max = 0, first = true;
        const flush = () => { if (column < 0) return; const x = PAD.left + column + 0.5; if (first) { ctx.moveTo(x, yOf(max)); first = false; } else ctx.lineTo(x, yOf(max)); ctx.lineTo(x, yOf(min)); };
        // For dense windows, find the end of each pixel span and skip whole
        // blocks. Sparse windows are faster with a single linear pass.
        if (to - from > plotW * BLOCK * 2) {
          for (let i = from; i < to;) {
            column = Math.floor(xOf(channel.time(i)) - PAD.left);
            const boundary = tStart + (column + 1) * this.windowSec / plotW;
            const end = Math.min(to, Math.max(i + 1, channel.lowerBound(boundary)));
            const range = channel.extrema(i, end, true);
            if (!range[2]) {
              [min, max] = range;
              flush();
            } else {
              // A whole display column may span a pause, lost packet or
              // invalid value. Never connect its two sides with a fake spike.
              min = Infinity; max = -Infinity;
              for (let j = i; j < end; j++) {
                const value = channel.value(j);
                if (!Number.isFinite(value)) {
                  if (min <= max) flush();
                  first = true; min = Infinity; max = -Infinity;
                } else { min = Math.min(min, value); max = Math.max(max, value); }
              }
              if (min <= max) flush();
            }
            i = end;
          }
        } else {
          for (let i = from; i < to; i++) {
            const v = channel.value(i);
            if (!Number.isFinite(v)) { flush(); column = -1; first = true; continue; }
            const c = Math.floor(xOf(channel.time(i)) - PAD.left);
            if (c !== column) { flush(); column = c; min = max = v; } else { if (v < min) min = v; if (v > max) max = v; }
          }
          flush();
        }
      }
      ctx.stroke();
    }
    ctx.restore();

    // Trigger and measurement markers share board time, not screen positions.
    const marker = (time, label, color) => {
      if (time == null || time < tStart || time > tEnd) return;
      const x = Math.round(xOf(time)) + 0.5;
      ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1;
      ctx.setLineDash([5, 3]);
      ctx.beginPath(); ctx.moveTo(x, this.padTop); ctx.lineTo(x, this.padTop + plotH); ctx.stroke();
      ctx.setLineDash([]);
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(label, x + 4, this.padTop + 4);
    };
    if (this.triggerTime != null) marker(this.triggerTime, 'T', cssVar('--warn'));
    this.markers?.forEach((time, i) => marker(time, i ? 'B' : 'A', cssVar(i ? '--info' : '--accent')));
    // Legend values + crosshair
    for (const trace of this.traces) {
      if (!trace.valueEl) continue;
      const channel = this.channels.get(trace.id);
      const value = channel?.length ? formatValue(channel.last, 5) : '';
      if (trace.valueEl.textContent !== value) trace.valueEl.textContent = value;
    }
    if (this.revealTrace) {
      this.revealTrace.valueEl?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      this.revealTrace = null;
    }
    const hoverX = this.hoverX ?? (this.linkedHoverTime != null ? xOf(this.linkedHoverTime) : null);
    if (hoverX !== null && hoverX > PAD.left && hoverX < width - PAD.right && visible.length) {
      const time = tStart + (hoverX - PAD.left) / plotW * this.windowSec;
      ctx.strokeStyle = colors.cross; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(hoverX + 0.5, this.padTop); ctx.lineTo(hoverX + 0.5, this.padTop + plotH); ctx.stroke(); ctx.setLineDash([]);
      const lines = [`t = ${time.toFixed(this.windowSec < 0.1 ? 8 : this.windowSec < 2 ? 6 : 4)} s`];
      for (const trace of visible) {
        const channel = this.channels.get(trace.id);
        const i = nearestSample(channel, time);
        if (i < 0) { lines.push(trace.label + ': —'); continue; }
        const v = channel.value(i);
        ctx.fillStyle = this.resolveColor(trace.color); ctx.strokeStyle = colors.ring; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(xOf(channel.time(i)), yOf(v), 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        lines.push(`${trace.label}: ${formatValue(v, 7)}`);
      }
      this.readout.hidden = false;
      this.readout.textContent = lines.join('\n');
      this.readout.style.top = `${this.padTop + 6}px`;
      this.readout.style.left = hoverX > width / 2 ? 'auto' : `${hoverX + 14}px`;
      this.readout.style.right = hoverX > width / 2 ? `${width - hoverX + 14}px` : 'auto';
    } else this.readout.hidden = true;
    if (this.paused && !this.options.recording && this.triggerTime == null) { ctx.fillStyle = cssVar('--warn'); ctx.textAlign = 'right'; ctx.textBaseline = 'top'; ctx.fillText(t('Paused'), width - PAD.right - 4, this.padTop + 4); }
  }

  resolveColor(color) {
    if (!color.startsWith('var(')) return color;
    return cssVar(color.slice(4, -1));
  }

  // ------------------------------------------------------------ export
  /** Traces with data, as { id, label, channel } for export. */
  series() {
    return this.traces.filter(trace => trace.id && this.channels.get(trace.id)?.length).map(trace => ({ id: trace.id, label: trace.label, channel: this.channels.get(trace.id) }));
  }

  exportCsv() { return exportSignals(this.id, this.series()); }

  /** Redraw without the hover crosshair so exports show only data. */
  prepareExport() {
    this.hoverX = null;
    this.linkedHoverTime = null;
    this.readout.hidden = true;
    this.draw();
  }

  /** The legend is HTML on screen; exports paint it into the empty band above the plot area. */
  paintLegend(ctx, x0, y0, dpr) {
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, x0, y0);
    ctx.font = `10px ${cssVar('--font-mono')}`;
    ctx.textBaseline = 'middle';
    const right = this.canvas.clientWidth - PAD.right;
    let x = PAD.left + 4, y = 13;
    for (const trace of this.traces.filter(item => !item.hidden)) {
      const width = 16 + ctx.measureText(trace.label).width + 14;
      if (x + width > right && x > PAD.left + 4) { x = PAD.left + 4; y += 18; }
      ctx.fillStyle = this.resolveColor(trace.color);
      ctx.beginPath(); ctx.roundRect(x, y - 4, 8, 8, 2); ctx.fill();
      ctx.fillStyle = cssVar('--fg-1');
      if (y > this.padTop - 5) break;
      ctx.fillText(trace.label, x + 14, y);
      x += width;
    }
    ctx.restore();
  }

  async exportPng() {
    const file = await host.dialog.saveFile({ title: t('Export PNG'), defaultPath: `${this.id}.png`, filters: [{ name: 'PNG', extensions: ['png'] }] });
    if (!file) return;
    this.prepareExport();
    const out = document.createElement('canvas');
    out.width = this.canvas.width; out.height = this.canvas.height;
    const ctx = out.getContext('2d');
    ctx.fillStyle = cssVar('--bg-1'); ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(this.canvas, 0, 0);
    this.paintLegend(ctx, 0, 0, window.devicePixelRatio || 1);
    const blob = await new Promise(resolve => out.toBlob(resolve, 'image/png'));
    await host.fs.writeBinary(file, new Uint8Array(await blob.arrayBuffer()));
    notify(t('Saved {file}', { file: basename(file) }), 'ok');
  }

  onShow() { this.visible = true; this.invalidate(); }
  onHide() {
    this.visible = false;
    if (this.pendingFrame != null) cancelAnimationFrame(this.pendingFrame);
    this.pendingFrame = null;
  }
  dispose() {
    this.onHide();
    this.disposed = true;
    this.offs.forEach(off => off());
    this.resizeObserver.disconnect();
    if (!this.options.recording) session.setSubscription(`plot:${this.id}`, []);
    if (!this.options.onPersist && !this.options.recording) {
      const plots = { ...(workspace.settings.plots || {}) };
      delete plots[this.id];
      workspace.saveSettings({ plots });
    }
    bus.emit('plots:changed');
  }
}

// A plugin can show an acquired block using the same scales and crosshair
// as a recording without owning a probe subscription or a saved plot tab.
export function createWaveformPreview() {
  const plot = new PlotView('preview', {}, { recording: true, preview: true, onPersist() {} });
  let channels = [];
  return {
    el: plot.el,
    update({ labels, times, values }) {
      const width = labels.length;
      if (plot.disposed || !width || !times.length || values.length !== times.length * width) return;
      const changed = channels.length !== width || labels.some((label, i) => label !== plot.traces[i].label);
      if (changed) channels = labels.map(() => new Channel());
      for (let column = 0; column < width; column++) {
        const channel = channels[column];
        channel.clear();
        for (let row = 0; row < times.length; row++) {
          channel.push(times[row], values[row * width + column] ?? NaN);
        }
      }
      const start = times[0], end = times.at(-1);
      if (changed) {
        plot.traces = [];
        plot.showRecording({ labels, channels, start, end });
      } else {
        plot.clock.latest = end;
        plot.startTime = start;
        plot.fitRecording();
      }
    },
    dispose() { plot.dispose(); },
  };
}
