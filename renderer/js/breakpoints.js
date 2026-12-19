// Source breakpoints, kept across sessions and pushed to the core on connect/change.
import { Emitter } from './lib/emitter.js';
import { session } from './session.js';

const KEY = 'studio.breakpoints.v1';

class Breakpoints extends Emitter {
  constructor() {
    super();
    /** path -> Map(line -> { verified: boolean|null, message?: string }) */
    this.files = new Map();
    // Raw addresses belong to the current image only. Do not put them into
    // localStorage or install them after a rebuild or a new connection.
    this.instructions = new Set();
    this.updatingInstructions = false;
    this.revisions = new Map();
    try {
      for (const [file, lines] of Object.entries(JSON.parse(localStorage.getItem(KEY)) || {}))
        this.files.set(file, new Map(lines.map(line => [line, { verified: null }])));
    } catch { /* first run */ }
    session.on('connected', () => { for (const file of this.files.keys()) this.sync(file); });
    session.on('status', status => {
      if (status !== 'disconnected' && status !== 'connecting') return;
      this.updatingInstructions = false;
      this.instructions.clear();
      this.emit('instructions');
      this.markAll(null);
    });
  }

  lines(file) { return this.files.get(file) || new Map(); }

  toggle(file, line) {
    const lines = this.files.get(file) || new Map();
    if (lines.has(line)) lines.delete(line); else lines.set(line, { verified: null });
    if (lines.size) this.files.set(file, lines); else this.files.delete(file);
    this.persist();
    this.emit('changed', file);
    this.sync(file);
  }

  clearAll() {
    if (this.instructions.size) this.setInstructions(new Set());
    const files = [...this.files.keys()];
    this.files.clear();
    this.persist();
    for (const file of files) { this.emit('changed', file); this.sync(file, []); }
  }

  toggleInstruction(address) {
    const next = new Set(this.instructions);
    if (next.has(address)) next.delete(address);
    else next.add(address);
    return this.setInstructions(next);
  }

  async setInstructions(next) {
    if (!session.connected || session.monitorOnly || this.updatingInstructions) return;
    const generation = session.generation;
    this.updatingInstructions = true;
    try {
      const args = { breakpoints: [...next].map(instructionReference => ({ instructionReference })) };
      const result = await session.request('setInstructionBreakpoints', args);
      if (session.generation !== generation) return;
      const rejected = result.breakpoints?.find(item => !item.verified);
      if (rejected || result.breakpoints?.length !== next.size) throw new Error(rejected?.message || 'Unverified instruction breakpoint');
      this.instructions = next;
      this.emit('instructions');
    } catch (error) {
      if (generation === session.generation) this.emit('error', error);
    } finally {
      if (generation === session.generation) this.updatingInstructions = false;
    }
  }

  list() {
    return [...this.files].flatMap(([file, lines]) => [...lines].map(([line, state]) => ({ file, line, ...state })));
  }

  async sync(file, override) {
    if (!session.connected || session.monitorOnly) return;
    const generation = session.generation;
    const revision = Symbol();
    this.revisions.set(file, revision);
    const lines = override ?? [...this.lines(file).keys()].sort((a, b) => a - b);
    try {
      const result = await session.request('setBreakpoints', { source: { path: file }, breakpoints: lines.map(line => ({ line })) });
      const current = this.files.get(file);
      if (!current || generation !== session.generation || revision !== this.revisions.get(file)) return;
      (result.breakpoints || []).forEach((item, index) => {
        const state = current.get(lines[index]);
        if (state) { state.verified = !!item.verified; state.message = item.message; state.resolvedLine = item.line; }
      });
      this.emit('changed', file);
    } catch (error) {
      if (generation !== session.generation || revision !== this.revisions.get(file)) return;
      for (const state of this.lines(file).values()) { state.verified = false; state.message = error.message; }
      this.emit('changed', file);
      session.emit('log', { level: 'error', text: `Breakpoints: ${error.message}`, time: Date.now() });
    } finally {
      if (this.revisions.get(file) === revision) this.revisions.delete(file);
    }
  }

  markAll(verified) {
    for (const [file, lines] of this.files) { for (const state of lines.values()) state.verified = verified; this.emit('changed', file); }
  }

  persist() {
    try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...this.files].map(([file, lines]) => [file, [...lines.keys()]])))); } catch { /* storage unavailable */ }
  }
}

export const breakpoints = new Breakpoints();
