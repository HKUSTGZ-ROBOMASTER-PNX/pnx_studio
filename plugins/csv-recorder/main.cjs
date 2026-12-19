'use strict';
// Raw batches are recorded in the main process, independently of UI refresh.
// Fast and background reads can overlap in time. Keep a short reorder window
// and leave a column empty at times when that signal was not sampled.
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { finished } = require('node:stream/promises');

const REORDER_NS = 50000000;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
const csvCell = text => /[",\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
let stopRecording;

class CsvRows {
  constructor(state, write) {
    this.state = state;
    this.write = write;
    this.index = new Map();
    this.pending = [];
    this.newest = -Infinity;
    this.last = -Infinity;
    this.origin = null;
  }

  setColumns(columns) {
    this.state.columns = columns.map(({ id }, i) => { this.index.set(id, i); return id; });
    this.write('time_s,' + columns.map(column => csvCell(String(column.label || column.id))).join(',') + '\n');
  }

  add(batch) {
    const indices = batch.channelIds.map(id => this.index.get(id));
    if (!indices.some(index => index !== undefined) || !batch.sampleCount) return;
    const end = batch.startTimestampNs + (batch.sampleCount - 1) * batch.samplePeriodNs;
    this.newest = Math.max(this.newest, end);
    this.pending.push({ batch, indices, at: 0, time: batch.startTimestampNs });
    const complete = indices.filter(index => index !== undefined).length === this.index.size;
    this.flush(complete ? end : this.newest - REORDER_NS);
  }

  flush(through = Infinity) {
    if (!this.pending.length) return;
    const row = new Array(this.index.size);
    let chunk = '';
    while (this.pending.length) {
      let time = Infinity;
      for (const item of this.pending) if (item.time < time) time = item.time;
      if (time > through) break;
      if (time < this.last) throw new Error('Out-of-order sample timestamps. Recording stopped.');
      this.last = time;
      this.origin ??= time;
      row.fill('');
      for (let i = this.pending.length - 1; i >= 0; i--) {
        const item = this.pending[i];
        if (item.time !== time) continue;
        const { batch, indices, at } = item;
        for (let c = 0; c < indices.length; c++) {
          if (indices[c] !== undefined) row[indices[c]] = batch.values[at * indices.length + c];
        }
        if (++item.at >= batch.sampleCount) this.pending.splice(i, 1);
        else item.time = batch.startTimestampNs + item.at * batch.samplePeriodNs;
      }
      chunk += ((time - this.origin) / 1e9).toFixed(9) + ',' + row.join(',') + '\n';
      this.state.rows++;
      if (chunk.length >= 65536) { this.write(chunk); chunk = ''; }
    }
    if (chunk) this.write(chunk);
  }
}

exports.activate = context => {
  let state = { recording: false, file: null, rows: 0, columns: [] };
  let active;
  const publish = () => context.postMessage({ type: 'state', state });

  function stop(error) {
    const job = active;
    if (!job) return Promise.resolve(state);
    if (job.closing) return job.closing;
    job.closing = Promise.resolve().then(async () => {
      try {
        if (error) throw error;
        job.rows.flush();
      } catch (failure) { state.error = failure.message; }
      job.stream.end();
      try { await job.done; } catch (failure) { state.error = failure.message; }
      job.release?.();
      active = null;
      state = { ...state, recording: false };
      context.log(state.error || 'stopped, ' + state.rows + ' rows written', state.error ? 'error' : 'info');
      publish();
      return state;
    });
    return job.closing;
  }
  stopRecording = stop;

  context.commands.register('start', async ({ file, columns } = {}) => {
    if (active) throw new Error('Already recording');
    const target = file || path.join(context.storagePath, 'recording-' + new Date().toISOString().replace(/[:.]/g, '-') + '.csv');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const fixed = Array.isArray(columns) && columns.length > 0;
    if (fixed && (columns.length > 256 || columns.some(item => !item?.id) ||
      new Set(columns.map(item => String(item.id))).size !== columns.length)) throw new Error('Invalid recording columns');
    const release = context.reserveCsvOutput?.(target);
    let stream;
    try { stream = fs.createWriteStream(target); }
    catch (error) { release?.(); throw error; }
    const job = active = { stream, done: finished(stream), release };
    job.done.catch(error => { if (active === job) stop(error); });
    state = { recording: true, file: target, rows: 0, columns: [], fixed };
    job.rows = new CsvRows(state, chunk => {
      if (stream.writableLength > MAX_QUEUED_BYTES) throw new Error('CSV writer cannot keep up. Reduce the sampling rate.');
      stream.write(chunk);
    });
    if (fixed) job.rows.setColumns(columns.map(column => ({ id: String(column.id), label: column.label })));
    await once(stream, 'open');
    if (job.closing) return job.closing;
    context.log('recording to ' + target);
    publish();
    return state;
  });
  context.commands.register('stop', () => stop());
  context.commands.register('state', () => state);

  context.core.on('samples', batch => {
    if (!active || active.closing) return;
    try {
      if (!state.columns.length) {
        const ids = [...new Set([...(context.core.sampledIds?.() || []), ...batch.channelIds])];
        const names = context.core.channelNames?.(ids);
        active.rows.setColumns(ids.map((id, i) => ({ id, label: names?.[i] || id })));
      }
      active.rows.add(batch);
    } catch (error) { stop(error); }
  });
  // A new target has its own clock and possibly different DWARF addresses.
  // Close cleanly rather than appending a second time base to this recording.
  context.core.on('disconnected', () => { if (active) stop(); });
  const ticker = setInterval(() => { if (active) publish(); }, 1000);
  context.subscriptions.push(() => clearInterval(ticker));
};

exports.deactivate = async () => { await stopRecording?.(); stopRecording = null; };
