import test from 'node:test';
import assert from 'node:assert/strict';
import { planSubscriptions } from '../renderer/js/lib/subscriptions.js';

const index = new Map(['x','y','z','p','q'].map(id => [id, { id }]));
index.set('alias', index.get('x'));
index.set('struct', { id: 'struct', children: [{}] });

test('slow consumers do not force all channels to the fastest rate', () => {
  const entries = [
    { ids: ['q', 'p'], rate: 50 },
    { ids: ['x', 'alias', 'y'], rate: 10000 },
    { ids: ['struct','missing'], rate: 50000 },
    { ids: ['z'], rate: 100 },
  ];
  assert.deepEqual(planSubscriptions(entries, index), {
    ids: ['x','y'], rate: 10000, backgroundIds: ['q','p','z'], backgroundRate: 100,
  });
  assert.deepEqual(planSubscriptions(entries, index, { mixed: false }).ids, ['q','p','x','y','z']);
});

test('transitively shared axes stay synchronized and never read twice', () => {
  const entries = [
    { ids: ['x', 'y'], rate: 100 },
    { ids: ['y', 'z'], rate: 50 },
    { ids: ['z'], rate: 5000 },
    { ids: ['q'], rate: 2000 },
    { ids: ['p'], rate: 500 },
  ];
  assert.deepEqual(planSubscriptions(entries, index), {
    ids: ['x','y','z','q'], rate: 5000, backgroundIds: ['p'], backgroundRate: 500,
  });
});

test('session coalesces subscriptions, watches reuse fresh samples and reject previous sessions', async () => {
  let samples;
  const calls = [], reads = [];
  globalThis.window = { host: { session: {
    onSamples: fn => { samples = fn; }, onLog() {}, onDap() {}, onClosed() {},
    subscribe: async (...args) => calls.push(args),
    start: async () => ({ catalog: [...index.values()], state: { targetState:'running', sessionId:'current' } }),
    stop: async () => {},
    request: async (_, { ids }) => { reads.push(ids); return { values: ids.map(id => ({ id, value: 42 })) }; },
  } } };
  const { session } = await import('../renderer/js/session.js');
  session.setSubscription('chart', ['x'], 1000);
  await session.connect({ mock: true });
  await session.syncSubscriptions();
  assert.equal(calls.length, 1);
  const batch = { channelIds:['x'], sampleCount:2, values:[5,6] };
  samples([{ ...batch, sessionId:'current' }, { ...batch, sessionId:'old', values:[0,8] }]);
  assert.deepEqual([...(await session.watchValues(['x','z'],1000))], [['x',6],['z',42]]);
  assert.deepEqual(reads,[['z']]);
  session.setStatus('halted');
  assert.equal((await session.watchValues(['x'],1000)).get('x'),42);
  await session.disconnect();
  await session.connect({ mock: true });
  assert.equal(calls.length,2);
  assert.equal((await session.watchValues(['x'],1000)).get('x'),42);
  await session.disconnect();
});
