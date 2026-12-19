'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const {
  RingBufferReader, COMPACT_FLOAT_MODE, powerOfTwoCapacity, uint32LE,
} = require('./ring-reader.cjs');

const TARGET_SYMBOLS = {
  bufferAddress: 'g_acq_ring',
  writeCountAddress: 'g_acq_write_count',
  channelCountAddress: 'g_acq_channel_count',
  timestampFrequencyAddress: 'g_acq_timestamp_frequency',
};

let contextRef = null;
let active = null;
let preparing = null;
let preview = null;
let state = idleState();

function idleState() {
  return {
    phase: 'idle', file: null, error: null, samples: 0, payloadBytes: 0,
    throughputBytesPerSecond: 0, savedPayloadBytes: 0, savedThroughputBytesPerSecond: 0,
    rawReadBytes: 0, rawReadThroughputBytesPerSecond: 0, dapActiveThroughputBytesPerSecond: 0,
    dataReadThroughputBytesPerSecond: 0,
    backlog: 0, maxReadLatencyMs: 0,
    peakBacklog: 0, samplePeriodMeanSeconds: 0, samplePeriodMinSeconds: 0,
    samplePeriodMaxSeconds: 0, samplePeriodStdDevSeconds: 0,
    actualSampleRateHz: 0, sampleRateErrorPercent: 0,
    overflowCount: 0, overflowSamples: 0, recoverySkippedFrames: 0, lostFrames: 0, duplicateFrames: 0,
    outOfOrderFrames: 0, checkFailures: 0,
    readMemoryCalls: 0, readMemoryTimeMs: 0, counterReadCalls: 0, counterReadTimeMs: 0,
    metadataReadCalls: 0, metadataReadBytes: 0, metadataReadTimeMs: 0,
    dataReadCalls: 0, dataReadTimeMs: 0, decodeTimeMs: 0,
    csvWriteCalls: 0, csvWriteTimeMs: 0, csvBytesWritten: 0,
    pollWaitCount: 0, pollWaitTimeMs: 0,
    discardedBatches: 0, discardedOverwriteBatches: 0,
  };
}

function publish(force = false) {
  if (!contextRef) return;
  const now = Date.now();
  if (!force && now - (publish.last || 0) < 200) return;
  publish.last = now;
  contextRef.postMessage({ type: 'state', state });
}

function flattenVariables(items, output = []) {
  for (const item of items || []) {
    output.push(item);
    flattenVariables(item.children, output);
  }
  return output;
}

async function targetInfo({ mode } = {}) {
  const connected = contextRef.core.isConnected();
  const required = Object.entries(TARGET_SYMBOLS)
    .filter(([key]) => mode !== 'integer-test' || key === 'bufferAddress' || key === 'writeCountAddress');
  const names = required.map(([, name]) => name);
  let addresses = [];
  if (connected && contextRef.core.symbolAddresses) addresses = contextRef.core.symbolAddresses(names);
  else if (connected) {
    const variables = flattenVariables((await contextRef.core.request('studio/getCatalog', {})).variables);
    addresses = names.map(name => variables.find(item => item.name === name || item.expression === name || item.id === name)?.address);
  }
  const symbols = required.map(([key, name], index) => {
    const address = addresses[index];
    return { key, name, address: Number.isInteger(address) && address > 0 && address <= 0xffff_ffff ? address : null };
  });
  return { connected, symbols, simulated: !!contextRef.core.isSimulated?.() };
}

async function readMemory(address, length) {
  const result = await contextRef.core.request('readMemory', { memoryReference: `0x${address.toString(16)}`, count: length });
  return Buffer.from(result.data || '', 'base64');
}

async function readUint32(address, metrics) {
  const started = process.hrtime.bigint();
  metrics.readMemoryCalls++;
  metrics.metadataReadCalls++;
  let bytes;
  try {
    bytes = await readMemory(address, 4);
  } finally {
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    metrics.readMemoryTimeMs += elapsedMs;
    metrics.metadataReadTimeMs += elapsedMs;
  }
  metrics.rawReadBytes += bytes.length;
  metrics.metadataReadBytes += bytes.length;
  if (bytes.length !== 4) throw new Error(`Short metadata read at 0x${address.toString(16)}: expected 4 bytes, received ${bytes.length}`);
  return uint32LE(bytes);
}

const csvCell = value => {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

function channelNames(configured, count) {
  const source = Array.isArray(configured) ? configured : String(configured || '').split(/[,\r\n]+/);
  return Array.from({ length: count }, (_, index) => String(source[index] || '').trim() || `channel_${index}`);
}

// Retain only a tail of the already validated, saved records. Switching
// channels in the preview never talks to the probe or affects CSV contents.
class RingPreview {
  constructor(labels) {
    this.labels = labels;
    this.rows = new Array(Math.min(512, Math.floor(32768 / labels.length)));
    this.count = 0;
  }
  append(records) {
    for (const record of records) this.rows[this.count++ % this.rows.length] = record;
  }
  snapshot(offset = 0) {
    if (!Number.isInteger(offset) || offset < 0 || offset >= this.labels.length) return null;
    const labels = this.labels.slice(offset, offset + 4);
    const times = [], values = [];
    let previous;
    for (let i = Math.max(0, this.count - this.rows.length); i < this.count; i++) {
      const row = this.rows[i % this.rows.length];
      if (previous && ((previous.sequence + 1) >>> 0) !== row.sequence) {
        times.push((previous.timeSeconds + row.timeSeconds) / 2);
        for (let j = 0; j < labels.length; j++) values.push(null);
      }
      times.push(row.timeSeconds);
      for (let j = 0; j < labels.length; j++) {
        const value = row.values[offset + j];
        values.push(Number.isFinite(value) ? value : null);
      }
      previous = row;
    }
    return { labels, times, values };
  }
}

class CsvSink {
  constructor(file, streamFactory = target => fs.createWriteStream(target)) {
    this.file = file;
    this.stream = streamFactory(file);
    this.error = null;
    this.stream.on('error', error => { this.error = error; });
  }

  async open() {
    if (!this.stream.pending) return;
    await Promise.race([
      once(this.stream, 'open'),
      once(this.stream, 'error').then(([error]) => Promise.reject(error)),
    ]);
  }

  async write(text) {
    if (this.error) throw this.error;
    await new Promise((resolve, reject) => {
      const onError = error => { cleanup(); reject(error); };
      const cleanup = () => this.stream.off('error', onError);
      this.stream.once('error', onError);
      this.stream.write(text, error => {
        cleanup();
        if (error) reject(error); else if (this.error) reject(this.error); else resolve();
      });
    });
  }

  async close() {
    if (this.stream.destroyed || this.stream.writableEnded) return;
    await new Promise(resolve => this.stream.end(resolve));
  }
}

function validateConfig(input) {
  const config = {
    mode: 'integer-test', capacity: 4096, batchSize: 1024, pollPeriodMs: 10, sampleRate: 1000,
    startAt: 'latest', ...input, autoBatch: !Object.hasOwn(input, 'batchSize'),
  };
  if (!['integer-test', COMPACT_FLOAT_MODE].includes(config.mode)) throw new Error('Unknown acquisition mode');
  const counts = [['batchSize', 1, 1_000_000], ['pollPeriodMs', 1, 60_000], ['sampleRate', 1, 1_000_000]];
  if (config.mode === 'integer-test') counts.push(['capacity', 2, 1_000_000]);
  for (const [name, minimum, maximum] of counts) {
    if (!Number.isInteger(config[name]) || config[name] < minimum || config[name] > maximum) throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  if (typeof config.file !== 'string' || !config.file.trim()) throw new Error('Output path is required');
  return config;
}

function delay(session, ms) {
  return new Promise(resolve => {
    session.delayResolve = resolve;
    session.timer = setTimeout(() => { session.timer = null; session.delayResolve = null; resolve(); }, ms);
  });
}

function cancelSession(session, reason = null) {
  session.cancelled = true;
  session.cancelReason ??= reason;
  if (session.timer) clearTimeout(session.timer);
  session.timer = null;
  session.delayResolve?.();
  session.delayResolve = null;
}

function performanceState(session) {
  const elapsedSeconds = Math.max(0.001, (Date.now() - session.startedAt) / 1000);
  return {
    samples: session.savedSamples,
    payloadBytes: session.savedPayloadBytes,
    savedPayloadBytes: session.savedPayloadBytes,
    throughputBytesPerSecond: session.savedPayloadBytes / elapsedSeconds,
    savedThroughputBytesPerSecond: session.savedPayloadBytes / elapsedSeconds,
    rawReadThroughputBytesPerSecond: session.reader.metrics.rawReadBytes / elapsedSeconds,
    dapActiveThroughputBytesPerSecond: session.reader.metrics.readMemoryTimeMs > 0
      ? session.reader.metrics.rawReadBytes * 1000 / session.reader.metrics.readMemoryTimeMs : 0,
    dataReadThroughputBytesPerSecond: session.reader.metrics.dataReadTimeMs > 0
      ? session.reader.metrics.dataReadBytes * 1000 / session.reader.metrics.dataReadTimeMs : 0,
    csvWriteCalls: session.csvWriteCalls,
    csvWriteTimeMs: session.csvWriteTimeMs,
    csvBytesWritten: session.csvBytesWritten,
    pollWaitCount: session.pollWaitCount,
    pollWaitTimeMs: session.pollWaitTimeMs,
  };
}

async function acquisitionLoop(session) {
  try {
    while (!session.cancelled) {
      const result = await session.reader.poll();
      if (session.cancelReason) break;
      if (result.records.length) {
        let chunk = '';
        for (const record of result.records) {
          if (session.config.mode === COMPACT_FLOAT_MODE) {
            chunk += `${record.timeSeconds.toFixed(9)},${record.sequence},${record.timestamp},${record.values.join(',')}\n`;
          } else {
            chunk += `${(record.sampleOffset / session.config.sampleRate).toFixed(9)},${record.sequence},${record.check}\n`;
          }
        }
        const csvStarted = process.hrtime.bigint();
        session.csvWriteCalls++;
        try {
          await session.sink.write(chunk);
        } finally {
          session.csvWriteTimeMs += Number(process.hrtime.bigint() - csvStarted) / 1e6;
        }
        session.savedSamples += result.records.length;
        session.preview?.append(result.records);
        session.savedPayloadBytes += result.records.length * session.reader.frameSize;
        session.csvBytesWritten += Buffer.byteLength(chunk);
      }
      state = {
        ...state, ...result.metrics, phase: 'running', file: session.config.file,
        ...performanceState(session),
        actualSampleRateHz: result.metrics.samplePeriodMeanSeconds > 0 ? 1 / result.metrics.samplePeriodMeanSeconds : 0,
        sampleRateErrorPercent: result.metrics.samplePeriodMeanSeconds > 0
          ? ((1 / result.metrics.samplePeriodMeanSeconds) / session.config.sampleRate - 1) * 100 : 0,
      };
      publish();
      // pollPeriodMs is an idle polling interval. When data remains queued,
      // immediately drain another batch instead of throttling catch-up.
      if (!session.cancelled && result.backlog === 0) {
        const waitStarted = process.hrtime.bigint();
        session.pollWaitCount++;
        await delay(session, session.config.pollPeriodMs);
        session.pollWaitTimeMs += Number(process.hrtime.bigint() - waitStarted) / 1e6;
      }
    }
    state = { ...state, phase: session.cancelReason ? 'disconnected' : 'stopped', error: session.cancelReason };
  } catch (error) {
    state = { ...state, phase: session.cancelReason ? 'disconnected' : 'error', error: session.cancelReason || error.message || String(error) };
    contextRef?.log(`acquisition stopped: ${state.error}`, 'error');
  } finally {
    try { await session.sink.close(); } catch (error) {
      state = { ...state, phase: 'error', error: `CSV close failed: ${error.message}` };
    }
    session.release?.();
    state = { ...state, ...session.reader.metrics, ...performanceState(session) };
    if (active === session) active = null;
    publish(true);
  }
}

async function start(input = {}) {
  if (active || preparing) throw new Error('Acquisition is already running');
  if (!contextRef.core.isConnected()) throw new Error('No target connected');
  const config = validateConfig(input);
  const session = { config, cancelled: false, cancelReason: null };
  preparing = session;
  preview = null;
  try {
    session.starting = prepare(session);
    return await session.starting;
  } finally {
    preparing = null;
  }
}

async function prepare(session) {
  const { config } = session;
  const check = () => {
    if (session.cancelled) throw new Error(session.cancelReason || 'Acquisition cancelled');
    if (!contextRef.core.isConnected()) throw new Error('No target connected');
  };
  let sink;
  state = { ...idleState(), phase: 'starting', mode: config.mode, file: config.file };
  publish(true);
  try {
    const target = await targetInfo(config);
    check();
    if (target.simulated && config.mode !== COMPACT_FLOAT_MODE) throw new Error('The simulated target uses compact float channels with DWT timestamps');
    const missing = target.symbols.filter(symbol => symbol.address == null);
    if (missing.length) throw new Error(`Missing acquisition symbols in the current ELF: ${missing.map(symbol => symbol.name).join(', ')}`);
    const addresses = Object.fromEntries(target.symbols.map(({ key, address }) => [key, address]));
    let header;
    const acquisitionStartedAt = Date.now();
    const startupMetrics = {
      rawReadBytes: 0, readMemoryCalls: 0, readMemoryTimeMs: 0,
      metadataReadCalls: 0, metadataReadBytes: 0, metadataReadTimeMs: 0,
    };
    let layout = { capacity: config.capacity, frameSize: 8, channelCount: null, timestampFrequency: null, channelNames: [] };
    if (config.mode === COMPACT_FLOAT_MODE) {
      const channelCount = await readUint32(addresses.channelCountAddress, startupMetrics);
      check();
      const timestampFrequency = await readUint32(addresses.timestampFrequencyAddress, startupMetrics);
      check();
      if (!Number.isInteger(channelCount) || channelCount < 1) throw new Error(`Invalid target channel_count: ${channelCount}`);
      if (!timestampFrequency) throw new Error('Invalid target timestamp_frequency: 0');
      const frameSize = 4 + 4 * channelCount;
      const capacity = powerOfTwoCapacity(frameSize);
      if (capacity < 2) throw new Error(`Frame size ${frameSize} does not fit a usable 32 KiB ring`);
      const names = target.simulated && !config.channelNames ? ['signal.sine_37hz', 'signal.cosine_11hz'] : config.channelNames;
      layout = {
        capacity, frameSize, channelCount, timestampFrequency,
        channelNames: channelNames(names, channelCount), sequenceSource: 'read_cursor',
      };
      header = `time_s,sequence,timestamp_cycles,${layout.channelNames.map(csvCell).join(',')}\n`;
    } else {
      header = 'time_s,sequence,check\n';
    }
    // A 16-channel compact frame leaves room for only 256 slots. Adapt the
    // default after reading target metadata, but never change a manual limit.
    if (config.autoBatch) config.batchSize = Math.min(config.batchSize, layout.capacity);
    if (config.batchSize > layout.capacity) throw new Error(`batchSize ${config.batchSize} exceeds capacity ${layout.capacity}`);
    layout.batchSize = config.batchSize;
    const reader = new RingBufferReader({
      readMemory: (address, length) => {
        if (session.cancelReason) throw new Error(session.cancelReason);
        return readMemory(address, length);
      },
      bufferAddress: addresses.bufferAddress, writeCountAddress: addresses.writeCountAddress,
      mode: config.mode, capacity: layout.capacity, batchSize: config.batchSize,
      channelCount: layout.channelCount, timestampFrequency: layout.timestampFrequency,
    });
    for (const [name, value] of Object.entries(startupMetrics)) reader.metrics[name] += value;
    const initial = await reader.initialize({ startAt: config.startAt });
    check();
    // Do not open (and truncate) the user's file before validating metadata,
    // the ring capacity and the first successful producer counter read.
    await fs.promises.mkdir(path.dirname(path.resolve(config.file)), { recursive: true });
    check();
    session.release = contextRef.reserveCsvOutput?.(config.file);
    sink = new CsvSink(config.file);
    await sink.open();
    await sink.write(header);
    check();
    preview = layout.channelCount ? new RingPreview(layout.channelNames) : null;
    Object.assign(session, {
      sink, reader, initial, preview, startedAt: acquisitionStartedAt,
      timer: null, delayResolve: null, promise: null,
      savedSamples: 0, savedPayloadBytes: 0, csvBytesWritten: 0,
      csvWriteCalls: 0, csvWriteTimeMs: 0, pollWaitCount: 0, pollWaitTimeMs: 0,
    });
    active = session;
    state = { ...state, ...addresses, phase: 'running', initialWriteCount: initial.writeCount, mode: config.mode, ...layout };
    publish(true);
    session.promise = acquisitionLoop(session);
    return state;
  } catch (error) {
    await sink?.close().catch(() => {});
    session.release?.();
    const phase = session.cancelReason ? 'disconnected' : session.cancelled ? 'stopped' : 'error';
    state = { ...state, phase, error: phase === 'stopped' ? null : session.cancelReason || error.message || String(error) };
    publish(true);
    throw error;
  }
}

async function stop() {
  if (preparing && !active) {
    cancelSession(preparing);
    await preparing.starting.catch(() => {});
    return state;
  }
  const session = active;
  if (!session) return state;
  state = { ...state, phase: 'stopping' };
  publish(true);
  cancelSession(session);
  await session.promise;
  return state;
}

exports.activate = context => {
  contextRef = context;
  context.commands.register('start', start);
  context.commands.register('stop', stop);
  context.commands.register('state', () => state);
  context.commands.register('targetInfo', targetInfo);
  context.commands.register('preview', ({ offset } = {}) => preview?.snapshot(offset) || null);
  context.core.on('disconnected', event => {
    if (!active && !preparing) return;
    const reason = `Debug session disconnected${event?.reason ? `: ${event.reason}` : ''}`;
    cancelSession(active || preparing, reason);
  });
};

exports.deactivate = async () => {
  await stop();
  preview = null;
  contextRef = null;
};

exports.CsvSink = CsvSink;
exports._test = { flattenVariables, validateConfig, channelNames, acquisitionLoop, RingPreview };
