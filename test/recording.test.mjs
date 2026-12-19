import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import workspace from '../electron/core/workspace.cjs';
import { readPage, recordingHeader } from '../renderer/js/lib/recording.js';
import { channelsToCsv } from '../renderer/js/lib/csv.js';

function createChannel() {
  const data = [];
  return {
    get length() { return data.length; },
    value: i => data[i][1], time: i => data[i][0],
    push: (time, value) => data.push([time,value]), data,
  };
}

test('high-speed review skips metadata and pages by UTF-8 byte offsets without overlap', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-recording-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, '测试.csv');
  const rows = Array.from({ length: 11113 }, (_, i) => [i / 1e4, i, i * 55000, i + 1, 10000 - i].join(','));
  fs.writeFileSync(file, '\uFEFFtime_s,sequence,timestamp_cycles,"motor<a,b>","真实""值"\r\n' + rows.join('\r\n'));
  const read = pos => workspace.readRecording(file, pos);
  const first = await readPage(read, createChannel, undefined, 10000);
  assert.equal(first.rows, 10000);
  assert.deepEqual(first.labels, ['motor<a,b>', '真实"值']);
  assert.deepEqual(first.channels[0].data.at(-1), [.9999,10000]);
  const next = await readPage(read, createChannel, first.next, 10000);
  assert.equal(next.rows, 1113);
  assert.equal(next.next, null);
  assert.deepEqual(next.channels[1].data[0], [1,0]);
  assert.deepEqual(next.channels[0].data.at(-1), [1.1112,11113]);
  await assert.rejects(read(-1), /offset/);
  fs.writeFileSync(file, '1'.repeat(262145));
  await assert.rejects(read(0), /256 KiB/);
});

const fromText = text => readPage(async () => ({ text, size: text.length, next: text.length }), createChannel);

test('compact review breaks lines only on cursor jumps and never evicts data at a page boundary', async () => {
  const text = 'time_ms,sequence,timestamp_cycles,p,q\n' +
    '0,4294967295,4294967200,10,-10\n1,0,4,11,-11\n3,2,204,13,-13\n4,3,304,14,-14';
  const full = await fromText(text);
  assert.equal(full.rows, 4);
  assert.equal(full.gaps, 1);
  assert.deepEqual(full.channels[0].data, [[0,10],[.001,11],[.002,NaN],[.003,13],[.004,14]]);
  assert.deepEqual(full.channels[1].data[2], [.002,NaN]);
  const read = pos => ({ text: text.slice(pos), size: text.length, next: text.length });
  for (const limit of [1, 2, 3, 4, 5]) {
    let next, count = 0;
    const samples = [];
    do {
      const page = await readPage(read, createChannel, next, limit);
      assert.ok(page.channels[0].length <= limit);
      samples.push(...page.channels[0].data.map(pair => pair[1]).filter(Number.isFinite));
      count += page.gaps;
      next = page.next;
    } while (next);
    assert.deepEqual(samples, [10,11,13,14]);
    assert.equal(count, 1);
  }
  await assert.rejects(fromText(text.replace('1,0,4', '1,-1,4')), /sequence.*3/);
});

test('rejects timestamps going backwards across channel and page boundaries', async () => {
  const text = 'time_s,x,y\n1,2,\n0,,3';
  const read = pos => ({ text: text.slice(pos), size: text.length, next: text.length });
  const page = await readPage(read, createChannel, undefined, 1);
  await assert.rejects(readPage(read, createChannel, page.next, 1), /Out-of-order.*3/);
  await assert.rejects(fromText(text), /Out-of-order.*3/);
});

test('mixed-rate CSV round-trip preserves labels, sparse samples, gaps and zero', async () => {
  const a = createChannel(), b = createChannel();
  a.push(0, 0); a.push(.123, NaN); a.push(.5,7);
  b.push(.125,-9); b.push(.5,1);
  const csv = channelsToCsv([{ label:'Axis<float, 3>', channel:a }, { label:'speed"ref', channel:b }]);
  const result = await fromText(csv);
  assert.deepEqual(result.labels, ['Axis<float, 3>', 'speed"ref']);
  assert.deepEqual(result.channels.map(ch => ch.data), [a.data, b.data]);
  assert.equal(result.end,.5);
  assert.equal(result.start,0);
  const tsv = await fromText('time_us\tu\tv\n1\t1\t2\n1001\t3\t4');
  assert.ok(Math.abs(tsv.end - tsv.start - .001) < 1e-10);
  assert.deepEqual(recordingHeader('time_s,sequence,check').labels, ['sequence','check']);
});

test('invalid rows and out-of-order samples are not silently drawn as zero', async () => {
  await assert.rejects(fromText(''), /Empty/);
  await assert.rejects(fromText('x,y\n1,2'), /time_s/);
  await assert.rejects(fromText('time_s,x\na,2'), /row 2/);
  await assert.rejects(fromText('time_s,x\n1,2\n0,1'), /Out-of-order/);
  await assert.rejects(fromText('time_s,x\n0,hello'), /row 2/);
  await assert.rejects(fromText('time_s,x\n0,1,2'), /row 2/);
  await assert.rejects(fromText('time_s,x\n0,\n'), /Empty/);
});
