'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const recorder = require('../plugins/csv-recorder/main.cjs');

const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-'));
  const events = {}, commands = {}, subscriptions = [];
  recorder.activate({
    storagePath: dir, subscriptions, postMessage() {}, log() {},
    core: {
      sampledIds: () => ['fast','slow'], channelNames: () => ['motor.speed','gyro<float,3>'],
      on: (name, handler) => { events[name] = handler; },
    },
    commands: { register: (name, handler) => { commands[name] = handler; } },
  });
  t.after(async () => {
    subscriptions.forEach(stop => stop());
    await recorder.deactivate();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const emit = (id, values, t0 = 0, step = 1000000) => events.samples({
    channelIds: [id], sampleCount: values.length, values, startTimestampNs: t0, samplePeriodNs: step,
  });
  return { commands, events, dir, emit, csv: () => fs.readFileSync(commands.state().file,'utf8') };
};

test('auto recording merges interleaved fast and background batches by timestamp', async t => {
  const { commands, emit, csv } = fixture(t);
  await commands.start();
  emit('fast', [0,1,2,3]);
  emit('slow', [10,20], 1000000, 1500000);
  emit('fast', [50,51], 50000000);
  emit('slow', [100], 50500000);
  const state = await commands.stop();
  assert.equal(state.error, undefined);
  assert.equal(state.rows, 8);
  assert.equal(csv(), 'time_s,motor.speed,"gyro<float,3>"\n0.000000000,0,\n0.001000000,1,10\n0.002000000,2,\n0.002500000,,20\n0.003000000,3,\n0.050000000,50,\n0.050500000,,100\n0.051000000,51,\n');
});

test('disconnect flushes a fixed recording once and cannot mix in samples from another target', async t => {
  const { commands, events, emit, csv } = fixture(t);
  await commands.start({ columns: [{id:'slow',label:'pitch'}] });
  emit('fast',[1,2,3]);
  emit('slow',[-2,4]);
  events.disconnected();
  emit('slow',[0,55]);
  const stopped = await commands.stop();
  assert.equal(stopped.recording, false);
  assert.equal(stopped.rows, 2);
  assert.equal(csv(), 'time_s,pitch\n0.000000000,-2\n0.001000000,4\n');
  assert.equal(await commands.stop(), stopped);
});

test('failed CSV output reports an error and allows a subsequent recording', async t => {
  const { commands, dir, emit } = fixture(t);
  await assert.rejects(commands.start({ file: dir }));
  const failed = await commands.stop();
  assert.equal(failed.recording,false);
  assert.ok(failed.error);
  await commands.start({ file:path.join(dir,'retry.csv') });
  emit('fast',[1,2]);
  assert.equal((await commands.stop()).rows,2);
});

test('invalid or duplicate recording columns fail before touching the output file', async t => {
  const { commands, dir } = fixture(t);
  const file = path.join(dir, 'existing.csv');
  fs.writeFileSync(file, 'keep');
  for (const columns of [[{ id: 'x' }, { id: 'x' }], [null], Array.from({ length: 257 }, (_, i) => ({ id: String(i) }))]) {
    await assert.rejects(commands.start({ file, columns }), /Invalid recording columns/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
    assert.equal(commands.state().recording, false);
  }
});
