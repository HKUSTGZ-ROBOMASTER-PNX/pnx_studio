// Renderer-side session controller: connection lifecycle, debug state,
// variable catalog and sample fan-out. Views talk to the target only via this module.
import { MAX_CHANNELS, planSubscriptions } from './lib/subscriptions.js';
import { Emitter } from './lib/emitter.js';

const host = window.host;

function targetStateName(targetState) {
  if (!targetState) return 'unknown';
  return typeof targetState === 'string' ? targetState : Object.keys(targetState)[0];
}

class Session extends Emitter {
  constructor() {
    super();
    /** 'disconnected' | 'connecting' | 'running' | 'halted' */
    this.status = 'disconnected';
    this.options = null;
    this.catalog = [];
    this.index = new Map();
    this.coreState = null;
    this.frame = null;
    this.stopId = 0;
    this.generation = 0;
    this.frameRequest = 0;
    this.subscribers = new Map();
    this.syncTimer = null;
    this.recentSamples = new Map();
    this.subscriptionKey = null;
    this.plan = null;
    host.session.onDap(message => this.onDap(message));
    host.session.onSamples(batches => {
      if (!this.connected) return;
      const now = performance.now();
      for (const batch of batches) {
        if (!batch.sampleCount || (batch.sessionId && this.coreState?.sessionId && batch.sessionId !== this.coreState.sessionId)) continue;
        if (batch.programGeneration != null && this.coreState?.programGeneration != null && batch.programGeneration !== this.coreState.programGeneration) continue;
        const width = batch.channelIds.length;
        const base = (batch.sampleCount - 1) * width;
        for (let c = 0; c < width; c++) {
          this.recentSamples.set(batch.channelIds[c], { value: batch.values[base + c], time: now });
        }
        this.emit('samples', batch);
      }
    });
    host.session.onGap?.(count => {
      this.recentSamples.clear();
      this.emit('gap', count);
      this.emit('log', { level: 'warn', text: 'Display skipped ' + count + ' sample batches', time: Date.now() });
    });
    host.session.onLog(entry => this.emit('log', entry));
    host.session.onClosed(({ message, sessionId }) => {
      if (this.status === 'disconnected' || (sessionId && sessionId !== this.coreState?.sessionId)) return;
      this.reset();
      this.emit('log', { level: 'warn', text: message, time: Date.now() });
    });
  }

  /** A browser tab opened (or refreshed) while the backend already has a target attached. */
  async adoptExisting() {
    const generation = this.generation;
    try {
      const existing = await host.session.describe?.();
      if (!existing || generation !== this.generation || this.status !== 'disconnected') return;
      const state = await host.session.request('studio/getState', {});
      if (generation !== this.generation || (existing.id && existing.id !== state.sessionId)) return;
      this.options = existing.options;
      this.setCatalog(existing.catalog);
      this.applyCoreState(state);
      this.emit('connected', this.options);
      this.syncSubscriptions();
      if (this.halted) this.markStopped({ reason: 'entry' });
    } catch (error) { console.warn('could not adopt running session:', error); }
  }

  get connected() { return this.status === 'running' || this.status === 'halted'; }
  get halted() { return this.status === 'halted'; }
  get monitorOnly() { return this.options?.mode === 'monitor'; }

  setStatus(status) {
    if (this.status === status) return;
    this.recentSamples.clear();
    this.status = status;
    this.emit('status', status);
  }

  reset() {
    this.generation++;
    this.frameRequest++;
    clearTimeout(this.syncTimer);
    this.subscriptionKey = null;
    this.plan = null;
    this.options = null;
    this.catalog = [];
    this.index.clear();
    this.coreState = null;
    this.frame = null;
    this.setStatus('disconnected');
    this.emit('catalog', []);
  }

  async connect(options) {
    // Set before starting: DAP events (stopped/continued) arrive while start() is pending.
    const generation = ++this.generation;
    this.frameRequest++;
    clearTimeout(this.syncTimer);
    this.subscriptionKey = null;
    this.plan = null;
    this.coreState = this.frame = null;
    this.catalog = [];
    this.index.clear();
    this.options = options;
    this.setStatus('connecting');
    try {
      const result = await host.session.start(options);
      if (generation !== this.generation) throw new Error('Connection cancelled');
      this.setCatalog(result.catalog);
      this.applyCoreState(result.state);
      this.emit('connected', options);
      this.syncSubscriptions();
      if (this.halted) this.markStopped({ reason: 'entry' });
      return result;
    } catch (error) {
      if (generation === this.generation) this.reset();
      throw error;
    }
  }

  async disconnect() {
    const generation = ++this.generation;
    await host.session.stop().catch(() => {});
    if (this.generation === generation) this.reset();
  }

  request(command, args, timeoutMs) { return host.session.request(command, args, timeoutMs); }

  async debug(command) {
    if (!this.connected) return;
    if (this.monitorOnly) throw new Error('Monitor-only session: reconnect in Debug mode to control the target');
    await host.session.debug(command);
  }

  setCatalog(variables) {
    this.recentSamples.clear();
    this.catalog = variables || [];
    this.index.clear();
    const walk = items => { for (const item of items) { this.index.set(item.id, item); if (item.expression) this.index.set(item.expression, item); walk(item.children || []); } };
    walk(this.catalog);
    this.emit('catalog', this.catalog);
  }

  variable(id) { return this.index.get(id); }

  onDap({ event, body, studioSessionId }) {
    if (!this.options || (studioSessionId && this.coreState?.sessionId && studioSessionId !== this.coreState.sessionId)) return;
    switch (event) {
      case 'studio.state': this.applyCoreState(body); break;
      case 'studio.catalog':
        if (body.reason === 'flash') {
          // The plugin-level DAP flash request retains the transport but
          // invalidates addresses and subscriptions exactly like a reconnect.
          this.generation++;
          this.frameRequest++;
          this.subscriptionKey = this.frame = this.plan = null;
          this.options = { ...this.options, elf: body.programBinary, flash: false };
          this.setStatus('connecting');
          this.setCatalog(body.variables);
          if (body.state) this.applyCoreState(body.state);
          else this.setStatus('halted');
          this.emit('connected', this.options);
          this.syncSubscriptions();
        } else this.setCatalog(body.variables);
        break;
      case 'stopped': this.markStopped(body); break;
      case 'continued':
        this.frame = null;
        this.setStatus('running');
        this.emit('continued', body);
        this.emit('frame', null);
        break;
      default: break;
    }
    this.emit('dap', { event, body });
  }

  applyCoreState(state) {
    if (!state) return;
    if (state.sessionId && state.sessionId === this.coreState?.sessionId && state.revision < this.coreState.revision) return;
    this.coreState = state;
    const name = targetStateName(state.targetState);
    if (name === 'halted' && this.status !== 'halted') {
      // The adapter normally follows with a DAP `stopped` event; only synthesize
      // one if it does not arrive (e.g. attaching to an already halted core).
      this.setStatus('halted');
      const stopId = this.stopId;
      setTimeout(() => {
        if (this.stopId === stopId && this.halted && state.sessionId === this.coreState?.sessionId) this.markStopped({ reason: state.targetState.halted?.reason });
      }, 200);
    } else if ((name === 'running' || name === 'sleeping') && this.status !== 'running') {
      this.frame = null;
      this.setStatus('running');
      this.emit('frame', null);
    }
    this.emit('coreState', state);
  }

  markStopped(body) {
    this.setStatus('halted');
    this.stopId++;
    this.frame = null;
    this.emit('stopped', body);
    this.refreshFrame();
  }

  async refreshFrame() {
    const request = ++this.frameRequest;
    try {
      const trace = await this.request('stackTrace', { threadId: 1, startFrame: 0, levels: 64 });
      if (request !== this.frameRequest || !this.halted) return;
      this.frame = trace.stackFrames?.[0] || null;
      this.emit('frame', this.frame, trace.stackFrames || []);
      this.emit('stack', trace.stackFrames || []);
    } catch (error) {
      if (request !== this.frameRequest || !this.halted) return;
      this.emit('log', { level: 'warn', text: `Stack trace: ${error.message}`, time: Date.now() });
    }
  }

  /**
   * Each consumer (plot, recorder plugin, …) declares the channel ids it needs;
   * merge duplicate channels while preserving synchronous groups.
   */
  setSubscription(owner, ids, rate = 1000) {
    if (!ids?.length) this.subscribers.delete(owner);
    else this.subscribers.set(owner, { ids: [...ids], rate });
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => this.syncSubscriptions(), 60);
  }

  canSubscribe(owner, ids) {
    const all = new Set();
    const add = key => {
      const item = this.variable(key);
      if (!item?.children?.length && (item || !this.connected)) all.add(item?.id || key);
    };
    for (const [id, consumer] of this.subscribers) if (id !== owner) consumer.ids.forEach(add);
    ids.forEach(add);
    if (all.size <= MAX_CHANNELS) return true;
    this.emit('subscriptionError', { count: all.size, limit: MAX_CHANNELS });
    return false;
  }

  async syncSubscriptions() {
    if (!this.connected) return;
    clearTimeout(this.syncTimer);
    const mixed = !this.options?.adapter || this.options.adapter === 'builtin';
    const plan = planSubscriptions(this.subscribers.values(), this.index, { mixed });
    const generation = this.generation;
    const { ids, rate, backgroundIds, backgroundRate } = plan;
    const key = JSON.stringify(plan);
    if (key === this.subscriptionKey) return;
    if (ids.length + backgroundIds.length > MAX_CHANNELS) {
      this.emit('subscriptionError', { count: ids.length + backgroundIds.length, limit: MAX_CHANNELS });
      this.subscriptionKey = null;
      this.plan = null;
      await host.session.subscribe([], 1, [], 1).catch(() => {});
      return;
    }
    this.subscriptionKey = key;
    try {
      await host.session.subscribe(ids, rate, backgroundIds, backgroundRate);
      if (generation === this.generation && this.subscriptionKey === key) {
        this.plan = plan;
        this.emit('subscriptions', plan);
      }
    } catch (error) {
      if (generation !== this.generation || this.subscriptionKey !== key) return;
      this.subscriptionKey = null;
      this.emit('log', { level: 'error', text: `Subscribe: ${error.message}`, time: Date.now() });
    }
  }

  // Watches may share a channel with a running plot. Fall back to an actual
  // read for unsampled, stale or halted values. Never use this for writes.
  async watchValues(ids, maxAgeMs) {
    const result = new Map();
    const missing = [];
    const now = performance.now();
    for (const id of ids) {
      const sample = this.status === 'running' && this.recentSamples.get(id);
      if (sample && now - sample.time <= maxAgeMs) result.set(id, sample.value);
      else missing.push(id);
    }
    if (missing.length) for (const [id, value] of await this.readValues(missing)) result.set(id, value);
    return result;
  }

  async readValues(ids) {
    if (!this.connected || !ids.length) return new Map();
    const result = await this.request('studio/readValues', { ids });
    return new Map((result.values || []).map(item => [item.id, item.value]));
  }

  async readMemory(address, count) {
    const result = await this.request('readMemory', { memoryReference: `0x${address.toString(16)}`, count });
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(result.data || '');
    const binary = atob(result.data || '');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async writeMemory(address, bytes) {
    if (bytes.toBase64) return this.request('writeMemory', { memoryReference: `0x${address.toString(16)}`, data: bytes.toBase64() });
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return this.request('writeMemory', { memoryReference: `0x${address.toString(16)}`, data: btoa(binary) });
  }
}

export const session = new Session();
export { targetStateName };
