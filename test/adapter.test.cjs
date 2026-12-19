'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { AdapterSession, decodeBatch, probeFamily, listTargets } = require('../electron/core/adapter.cjs');
const { resolveAdapter } = require('../electron/core/platform.cjs');

const ADAPTER = resolveAdapter(path.join(__dirname, '..'), null);

// Mirror of `write_batch` in native/crates/studio-adapter/src/protocol.rs (without the length prefix).
function encodeBatch(batch) {
  const parts = [];
  const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); parts.push(b); };
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); };
  const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); };
  const str = s => { u16(Buffer.byteLength(s)); parts.push(Buffer.from(s)); };
  parts.push(Buffer.from('CKIT')); u16(1); str(batch.sessionId);
  u64(batch.programGeneration); u64(batch.streamEpoch); u64(batch.batchSequence); u32(batch.sampleCount);
  u64(batch.startTimestampNs); u64(batch.samplePeriodNs); u64(batch.droppedFrames);
  u16(batch.channelIds.length); batch.channelIds.forEach(str);
  for (const v of batch.values) { const b = Buffer.alloc(8); b.writeDoubleLE(v); parts.push(b); }
  return Buffer.concat(parts);
}

test('decodeBatch reads the binary sample frame', () => {
  const batch = { sessionId: 's1', programGeneration: 1, streamEpoch: 2, batchSequence: 3, sampleCount: 2, startTimestampNs: 1000, samplePeriodNs: 500, droppedFrames: 0, channelIds: ['a', 'b'], values: [1, 2, 3, 4] };
  const decoded = decodeBatch(encodeBatch(batch));
  assert.deepEqual(decoded.channelIds, ['a', 'b']);
  assert.equal(decoded.sampleCount, 2);
  assert.deepEqual([...decoded.values], [1, 2, 3, 4]);
  assert.ok(decoded.values instanceof Float64Array);
});

test('decodeBatch rejects truncated and foreign frames', () => {
  const good = encodeBatch({ sessionId: 's', programGeneration: 0, streamEpoch: 0, batchSequence: 0, sampleCount: 1, startTimestampNs: 0, samplePeriodNs: 1, droppedFrames: 0, channelIds: ['x'], values: [1] });
  assert.throws(() => decodeBatch(good.subarray(0, good.length - 3)), /Truncated/);
  const foreign = Buffer.from(good); foreign.write('XXXX', 0);
  assert.throws(() => decodeBatch(foreign), /magic/);
});

test('probeFamily classifies common probes', () => {
  assert.equal(probeFamily({ probeType: 'CmsisDap', identifier: 'DAPLink CMSIS-DAP' }), 'CMSIS-DAP');
  assert.equal(probeFamily({ probeType: 'StLink', identifier: 'STLink V3' }), 'ST-Link');
  assert.equal(probeFamily({ probeType: 'JLink', identifier: 'J-Link' }), 'J-Link');
});

test('mock adapter: connect, sample, step, registers, memory', { skip: !ADAPTER && 'studio-adapter not built', timeout: 30000 }, async () => {
  const session = new AdapterSession(ADAPTER);
  const dap = [];
  session.on('dap', message => dap.push(message.event));
  try {
    const { catalog, state } = await session.start({ mock: true, mode: 'attach' });
    assert.ok(catalog.length > 0, 'mock catalog is populated');
    assert.ok(state.targetState, 'state is reported');

    const batches = [];
    session.on('samples', batch => batches.push(batch));
    await session.subscribe(['mock.sine', 'mock.ramp'], 1000);
    await session.debug('continue');
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.ok(batches.length > 0, 'sample batches arrive over the data channel');
    assert.deepEqual([...new Set(batches.flatMap(batch => batch.channelIds))].sort(), ['mock.ramp', 'mock.sine']);

    await session.debug('pause');
    const before = (await session.request('studio/coreRegisters')).registers.find(r => r.name === 'PC').value;
    await session.debug('next');
    const after = (await session.request('studio/coreRegisters')).registers.find(r => r.name === 'PC').value;
    assert.notEqual(before, after, 'step advances PC');
    assert.ok(dap.includes('stopped'), 'stopped event emitted');
    const rows = (await session.request('disassemble', { memoryReference: before, instructionCount: 8 })).instructions;
    assert.match(rows[0].instruction, /push/);
    assert.equal(rows[0].instructionBytes, '10 b5');
    assert.equal(rows[2].address, after);
    await session.request('stepIn', { threadId: 1, granularity: 'instruction' });
    const trace = await session.request('stackTrace', { threadId: 1, startFrame: 0, levels: 10 });
    assert.equal(trace.stackFrames[0].instructionPointerReference, rows[3].address);
    const scopes = await session.request('scopes', { frameId: trace.stackFrames[0].id });
    const variablesReference = scopes.scopes.find(s => s.presentationHint === 'locals').variablesReference;
    assert.deepEqual((await session.request('variables', { variablesReference })).variables, [], 'no synthetic locals without DWARF');
    assert.deepEqual((await session.request('stackTrace', { threadId: 1, startFrame: 1 })).stackFrames, []);
    const instructionReference = rows[4].address;
    const bps = await session.request('setInstructionBreakpoints', { breakpoints: [{ instructionReference }] });
    assert.deepEqual(bps.breakpoints, [{ id: 1, verified: true, instructionReference }]);
    await assert.rejects(session.request('setInstructionBreakpoints', { breakpoints: [{ instructionReference: 'invalid' }] }), /invalid instruction/);
    await session.request('setInstructionBreakpoints', { breakpoints: [] });

    const memory = await session.request('readMemory', { memoryReference: '0x20010000', count: 64 });
    assert.ok(Buffer.from(memory.data, 'base64').some(byte => byte !== 0), 'frame buffer readable');
    assert.equal((await session.request('readMemory', { memoryReference: '0X20010004', offset: -4, count: 64 })).address, memory.address);
    await assert.rejects(session.request('readMemory', { memoryReference: '0x00', offset: -1, count: 64 }), /offset/);

    const regs = await session.request('studio/readRegisters', { registers: [{ id: 'x', address: '0x20010000', sizeBits: 32 }] });
    assert.equal(regs.values.length, 1);

    await session.request('studio/writeValue', { id: 'mock.ramp', value: '12.5' });
    const values = await session.request('studio/readValues', { ids: ['mock.ramp'] });
    assert.equal(values.values[0].value, 12.5);
    const aggregate = await session.request('evaluate', { expression: 'imu' });
    const members = await session.request('variables', { variablesReference: aggregate.variablesReference });
    assert.deepEqual(members.variables.map(v => v.evaluateName), ['imu.roll','imu.pitch','imu.yaw']);
    await session.request('setVariable', { variablesReference: aggregate.variablesReference, name: 'pitch', value: '3.25' });
    assert.equal((await session.request('evaluate', { expression: 'pitch + 1' })).result, '4.25');
    const image = path.join(__dirname, '../native/crates/studio-probe/tests/fixtures/stack.elf');
    const [changed] = await Promise.all([session.event('studio.catalog'), session.request('studio/flash', { path: image })]);
    assert.equal(changed.body.reason, 'flash');
    assert.equal(changed.body.programBinary, image);
    assert.equal(changed.body.variables.length, catalog.length);
    assert.deepEqual(session.sampledIds, []);
    assert.equal((await session.request('studio/getState')).programGeneration, state.programGeneration + 1);
  } finally {
    await session.stop();
  }
});

test('adapter lists targets', { skip: !ADAPTER && 'studio-adapter not built', timeout: 30000 }, async () => {
  const targets = await listTargets(ADAPTER);
  assert.ok(targets.some(name => /^STM32F4/.test(name)), 'STM32F4 family present');
});

test('monitor mode streams at mixed rates and rejects target control and writes', { skip: !ADAPTER && 'studio-adapter not built', timeout: 20000 }, async () => {
  const session = new AdapterSession(ADAPTER);
  try {
    const { state } = await session.start({ mock: true, mode: 'monitor', flash: true, connectUnderReset: true });
    assert.equal(state.targetState, 'running');
    const counts = new Map();
    let previous, crossings = 0, first, last;
    session.on('samples', batch => {
      assert.equal(batch.channelIds.length, 1);
      const [id] = batch.channelIds;
      counts.set(id, (counts.get(id) || 0) + batch.sampleCount);
      if (id === 'mock.sine') {
        first ??= batch.startTimestampNs;
        last = batch.startTimestampNs + batch.samplePeriodNs * (batch.sampleCount - 1);
        for (const v of batch.values) {
          if (previous <= 0 && v > 0) crossings++;
          previous = v;
        }
      }
    });
    await session.subscribe(['mock.sine'], 10000, ['mock.sine', 'mock.ramp'], 50);
    await new Promise(resolve => setTimeout(resolve, 850));
    assert.ok(counts.get('mock.ramp') > 5);
    assert.ok(counts.get('mock.sine') > 20 * counts.get('mock.ramp'));
    const hz = crossings * 1e9 / (last - first);
    assert.ok(hz > 30 && hz < 43, '37 Hz mock waveform at 10 kHz: ' + hz);
    for (const command of ['pause', 'continue', 'restart', 'next', 'studio/writeValue', 'writeMemory', 'studio/flash']) {
      await assert.rejects(session.request(command, { id:'mock.ramp', value:'5' }), /monitor-only/);
    }
    for (const command of ['setBreakpoints', 'setInstructionBreakpoints']) {
      const result = await session.request(command, { source: { path: 'mock.c' }, breakpoints: [{ line: 3, instructionReference: '0x08000004' }] });
      assert.equal(result.breakpoints[0].verified, false);
      assert.match(result.breakpoints[0].message, /monitor-only/);
    }
    await assert.rejects(session.subscribe(['x'], 10000, Array.from({ length: 256 }, (_, i) => 'v'+i), 50), /256/);
  } finally { await session.stop(); }
});

test('DAP reassembles split UTF-8 catalogs and coalesced frames without losing readiness', async () => {
  const session = new AdapterSession(null);
  const dap = (event, body) => {
    const payload = Buffer.from(JSON.stringify({ type: 'event', event, body }));
    return Buffer.concat([Buffer.from('Content-Length: ' + payload.length + '\r\n\r\n'), payload]);
  };
  const variables = Array.from({ length: 2000 }, (_, i) => ({ id: 'x' + i, expression: '电机.轴[' + i + ']' }));
  const full = Buffer.concat([
    dap('studio.catalog', { variables }), dap('studio.dataChannelReady', { token:'local' }),
    ...Array.from({ length: 50 }, () => dap('studio.state', { targetState: 'running' })),
  ]);
  for (let i = 0; i < full.length; i += 37) session.acceptDap(full.subarray(i, i + 37));
  assert.deepEqual(session.catalog, variables);
  assert.equal(session.receivedCatalog, true);
  assert.equal((await session.event('studio.dataChannelReady', 50)).body.token, 'local');
  assert.equal(session.input.body, null);
  assert.equal(session.closed, false);
  session.acceptDap(Buffer.alloc(9000, 97));
  assert.equal(session.closed, true);
});

test('sample stream handles every header boundary and preserves nonfinite samples', () => {
  const payload = encodeBatch({ sessionId: 'test', programGeneration: 0, streamEpoch: 0, batchSequence: 0,
    sampleCount: 3, startTimestampNs: 1, samplePeriodNs: 100, droppedFrames: 0, channelIds: ['测量'], values: [0, -3.5, NaN] });
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  const frames = Buffer.concat([header, payload, header, payload, header, payload]);
  for (const stride of [1, 2, 3, 4, 8, 37, frames.length]) {
    const session = new AdapterSession(null);
    const batches = [];
    session.on('samples', batch => batches.push(batch));
    for (let i = 0; i < frames.length; i += stride) session.acceptSamples(frames.subarray(i, i + stride));
    assert.equal(batches.length, 3);
    for (const batch of batches) {
      assert.deepEqual(batch.channelIds, ['测量']);
      assert.deepEqual([...batch.values], [0, -3.5, NaN]);
    }
    assert.equal(session.sampleInput.body, null);
  }
});
