import test from 'node:test';
import assert from 'node:assert/strict';
import { EdgeTrigger, cursorValues, nearestSample, valueAt } from '../renderer/js/lib/scope.js';

const ms = 1e6;
function batch(start, samples, extra = {}) {
  return { startTimestampNs: start * ms, samplePeriodNs: ms, sampleCount: samples.length,
    channelIds: ['other','signal'], values: samples.flatMap(n => [42,n]), droppedFrames: 0, streamEpoch: 1, ...extra };
}
const trigger = (options = {}) => new EdgeTrigger({ id:'signal', edge:'rising', threshold:0, windowSec:.010, pretrigger:.5, ...options });

test('rising edge waits for real prehistory and post-trigger data across batches', () => {
  const capture = trigger();
  assert.equal(capture.accept(batch(10,[-1,1,2,-2,-1]), 10*ms, 0), false);
  assert.equal(capture.time, null);
  assert.equal(capture.accept(batch(15,[0,2,3,1,-1]), 10*ms, 0), false);
  assert.equal(capture.time, .005);
  assert.equal(capture.accept(batch(20,[-1,1]), 10*ms, 0), true);
  assert.equal(capture.time, .005);
  assert.equal(capture.end, .01);
});

test('falling trigger ignores other streams, NaN, session boundaries and missed frames', () => {
  const capture = trigger({ edge:'falling', threshold:2, pretrigger:0 });
  capture.accept(batch(0,[4,NaN,1,4]), 0, 0);
  assert.equal(capture.time, null);
  capture.accept(batch(4,[1,3],{ droppedFrames:2 }), 0, 0);
  assert.equal(capture.time, null);
  capture.accept(batch(6,[1,3],{ streamEpoch:2 }), 0, 0);
  assert.equal(capture.time, null);
  capture.accept(batch(8,[1],{ channelIds:['unrelated'] }), 0, 0);
  assert.equal(capture.time, null);
  capture.accept(batch(9,[2,5],{ streamEpoch:2 }), 0, 0);
  assert.equal(capture.time,.009);
});

test('cursors use nearest retained sample, preserve delta sign and do not bridge gaps', () => {
  const times = [1,2,3,4,5], values = [-2,9,NaN,1,7];
  const channel = {
    length: values.length, value: i => values[i], time: i => times[i],
    lowerBound: t => times.filter(time => time < t).length,
    extrema: (i,j) => {
      const v = values.slice(i,j).filter(Number.isFinite);
      return [Math.min(...v), Math.max(...v)];
    },
  };
  assert.equal(valueAt(channel,0), null);
  assert.equal(valueAt(channel,2), 9);
  assert.equal(valueAt(channel,2.1), null);
  assert.equal(nearestSample(channel,3.9), -1);
  assert.equal(valueAt(channel,4.6), 7);
  assert.deepEqual(cursorValues(channel,5,1), { left:7, right:-2, delta:-9, min:-2, max:9 });
  assert.deepEqual(cursorValues(channel,6,7), { left:null, right:null, delta:null, min:null, max:null });
});

test('lost samples during a trigger rearm it and require fresh uninterrupted history', () => {
  const capture = trigger();
  capture.accept(batch(0,[-1,-1,-1,-1,-1,1]), 0, 0);
  assert.equal(capture.time, .005);
  const next = (time, values) => capture.accept(batch(time,values,{ droppedFrames:1 }), 0, 0);
  assert.equal(next(10,[-1,1,-1,1]), false);
  assert.equal(capture.time, null);
  next(14,[-1,1,NaN,-1,1]);
  assert.equal(capture.time, null);
  next(19,[-1,-1,-1,1,2]);
  assert.equal(capture.time, .022);
  assert.equal(next(24,[1,2,3,4]), true);
});
