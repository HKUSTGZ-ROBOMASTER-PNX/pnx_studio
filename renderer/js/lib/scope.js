// Trigger and cursors operate on acquired timestamps. They never control the
// target, and never invent a sample outside the retained history.
export class EdgeTrigger {
  constructor({ id, threshold, edge, windowSec, pretrigger }) {
    this.id = id;
    this.threshold = threshold;
    this.edge = edge;
    this.before = windowSec * pretrigger;
    this.after = windowSec - this.before;
    this.previous = null;
    this.time = null;
    this.end = null;
    this.earliest = null;
    this.lastTimestamp = null;
  }

  accept(batch, t0ns, oldest) {
    const width = batch.channelIds.length;
    const col = batch.channelIds.indexOf(this.id);
    if (col < 0 || !batch.sampleCount) return false;
    const at = i => (batch.startTimestampNs - t0ns + i * batch.samplePeriodNs) / 1e9;
    // Never infer an edge, prehistory or post-trigger samples across a
    // pause, lost batch or invalid value. Ignore duplicated frames.
    if (this.lastTimestamp !== null && at(batch.sampleCount - 1) <= this.lastTimestamp) return false;
    if (this.lastTimestamp !== null && (this.lastEpoch !== batch.streamEpoch || this.lastDrop !== batch.droppedFrames ||
        at(0) <= this.lastTimestamp || (this.time !== null && oldest > this.time - this.before + 1e-9))) {
      this.resetEdge();
      this.earliest = at(0);
    }
    this.lastEpoch = batch.streamEpoch;
    this.lastDrop = batch.droppedFrames;
    this.earliest ??= oldest;
    for (let i = 0; i < batch.sampleCount; i++) {
      const time = at(i);
      if (this.lastTimestamp !== null && time <= this.lastTimestamp) continue;
      this.lastTimestamp = time;
      const value = batch.values[i * width + col];
      if (!Number.isFinite(value)) { this.resetEdge(); continue; }
      this.earliest ??= time;
      if (this.time === null) {
        const crosses = this.previous !== null && (this.edge === 'falling'
          ? this.previous > this.threshold && value <= this.threshold
          : this.previous < this.threshold && value >= this.threshold);
        this.previous = value;
        if (crosses && time - Math.max(this.earliest, oldest) + 1e-12 >= this.before) {
          this.time = time;
          this.end = this.time + this.after;
        }
      }
      if (this.end !== null && time + 1e-12 >= this.end) return true;
    }
    return false;
  }

  resetEdge() {
    this.previous = this.earliest = this.time = this.end = null;
  }
}

export function nearestSample(channel, time) {
  if (!channel?.length || !Number.isFinite(time) || time < channel.time(0) || time > channel.time(channel.length - 1)) return -1;
  let i = channel.lowerBound(time);
  if (i > 0 && channel.time(i) !== time) {
    if (!Number.isFinite(channel.value(i - 1)) || !Number.isFinite(channel.value(i))) return -1;
    if (time - channel.time(i - 1) < channel.time(i) - time) i--;
  }
  return Number.isFinite(channel.value(i)) ? i : -1;
}

export function valueAt(channel, time) {
  const i = nearestSample(channel, time);
  return i < 0 ? null : channel.value(i);
}

export function cursorValues(channel, a, b) {
  const left = valueAt(channel, a), right = valueAt(channel, b);
  const from = channel.lowerBound(Math.min(a, b));
  const to = channel.lowerBound(Math.max(a, b) + 1e-9);
  const [min, max] = channel.extrema(from, to);
  return { left, right, delta: left === null || right === null ? null : right - left,
    min: Number.isFinite(min) ? min : null, max: Number.isFinite(max) ? max : null };
}
