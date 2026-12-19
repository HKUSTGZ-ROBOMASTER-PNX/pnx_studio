'use strict';
// End-to-end mock stream through the native adapter and its Node decoder.
// No probe, firmware, browser, sampling plugin or project is opened.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { AdapterSession } = require('../electron/core/adapter.cjs');
const { resolveAdapter } = require('../electron/core/platform.cjs');

const fast = ['mock.sine', 'mock.cosine'];
const slow = ['mock.ramp', 'mock.noise', 'mock.imu.roll', 'mock.imu.pitch', 'mock.imu.yaw'];
const mixed = process.argv.includes('--mixed');
const option = process.argv.indexOf('--adapter');
const binary = option < 0 ? resolveAdapter(path.join(__dirname, '..')) : process.argv[option + 1];

function cpuCounter(pid) {
  try {
    const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
    if (hz > 0 && fs.existsSync('/proc/' + pid + '/stat')) return () => {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return (Number(fields[11]) + Number(fields[12])) / hz;
    };
  } catch { /* Linux-only CPU measurement */ }
  return () => NaN;
}

function catalogBenchmark() {
  const variables = Array.from({ length: 60000 }, (_, i) => ({
    id: 'dwarf:030' + i, name: 'speed', expression: 'motor[' + i + '].speed', typeName: 'float',
    byteWidth: 4, address: 0x20000000 + 4 * i, children: [],
  }));
  const payload = Buffer.from(JSON.stringify({ type: 'event', event: 'studio.catalog', body: { variables } }));
  const frame = Buffer.concat([Buffer.from('Content-Length: ' + payload.length + '\r\n\r\n'), payload]);
  const times = [];
  for (let i = 0; i < 6; i++) {
    global.gc?.();
    const adapter = new AdapterSession(null);
    const start = performance.now();
    for (let offset = 0; offset < frame.length; offset += 65536) adapter.acceptDap(frame.subarray(offset, offset + 65536));
    if (adapter.catalog.length !== variables.length) throw new Error('Incomplete variable catalog');
    if (i) times.push(performance.now() - start);
  }
  console.log(JSON.stringify({ variables: variables.length, bytes: frame.length, medianMs: +times.sort((a,b) => a-b)[2].toFixed(2) }));
}

async function main() {
  if (!binary) throw new Error('Run npm run build:native or pass --adapter <path>');
  const session = new AdapterSession(binary);
  try {
    await session.start({ mock: true, mode: 'attach', flash: false });
    const cpu = cpuCounter(session.child.pid);
    let current;
    session.on('samples', batch => {
      if (!current) return;
      const { channelIds, values, sampleCount, startTimestampNs, samplePeriodNs } = batch;
      const col = channelIds.indexOf(fast[0]);
      if (col >= 0) {
        for (let i = 0; i < sampleCount; i++) {
          const value = values[channelIds.length * i + col];
          if (current.last <= 0 && value > 0) current.crossings++;
          current.last = value;
          const time = startTimestampNs + i * samplePeriodNs;
          if (time <= current.time) current.outOfOrder++;
          current.time = time;
        }
        current.fast += sampleCount;
      }
      if (channelIds.includes(slow[0])) current.slow += sampleCount;
      current.dropped = Math.max(current.dropped, batch.droppedFrames || 0);
    });
    for (const rate of [1000, 10000, 50000]) {
      await session.subscribe(mixed ? fast : fast.concat(slow), rate, mixed ? slow : [], 100);
      await delay(250);
      current = { fast: 0, slow: 0, crossings: 0, outOfOrder: 0, dropped: 0 };
      const initialCpu = cpu(), start = performance.now();
      await delay(2200);
      const seconds = (performance.now() - start) / 1000;
      const usage = cpu() - initialCpu;
      const { fast: a, slow: b, crossings, outOfOrder, dropped } = current;
      current = null;
      console.log(JSON.stringify({
        rate, mixed, fastHz: Math.round(a / seconds), otherHz: Math.round(b / seconds),
        adapterCpuPercent: Math.round(usage / seconds * 100), sineHz: +(crossings / seconds).toFixed(1), dropped, outOfOrder,
      }));
      if (!a || !b || outOfOrder) throw new Error('Missing or out-of-order samples');
    }
    const start = performance.now();
    await session.debug('pause');
    console.log(JSON.stringify({ pauseRoundTripMs: +(performance.now() - start).toFixed(2) }));
  } finally { await session.stop(); }
  catalogBenchmark();
}

main().catch(error => { console.error(error); process.exitCode = 1; });
