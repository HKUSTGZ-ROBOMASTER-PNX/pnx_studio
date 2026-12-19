// Current workspace folder and its settings, stored alongside the project.
import { Emitter } from './lib/emitter.js';

const host = window.host;

class Workspace extends Emitter {
  constructor() {
    super();
    this.root = null;
    this.settings = {};
    this.appSettings = {};
    this.writes = new Map();
    this.openRequest = 0;
    this.fileIndex = null;
    this.appWrite = Promise.resolve();
  }

  async init() {
    this.appSettings = await host.settings.get();
    const last = this.appSettings.lastWorkspace;
    if (last) await this.open(last, { quiet: true }).catch(error => this.emit('config:error', { folder: last, error }));
  }

  async open(folder, { quiet = false } = {}) {
    const request = ++this.openRequest;
    await host.fs.listDir(folder);
    if (request !== this.openRequest) return false;
    // Do not read an older snapshot if this folder was just closed while a write was pending.
    await this.writes.get(folder);
    const saved = await host.workspace.readConfig(folder);
    if (request !== this.openRequest) return false;
    const settings = saved ?? this.appSettings.projects?.[folder] ?? {};
    // Commit the switch synchronously. An older directory scan or a slow
    // preferences write must never deliver "opened" for the wrong project.
    if (this.root) this.emit('closing', { folder: this.root });
    this.root = folder;
    this.fileIndex = null;
    this.settings = settings;
    const recent = [folder, ...(this.appSettings.recent || []).filter(item => item !== folder)].slice(0, 8);
    const patch = { lastWorkspace: folder, recent };
    this.appSettings = { ...this.appSettings, ...patch };
    this.appWrite = this.appWrite.then(() => host.settings.set(patch))
      .catch(error => this.emit('config:error', { folder, error }));
    this.emit('opened', { folder, quiet });
    // Create the project config on first open, including migrated settings if present.
    if (saved === null) this.saveSettings({});
    await this.appWrite;
    return request === this.openRequest;
  }

  async choose() {
    const folder = await host.dialog.openFolder();
    if (folder) {
      try { if (await this.open(folder)) return folder; }
      catch (error) { this.emit('config:error', { folder, error }); }
    }
    return null;
  }

  // Reuse a single host-side scan for Quick Open and DWARF path mapping.
  // User refresh and rebuild invalidate it immediately. Also pick up files
  // created by external editors without running a continuous file watcher.
  files() {
    if (!this.root) return Promise.resolve([]);
    if (!this.fileIndex || Date.now() - this.fileIndex.time > 30000) {
      const index = { time: Date.now(), promise: host.workspace.projectFiles(this.root) };
      this.fileIndex = index;
      index.promise.catch(() => { if (this.fileIndex === index) this.fileIndex = null; });
    }
    return this.fileIndex.promise;
  }

  async saveSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    if (patch.connection) this.emit('saved', patch);
    if (!this.root) return;
    const folder = this.root;
    // Capture a snapshot now and serialize writes so rapid changes cannot overwrite newer ones.
    const snapshot = JSON.parse(JSON.stringify(this.settings));
    const previous = this.writes.get(folder) || Promise.resolve();
    const write = previous.then(() => host.workspace.writeConfig(folder, snapshot))
      .catch(error => this.emit('config:error', { folder, error }));
    this.writes.set(folder, write);
    await write;
    if (this.writes.get(folder) === write) this.writes.delete(folder);
  }

  get recent() { return this.appSettings.recent || []; }
}

export const workspace = new Workspace();
