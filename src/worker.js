// Module worker: owns the parsed OSM data, the terrain grid and the last network.

import { createCore } from './engine.js';

const core = createCore();

self.onmessage = e => {
  const { id, type } = e.data;
  try {
    if (type === 'setData') {
      self.postMessage({ id, type: 'done', result: core.setData(e.data.data) });
    } else if (type === 'build') {
      if (e.data.terrain) core.setTerrain(e.data.terrain);
      const result = core.build(e.data.opts, e.data.useTerrain, text => self.postMessage({ id, type: 'progress', text }));
      const transfer = result.meshes.flatMap(m => [m.positions.buffer, m.uvs.buffer, m.indices.buffer, m.triFeature.buffer]);
      self.postMessage({ id, type: 'done', result }, transfer);
    } else if (type === 'network') {
      self.postMessage({ id, type: 'done', result: core.network(e.data.origin) });
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: err.message });
  }
};
