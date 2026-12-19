'use strict';
// The renderer sends bounded CSV chunks. A failed/cancelled operation should
// never truncate an existing recording or expose a partial file to review.
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { realpathSync, statSync } = require('node:fs');
const path = require('node:path');

// Recorders stream directly to their destination. A concurrent rename by a
// snapshot would orphan that live file on POSIX, even though both jobs seem
// to succeed. Compare aliases only when another output is already open.
function sameOutput(a, b) {
  if (a === b) return true;
  const canonical = file => {
    let dir = path.dirname(file);
    try { dir = realpathSync.native(dir); } catch { /* a new directory */ }
    const resolved = path.join(dir, path.basename(file));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  if (canonical(a) === canonical(b)) return true;
  try {
    const left = statSync(a, { bigint: true }), right = statSync(b, { bigint: true });
    return left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
  } catch { return false; }
}

function createCsvExports() {
  const jobs = new Map();
  const outputs = new Set();
  let stopping = false;

  function reserve(file) {
    if (stopping) throw new Error('Application is closing');
    const output = { file: path.resolve(file) };
    for (const active of outputs) {
      if (sameOutput(active.file, output.file)) throw new Error('Already recording or exporting to this CSV file');
    }
    outputs.add(output);
    return () => outputs.delete(output);
  }

  async function close(id, commit = false) {
    const job = jobs.get(id);
    if (!job || job.closing) {
      if (commit) throw new Error('CSV export has ended');
      return job?.closing;
    }
    clearTimeout(job.timer);
    job.closing = (async () => {
      let saved = false;
      try {
        try { await job.pending; } finally { await job.handle?.close(); }
        if (commit === true && job.written) {
          await fs.rename(job.temp, job.file);
          saved = true;
        } else if (commit) throw new Error('Empty CSV export');
      } finally {
        job.release();
        jobs.delete(id);
        if (!saved && job.handle) await fs.unlink(job.temp).catch(() => {});
      }
    })();
    return job.closing;
  }

  // A browser tab can disappear without sending a cancellation.
  function expire(id, job) {
    clearTimeout(job.timer);
    if (!job.closing) job.timer = setTimeout(() => close(id).catch(() => {}), 120000).unref();
  }

  async function open(file) {
    const target = path.resolve(file);
    const id = randomUUID();
    const dir = path.dirname(target);
    const job = { file: target, temp: path.join(dir, '.studio-' + id + '.tmp'), release: reserve(target) };
    jobs.set(id, job);
    job.pending = (async () => {
      await fs.mkdir(dir, { recursive: true });
      job.handle = await fs.open(job.temp, 'wx', 0o600);
    })();
    try { await job.pending; }
    catch (error) { job.release(); jobs.delete(id); throw error; }
    expire(id, job);
    return id;
  }

  async function append(id, text) {
    const job = jobs.get(id);
    if (!job || job.closing) throw new Error('CSV export has ended');
    if (typeof text !== 'string' || !text.length || text.length > 1024 * 1024) throw new Error('Invalid CSV chunk');
    job.pending = job.pending.then(async () => {
      await job.handle.writeFile(text, 'utf8');
      job.written = true;
    });
    try { await job.pending; }
    catch (error) { await close(id).catch(() => {}); throw error; }
    expire(id, job);
  }

  function dispose() {
    stopping = true;
    return Promise.allSettled([...jobs.keys()].map(id => close(id)));
  }
  return { open, append, close, reserve, dispose };
}

module.exports = { createCsvExports };
