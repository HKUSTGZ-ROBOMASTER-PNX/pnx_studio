'use strict';

const INTEGER_TEST_FRAME_BYTES = 8;
const RING_BYTES = 32 * 1024;
const COMPACT_FLOAT_MODE = 'float-channels-dwt-compact';
const FRAME_BYTES = INTEGER_TEST_FRAME_BYTES; // Phase 1 compatibility export.
const UINT32_RANGE = 0x1_0000_0000;
const MAX_FORWARD_DISTANCE = 0x7fff_ffff;

class AcquisitionProtocolError extends Error {}
class TargetCounterError extends AcquisitionProtocolError {}
class ShortReadError extends AcquisitionProtocolError {}

const add32 = (value, increment) => (value + increment) >>> 0;
const distance32 = (from, to) => (to - from) >>> 0;
const powerOfTwoCapacity = frameSize => 2 ** Math.floor(Math.log2(Math.floor(RING_BYTES / frameSize)));

function uint32LE(bytes, offset = 0) {
  if (!bytes || bytes.length < offset + 4) throw new ShortReadError(`Expected 4 bytes, received ${Math.max(0, (bytes?.length || 0) - offset)}`);
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function checkForward(from, to, label) {
  const distance = distance32(from, to);
  if (distance > MAX_FORWARD_DISTANCE) throw new TargetCounterError(`${label}: write_count moved backwards or the target reset (${from} -> ${to})`);
  return distance;
}

class RingBufferReader {
  constructor(options) {
    const {
      readMemory, bufferAddress, writeCountAddress,
      mode = 'integer-test', channelCount = null, timestampFrequency = null,
    } = options;
    if (!['integer-test', COMPACT_FLOAT_MODE].includes(mode)) throw new RangeError('Unknown acquisition mode');
    if (mode === COMPACT_FLOAT_MODE && (!Number.isInteger(channelCount) || channelCount < 1)) throw new RangeError('channelCount must be a positive integer');
    const frameSize = mode === COMPACT_FLOAT_MODE ? 4 + 4 * channelCount : INTEGER_TEST_FRAME_BYTES;
    const capacity = options.capacity ?? (mode === COMPACT_FLOAT_MODE ? powerOfTwoCapacity(frameSize) : 4096);
    const batchSize = options.batchSize ?? Math.min(1024, capacity);
    if (typeof readMemory !== 'function') throw new TypeError('readMemory must be a function');
    if (!Number.isSafeInteger(bufferAddress) || bufferAddress < 0) throw new RangeError('Invalid buffer address');
    if (!Number.isSafeInteger(writeCountAddress) || writeCountAddress < 0) throw new RangeError('Invalid write_count address');
    if (!Number.isInteger(capacity) || capacity < 2 || capacity > MAX_FORWARD_DISTANCE) throw new RangeError('capacity must be between 2 and 2147483647');
    if (mode === COMPACT_FLOAT_MODE && (capacity & (capacity - 1)) !== 0) throw new RangeError('Compact float capacity must be a power of two');
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > capacity) throw new RangeError('batchSize must be between 1 and capacity');
    if (mode === COMPACT_FLOAT_MODE && (!Number.isInteger(timestampFrequency) || timestampFrequency < 1 || timestampFrequency > 0xffff_ffff)) throw new RangeError('timestampFrequency must be a positive uint32');
    if (!Number.isInteger(frameSize) || frameSize > RING_BYTES) throw new RangeError('Frame does not fit in the 32 KiB ring');
    this.readMemory = readMemory;
    this.bufferAddress = bufferAddress;
    this.writeCountAddress = writeCountAddress;
    this.capacity = capacity;
    this.batchSize = batchSize;
    // After an overflow, retry a recent window rather than the oldest still
    // valid slot. The latter has no overwrite headroom and can live-lock while
    // the producer is running. Keep at least half a ring as safety headroom.
    this.recoveryBacklog = Math.max(1, Math.min(batchSize, Math.floor(capacity / 2)));
    this.mode = mode;
    this.frameSize = frameSize;
    this.channelCount = channelCount;
    this.timestampFrequency = timestampFrequency;
    this.readCount = null;
    this.previousSequence = null;
    this.timelineSamples = 0;
    this.previousTimestamp = null;
    this.elapsedTimestampCycles = 0n;
    this.periodCount = 0;
    this.periodMean = 0;
    this.periodM2 = 0;
    this.metrics = {
      samples: 0,
      payloadBytes: 0,
      backlog: 0,
      peakBacklog: 0,
      overflowCount: 0,
      overflowSamples: 0,
      recoverySkippedFrames: 0,
      lostFrames: 0,
      duplicateFrames: 0,
      outOfOrderFrames: 0,
      checkFailures: 0,
      timestampAnomalies: 0,
      samplePeriodMeanSeconds: 0,
      samplePeriodMinSeconds: 0,
      samplePeriodMaxSeconds: 0,
      samplePeriodStdDevSeconds: 0,
      maxReadLatencyMs: 0,
      rawReadBytes: 0,
      readMemoryCalls: 0,
      readMemoryTimeMs: 0,
      dataReadCalls: 0,
      dataReadBytes: 0,
      dataReadTimeMs: 0,
      counterReadCalls: 0,
      counterReadBytes: 0,
      counterReadTimeMs: 0,
      metadataReadCalls: 0,
      metadataReadBytes: 0,
      metadataReadTimeMs: 0,
      decodeTimeMs: 0,
      discardedBatches: 0,
      discardedOverwriteBatches: 0,
    };
  }

  async readExact(address, length, kind) {
    const started = process.hrtime.bigint();
    this.metrics.readMemoryCalls++;
    if (kind === 'counter') this.metrics.counterReadCalls++;
    if (kind === 'data') this.metrics.dataReadCalls++;
    let value;
    try {
      value = await this.readMemory(address, length);
    } finally {
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      this.metrics.readMemoryTimeMs += elapsedMs;
      if (kind === 'counter') this.metrics.counterReadTimeMs += elapsedMs;
      if (kind === 'data') this.metrics.dataReadTimeMs += elapsedMs;
    }
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value || []);
    this.metrics.rawReadBytes += bytes.length;
    if (kind === 'counter') this.metrics.counterReadBytes += bytes.length;
    if (kind === 'data') this.metrics.dataReadBytes += bytes.length;
    if (bytes.length !== length) throw new ShortReadError(`Short read at 0x${address.toString(16)}: expected ${length} bytes, received ${bytes.length}`);
    return bytes;
  }

  async readWriteCount() {
    return uint32LE(await this.readExact(this.writeCountAddress, 4, 'counter'));
  }

  async initialize({ startAt = 'latest', readCount } = {}) {
    const writeCount = await this.readWriteCount();
    if (readCount !== undefined) {
      if (!Number.isInteger(readCount) || readCount < 0 || readCount >= UINT32_RANGE) throw new RangeError('readCount must be a uint32');
      checkForward(readCount, writeCount, 'initialize');
      this.readCount = readCount >>> 0;
    } else if (startAt === 'oldest') {
      this.readCount = add32(writeCount, -Math.min(writeCount, this.capacity));
    } else if (startAt === 'latest') {
      this.readCount = writeCount;
    } else {
      throw new RangeError("startAt must be 'latest' or 'oldest'");
    }
    this.metrics.backlog = checkForward(this.readCount, writeCount, 'initialize');
    return { writeCount, readCount: this.readCount };
  }

  noteOverflow(newReadCount, oldReadCount, overwrittenSamples) {
    const lost = checkForward(oldReadCount, newReadCount, 'overflow recovery');
    this.metrics.overflowCount++;
    this.metrics.overflowSamples += overwrittenSamples;
    this.metrics.recoverySkippedFrames += Math.max(0, lost - overwrittenSamples);
    this.metrics.lostFrames += lost;
    this.timelineSamples += lost;
    this.previousTimestamp = null;
    this.readCount = newReadCount;
    return lost;
  }

  recoverFromOverflow(writeCount, oldReadCount, overwrittenSamples) {
    const newReadCount = add32(writeCount, -this.recoveryBacklog);
    this.noteOverflow(newReadCount, oldReadCount, overwrittenSamples);
    this.metrics.backlog = this.recoveryBacklog;
    return this.recoveryBacklog;
  }

  async readFrames(startCount, count) {
    const firstSlot = this.mode === COMPACT_FLOAT_MODE
      ? startCount & (this.capacity - 1)
      : startCount % this.capacity;
    const firstCount = Math.min(count, this.capacity - firstSlot);
    const first = await this.readExact(this.bufferAddress + firstSlot * this.frameSize, firstCount * this.frameSize, 'data');
    if (firstCount === count) return first;
    const second = await this.readExact(this.bufferAddress, (count - firstCount) * this.frameSize, 'data');
    return Buffer.concat([first, second], count * this.frameSize);
  }

  checkSequence(sequence, expected) {
    const continuous = sequence === expected;
    if (sequence !== expected) {
      this.previousTimestamp = null;
      if (sequence === this.previousSequence) this.metrics.duplicateFrames++;
      else {
        const signedDifference = (sequence - expected) | 0;
        if (signedDifference > 0) this.metrics.lostFrames += signedDifference;
        else this.metrics.outOfOrderFrames++;
      }
    }
    this.previousSequence = sequence;
    return continuous;
  }

  decodeTimestamp(timestamp) {
    if (this.previousTimestamp === null) {
      this.previousTimestamp = timestamp;
      return 0;
    }
    const deltaCycles = distance32(this.previousTimestamp, timestamp);
    this.previousTimestamp = timestamp;
    if (deltaCycles > MAX_FORWARD_DISTANCE) {
      this.metrics.timestampAnomalies++;
      return Number(this.elapsedTimestampCycles) / this.timestampFrequency;
    }
    this.elapsedTimestampCycles += BigInt(deltaCycles);
    const period = deltaCycles / this.timestampFrequency;
    this.periodCount++;
    const difference = period - this.periodMean;
    this.periodMean += difference / this.periodCount;
    this.periodM2 += difference * (period - this.periodMean);
    this.metrics.samplePeriodMeanSeconds = this.periodMean;
    this.metrics.samplePeriodMinSeconds = this.periodCount === 1 ? period : Math.min(this.metrics.samplePeriodMinSeconds, period);
    this.metrics.samplePeriodMaxSeconds = Math.max(this.metrics.samplePeriodMaxSeconds, period);
    this.metrics.samplePeriodStdDevSeconds = Math.sqrt(this.periodM2 / this.periodCount);
    return Number(this.elapsedTimestampCycles) / this.timestampFrequency;
  }

  decode(bytes, startCount, count) {
    const records = [];
    for (let index = 0; index < count; index++) {
      const offset = index * this.frameSize;
      const expected = add32(startCount, index);
      if (this.mode === 'integer-test') {
        const sequence = bytes.readUInt32LE(offset);
        this.checkSequence(sequence, expected);
        const check = bytes.readUInt32LE(offset + 4);
        const validCheck = check === ((~sequence) >>> 0);
        if (!validCheck) this.metrics.checkFailures++;
        records.push({ sequence, check, validCheck, expectedSequence: expected, sampleOffset: this.timelineSamples + index });
      } else {
        // Compact frames do not carry a sequence. The CSV sequence is inferred
        // from the Studio-owned read cursor after overwrite checks pass.
        const sequence = expected;
        const timestamp = bytes.readUInt32LE(offset);
        const values = new Array(this.channelCount);
        for (let channel = 0; channel < this.channelCount; channel++) values[channel] = bytes.readFloatLE(offset + 4 + channel * 4);
        records.push({ sequence, timestamp, timeSeconds: this.decodeTimestamp(timestamp), values, expectedSequence: expected, sampleOffset: this.timelineSamples + index });
      }
    }
    this.timelineSamples += count;
    return records;
  }

  async poll() {
    if (this.readCount === null) throw new AcquisitionProtocolError('Reader is not initialized');
    const started = process.hrtime.bigint();
    const before = await this.readWriteCount();
    let available = checkForward(this.readCount, before, 'before read');
    this.metrics.peakBacklog = Math.max(this.metrics.peakBacklog, available);
    let overflowed = false;
    let discarded = false;

    if (available > this.capacity) {
      available = this.recoverFromOverflow(before, this.readCount, available - this.capacity);
      overflowed = true;
    }

    const count = Math.min(available, this.batchSize);
    if (!count) {
      this.metrics.backlog = available;
      return { records: [], before, after: before, backlog: available, overflowed, discarded, metrics: { ...this.metrics } };
    }

    const startCount = this.readCount;
    const bytes = await this.readFrames(startCount, count);
    const after = await this.readWriteCount();
    checkForward(before, after, 'during read');

    // If the producer advanced more than a full ring beyond our first slot,
    // at least one byte range we just read may have been overwritten. Discard
    // the entire batch; partially trusting it would make corruption invisible.
    const producerDistance = checkForward(startCount, after, 'overwrite check');
    if (producerDistance > this.capacity) {
      const recoveryBacklog = this.recoverFromOverflow(after, startCount, producerDistance - this.capacity);
      overflowed = true;
      discarded = true;
      this.metrics.discardedBatches++;
      this.metrics.discardedOverwriteBatches++;
      this.metrics.peakBacklog = Math.max(this.metrics.peakBacklog, recoveryBacklog);
      const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
      this.metrics.maxReadLatencyMs = Math.max(this.metrics.maxReadLatencyMs, latencyMs);
      return { records: [], before, after, backlog: recoveryBacklog, overflowed, discarded, discardReason: 'overwritten-during-read', metrics: { ...this.metrics } };
    }

    const decodeStarted = process.hrtime.bigint();
    const records = this.decode(bytes, startCount, count);
    this.metrics.decodeTimeMs += Number(process.hrtime.bigint() - decodeStarted) / 1e6;
    this.readCount = add32(startCount, count);
    this.metrics.samples += count;
    this.metrics.payloadBytes += count * this.frameSize;
    this.metrics.backlog = checkForward(this.readCount, after, 'after read');
    this.metrics.peakBacklog = Math.max(this.metrics.peakBacklog, this.metrics.backlog);
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    this.metrics.maxReadLatencyMs = Math.max(this.metrics.maxReadLatencyMs, latencyMs);
    return { records, before, after, backlog: this.metrics.backlog, overflowed, discarded, latencyMs, metrics: { ...this.metrics } };
  }
}

module.exports = {
  FRAME_BYTES,
  INTEGER_TEST_FRAME_BYTES,
  RING_BYTES,
  COMPACT_FLOAT_MODE,
  RingBufferReader,
  AcquisitionProtocolError,
  TargetCounterError,
  ShortReadError,
  add32,
  distance32,
  powerOfTwoCapacity,
  uint32LE,
};
