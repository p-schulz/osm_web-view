// Reproducible bundles: raw OSM data + terrain height grid + origin, extent and settings in
// one gzip-compressed JSON file (*.osmmesh.json.gz). Loading a bundle rebuilds the identical
// mesh without network access.

import { HeightGrid } from './terrain.js';

export const BUNDLE_FORMAT = 'osm-mesh-bundle';

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// Float32 little-endian samples, row-major (y rows, x columns), metres relative to the origin.
export function gridToJSON(g) {
  const le = new Uint8Array(new Float32Array(g.data).buffer);
  return { x0: g.x0, step: g.step, n: g.n, originElevation: g.originElevation, encoding: 'float32le-base64', data: toB64(le) };
}
export function gridFromJSON(o) {
  const b = fromB64(o.data);
  return new HeightGrid(o.x0, o.step, o.n, new Float32Array(b.buffer, b.byteOffset, b.length / 4), o.originElevation);
}

async function pipe(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function makeBundle({ raw, rawType, origin, half, dataCenter, dataHalf, countryCode, settings, terrain, attribution, hasBuildings = false }) {
  const doc = {
    format: BUNDLE_FORMAT, version: 1,
    created: new Date().toISOString(),
    origin, half, dataCenter, dataHalf, countryCode, settings, hasBuildings,
    attribution,
    osm: { type: rawType === 'json' ? 'overpass-json' : 'osm-xml', text: raw },
    terrain: terrain ? gridToJSON(terrain) : null,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(doc));
  return new Blob([await pipe(bytes, new CompressionStream('gzip'))], { type: 'application/gzip' });
}

// Accepts a bundle (gzip or plain JSON), gzip-compressed OSM files, or plain OSM text.
export async function readInput(arrayBuffer) {
  let bytes = new Uint8Array(arrayBuffer);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await pipe(bytes, new DecompressionStream('gzip'));
  const text = new TextDecoder().decode(bytes);
  const head = text.slice(0, 200);
  if (head.trimStart()[0] === '{' && head.includes(BUNDLE_FORMAT)) {
    const doc = JSON.parse(text);
    if (doc.format !== BUNDLE_FORMAT) throw new Error('Unknown bundle format');
    return { kind: 'bundle', doc, terrain: doc.terrain ? gridFromJSON(doc.terrain) : null };
  }
  return { kind: 'text', text };
}
