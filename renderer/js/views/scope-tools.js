import { h, iconButton, formatValue } from '../lib/dom.js';
import { EdgeTrigger, cursorValues } from '../lib/scope.js';
import { modal, notify } from '../shell.js';
import { session } from '../session.js';
import { t } from '../i18n.js';
import { CAPACITY } from './plot.js';

const numeric = n => n === null ? '—' : formatValue(n, 6);
const seconds = n => Math.abs(n) < 1 ? numeric(n * 1000) + ' ms' : numeric(n) + ' s';

export class ScopeTools {
  constructor(board) {
    this.board = board;
    this.markers = [];
    this.measuring = false;
    this.trigger = null;
    this.config = null;
    this.triggerButton = iconButton('trigger', t('Single trigger'), () => this.configure());
    this.cursorButton = iconButton('cursor', t('Measure with A/B cursors'), () => {
      this.measuring = !this.measuring;
      this.markers = [];
      this.render();
    });
    this.summary = h('span', { class: 'scope-summary mono' });
    this.details = h('div', { class: 'scope-details mono' });
    this.again = iconButton('refresh', t('Rearm trigger'), () => this.arm(this.config), { class: 'small' });
    this.strip = h('div', { class: 'scope-strip', hidden: true }, this.summary, this.details, this.again,
      iconButton('close', t('Clear trigger and cursors'), () => this.reset(), { class: 'small' }));
  }

  reset() {
    this.measuring = false;
    this.markers = [];
    this.trigger = null;
    this.render();
  }

  configure() {
    const traces = this.board.traces.filter(trace => trace.id && !trace.hidden);
    if (!traces.length || !session.connected) { notify(t('Connect and add a visible signal first.'), 'warn'); return; }
    const config = this.config;
    const signal = h('select', null, [...new Map(traces.map(trace => [trace.key, trace])).values()].map(trace =>
      h('option', { value: trace.key, selected: trace.key === config?.key }, trace.label)));
    const edge = h('select', null, ['rising','falling'].map(value =>
      h('option', { value, selected: config?.edge === value }, t(value === 'rising' ? 'Rising' : 'Falling'))));
    const threshold = h('input', { type: 'number', step: 'any', value: config?.threshold ?? 0 });
    const before = h('select', null, [0, 0.1, 0.25, 0.5, 0.75, 0.9].map(fraction =>
      h('option', { value: fraction, selected: fraction === (config?.pretrigger ?? 0.5) }, Math.round(fraction * 100) + '%')));
    const field = (label, input) => h('label', { class: 'field' }, h('span', null, t(label)), input);
    const close = modal({ title: t('Single trigger'), width: '440px', body: [
      field('Signal', signal), h('div', { class: 'grid-2' }, field('Edge', edge), field('Threshold', threshold)),
      field('Pre-trigger history', before), h('span', { class: 'muted' }, t('Freezes this plot only. The target keeps running.')),
    ], footer: [
      h('button', { class: 'btn ghost', onclick: () => close() }, t('Cancel')),
      h('button', { class: 'btn primary', onclick: () => {
        if (!Number.isFinite(threshold.valueAsNumber)) { threshold.focus(); return; }
        if (this.arm({ key: signal.value, threshold: threshold.valueAsNumber, edge: edge.value, pretrigger: Number(before.value) })) close();
      } }, t('Arm trigger')),
    ] });
  }

  arm(config) {
    const trace = this.board.traces.find(item => item.key === config.key && !item.hidden);
    if (!trace?.id || !session.connected) { notify(t('Connect and add a visible signal first.'), 'warn'); return false; }
    const plot = this.board.focusedPlot();
    const windowSec = plot.windowSec;
    // A high-rate scope in another tab need not shorten a low-rate capture.
    const plan = session.plan;
    const high = plan && this.board.traces.some(item => plan.ids.includes(item.id));
    const rate = Math.max(plot.rate, (high ? plan.rate : plan?.backgroundRate) || 0);
    if ((windowSec + 0.05) * rate > CAPACITY) {
      notify(t('Shorten the time window or lower the sample rate to fit the buffer.'), 'warn');
      return false;
    }
    this.reset();
    if (plot.paused) plot.setPaused(false);
    this.config = config;
    this.trigger = new EdgeTrigger({ ...config, id: trace.id, windowSec });
    this.render();
    return true;
  }

  ingest(batch) {
    const trigger = this.trigger;
    if (!trigger || trigger.captured) return;
    const plot = [...this.board.plots.values()].find(view => view.wanted?.has(trigger.id));
    if (!plot) { this.reset(); return; }
    const channel = plot.channels.get(trigger.id);
    if (!channel?.length) return;
    const previousTime = trigger.time;
    const t0 = this.board.clock.t0;
    const first = (batch.startTimestampNs - t0) / 1e9;
    const history = Math.max(channel.time(0), Math.min(first, channel.validSince ?? first));
    const ready = trigger.accept(batch, t0, history);
    if (ready) {
      trigger.captured = true;
      plot.setPaused(true, { silent: true });
      plot.viewEnd = trigger.end;
      this.board.syncView(plot);
    }
    if (previousTime !== trigger.time || ready) this.render();
  }

  mark(plot, time) {
    if (!this.measuring || !plot.channels.size) return;
    if (!plot.paused) plot.setPaused(true);
    if (this.markers.length === 2) this.markers = [];
    this.markers.push(time);
    this.render();
  }

  viewChanged(plot) {
    if (!plot.paused && (this.markers.length || this.trigger?.captured)) this.reset();
    else if (this.trigger && !this.trigger.captured &&
      (plot.paused || Math.abs(plot.windowSec - this.trigger.before - this.trigger.after) > 1e-9)) {
      this.trigger = null;
      this.render();
    }
  }

  render() {
    const { trigger, measuring, markers, board } = this;
    this.triggerButton.classList.toggle('active', !!trigger);
    this.cursorButton.classList.toggle('active', measuring);
    this.strip.hidden = !measuring && !trigger;
    this.again.hidden = !trigger?.captured;
    const text = [];
    if (trigger) {
      const state = trigger.captured ? t('Captured') : trigger.time === null ? t('Armed') : t('Capturing');
      text.push(`${state} · ${this.config.key} ${trigger.edge === 'rising' ? '↑' : '↓'} ${numeric(trigger.threshold)}`);
    }
    this.details.replaceChildren();
    if (measuring) {
      const [a, b] = markers;
      if (markers.length < 2) text.push(markers.length ? 'A ' + seconds(a) + ' · ' + t('Click to set B') : t('Click to set A'));
      else {
        const dt = Math.abs(b - a);
        text.push('Δt ' + seconds(dt) + (dt ? ' · 1/Δt ' + numeric(1 / dt) + ' Hz' : ''));
        for (const plot of board.plots.values()) for (const trace of plot.traces) {
          const channel = plot.channels.get(trace.id);
          if (trace.hidden || !channel?.length) continue;
          const { left, right, delta, min, max } = cursorValues(channel, a, b);
          this.details.append(h('span', { style: { color: trace.color } },
            `${trace.label}  A ${numeric(left)}  B ${numeric(right)}  Δ ${numeric(delta)}  min ${numeric(min)}  max ${numeric(max)}`));
        }
      }
    }
    this.summary.textContent = text.join('   ');
    this.summary.title = this.summary.textContent;
    for (const plot of board.plots.values()) {
      plot.markers = markers;
      plot.triggerTime = trigger?.time;
      plot.invalidate();
    }
  }
}
