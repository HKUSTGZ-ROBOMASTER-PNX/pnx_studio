'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createUpdater, newer, selectRelease } = require('../electron/core/update.cjs');

const name = 'windows-x64-Embedded-Studio-1.2.3.exe';
const release = { tag_name: 'v1.2.3', assets: [{ name }, { name: 'SHA256SUMS.txt' }] };
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function fixture(t, overrides = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-update-test-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const body = Buffer.from('package content');
  const fetcher = async (url, options) => {
    assert.equal(options.redirect, 'manual');
    if (url.includes('/releases/latest')) {
      // Like GitHub, reject attempts to request release metadata as an asset.
      if (options.headers.Accept !== 'application/vnd.github+json') return new Response(null, { status: 415 });
      return new Response(JSON.stringify(release));
    }
    assert.equal(options.headers.Accept, 'application/octet-stream');
    if (url.endsWith('SHA256SUMS.txt')) return new Response(`${overrides.checksum || sha(body)}  ${name}\n`);
    if (overrides.redirect) return new Response(null, { status: 302, headers: { location: overrides.redirect } });
    return new Response(body);
  };
  const options = { version: '1.1.0', platform: 'win32', arch: 'x64', userData, fetcher };
  return { updater: createUpdater(options), userData, body, options };
}
test('compares stable numeric versions and selects a unique platform package', () => {
  assert.equal(newer('v1.10.0', '1.9.9'), true);
  assert.equal(newer('v1.2.3', '1.2.3'), false);
  assert.throws(() => newer('v1.0.0-rc1', '1.0.0'));
  assert.equal(selectRelease(release, 'win32', 'x64').name, name);
  assert.throws(() => selectRelease({ ...release, assets: [...release.assets, { name: 'windows-x64-other.exe' }] }, 'win32', 'x64'), /ambiguous/);
});
test('downloads the checked release only after verifying its SHA256', async t => {
  const { updater, body } = fixture(t);
  await assert.rejects(updater.download(), /Check/);
  assert.equal((await updater.check()).available, true);
  const result = await updater.download();
  assert.deepEqual(fs.readFileSync(result.path), body);
  assert.equal(updater.downloaded(), result.path);
  assert.equal(await updater.verified(), result.path);
  fs.writeFileSync(result.path, 'modified after download');
  await assert.rejects(updater.verified(), /checksum/);
});
test('rejects bad checksums and untrusted redirects without leaving a package', async t => {
  for (const overrides of [{ checksum: '0'.repeat(64) }, { redirect: 'https://evil.example/package' }, { redirect: 'http://github.com/file' }]) {
    const { updater, userData } = fixture(t, overrides);
    await updater.check();
    await assert.rejects(updater.download());
    assert.throws(() => updater.downloaded());
    const dir = path.join(userData, 'updates');
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
  }
});

test('retries a failed check, coalesces concurrent checks, and never offers the same or an older release', async t => {
  const { options } = fixture(t);
  for (const version of ['1.2.3', '1.3.0']) {
    let calls = 0;
    const updater = createUpdater({ ...options, version, fetcher: async (url, request) => {
      calls++;
      if (calls === 1) return new Response(null, { status: 429 });
      return options.fetcher(url, request);
    } });
    await assert.rejects(updater.check(), /HTTP 429/);
    const results = await Promise.all([updater.check(), updater.check()]);
    assert.equal(calls, 2);
    assert.ok(results.every(result => !result.available && result.latest === release.tag_name));
    await assert.rejects(updater.download(), /Check/);
  }
});

test('reopening during or after a transfer reuses the same file only while its checksum is valid', async t => {
  const { options, body } = fixture(t);
  let requests = 0;
  const progress = [];
  const updater = createUpdater({ ...options, onProgress: p => progress.push(p), fetcher: async (url, request) => {
    if (url.endsWith(name)) {
      requests++;
      return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/file' } });
    }
    if (url.endsWith('/file')) {
      assert.equal(request.headers.Accept, 'application/octet-stream');
      return new Response(body, { headers: { 'content-length': String(body.length) } });
    }
    return options.fetcher(url, request);
  } });
  await updater.check();
  const first = updater.download();
  assert.equal((await updater.check()).downloading, true);
  const [file, again] = await Promise.all([first, updater.download()]);
  assert.deepEqual(again, file);
  assert.deepEqual(progress, [{ received: body.length, total: body.length }]);
  assert.equal((await updater.check()).file, file.path);
  assert.equal(requests, 1);
  fs.writeFileSync(file.path, 'changed');
  assert.equal((await updater.check()).file, undefined);
  assert.equal((await updater.download()).path, file.path);
  assert.equal(requests, 2);
  assert.deepEqual(fs.readFileSync(file.path), body);
});

test('cancelling an active transfer removes the partial package and allows an immediate retry', async t => {
  const { options, userData } = fixture(t);
  let slow = true;
  let firstChunk;
  const started = new Promise(resolve => { firstChunk = resolve; });
  const updater = createUpdater({ ...options, onProgress: firstChunk, fetcher: async (url, request) => {
    if (slow && url.endsWith(name)) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
    }));
    return options.fetcher(url, request);
  } });
  await updater.check();
  const cancelled = assert.rejects(updater.download(), /cancelled/);
  await started;
  await updater.cancel();
  await cancelled;
  assert.deepEqual(fs.readdirSync(path.join(userData, 'updates')), []);
  assert.throws(() => updater.downloaded());
  slow = false;
  const file = await updater.download();
  assert.equal(await updater.verified(), file.path);
});

test('checks the published digest against SHA256SUMS and only marks a verified AppImage executable', async t => {
  const { options, body } = fixture(t);
  const appImage = 'linux-x64-Embedded-Studio-1.2.3.AppImage';
  const candidate = { name: appImage, size: body.length, digest: 'sha256:' + '0'.repeat(64) };
  const updater = createUpdater({ ...options, platform: 'linux', fetcher: async (url, request) => {
    if (url.endsWith('/latest')) return Response.json({ ...release, assets: [candidate, { name: 'SHA256SUMS.txt' }] });
    if (url.endsWith('.txt')) return new Response(`${sha(body)}  ${appImage}\n`);
    return options.fetcher(url, request);
  } });
  await updater.check();
  await assert.rejects(updater.download(), /checksum/);
  candidate.digest = 'sha256:' + sha(body);
  assert.equal((await updater.check()).size, body.length);
  const file = await updater.download();
  assert.equal(await updater.verified(), file.path);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file.path).mode & 0o777, 0o700);
});

test('the host rechecks files before revealing or installing and blocks installation while debugging', async t => {
  const { createBackend } = require('../electron/core/backend.cjs');
  const { AdapterSession } = require('../electron/core/adapter.cjs');
  t.mock.method(AdapterSession.prototype, 'start', async () => ({ catalog: [], state: { sessionId: 'mock' } }));
  t.mock.method(AdapterSession.prototype, 'stop', async () => {});
  const { body, userData } = fixture(t);
  const appRoot = path.join(__dirname, '..');
  const names = [name, 'linux-x64-studio.AppImage', 'macos-x64-studio.dmg', 'macos-arm64-studio.dmg'];
  const assets = [...names, 'SHA256SUMS.txt'].map(name => ({ name }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/latest')) return Response.json({ ...release, assets });
    if (url.endsWith('.txt')) return new Response(names.map(n => `${sha(body)}  ${n}`).join('\n'));
    return new Response(body);
  });
  const backend = createBackend({
    appRoot, userData, version: '1.0.0', runtime: 'electron', resourcesPath: null,
    showItem: file => calls.push(['show', file]), applyUpdate: file => calls.push(['apply', file]),
    send: channel => { if (channel === 'update:progress') calls.push(['progress']); },
  });
  t.after(() => backend.shutdown());
  const invoke = async channel => {
    const reply = await backend.invoke(channel, []);
    assert.equal(reply.ok, true, reply.error);
    return reply.value;
  };
  assert.equal((await invoke('host:info')).canInstallUpdate, true);
  if (!['win32-x64', 'linux-x64', 'darwin-arm64', 'darwin-x64'].includes(`${process.platform}-${process.arch}`)) return t.skip('unsupported release platform');
  await invoke('update:check');
  const { path: file } = await invoke('update:download');
  await invoke('update:show');
  await backend.handlers['session:start']({ mock: true, mode: 'attach' });
  assert.match((await backend.invoke('update:apply')).error, /Disconnect/);
  await invoke('session:stop');
  fs.writeFileSync(file, 'replaced');
  for (const channel of ['update:show', 'update:apply']) {
    assert.match((await backend.invoke(channel)).error, /checksum/);
  }
  assert.deepEqual(calls, [['progress'], ['show', file]]);
  fs.writeFileSync(file, body);
  await invoke('update:apply');
  assert.deepEqual(calls.at(-1), ['apply', file]);
});
