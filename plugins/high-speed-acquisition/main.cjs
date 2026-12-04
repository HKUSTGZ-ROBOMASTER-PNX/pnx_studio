'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const {
  RingBufferReader, COMPACT_FLOAT_MODE, powerOfTwoCapacity, uint32LE,
} = require('./ring-reader.cjs');

let contextRef = null;
let active = null;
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

function parseAddress(value, label) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff) return value;
  if (typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffff_ffff) return parsed;
  }
  throw new Error(`Invalid ${label} address`);
}

function flattenVariables(items, output = []) {
  for (const item of items || []) {
    output.push(item);
    flattenVariables(item.children, output);
  }
  return output;
}

async function resolveAddresses(config) {
  const requested = [
    ['buffer', 'bufferAddress', 'bufferSymbol'],
    ['write_count', 'writeCountAddress', 'writeCountSymbol'],
  ];
  if (config.mode === COMPACT_FLOAT_MODE) requested.push(
    ['channel_count', 'channelCountAddress', 'channelCountSymbol'],
    ['timestamp_frequency', 'timestampFrequencyAddress', 'timestampFrequencySymbol']);
  const values = Object.fromEntries(requested.map(([, addressKey]) => [addressKey, config[addressKey]]));
  if (requested.some(([, addressKey]) => values[addressKey] === '' || values[addressKey] == null)) {
    const catalog = await contextRef.core.request('studio/getCatalog', {});
    const variables = flattenVariables(catalog.variables);
    const find = name => variables.find(item => item.id === name || item.name === name || item.expression === name);
    for (const [, addressKey, symbolKey] of requested) {
      if (values[addressKey] === '' || values[addressKey] == null) values[addressKey] = find(config[symbolKey])?.address;
    }
  }
  return Object.fromEntries(requested.map(([label, addressKey]) => [addressKey, parseAddress(values[addressKey], label)]));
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
    startAt: 'latest', ...input,
  };
  if (!['integer-test', COMPACT_FLOAT_MODE].includes(config.mode)) throw new Error('Unknown acquisition mode');
  for (const [name, minimum, maximum] of [
    ['capacity', 2, 1_000_000], ['batchSize', 1, 1_000_000],
    ['pollPeriodMs', 1, 60_000], ['sampleRate', 1, 1_000_000],
  ]) {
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
  session.cancelReason = reason;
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
    state = { ...state, ...session.reader.metrics, ...performanceState(session) };
    if (active === session) active = null;
    publish(true);
  }
}

async function start(input = {}) {
  if (active) throw new Error('Acquisition is already running');
  if (!contextRef.core.isConnected()) throw new Error('No target connected');
  const config = validateConfig(input);
  const addresses = await resolveAddresses(config);
  fs.mkdirSync(path.dirname(path.resolve(config.file)), { recursive: true });
  const sink = new CsvSink(config.file);
  state = { ...idleState(), phase: 'starting', file: config.file, bufferAddress: addresses.bufferAddress, writeCountAddress: addresses.writeCountAddress };
  publish(true);
  try {
    await sink.open();
    const acquisitionStartedAt = Date.now();
    const startupMetrics = {
      rawReadBytes: 0, readMemoryCalls: 0, readMemoryTimeMs: 0,
      metadataReadCalls: 0, metadataReadBytes: 0, metadataReadTimeMs: 0,
    };
    let layout = { capacity: config.capacity, frameSize: 8, channelCount: null, timestampFrequency: null, channelNames: [] };
    if (config.mode === COMPACT_FLOAT_MODE) {
      const channelCount = await readUint32(addresses.channelCountAddress, startupMetrics);
      const timestampFrequency = await readUint32(addresses.timestampFrequencyAddress, startupMetrics);
      if (!Number.isInteger(channelCount) || channelCount < 1) throw new Error(`Invalid target channel_count: ${channelCount}`);
      if (!timestampFrequency) throw new Error('Invalid target timestamp_frequency: 0');
      const frameSize = 4 + 4 * channelCount;
      const capacity = powerOfTwoCapacity(frameSize);
      if (capacity < 2) throw new Error(`Frame size ${frameSize} does not fit a usable 32 KiB ring`);
      if (config.batchSize > capacity) throw new Error(`batchSize ${config.batchSize} exceeds computed capacity ${capacity}`);
      layout = {
        capacity, frameSize, channelCount, timestampFrequency,
        channelNames: channelNames(config.channelNames, channelCount), sequenceSource: 'read_cursor',
      };
      await sink.write(`time_s,sequence,timestamp_cycles,${layout.channelNames.map(csvCell).join(',')}\n`);
    } else {
      if (config.batchSize > config.capacity) throw new Error(`batchSize ${config.batchSize} exceeds capacity ${config.capacity}`);
      await sink.write('time_s,sequence,check\n');
    }
    const reader = new RingBufferReader({
      readMemory, bufferAddress: addresses.bufferAddress, writeCountAddress: addresses.writeCountAddress,
      mode: config.mode, capacity: layout.capacity, batchSize: config.batchSize,
      channelCount: layout.channelCount, timestampFrequency: layout.timestampFrequency,
    });
    for (const [name, value] of Object.entries(startupMetrics)) reader.metrics[name] += value;
    const initial = await reader.initialize({ startAt: config.startAt });
    const session = {
      config, sink, reader, initial, startedAt: acquisitionStartedAt, cancelled: false,
      timer: null, delayResolve: null, cancelReason: null, promise: null,
      savedSamples: 0, savedPayloadBytes: 0, csvBytesWritten: 0,
      csvWriteCalls: 0, csvWriteTimeMs: 0, pollWaitCount: 0, pollWaitTimeMs: 0,
    };
    active = session;
    state = { ...state, phase: 'running', initialWriteCount: initial.writeCount, mode: config.mode, ...layout };
    publish(true);
    session.promise = acquisitionLoop(session);
    return state;
  } catch (error) {
    await sink.close().catch(() => {});
    state = { ...state, phase: 'error', error: error.message || String(error) };
    publish(true);
    throw error;
  }
}

async function stop() {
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
  context.core.on('disconnected', event => {
    if (!active) return;
    const reason = `Debug session disconnected${event?.reason ? `: ${event.reason}` : ''}`;
    cancelSession(active, reason);
  });
};

exports.deactivate = async () => {
  await stop();
  contextRef = null;
};

exports.CsvSink = CsvSink;
exports._test = { flattenVariables, parseAddress, validateConfig, channelNames, acquisitionLoop };
