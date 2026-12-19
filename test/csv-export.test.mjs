import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCsvExports } from '../electron/core/csv-export.cjs';
import { csvChunks, channelsToCsv } from '../renderer/js/lib/csv.js';

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-export-'));
  const file = path.join(dir, '测试.csv');
  await fs.writeFile(file, 'previous');
  const output = createCsvExports();
  t.after(async () => { await output.dispose(); await fs.rm(dir, { recursive: true, force: true }); });
  return { dir, file, output };
}

test('CSV export waits for ordered writes then replaces a file in one operation', async t => {
  const { dir, file, output } = await setup(t);
  const id = await output.open(file);
  await assert.rejects(output.open(file), /Already/);
  const series = [{ label: '速度,反馈', channel: { length: 9000, time: i => i * .0001, value: i => i === 3799 ? NaN : i } }];
  const chunks = [...csvChunks(series, 15000)];
  assert.ok(chunks.length > 3);
  assert.equal(chunks.at(-1).progress, 1);
  assert.ok(chunks.every(({ data }, i) => data.endsWith('\n') && (!i || chunks[i - 1].progress < chunks[i].progress)));
  await output.append(id, chunks[0].data);
  assert.equal(await fs.readFile(file, 'utf8'), 'previous');
  await Promise.all([...chunks.slice(1).map(({ data }) => output.append(id, data)), output.close(id, true)]);
  assert.equal(await fs.readFile(file, 'utf8'), channelsToCsv(series));
  assert.deepEqual(await fs.readdir(dir), [path.basename(file)]);
  await assert.rejects(output.append(id, 'stale'), /ended/);
});

test('CSV export cancellation, invalid data and shutdown keep existing files and clean partial files', async t => {
  const { dir, file, output } = await setup(t);
  const id = await output.open(file);
  await assert.rejects(output.append(id, 'x'.repeat(1048577)), /chunk/);
  await assert.rejects(output.close(id, true), /Empty/);
  const retry = await output.open(file);
  await output.append(retry, 'draft');
  await output.close(retry, false);
  await assert.rejects(output.close(retry, true), /ended/);
  const last = await output.open(file);
  await Promise.all([output.append(last, 'another draft'), output.dispose()]);
  assert.equal(await fs.readFile(file, 'utf8'), 'previous');
  assert.deepEqual(await fs.readdir(dir), [path.basename(file)]);
  await assert.rejects(output.open(file), /closing/);
});

test('failed CSV rename leaves the destination intact and removes the temporary file', async t => {
  const { dir, output, file } = await setup(t);
  const folder = path.join(dir, 'folder');
  await fs.mkdir(folder);
  const id = await output.open(folder);
  await output.append(id, 'draft');
  await assert.rejects(output.close(id, true));
  assert.ok((await fs.stat(folder)).isDirectory());
  assert.deepEqual((await fs.readdir(dir)).sort(), [path.basename(file), 'folder'].sort());
});

test('a recorder and an export cannot race the same CSV, including aliases and retries', async t => {
  const { dir, output, file } = await setup(t);
  const release = output.reserve(file);
  await assert.rejects(output.open(path.join(dir, 'nested', '..', path.basename(file))), /Already recording/);
  assert.throws(() => output.reserve(file), /Already recording/);
  if (process.platform !== 'win32') {
    const alias = path.join(dir, 'same.csv');
    await fs.link(file, alias);
    await assert.rejects(output.open(alias), /Already recording/);
    await fs.symlink(dir, path.join(dir, 'linked'), 'dir');
    const unused = path.join(dir, 'unused.csv'), releaseUnused = output.reserve(unused);
    assert.throws(() => output.reserve(path.join(dir, 'linked', 'unused.csv')), /Already recording/);
    releaseUnused();
  }
  release();
  const job = await output.open(file);
  release(); // A late release must not release the new owner's reservation.
  assert.throws(() => output.reserve(file), /Already recording/);
  await output.close(job, false);
  output.reserve(file)();
  const invalid = path.join(file, 'bad.csv');
  await assert.rejects(output.open(invalid));
  output.reserve(invalid)();
  assert.equal(await fs.readFile(file, 'utf8'), 'previous');
});
