'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  RingBufferReader, ShortReadError, TargetCounterError,
} = require('../plugins/high-speed-acquisition/ring-reader.cjs');
const { CsvSink } = require('../plugins/high-speed-acquisition/main.cjs');
const acquisitionPlugin = require('../plugins/high-speed-acquisition/main.cjs');

class SimulatedTarget {
  constructor(capacity = 8) {
    this.capacity = capacity;
    this.bufferAddress = 0x24040000;
    this.writeCountAddress = 0x2404ff00;
    this.writeCount = 0;
    this.ring = Buffer.alloc(capacity * 8);
    this.onRingRead = null;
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
    } else throw new Error(`Unexpected read 0x${address.toString(16)} + ${length}`);
    if (this.shortRead) { this.shortRead = false; return result.subarray(0, Math.max(0, result.length - 1)); }
    return result;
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

test('ring reader joins a read that wraps around the ring tail', async () => {
  const target = new SimulatedTarget();
  target.writeCount = 6;
  const reader = await readerFor(target);
  target.produce(4);
  const result = await reader.poll();
  assert.deepEqual(result.records.map(record => record.sequence), [6, 7, 8, 9]);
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

test('overflow advances to the oldest valid frame and counts lost samples', async () => {
  const target = new SimulatedTarget();
  const reader = await readerFor(target);
  target.produce(12);
  const result = await reader.poll();
  assert.deepEqual(result.records.map(record => record.sequence), [4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(result.metrics.overflowCount, 1);
  assert.equal(result.metrics.overflowSamples, 4);
  assert.equal(result.metrics.lostFrames, 4);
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
  assert.deepEqual((await reader.poll()).records.map(record => record.sequence), [4, 5, 6, 7, 8, 9, 10, 11]);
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

test('main plugin reuses the active session and issues readMemory requests only', async () => {
  const target = new SimulatedTarget();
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
        assert.equal(command, 'readMemory');
        const address = Number(args.memoryReference);
        return { data: (await target.readMemory(address, args.count)).toString('base64') };
      },
    },
    postMessage() {}, log() {},
  });
  await commands.start({
    file: output, bufferAddress: target.bufferAddress, writeCountAddress: target.writeCountAddress,
    capacity: target.capacity, batchSize: 4, pollPeriodMs: 1, sampleRate: 1000,
  });
  target.produce(6);
  for (let attempt = 0; attempt < 50 && commands.state().samples < 6; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
  const stopped = await commands.stop();
  assert.equal(stopped.phase, 'stopped');
  assert.equal(stopped.samples, 6);
  assert.ok(requests.length > 0);
  assert.deepEqual(fs.readFileSync(output, 'utf8').trim().split(/\r?\n/).map(line => line.split(',')[1]), ['sequence', '0', '1', '2', '3', '4', '5']);

  const disconnectedOutput = path.join(path.dirname(output), 'disconnected.csv');
  await commands.start({
    file: disconnectedOutput, bufferAddress: target.bufferAddress, writeCountAddress: target.writeCountAddress,
    capacity: target.capacity, batchSize: 4, pollPeriodMs: 100, sampleRate: 1000,
  });
  listeners.disconnected({ reason: 'probe removed' });
  for (let attempt = 0; attempt < 50 && commands.state().phase !== 'disconnected'; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(commands.state().phase, 'disconnected');
  assert.match(commands.state().error, /probe removed/);
  await acquisitionPlugin.deactivate();
});
