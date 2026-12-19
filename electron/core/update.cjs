'use strict';
// GitHub releases are immutable inputs to this updater: the renderer never supplies URLs or paths.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const REPO = 'HKUSTGZ-ROBOMASTER-PNX/pnx_studio';
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const MAX_PACKAGE = 1024 * 1024 * 1024;
const MAX_TEXT = 2 * 1024 * 1024;
const JSON_ACCEPT = 'application/vnd.github+json';
const ASSET_ACCEPT = 'application/octet-stream';
const CHECK_TIMEOUT = 20000;
const IDLE_TIMEOUT = 30000;

function versionParts(value) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value || '');
  if (!match) throw new Error(`Invalid release version: ${value}`);
  const parts = match.slice(1).map(Number);
  if (parts.some(n => !Number.isSafeInteger(n))) throw new Error('Invalid release version');
  return parts;
}
function newer(left, right) {
  const a = versionParts(left), b = versionParts(right);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
function assetPattern(platform, arch) {
  if (platform === 'win32' && arch === 'x64') return /^windows-x64-[A-Za-z0-9._-]+\.exe$/i;
  if (platform === 'linux' && arch === 'x64') return /^linux-x64-[A-Za-z0-9._-]+\.AppImage$/i;
  if (platform === 'darwin' && ['x64', 'arm64'].includes(arch)) return new RegExp(`^macos-${arch}-[A-Za-z0-9._-]+\\.dmg$`, 'i');
  throw new Error('No release package is available for this platform');
}
function assetUrl(tag, name) {
  return `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}
function selectRelease(release, platform, arch) {
  const version = release?.tag_name;
  versionParts(version);
  if (release.draft || release.prerelease || !Array.isArray(release.assets)) throw new Error('Invalid stable release');
  const pattern = assetPattern(platform, arch);
  const packages = release.assets.filter(a => pattern.test(a.name || ''));
  if (packages.length !== 1 || !release.assets.some(a => a.name === 'SHA256SUMS.txt')) throw new Error('Release package or checksums are missing or ambiguous');
  const { name, size, digest } = packages[0];
  return { version, name, size, digest, url: assetUrl(version, name), sumsUrl: assetUrl(version, 'SHA256SUMS.txt') };
}
async function response(url, fetcher, limit, accept, signal) {
  let result;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password || target.port || !['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].includes(target.hostname)) throw new Error('Untrusted update download host');
    result = await fetcher(target.href, { headers: { 'User-Agent': 'Embedded-Studio-Updater', Accept: accept }, signal, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(result.status)) break;
    await result.body?.cancel();
    const location = result.headers.get('location');
    if (!location || redirects === 5) throw new Error('Invalid update redirect');
    url = new URL(location, target).href;
  }
  if (!result.ok) {
    await result.body?.cancel();
    throw new Error(`Update request failed (HTTP ${result.status})`);
  }
  if (result.url && new URL(result.url).protocol !== 'https:') throw new Error('Update download must use HTTPS');
  const length = Number(result.headers.get('content-length'));
  if (length > limit) {
    await result.body?.cancel();
    throw new Error('Update download is too large');
  }
  return result;
}
async function textResponse(url, fetcher, accept, signal) {
  const result = await response(url, fetcher, MAX_TEXT, accept, signal);
  const reader = result.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_TEXT) {
        await reader.cancel();
        throw new Error('Update metadata is too large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}
function checksumFor(text, name) {
  const matches = text.split(/\r?\n/).map(line => /^([a-fA-F0-9]{64}) [ *](.+)$/.exec(line)).filter(m => m && m[2] === name);
  if (matches.length !== 1) throw new Error('Missing or ambiguous update checksum');
  return matches[0][1].toLowerCase();
}
function createUpdater({ version, platform = process.platform, arch = process.arch, userData, fetcher = fetch, onProgress = () => {} }) {
  let available = null, downloaded = null;
  let checking = null, transfer = null;

  function status(candidate) {
    return {
      current: version, latest: candidate.version, available: !!available, package: candidate.name,
      size: candidate.size, file: downloaded?.path, downloading: !!transfer,
    };
  }
  async function findRelease() {
    // GitHub's release API rejects the binary Accept header used by the two assets.
    const json = await textResponse(API, fetcher, JSON_ACCEPT, AbortSignal.timeout(CHECK_TIMEOUT));
    const candidate = selectRelease(JSON.parse(json), platform, arch);
    if (downloaded) {
      if (candidate.version !== available.version || candidate.name !== available.name || candidate.digest !== available.digest) {
        downloaded = null;
      } else {
        // A reopened dialog can reuse a completed download, but never trust a moved or edited file.
        try { await verified(); } catch { downloaded = null; }
      }
    }
    available = newer(candidate.version, version) ? candidate : null;
    return status(candidate);
  }

  async function savePackage(candidate, controller) {
    const { signal } = controller;
    const dir = path.join(userData, 'updates');
    const destination = path.join(dir, candidate.name);
    const temporary = `${destination}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    // A large download may take minutes. Only abort it if data stops arriving.
    const idle = setTimeout(() => controller.abort(new Error('Update request timed out')), IDLE_TIMEOUT);
    idle.unref();
    try {
      const sum = checksumFor(await textResponse(candidate.sumsUrl, fetcher, ASSET_ACCEPT, signal), candidate.name);
      if (candidate.digest?.startsWith('sha256:') && candidate.digest !== `sha256:${sum}`) throw new Error('Update checksum does not match');
      fs.mkdirSync(dir, { recursive: true });
      idle.refresh();
      const result = await response(candidate.url, fetcher, MAX_PACKAGE, ASSET_ACCEPT, signal);
      const total = Number(result.headers.get('content-length')) || candidate.size || 0;
      const hash = crypto.createHash('sha256');
      let size = 0, last = 0;
      const meter = new Transform({ transform(chunk, _encoding, callback) {
        idle.refresh();
        size += chunk.length;
        if (size > MAX_PACKAGE) return callback(new Error('Update download is too large'));
        hash.update(chunk);
        const now = Date.now();
        if (now - last >= 200) {
          last = now;
          onProgress({ received: size, total });
        }
        callback(null, chunk);
      } });
      await pipeline(Readable.fromWeb(result.body), meter, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
      signal.throwIfAborted();
      if (hash.digest('hex') !== sum) throw new Error('Update checksum does not match');
      if (platform === 'linux') fs.chmodSync(temporary, 0o700);
      fs.renameSync(temporary, destination);
      downloaded = { path: destination, checksum: sum };
      return { path: destination, version: candidate.version };
    } catch (error) {
      throw signal.aborted ? signal.reason : error;
    } finally {
      clearTimeout(idle);
      fs.rmSync(temporary, { force: true });
    }
  }

  async function verified() {
    if (!downloaded) throw new Error('Download the update first');
    const selected = downloaded;
    const hash = crypto.createHash('sha256'); let size = 0;
    for await (const chunk of fs.createReadStream(selected.path)) {
      size += chunk.length;
      if (size > MAX_PACKAGE) throw new Error('Update download is too large');
      hash.update(chunk);
    }
    if (downloaded !== selected || hash.digest('hex') !== selected.checksum) throw new Error('Update checksum does not match');
    return selected.path;
  }

  return {
    async check() {
      if (transfer) return status(available);
      checking ??= findRelease().finally(() => { checking = null; });
      return checking;
    },
    async download() {
      if (checking) await checking;
      if (!available) throw new Error('Check for an available update first');
      // Reopening the dialog joins the ongoing transfer instead of replacing its candidate.
      if (transfer) return transfer.promise;
      if (downloaded) return { path: await verified(), version: available.version };
      const controller = new AbortController();
      const promise = savePackage(available, controller).finally(() => { transfer = null; });
      transfer = { controller, promise };
      return promise;
    },
    cancel() {
      transfer?.controller.abort(new Error('Update download cancelled'));
      return transfer?.promise.catch(() => {});
    },
    downloaded() { if (!downloaded || !fs.existsSync(downloaded.path)) throw new Error('Download the update first'); return downloaded.path; },
    verified,
  };
}
module.exports = { createUpdater, versionParts, newer, selectRelease, checksumFor };
