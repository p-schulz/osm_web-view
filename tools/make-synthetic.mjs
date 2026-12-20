// Writes the synthetic test network as Overpass JSON (tests/fixtures/synthetic.json).
import { writeFileSync } from 'node:fs';
import { syntheticOSM } from '../tests/synthetic.mjs';
const { nodes, ways, relations, buildings } = syntheticOSM();
const elements = [
  ...[...nodes].map(([id, n]) => ({ type: 'node', id, lat: n.lat, lon: n.lon, ...(n.tags ? { tags: n.tags } : {}) })),
  ...ways.map(w => ({ type: 'way', id: w.id, nodes: w.nodes, tags: w.tags })),
  ...relations.map(r => ({ type: 'relation', id: r.id, members: r.members, tags: r.tags })),
  ...buildings.map((b, i) => ({ type: 'way', id: 900000 + i, center: { lat: b.lat, lon: b.lon } })),
];
writeFileSync(new URL('../tests/fixtures/synthetic.json', import.meta.url), JSON.stringify({ version: 0.6, elements }));
console.log('wrote', elements.length, 'elements');
