'use strict';

const FRAME_BYTES = 8;
const UINT32_RANGE = 0x1_0000_0000;
const MAX_FORWARD_DISTANCE = 0x7fff_ffff;

class AcquisitionProtocolError extends Error {}
class TargetCounterError extends AcquisitionProtocolError {}
class ShortReadError extends AcquisitionProtocolError {}

const add32 = (value, increment) => (value + increment) >>> 0;
const distance32 = (from, to) => (to - from) >>> 0;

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
  constructor({ readMemory, bufferAddress, writeCountAddress, capacity = 4096, batchSize = 256 }) {
    if (typeof readMemory !== 'function') throw new TypeError('readMemory must be a function');
    if (!Number.isSafeInteger(bufferAddress) || bufferAddress < 0) throw new RangeError('Invalid buffer address');
    if (!Number.isSafeInteger(writeCountAddress) || writeCountAddress < 0) throw new RangeError('Invalid write_count address');
    if (!Number.isInteger(capacity) || capacity < 2 || capacity > MAX_FORWARD_DISTANCE) throw new RangeError('capacity must be between 2 and 2147483647');
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > capacity) throw new RangeError('batchSize must be between 1 and capacity');
    this.readMemory = readMemory;
    this.bufferAddress = bufferAddress;
    this.writeCountAddress = writeCountAddress;
    this.capacity = capacity;
    this.batchSize = batchSize;
    this.readCount = null;
    this.previousSequence = null;
    this.timelineSamples = 0;
    this.metrics = {
      samples: 0,
      payloadBytes: 0,
      backlog: 0,
      overflowCount: 0,
      overflowSamples: 0,
      lostFrames: 0,
      duplicateFrames: 0,
      outOfOrderFrames: 0,
      checkFailures: 0,
      maxReadLatencyMs: 0,
    };
  }

  async readExact(address, length) {
    const value = await this.readMemory(address, length);
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value || []);
    if (bytes.length !== length) throw new ShortReadError(`Short read at 0x${address.toString(16)}: expected ${length} bytes, received ${bytes.length}`);
    return bytes;
  }

  async readWriteCount() {
    return uint32LE(await this.readExact(this.writeCountAddress, 4));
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

  noteOverflow(newReadCount, oldReadCount) {
    const lost = checkForward(oldReadCount, newReadCount, 'overflow recovery');
    this.metrics.overflowCount++;
    this.metrics.overflowSamples += lost;
    this.metrics.lostFrames += lost;
    this.timelineSamples += lost;
    this.readCount = newReadCount;
    return lost;
  }

  async readFrames(startCount, count) {
    const firstSlot = startCount % this.capacity;
    const firstCount = Math.min(count, this.capacity - firstSlot);
    const first = await this.readExact(this.bufferAddress + firstSlot * FRAME_BYTES, firstCount * FRAME_BYTES);
    if (firstCount === count) return first;
    const second = await this.readExact(this.bufferAddress, (count - firstCount) * FRAME_BYTES);
    return Buffer.concat([first, second], count * FRAME_BYTES);
  }

  decode(bytes, startCount, count) {
    const records = [];
    for (let index = 0; index < count; index++) {
      const sequence = bytes.readUInt32LE(index * FRAME_BYTES);
      const check = bytes.readUInt32LE(index * FRAME_BYTES + 4);
      const expected = add32(startCount, index);
      const validCheck = check === ((~sequence) >>> 0);
      if (!validCheck) this.metrics.checkFailures++;
      if (sequence !== expected) {
        if (sequence === this.previousSequence) this.metrics.duplicateFrames++;
        else {
          const signedDifference = (sequence - expected) | 0;
          if (signedDifference > 0) this.metrics.lostFrames += signedDifference;
          else this.metrics.outOfOrderFrames++;
        }
      }
      records.push({ sequence, check, validCheck, expectedSequence: expected, sampleOffset: this.timelineSamples + index });
      this.previousSequence = sequence;
    }
    this.timelineSamples += count;
    return records;
  }

  async poll() {
    if (this.readCount === null) throw new AcquisitionProtocolError('Reader is not initialized');
    const started = process.hrtime.bigint();
    const before = await this.readWriteCount();
    let available = checkForward(this.readCount, before, 'before read');
    let overflowed = false;
    let discarded = false;

    if (available > this.capacity) {
      this.noteOverflow(add32(before, -this.capacity), this.readCount);
      available = this.capacity;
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
    if (checkForward(startCount, after, 'overwrite check') > this.capacity) {
      this.noteOverflow(add32(after, -this.capacity), startCount);
      overflowed = true;
      discarded = true;
      this.metrics.backlog = this.capacity;
      const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
      this.metrics.maxReadLatencyMs = Math.max(this.metrics.maxReadLatencyMs, latencyMs);
      return { records: [], before, after, backlog: this.capacity, overflowed, discarded, metrics: { ...this.metrics } };
    }

    const records = this.decode(bytes, startCount, count);
    this.readCount = add32(startCount, count);
    this.metrics.samples += count;
    this.metrics.payloadBytes += count * FRAME_BYTES;
    this.metrics.backlog = checkForward(this.readCount, after, 'after read');
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
    this.metrics.maxReadLatencyMs = Math.max(this.metrics.maxReadLatencyMs, latencyMs);
    return { records, before, after, backlog: this.metrics.backlog, overflowed, discarded, latencyMs, metrics: { ...this.metrics } };
  }
}

module.exports = {
  FRAME_BYTES,
  RingBufferReader,
  AcquisitionProtocolError,
  TargetCounterError,
  ShortReadError,
  add32,
  distance32,
  uint32LE,
};
