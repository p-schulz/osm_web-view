// Generation engine: runs parsing, network building and mesh generation in a module Web
// Worker, with the same code on the main thread as a fallback (old browsers, workers blocked).

import { parseOSMText } from './osm.js';
import { buildNetwork } from './network.js';
import { generate, networkJSON } from './generator.js';
import { HeightGrid } from './terrain.js';

// Shared core, used by the worker and by the fallback.
export function createCore() {
  let data = null, terrain = null, terrainKey = null, net = null;
  return {
    setData({ raw, hasBuildings }) {
      data = parseOSMText(raw);
      if (hasBuildings) data.hasBuildings = true;
      return { nodes: data.nodes.size, ways: data.ways.length };
    },
    setTerrain(t) {
      if (!t) { terrain = null; terrainKey = null; return; }
      if (t.key === terrainKey) return;
      terrain = new HeightGrid(t.x0, t.step, t.n, t.data, t.originElevation);
      terrainKey = t.key;
    },
    build(opts, useTerrain, progress) {
      progress?.('Building road network ...');
      net = buildNetwork(data, opts, useTerrain ? terrain : null);
      progress?.('Generating meshes ...');
      const result = generate(net, opts);
      return result;
    },
    network(origin) { return net ? networkJSON(net, origin) : null; },
  };
}

export class Engine {
  constructor({ onProgress } = {}) {
    this.onProgress = onProgress;
    this.seq = 0;
    this.pending = new Map();
    this.terrainSent = null;
    try {
      this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = e => this.receive(e.data);
      this.worker.onerror = e => { e.preventDefault?.(); console.warn('Worker unavailable, generating on the main thread.', e.message ?? ''); this.fallback(); };
    } catch {
      this.fallback();
    }
  }

  static uid = 0;

  get mode() { return this.worker ? 'worker' : 'main thread'; }

  // Switch to the main thread and replay what the worker did not answer.
  fallback() {
    if (this.core) return;
    this.worker?.terminate();
    this.worker = null;
    this.core = createCore();
    if (this.lastData) this.core.setData(this.lastData);
    const waiting = [...this.pending.entries()].sort((a, b) => a[0] - b[0]);
    this.pending.clear();
    for (const [, p] of waiting) {
      try { p.resolve(this.runCore(p.type, p.payload)); } catch (err) { p.reject(err); }
    }
  }

  runCore(type, payload) {
    if (type === 'setData') return { nodes: 0 };   // already applied from lastData
    if (type === 'network') return this.core.network(payload.origin);
    const g = this.lastTerrain;
    if (payload.useTerrain && g) this.core.setTerrain({ key: 'main', x0: g.x0, step: g.step, n: g.n, originElevation: g.originElevation, data: g.data });
    return this.core.build(payload.opts, payload.useTerrain, this.onProgress);
  }

  receive(msg) {
    if (msg.type === 'progress') { if (msg.id === this.seq) this.onProgress?.(msg.text); return; }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.type === 'error') p.reject(new Error(msg.message));
    else p.resolve(msg.result);
  }

  call(type, payload, transfer = []) {
    const id = ++this.seq;
    if (this.core) {
      return new Promise(r => setTimeout(r, 0)).then(() => this.runCore(type, payload));
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { type, payload, resolve, reject });
      this.worker.postMessage({ id, type, ...payload }, transfer);
    });
  }

  async setData(d) {
    this.lastData = d;
    if (this.core) return this.core.setData(d);
    return this.call('setData', { data: d });
  }

  // terrain: HeightGrid or null. Resolves to {meshes, features, stats}, or null if a newer
  // request was made meanwhile (the caller drops stale results).
  async build(opts, terrain) {
    this.lastTerrain = terrain;
    let terrainMsg = null, transfer = [];
    if (terrain && this.worker) {
      const key = terrain.uid ??= ++Engine.uid;   // identity of the grid object
      if (this.terrainSent !== key) {
        terrainMsg = { key, x0: terrain.x0, step: terrain.step, n: terrain.n, originElevation: terrain.originElevation, data: new Float32Array(terrain.data) };
        transfer = [terrainMsg.data.buffer];
        this.terrainSent = key;
      }
    }
    const id = this.seq + 1;
    const res = await this.call('build', { opts, terrain: terrainMsg, useTerrain: !!terrain }, transfer);
    return id === this.seq ? res : null;
  }

  async network(origin) { return this.call('network', { origin }); }
}
