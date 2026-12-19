import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = { host: { session: { onDap() {}, onSamples() {}, onLog() {}, onClosed() {} } } };
globalThis.document = { createElement: () => ({ setAttribute() {}, append() {} }) };
const { PlotView, Channel, CAPACITY, windowLabel } = await import('../renderer/js/views/plot.js');
const { loadGroups } = await import('../renderer/js/views/watch.js');

test('legacy and partially edited watch settings recover independent, usable groups', () => {
  const legacy = loadGroups(['rpm', null, 'rpm', '', 'duty']);
  assert.deepEqual(legacy.groups[0].items, [{ key: 'rpm', enabled: true }, { key: 'duty', enabled: true }]);
  const state = loadGroups({
    groups: [null, { id: 'a', enabled: false, items: [null, { key: 1 }, { key: 'rpm', enabled: false }, 'rpm'] },
      { id: 'a', items: ['rpm'] }, { items: 'invalid' }],
    active: 'missing',
  });
  assert.equal(state.active, null);
  assert.equal(new Set(state.groups.map(group => group.id)).size, 3);
  assert.deepEqual(state.groups.map(group => group.items), [[{ key: 'rpm', enabled: false }], [{ key: 'rpm', enabled: true }], []]);
  assert.equal(state.groups[0].enabled, false);
  assert.deepEqual(loadGroups({ groups: 'invalid' }).groups[0].items, []);
});

test('batch plot additions deduplicate and update the subscription once', async () => {
  const calls = [];
  const plot = Object.assign(Object.create(PlotView.prototype), {
    traces: [{ key: 'existing' }],
    resolveTraces: () => calls.push('resolve'),
    subscribe: () => calls.push('subscribe'),
    renderLegend: () => calls.push('legend'),
    persist: () => calls.push('persist'),
  });
  plot.addTraces([{ expression: 'existing' }, { expression: 'a' }, { id: 'b' }, { expression: 'a' }]);
  assert.deepEqual(plot.traces.map(trace => trace.key), ['existing', 'a', 'b']);
  assert.deepEqual(calls, ['resolve', 'subscribe', 'legend', 'persist']);
  calls.length = 0;
  plot.addTrace({ expression: 'a' });
  assert.deepEqual(calls, []);
  plot.addTrace({ expression: 'c' }, { color: '#123456', hidden: true });
  assert.equal(plot.traces.at(-1).color, '#123456');
  assert.equal(plot.traces.at(-1).hidden, true);
});

test('extrema keep narrow spikes and ignore stale and non-finite values across wrap', async () => {
  const channel = new Channel();
  const size = CAPACITY;
  assert.ok(channel.t.length < size);
  for (let i = 0; i < size + 17; i++) {
    channel.push(i, i < 17 ? 999 : i === 201 ? 42 : i === size + 4 ? -7 : i % 2 ? NaN : 0);
  }
  assert.deepEqual(channel.extrema(0, size), [-7, 42]);
  assert.deepEqual(channel.extrema(0, size, true), [-7, 42, true]);
  assert.deepEqual(channel.extrema(0, 184), [0, 0]);
  assert.deepEqual(channel.extrema(184, 185), [42, 42]);
  const snapshot = channel.snapshot();
  for (let i = 0; i < 1000; i++) channel.push(size + 17 + i, 2000);
  channel.clear();
  assert.equal(snapshot.length, size);
  assert.equal(snapshot.time(0), 17);
  assert.equal(snapshot.time(size - 1), size + 16);
  assert.equal(snapshot.value(184), 42);
  assert.equal(snapshot.value(size - 13), -7);
  for (let i = 0; i < 64; i++) channel.push(i, Infinity);
  assert.deepEqual(channel.extrema(0, 64), [Infinity, -Infinity]);
});

test('loss, a new stream and a pause leave explicit gaps, repeated packets cannot turn time backwards', () => {
  const plot = Object.assign(Object.create(PlotView.prototype), {
    channels: new Map(), wanted: new Set(['x']), clock: { t0: null, latest: 0 }, invalidate() {},
  });
  const send = (ms, epoch, drops = 0) => plot.ingest({
    channelIds: ['x'], sampleCount: 3, values: [3, 4, 5],
    startTimestampNs: ms * 1e6, samplePeriodNs: 1e6, streamEpoch: epoch, droppedFrames: drops,
  });
  send(1, 1);
  send(1, 1);
  send(6, 1, 2);
  send(10, 2, 2);
  const channel = plot.channels.get('x');
  channel.gap = true;
  send(13, 2, 2);
  assert.equal(channel.length, 15);
  assert.deepEqual(Array.from({ length: 15 }, (_, i) => channel.value(i)),
    [3,4,5,NaN,3,4,5,NaN,3,4,5,NaN,3,4,5]);
  assert.equal(channel.validSince, .012);
  for (let i = 1; i < channel.length; i++) assert.ok(channel.time(i) > channel.time(i - 1));
  assert.equal(windowLabel(.001), '1 ms');
  assert.equal(windowLabel(.00001), '10 µs');
});

test('single-variable drops and aggregate adds use the same capacity guard as the picker', async t => {
  const { session } = await import('../renderer/js/session.js');
  const saved = session.canSubscribe;
  t.after(() => { session.canSubscribe = saved; });
  let checks = 0;
  session.canSubscribe = () => { checks++; return false; };
  const plot = Object.assign(Object.create(PlotView.prototype), { traces: [] });
  plot.addTrace({ expression: 'one' });
  plot.addTraces([{ expression: 'two' }]);
  assert.equal(checks, 2);
  assert.deepEqual(plot.traces, []);
});

test('plots coalesce redraws and cancel pending work when hidden', async t => {
  const frames = new Map();
  let id = 0, draws = 0;
  globalThis.requestAnimationFrame = fn => { frames.set(++id, fn); return id; };
  globalThis.cancelAnimationFrame = key => frames.delete(key);
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; });
  const plot = Object.assign(Object.create(PlotView.prototype), { draw() { draws++; } });
  plot.onShow();
  plot.invalidate();
  assert.equal(frames.size, 1);
  plot.onHide();
  plot.invalidate();
  assert.equal(frames.size, 0);
  plot.onShow();
  const frame = frames.get(id);
  frames.clear();
  frame();
  assert.equal(draws, 1);
  assert.equal(frames.size, 0);
});

test('dense plot scales and draws an isolated spike between former stride samples', t => {
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  t.after(() => { delete globalThis.getComputedStyle; });
  const channel = new Channel();
  for (let i = 0; i < 100000; i++) channel.push(i / 10000, i === 50123 ? 100 : 0);
  const points = [];
  const ctx = new Proxy({
    lineTo(x, y) { if (this.strokeStyle === '#abc') points.push([x, y]); },
  }, { get: (target, key) => target[key] ?? (() => {}) });
  const plot = Object.assign(Object.create(PlotView.prototype), {
    stage: { clientWidth: 870, clientHeight: 320 },
    canvas: { style: {}, getContext: () => ctx },
    legend: { offsetTop: 0, offsetHeight: 0 }, readout: {},
    autoY: true, windowSec: 10, clock: { latest: 10 },
    channels: new Map([['x', channel]]), traces: [{ id: 'x', color: '#abc' }],
  });
  plot.draw();
  assert.deepEqual(plot.yRange, [-8, 108]);
  assert.ok(points.some(([x, y]) => x === 458.5 && y > plot.padTop && y < 50));
});
