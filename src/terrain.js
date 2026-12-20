// Terrain from AWS Terrain Tiles ("terrarium" PNG encoding, Web Mercator, 256 px tiles).
// height [m] = R * 256 + G + B / 256 - 32768.
// Sources (per tile: SRTM, NED, EU-DEM, GMTED2010, ETOPO1 ...), see
// https://github.com/tilezen/joerd/blob/master/docs/attribution.md

import { decodePNG } from './png.js';

export const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
export const TERRAIN_ATTRIBUTION = 'Terrain Tiles (AWS Open Data, Tilezen joerd): SRTM, NED, EU-DEM, GMTED2010, ETOPO1 and others';

const tileCache = new Map();   // url -> Promise<Float32Array>

export function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const s = Math.sin((lat * Math.PI) / 180);
  return { x: ((lon + 180) / 360) * n, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n };
}

export function decodeTerrarium(img) {
  const { width, height, channels, data } = img;
  const h = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const k = i * channels;
    h[i] = data[k] * 256 + data[k + 1] + data[k + 2] / 256 - 32768;
  }
  return h;
}

async function defaultFetch(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Terrain tile HTTP ${res.status}`);
  return res.arrayBuffer();
}

// Regular grid in local metres; bilinear sampling, clamped at the edges.
export class HeightGrid {
  constructor(x0, step, n, data, originElevation) {
    Object.assign(this, { x0, step, n, data, originElevation });
  }
  sample(x, y) {
    const n = this.n;
    let fx = (x - this.x0) / this.step, fy = (y - this.x0) / this.step;
    fx = Math.max(0, Math.min(n - 1.000001, fx)); fy = Math.max(0, Math.min(n - 1.000001, fy));
    const i = Math.floor(fx), j = Math.floor(fy), u = fx - i, v = fy - j;
    const d = this.data, k = j * n + i;
    return (d[k] * (1 - u) + d[k + 1] * u) * (1 - v) + (d[k + n] * (1 - u) + d[k + n + 1] * u) * v;
  }
  range() {
    let lo = Infinity, hi = -Infinity;
    for (const v of this.data) { if (v < lo) lo = v; if (v > hi) hi = v; }
    return [lo, hi];
  }
}

/**
 * Loads the tiles covering [-half, half]^2 (plus a margin) and resamples them into a local
 * HeightGrid relative to the elevation at the origin.
 */
export async function loadTerrain(proj, half, { z = 15, url = TERRARIUM_URL, fetchTile = defaultFetch, signal, onStatus, step } = {}) {
  const m = half + 60;
  const corners = [[-m, -m], [m, -m], [m, m], [-m, m]].map(([x, y]) => proj.inverse(x, y));
  const t = corners.map(c => lonLatToTile(c.lon, c.lat, z));
  const tx0 = Math.floor(Math.min(...t.map(p => p.x))), tx1 = Math.floor(Math.max(...t.map(p => p.x)));
  const ty0 = Math.floor(Math.min(...t.map(p => p.y))), ty1 = Math.floor(Math.max(...t.map(p => p.y)));
  const jobs = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) jobs.push([tx, ty]);
  if (jobs.length > 64) throw new Error(`Terrain area too large (${jobs.length} tiles)`);
  let done = 0;
  const tiles = new Map();
  const queue = [...jobs];
  const worker = async () => {
    while (queue.length) {
      const [tx, ty] = queue.shift();
      const u = url.replace('{z}', z).replace('{x}', tx).replace('{y}', ty);
      let p = tileCache.get(u);
      if (!p) {
        p = fetchTile(u, signal).then(decodePNG).then(decodeTerrarium);
        tileCache.set(u, p);
        p.catch(() => tileCache.delete(u));
      }
      tiles.set(`${tx}/${ty}`, await p);
      onStatus?.(`Loading terrain ${++done}/${jobs.length} tiles ...`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, worker));

  // Global pixel sampling with bilinear interpolation across tile borders.
  const px = (gx, gy) => {
    const tx = Math.floor(gx / 256), ty = Math.floor(gy / 256);
    const tile = tiles.get(`${Math.min(Math.max(tx, tx0), tx1)}/${Math.min(Math.max(ty, ty0), ty1)}`);
    const ix = Math.min(255, Math.max(0, gx - tx * 256)), iy = Math.min(255, Math.max(0, gy - ty * 256));
    return tile[iy * 256 + ix];
  };
  const sampleLL = (lat, lon) => {
    const p = lonLatToTile(lon, lat, z);
    const gx = p.x * 256 - 0.5, gy = p.y * 256 - 0.5;   // pixel centres
    const i = Math.floor(gx), j = Math.floor(gy), u = gx - i, v = gy - j;
    return (px(i, j) * (1 - u) + px(i + 1, j) * u) * (1 - v) + (px(i, j + 1) * (1 - u) + px(i + 1, j + 1) * u) * v;
  };

  const res = step ?? Math.min(4, Math.max(1, (2 * half) / 400));
  const x0 = -half - 20;
  const n = Math.ceil((2 * (half + 20)) / res) + 1;
  const data = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const ll = proj.inverse(x0 + i * res, x0 + j * res);
    data[j * n + i] = sampleLL(ll.lat, ll.lon);
  }
  const origin = sampleLL(proj.lat0, proj.lon0);
  for (let k = 0; k < data.length; k++) data[k] -= origin;
  return new HeightGrid(x0, res, n, data, origin);
}
