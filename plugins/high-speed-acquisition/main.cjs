'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { RingBufferReader } = require('./ring-reader.cjs');

let contextRef = null;
let active = null;
let state = idleState();

function idleState() {
  return {
    phase: 'idle', file: null, error: null, samples: 0, payloadBytes: 0,
    throughputBytesPerSecond: 0, backlog: 0, maxReadLatencyMs: 0,
    overflowCount: 0, overflowSamples: 0, lostFrames: 0, duplicateFrames: 0,
    outOfOrderFrames: 0, checkFailures: 0,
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
  let bufferAddress = config.bufferAddress;
  let writeCountAddress = config.writeCountAddress;
  if ((bufferAddress === '' || bufferAddress == null) || (writeCountAddress === '' || writeCountAddress == null)) {
    const catalog = await contextRef.core.request('studio/getCatalog', {});
    const variables = flattenVariables(catalog.variables);
    const find = name => variables.find(item => item.id === name || item.name === name || item.expression === name);
    if (bufferAddress === '' || bufferAddress == null) bufferAddress = find(config.bufferSymbol)?.address;
    if (writeCountAddress === '' || writeCountAddress == null) writeCountAddress = find(config.writeCountSymbol)?.address;
  }
  return {
    bufferAddress: parseAddress(bufferAddress, 'buffer'),
    writeCountAddress: parseAddress(writeCountAddress, 'write_count'),
  };
}

async function readMemory(address, length) {
  const result = await contextRef.core.request('readMemory', { memoryReference: `0x${address.toString(16)}`, count: length });
  return Buffer.from(result.data || '', 'base64');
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
    capacity: 4096, batchSize: 256, pollPeriodMs: 10, sampleRate: 1000,
    startAt: 'latest', ...input,
  };
  for (const [name, minimum, maximum] of [
    ['capacity', 2, 1_000_000], ['batchSize', 1, config.capacity],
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

async function acquisitionLoop(session) {
  try {
    while (!session.cancelled) {
      const result = await session.reader.poll();
      if (result.records.length) {
        let chunk = '';
        for (const record of result.records) {
          chunk += `${(record.sampleOffset / session.config.sampleRate).toFixed(9)},${record.sequence},${record.check}\n`;
        }
        await session.sink.write(chunk);
      }
      const elapsedSeconds = Math.max(0.001, (Date.now() - session.startedAt) / 1000);
      state = {
        ...state, ...result.metrics, phase: 'running', file: session.config.file,
        throughputBytesPerSecond: result.metrics.payloadBytes / elapsedSeconds,
      };
      publish();
      if (!session.cancelled) await delay(session, session.config.pollPeriodMs);
    }
    state = { ...state, phase: session.cancelReason ? 'disconnected' : 'stopped', error: session.cancelReason };
  } catch (error) {
    state = { ...state, phase: session.cancelReason ? 'disconnected' : 'error', error: session.cancelReason || error.message || String(error) };
    contextRef?.log(`acquisition stopped: ${state.error}`, 'error');
  } finally {
    try { await session.sink.close(); } catch (error) {
      state = { ...state, phase: 'error', error: `CSV close failed: ${error.message}` };
    }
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
    await sink.write('time_s,sequence,check\n');
    const reader = new RingBufferReader({ readMemory, ...addresses, capacity: config.capacity, batchSize: config.batchSize });
    const initial = await reader.initialize({ startAt: config.startAt });
    const session = { config, sink, reader, initial, startedAt: Date.now(), cancelled: false, timer: null, delayResolve: null, cancelReason: null, promise: null };
    active = session;
    state = { ...state, phase: 'running', initialWriteCount: initial.writeCount };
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
exports._test = { flattenVariables, parseAddress, validateConfig };
