'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  COMPACT_FLOAT_MODE, RingBufferReader, ShortReadError, TargetCounterError, powerOfTwoCapacity,
} = require('../plugins/high-speed-acquisition/ring-reader.cjs');
const { CsvSink, _test: mainTest } = require('../plugins/high-speed-acquisition/main.cjs');
const acquisitionPlugin = require('../plugins/high-speed-acquisition/main.cjs');

class SimulatedTarget {
  constructor(capacity = 8) {
    this.capacity = capacity;
    this.bufferAddress = 0x24040000;
    this.writeCountAddress = 0x2404ff00;
    this.writeCount = 0;
    this.ring = Buffer.alloc(capacity * 8);
    this.onRingRead = null;
    this.onEveryRingRead = null;
    this.shortRead = false;
    this.disconnected = false;
  }

  produce(count) {
    for (let index = 0; index < count; index++) {
      const sequence = this.writeCount >>> 0;
      const offset = (sequence % this.capacity) * 8;
      this.ring.writeUInt32LE(sequence, offset);
      this.ring.writeUInt32LE((~sequence) >>> 0, offset + 4);
      this.writeCount = (sequence + 1) >>> 0;
    }
  }

  corrupt(sequence, { check, storedSequence } = {}) {
    const offset = (sequence % this.capacity) * 8;
    if (storedSequence !== undefined) this.ring.writeUInt32LE(storedSequence >>> 0, offset);
    if (check !== undefined) this.ring.writeUInt32LE(check >>> 0, offset + 4);
  }

  async readMemory(address, length) {
    if (this.disconnected) throw new Error('Debug session disconnected');
    let result;
    if (address === this.writeCountAddress && length === 4) {
      result = Buffer.alloc(4); result.writeUInt32LE(this.writeCount);
    } else if (address >= this.bufferAddress && address + length <= this.bufferAddress + this.ring.length) {
      result = Buffer.from(this.ring.subarray(address - this.bufferAddress, address - this.bufferAddress + length));
      const hook = this.onRingRead; this.onRingRead = null; hook?.();
      this.onEveryRingRead?.();
    } else throw new Error(`Unexpected read 0x${address.toString(16)} + ${length}`);
    if (this.shortRead) { this.shortRead = false; return result.subarray(0, Math.max(0, result.length - 1)); }
    return result;
  }
}

class SimulatedFloatTarget {
  constructor(channelCount = 2, timestampFrequency = 100_000) {
    this.channelCount = channelCount;
    this.timestampFrequency = timestampFrequency;
    this.frameSize = 4 + 4 * channelCount;
    this.capacity = powerOfTwoCapacity(this.frameSize);
    this.bufferAddress = 0x24040000;
    this.writeCountAddress = 0x2404ff00;
    this.channelCountAddress = 0x2404ff04;
    this.timestampFrequencyAddress = 0x2404ff08;
    this.writeCount = 0;
    this.timestamp = 0;
    this.ring = Buffer.alloc(32 * 1024);
  }

  produce(values, deltaCycles = 100) {
    const sequence = this.writeCount >>> 0;
    const offset = (sequence & (this.capacity - 1)) * this.frameSize;
    this.ring.writeUInt32LE(this.timestamp >>> 0, offset);
    for (let channel = 0; channel < this.channelCount; channel++) this.ring.writeFloatLE(values[channel], offset + 4 + channel * 4);
    this.writeCount = (sequence + 1) >>> 0;
    this.timestamp = (this.timestamp + deltaCycles) >>> 0;
  }

  async readMemory(address, length) {
    const metadata = new Map([
      [this.writeCountAddress, this.writeCount], [this.channelCountAddress, this.channelCount],
      [this.timestampFrequencyAddress, this.timestampFrequency],
    ]);
    if (metadata.has(address) && length === 4) {
      const value = Buffer.alloc(4); value.writeUInt32LE(metadata.get(address)); return value;
    }
    if (address >= this.bufferAddress && address + length <= this.bufferAddress + this.ring.length) {
      return Buffer.from(this.ring.subarray(address - this.bufferAddress, address - this.bufferAddress + length));
    }
    throw new Error(`Unexpected read 0x${address.toString(16)} + ${length}`);
  }
}

async function readerFor(target, options = {}) {
  const reader = new RingBufferReader({
    readMemory: target.readMemory.bind(target), bufferAddress: target.bufferAddress,
    writeCountAddress: target.writeCountAddress, capacity: target.capacity,
    batchSize: options.batchSize || target.capacity,
  });
  await reader.initialize(options.initialize);
  return reader;
}

test('ring reader captures a normal continuous sequence', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target);
  target.produce(5);
  const result = await reader.poll();
  assert.deepEqual(result.records.map(record => record.sequence), [0, 1, 2, 3, 4]);
  assert.equal(result.metrics.checkFailures, 0);
  assert.equal(result.backlog, 0);
});

test('compact float layout derives 12-byte frames and 2048-frame power-of-two capacity', async () => {
  const target = new SimulatedFloatTarget();
  const reader = new RingBufferReader({
    readMemory: target.readMemory.bind(target), bufferAddress: target.bufferAddress,
    writeCountAddress: target.writeCountAddress, mode: COMPACT_FLOAT_MODE,
    channelCount: target.channelCount, timestampFrequency: target.timestampFrequency,
  });
  assert.equal(reader.frameSize, 12);
  assert.equal(reader.capacity, 2048);
  assert.equal(reader.capacity * reader.frameSize, 24 * 1024);
  await reader.initialize();
  target.produce([1.25, -2.5]);
  target.produce([3.5, 4.75]);
  const records = (await reader.poll()).records;
  assert.deepEqual(records.map(record => record.values), [[1.25, -2.5], [3.5, 4.75]]);
  assert.equal(records[1].timeSeconds, 0.001);
  assert.deepEqual(mainTest.channelNames('position', 3), ['position', 'channel_1', 'channel_2']);
});

test('compact protocol has a distinct mode and defaults to 1024-frame batches', () => {
  const config = mainTest.validateConfig({ file: 'capture.csv', mode: COMPACT_FLOAT_MODE });
  assert.equal(config.batchSize, 1024);
  assert.throws(
    () => mainTest.validateConfig({ file: 'capture.csv', mode: 'float-channels' }),
    /Unknown acquisition mode/,
  );
});

test('float-channel reader handles ring-tail and DWT uint32 wrap', async () => {
  const target = new SimulatedFloatTarget();
  target.writeCount = target.capacity - 1;
  target.timestamp = 0xfffffff0;
  const reader = new RingBufferReader({
    readMemory: target.readMemory.bind(target), bufferAddress: target.bufferAddress,
    writeCountAddress: target.writeCountAddress, mode: COMPACT_FLOAT_MODE,
    channelCount: 2, timestampFrequency: target.timestampFrequency, batchSize: 4,
  });
  await reader.initialize();
  target.produce([10, 20]);
  target.produce([11, 21]);
  const result = await reader.poll();
  assert.deepEqual(result.records.map(record => record.sequence), [2047, 2048]);
  assert.deepEqual(result.records.map(record => record.timestamp), [0xfffffff0, 84]);
  assert.ok(Math.abs(result.records[1].timeSeconds - 0.001) < 1e-12);
  assert.equal(result.metrics.peakBacklog, 2);
});

test('compact CSV sequence follows the read cursor across uint32 wrap', async () => {
  const target = new SimulatedFloatTarget();
  target.writeCount = 0xffff_fffe;
  const reader = new RingBufferReader({
    readMemory: target.readMemory.bind(target), bufferAddress: target.bufferAddress,
    writeCountAddress: target.writeCountAddress, mode: COMPACT_FLOAT_MODE,
    channelCount: 2, timestampFrequency: target.timestampFrequency,
  });
  await reader.initialize();
  target.produce([1, -1]);
  target.produce([2, -2]);
  target.produce([3, -3]);
  target.produce([4, -4]);
  const result = await reader.poll();
  assert.deepEqual(
    result.records.map(record => record.sequence),
    [0xffff_fffe, 0xffff_ffff, 0, 1],
  );
});

test('DWT periods expose online mean, min, max and standard deviation', async () => {
  const target = new SimulatedFloatTarget(2, 1000);
  const reader = new RingBufferReader({
    readMemory: target.readMemory.bind(target), bufferAddress: target.bufferAddress,
    writeCountAddress: target.writeCountAddress, mode: COMPACT_FLOAT_MODE,
    channelCount: 2, timestampFrequency: 1000,
  });
  await reader.initialize();
  target.produce([0, 0], 100);
  target.produce([0, 0], 200);
  target.produce([0, 0], 100);
  const metrics = (await reader.poll()).metrics;
  assert.ok(Math.abs(metrics.samplePeriodMeanSeconds - 0.15) < 1e-12);
  assert.equal(metrics.samplePeriodMinSeconds, 0.1);
  assert.equal(metrics.samplePeriodMaxSeconds, 0.2);
  assert.ok(Math.abs(metrics.samplePeriodStdDevSeconds - 0.05) < 1e-12);
});

test('ring reader joins a read that wraps around the ring tail', async () => {
  const target = new SimulatedTarget();
  target.writeCount = 6;
  const reader = await readerFor(target);
  target.produce(4);
  const result = await reader.poll();
  assert.deepEqual(result.records.map(record => record.sequence), [6, 7, 8, 9]);
});

test('write_count and sequence wrap modulo uint32', async () => {
  const target = new SimulatedTarget();
  target.writeCount = 0xffff_fffe;
  const reader = await readerFor(target);
  target.produce(4);
  const result = await reader.poll();
  assert.deepEqual(result.records.map(record => record.sequence), [0xffff_fffe, 0xffff_ffff, 0, 1]);
  assert.equal(result.metrics.lostFrames, 0);
  assert.equal(result.metrics.outOfOrderFrames, 0);
});

test('ring reader limits each poll to the configured batch size', async () => {
  const target = new SimulatedTarget(16);
  const reader = await readerFor(target, { batchSize: 3 });
  target.produce(7);
  assert.equal((await reader.poll()).records.length, 3);
  assert.equal((await reader.poll()).records.length, 3);
  assert.equal((await reader.poll()).records.length, 1);
});

test('producer may continue while a safe batch is being read', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target);
  target.produce(4);
  target.onRingRead = () => target.produce(2);
  const first = await reader.poll();
  assert.deepEqual(first.records.map(record => record.sequence), [0, 1, 2, 3]);
  assert.equal(first.backlog, 2);
  assert.deepEqual((await reader.poll()).records.map(record => record.sequence), [4, 5]);
});

test('overflow skips to a recent recoverable window with overwrite headroom', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target);
  target.produce(12);
  const result = await reader.poll();
  assert.deepEqual(result.records.map(record => record.sequence), [8, 9, 10, 11]);
  assert.equal(result.metrics.overflowCount, 1);
  assert.equal(result.metrics.overflowSamples, 4);
  assert.equal(result.metrics.lostFrames, 8);
  assert.equal(result.metrics.recoverySkippedFrames, 4);
});

test('a batch overwritten during transfer is discarded after the second counter read', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target);
  target.produce(4);
  target.onRingRead = () => target.produce(8);
  const result = await reader.poll();
  assert.equal(result.discarded, true);
  assert.deepEqual(result.records, []);
  assert.equal(result.metrics.overflowCount, 1);
  assert.equal(result.metrics.overflowSamples, 4);
  assert.equal(result.metrics.recoverySkippedFrames, 4);
  assert.equal(result.metrics.discardedBatches, 1);
  assert.equal(result.discardReason, 'overwritten-during-read');
  assert.deepEqual((await reader.poll()).records.map(record => record.sequence), [8, 9, 10, 11]);
});

test('continuous production recovers after overflow instead of retrying the oldest slot', async () => {
  const target = new SimulatedTarget(8);
  const reader = await readerFor(target, { batchSize: 2 });
  target.produce(12);
  target.onEveryRingRead = () => target.produce(1);

  const captured = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await reader.poll();
    captured.push(...result.records.map(record => record.sequence));
  }

  assert.deepEqual(captured, [10, 11, 12, 13, 14, 15, 16]);
  assert.equal(reader.metrics.overflowCount, 1);
  assert.equal(reader.metrics.discardedBatches, 0);
  assert.equal(reader.metrics.checkFailures, 0);
});

test('continuous production recovers after a batch is overwritten during transfer', async () => {
  const target = new SimulatedTarget(8);
  const reader = await readerFor(target, { batchSize: 2 });
  target.produce(4);
  target.onRingRead = () => target.produce(8);
  const discarded = await reader.poll();
  assert.equal(discarded.discarded, true);

  target.onEveryRingRead = () => target.produce(1);
  const captured = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await reader.poll();
    captured.push(...result.records.map(record => record.sequence));
  }
  assert.deepEqual(captured, [10, 11, 12, 13, 14]);
  assert.equal(reader.metrics.discardedBatches, 1);
  assert.equal(reader.metrics.discardedOverwriteBatches, 1);
});

test('performance counters separate counter reads, payload reads and decoding', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target, { batchSize: 4 });
  target.produce(4);
  const metrics = (await reader.poll()).metrics;
  assert.equal(metrics.readMemoryCalls, 4); // initialize + before + data + after
  assert.equal(metrics.counterReadCalls, 3);
  assert.equal(metrics.dataReadCalls, 1);
  assert.equal(metrics.rawReadBytes, 44);
  assert.equal(metrics.counterReadBytes, 12);
  assert.equal(metrics.dataReadBytes, 32);
  assert.ok(metrics.readMemoryTimeMs >= 0);
  assert.ok(metrics.decodeTimeMs >= 0);
});

test('short DAP reads are rejected without advancing the consumer', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target);
  target.produce(2);
  target.shortRead = true;
  await assert.rejects(reader.poll(), ShortReadError);
  assert.equal(reader.readCount, 0);
});

test('corrupt checks and sequence anomalies are reported', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target);
  target.produce(5);
  target.corrupt(1, { check: 0 });
  target.corrupt(2, { storedSequence: 1, check: (~1) >>> 0 });
  target.corrupt(3, { storedSequence: 7, check: (~7) >>> 0 });
  target.corrupt(4, { storedSequence: 0, check: (~0) >>> 0 });
  const result = await reader.poll();
  assert.equal(result.metrics.checkFailures, 1);
  assert.equal(result.metrics.duplicateFrames, 1);
  assert.equal(result.metrics.lostFrames, 4);
  assert.equal(result.metrics.outOfOrderFrames, 1);
});

test('counter rollback/reset is detected', async () => {
  const target = new SimulatedTarget();
  target.writeCount = 100;
  const reader = await readerFor(target);
  target.writeCount = 2;
  await assert.rejects(reader.poll(), TargetCounterError);
});

test('debug-session disconnection propagates as an acquisition error', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target);
  target.disconnected = true;
  await assert.rejects(reader.poll(), /Debug session disconnected/);
});

test('CSV stream write failures reject the pending write', async () => {
  const sink = new CsvSink('unused.csv', () => new Writable({
    write(_chunk, _encoding, callback) { callback(new Error('disk full')); },
  }));
  await sink.open();
  await assert.rejects(sink.write('time_s,sequence,check\n'), /disk full/);
  await sink.close();
});

test('main loop drains backlog immediately without applying the idle poll delay', async () => {
  let polls = 0;
  const metrics = { rawReadBytes: 0, samplePeriodMeanSeconds: 0 };
  const session = {
    config: { mode: 'integer-test', file: 'unused.csv', sampleRate: 1000, pollPeriodMs: 1000 },
    reader: {
      frameSize: 8, metrics,
      async poll() {
        polls++;
        if (polls === 2) session.cancelled = true;
        return { records: [], backlog: polls === 1 ? 1 : 0, metrics };
      },
    },
    sink: { async write() {}, async close() {} },
    startedAt: Date.now(), cancelled: false, cancelReason: null,
    timer: null, delayResolve: null, savedSamples: 0, savedPayloadBytes: 0,
    csvBytesWritten: 0, csvWriteCalls: 0, csvWriteTimeMs: 0,
    pollWaitCount: 0, pollWaitTimeMs: 0,
  };
  const started = Date.now();
  await mainTest.acquisitionLoop(session);
  assert.equal(polls, 2);
  assert.equal(session.pollWaitCount, 0);
  assert.ok(Date.now() - started < 500);
});

test('main plugin resolves Phase 2 ELF symbols and never writes or controls the target', async () => {
  const target = new SimulatedTarget();
  let activeTarget = target;
  let omitTimestampSymbol = false;
  const commands = {};
  const listeners = {};
  const requests = [];
  const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-acquisition-')), 'capture.csv');
  acquisitionPlugin.activate({
    commands: { register: (name, handler) => { commands[name] = handler; } },
    core: {
      isConnected: () => true,
      on: (name, handler) => { listeners[name] = handler; },
      request: async (command, args) => {
        requests.push(command);
        assert.ok(['readMemory', 'studio/getCatalog'].includes(command));
        if (command === 'studio/getCatalog') return { variables: [
          { name: 'g_acq_ring', address: activeTarget.bufferAddress },
          { name: 'g_acq_write_count', address: activeTarget.writeCountAddress },
          { name: 'g_acq_channel_count', address: activeTarget.channelCountAddress },
          ...(omitTimestampSymbol ? [] : [
            { name: 'g_acq_timestamp_frequency', address: activeTarget.timestampFrequencyAddress },
          ]),
        ] };
        const address = Number(args.memoryReference);
        return { data: (await activeTarget.readMemory(address, args.count)).toString('base64') };
      },
    },
    postMessage() {}, log() {},
  });
  const integerInfo = await commands.targetInfo({ mode: 'integer-test' });
  assert.deepEqual(integerInfo.symbols.map(({ name, address }) => [name, address]), [
    ['g_acq_ring', target.bufferAddress], ['g_acq_write_count', target.writeCountAddress],
  ]);
  await commands.start({
    file: output,
    capacity: target.capacity, batchSize: 4, pollPeriodMs: 1, sampleRate: 1000,
  });
  target.produce(6);
  for (let attempt = 0; attempt < 50 && commands.state().samples < 6; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
  const stopped = await commands.stop();
  assert.equal(stopped.phase, 'stopped');
  assert.equal(stopped.samples, 6);
  assert.ok(requests.length > 0);
  assert.deepEqual(fs.readFileSync(output, 'utf8').trim().split(/\r?\n/).map(line => line.split(',')[1]), ['sequence', '0', '1', '2', '3', '4', '5']);

  const phase2 = new SimulatedFloatTarget();
  activeTarget = phase2;
  const phase2Output = path.join(path.dirname(output), 'phase2.csv');
  const compactInfo = await commands.targetInfo({ mode: COMPACT_FLOAT_MODE });
  assert.deepEqual(compactInfo.symbols.map(({ name, address }) => [name, address]), [
    ['g_acq_ring', phase2.bufferAddress], ['g_acq_write_count', phase2.writeCountAddress],
    ['g_acq_channel_count', phase2.channelCountAddress], ['g_acq_timestamp_frequency', phase2.timestampFrequencyAddress],
  ]);
  await commands.start({
    mode: COMPACT_FLOAT_MODE, file: phase2Output,
    bufferSymbol: 'old_ring', writeCountSymbol: 'old_write_count',
    channelCountSymbol: 'old_channel_count', timestampFrequencySymbol: 'old_timestamp_frequency',
    bufferAddress: 1, writeCountAddress: 2, channelCountAddress: 3, timestampFrequencyAddress: 4,
    channelNames: 'angle,velocity', capacity: NaN, batchSize: 4, pollPeriodMs: 1, sampleRate: 1000,
  });
  phase2.produce([1.5, -2.25]);
  phase2.produce([2.5, -3.25]);
  for (let attempt = 0; attempt < 50 && commands.state().samples < 2; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
  const phase2Stopped = await commands.stop();
  assert.equal(phase2Stopped.frameSize, 12);
  assert.equal(phase2Stopped.capacity, 2048);
  assert.ok(Math.abs(phase2Stopped.actualSampleRateHz - 1000) < 1e-9);
  const phase2Rows = fs.readFileSync(phase2Output, 'utf8').trim().split(/\r?\n/);
  assert.equal(phase2Rows[0], 'time_s,sequence,timestamp_cycles,angle,velocity');
  assert.equal(phase2Rows[2], '0.001000000,1,100,2.5,-3.25');

  omitTimestampSymbol = true;
  const missingOutput = path.join(path.dirname(output), 'missing.csv');
  const requestStart = requests.length;
  await assert.rejects(commands.start({
    mode: COMPACT_FLOAT_MODE, file: missingOutput, timestampFrequencyAddress: phase2.timestampFrequencyAddress,
  }), /g_acq_timestamp_frequency/);
  assert.deepEqual(requests.slice(requestStart), ['studio/getCatalog']);
  assert.equal(fs.existsSync(missingOutput), false);
  omitTimestampSymbol = false;

  const disconnectedOutput = path.join(path.dirname(output), 'disconnected.csv');
  await commands.start({
    mode: COMPACT_FLOAT_MODE, file: disconnectedOutput,
    batchSize: 4, pollPeriodMs: 100, sampleRate: 1000,
  });
  listeners.disconnected({ reason: 'probe removed' });
  for (let attempt = 0; attempt < 50 && commands.state().phase !== 'disconnected'; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(commands.state().phase, 'disconnected');
  assert.match(commands.state().error, /probe removed/);
  await acquisitionPlugin.deactivate();
});

test('the preview is a bounded tail with channel selection, wrap and explicit gaps', () => {
  const preview = new mainTest.RingPreview(['p', 'q', 'r', 's', 't', 'u']);
  preview.append(Array.from({ length: 520 }, (_, i) => ({
    sequence: (0xffffff00 + i) >>> 0, timeSeconds: i / 1000, values: [i, i + 1, i + 2, i + 3, 4, 5],
  })));
  const one = preview.snapshot();
  assert.deepEqual(one.labels, ['p', 'q', 'r', 's']);
  assert.equal(one.times.length, 512);
  assert.equal(one.times[0], .008);
  assert.equal(one.values[0], 8);
  assert.equal(one.values.at(-1), 522);
  assert.equal(preview.snapshot(-1), null);
  preview.append([{ sequence: 300, timeSeconds: .556, values: [1, 2, 3, 4, 99, NaN] }]);
  const two = preview.snapshot(4);
  assert.deepEqual(two.labels, ['t', 'u']);
  assert.deepEqual(two.values.slice(-6), [4, 5, null, null, 99, null]);
});

test('automatic acquisition batches fit 2, 6 and 16-channel firmware and preserve explicit user limits', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-hsa-capacity-'));
  const file = path.join(root, 'existing.csv');
  const commands = {};
  let target;
  acquisitionPlugin.activate({
    commands: { register: (name, handler) => { commands[name] = handler; } },
    core: {
      on() {},
      isConnected: () => true,
      symbolAddresses: () => [target.bufferAddress, target.writeCountAddress, target.channelCountAddress, target.timestampFrequencyAddress],
      request: async (command, args) => {
        assert.equal(command, 'readMemory');
        return { data: (await target.readMemory(Number(args.memoryReference), args.count)).toString('base64') };
      },
    },
    postMessage() {}, log() {},
  });
  t.after(async () => { await acquisitionPlugin.deactivate(); fs.rmSync(root, { recursive: true, force: true }); });
  const config = { file, mode: COMPACT_FLOAT_MODE };
  for (const [channels, capacity, batch] of [[2, 2048, 1024], [6, 1024, 1024], [16, 256, 256]]) {
    target = new SimulatedFloatTarget(channels);
    const started = await commands.start(config);
    assert.equal(started.capacity, capacity);
    assert.equal(started.batchSize, batch);
    await commands.stop();
  }
  fs.writeFileSync(file, 'previous');
  await assert.rejects(commands.start({ ...config, batchSize: 1024 }), /exceeds capacity 256/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
  const manual = await commands.start({ ...config, batchSize: 32 });
  assert.equal(manual.batchSize, 32);
  await commands.stop();
});

test('an interrupted high-speed startup and invalid metadata leave an existing CSV intact', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-hsa-start-'));
  const file = path.join(root, 'existing.csv');
  fs.writeFileSync(file, 'previous');
  const commands = {}, listeners = {};
  let calls = 0, release;
  const blocked = new Promise(resolve => { release = resolve; });
  acquisitionPlugin.activate({
    commands: { register: (name, handler) => { commands[name] = handler; } },
    core: {
      on: (event, handler) => { listeners[event] = handler; },
      isConnected: () => true,
      symbolAddresses: () => [0x24040000, 0x24048000, 0x24048004, 0x24048008],
      request: async command => {
        assert.equal(command, 'readMemory');
        if (!calls++) await blocked;
        return { data: Buffer.alloc(4).toString('base64') };
      },
    },
    postMessage() {}, log() {},
  });
  t.after(async () => { await acquisitionPlugin.deactivate(); fs.rmSync(root, { recursive: true, force: true }); });
  const config = { file, mode: COMPACT_FLOAT_MODE };
  const start = commands.start(config);
  await assert.rejects(commands.start(config), /already running/);
  assert.equal(calls, 1);
  listeners.disconnected({ reason: 'target changed' });
  release();
  await assert.rejects(start, /target changed/);
  assert.equal(calls, 1, 'no further memory access with the old symbol addresses');
  assert.equal(commands.state().phase, 'disconnected');
  await assert.rejects(commands.start(config), /channel_count/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
});
