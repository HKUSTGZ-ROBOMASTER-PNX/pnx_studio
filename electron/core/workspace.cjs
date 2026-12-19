'use strict';
// File-system helpers for the workspace explorer and source view.
const fs = require('node:fs');
const path = require('node:path');

const MAX_TEXT = 8 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.svn', '.hg', '.vscode', '.idea', '__pycache__', '.cache']);
const CONFIG_FILE = '.embedded-studio.json';

function readConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const config = JSON.parse(text);
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Invalid workspace configuration: ${file}`);
  if (typeof config.connection?.elf === 'string' && config.connection.elf && !path.isAbsolute(config.connection.elf)) {
    config.connection.elf = path.resolve(root, config.connection.elf);
  }
  if (typeof config.svd === 'string' && config.svd && !path.isAbsolute(config.svd)) config.svd = path.resolve(root, config.svd);
  return config;
}

function writeConfig(root, config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid workspace configuration');
  const file = path.join(root, CONFIG_FILE);
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const saved = { ...config };
  const portable = file => {
    if (typeof file !== 'string' || !path.isAbsolute(file)) return file;
    const relative = path.relative(root, file);
    return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      ? relative.split(path.sep).join('/') : file;
  };
  if (config.connection?.elf) saved.connection = { ...config.connection, elf: portable(config.connection.elf) };
  if (config.svd) saved.svd = portable(config.svd);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(saved, null, 2)}\n`);
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return true;
}

function readText(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`Not a file: ${file}`);
  if (stat.size > MAX_TEXT) throw new Error(`File too large to open (${(stat.size / 1048576).toFixed(1)} MB)`);
  return { path: path.resolve(file), text: fs.readFileSync(file, 'utf8'), mtimeMs: stat.mtimeMs };
}

// Waveform recordings can run for hours. Read bounded chunks ending on a
// newline so both the browser and Electron can advance by byte offset.
async function readRecording(file, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid recording offset');
  const handle = await fs.promises.open(file, 'r');
  try {
    const stat = await handle.stat();
    const { size } = stat;
    if (!stat.isFile() || offset > size) throw new Error('Invalid recording file');
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, size - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    let length = bytesRead;
    if (offset + bytesRead < size) {
      length = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
      if (!length) throw new Error('CSV row exceeds 256 KiB');
    }
    return { text: buffer.toString('utf8', 0, length), next: offset + length, size };
  } finally { await handle.close(); }
}

function writeText(file, text) {
  if (typeof text !== 'string') throw new Error('text must be a string');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

function writeBinary(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data));
  return true;
}

function listDir(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.') || entry.name === '.github')
    .map(entry => ({ name: entry.name, path: path.join(dir, entry.name), dir: entry.isDirectory() }))
    .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** Starting points for a path picker: home, drive letters on Windows, / elsewhere. */
function roots() {
  const os = require('node:os');
  const list = [{ name: '~', path: os.homedir() }];
  if (process.platform === 'win32') {
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const drive = `${letter}:\\`;
      if (fs.existsSync(drive)) list.push({ name: `${letter}:`, path: drive });
    }
  } else {
    list.push({ name: '/', path: '/' });
    if (fs.existsSync('/mnt/c')) list.push({ name: 'C: (Windows)', path: '/mnt/c' });
  }
  return list;
}

// A large workspace (especially across a WSL mount) must not block the
// adapter socket or the CSV writer. Bound in-flight directory reads and
// avoid a stat per source file when only paths are needed.
async function findFiles(root, pattern, { maxDepth = 6, limit = 200, index = false } = {}) {
  if (!root) return [];
  const files = [];
  const queue = [[root, 0]];
  for (let cursor = 0; cursor < queue.length && files.length < limit;) {
    const batch = queue.slice(cursor, cursor + 8);
    cursor += batch.length;
    const directories = await Promise.all(batch.map(([dir]) =>
      fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])));
    for (const [i, entries] of directories.entries()) {
      const [dir, depth] = batch[i];
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (depth >= maxDepth || (SKIP_DIRS.has(entry.name) && !(index && entry.name === '.vscode'))) continue;
          if (index && (entry.name === 'CMakeFiles' || entry.name === 'target' || queue.length >= 8192)) continue;
          queue.push([path.join(dir, entry.name), depth + 1]);
        } else if ((entry.isFile() || entry.isSymbolicLink()) && pattern.test(entry.name) && files.length < limit) {
          files.push(path.join(dir, entry.name));
        }
      }
    }
  }
  if (index) return files;
  const found = await Promise.all(files.map(async file => {
    try {
      const stat = await fs.promises.stat(file);
      if (stat.isFile()) return { path: file, mtimeMs: stat.mtimeMs };
    } catch { /* raced deletion */ }
  }));
  return found.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs).map(item => item.path);
}

const QUICK_FILES = /\.(?:c|h|cc|cpp|cxx|hpp|hh|inl|inc|s|asm|ld|cmake|txt|md|json|py|rs|ini|cfg|yaml|yml|toml|svd|map|lst|csv|tsv|elf|axf|out)$|^(?:Makefile|GNUmakefile|build\.ninja)$/i;
function projectFiles(root) {
  return findFiles(root, QUICK_FILES, { index: true, maxDepth: 16, limit: 30000 });
}

// .out is also used by other tools. Only report files with an ELF signature.
async function findElfs(root) {
  const files = await findFiles(root, /\.(elf|axf|out)$/i);
  const found = [];
  for (const file of files) {
    let handle;
    try {
      handle = await fs.promises.open(file, 'r');
      const header = Buffer.alloc(4);
      const { bytesRead } = await handle.read(header, 0, 4, 0);
      if (bytesRead === 4 && header.readUInt32BE() === 0x7f454c46) found.push(file);
    } catch { /* inaccessible or removed while scanning */ }
    finally { await handle?.close(); }
  }
  return found;
}

module.exports = { readText, readRecording, writeText, writeBinary, listDir, findFiles, findElfs, projectFiles, roots, isFile, readConfig, writeConfig };
