// Walkable surface heights and building blocking, rasterised from the generated meshes.
// Two height layers per cell (lowest and highest walkable surface) keep bridges and the
// roads beneath them apart: a query picks the layer closest to the current height.

const WALKABLE = new Set(['road', 'junction', 'parking', 'sidewalk', 'path', 'cycleway', 'bus_lane',
  'pedestrian_area', 'island', 'ground', 'crossing', 'landcover', 'parking_lot', 'landuse', 'landuse_paved']);
const SOLID = 1e6;   // block height of obstacles that stop everything (trunks, posts, walls)

export class WorldGrid {
  constructor(meshes, half, objects = null) {
    this.half = half;
    this.cell = Math.max(1, half / 600);
    this.n = Math.ceil((2 * half) / this.cell) + 1;
    const N = this.n * this.n;
    this.top = new Float32Array(N).fill(NaN);
    this.low = new Float32Array(N).fill(NaN);
    this.block = new Float32Array(N).fill(-Infinity);
    this.water = new Float32Array(N).fill(NaN);
    this.paved = new Uint8Array(N);
    for (const m of meshes) {
      if (WALKABLE.has(m.group)) this.raster(m, /^(ground|landcover|landuse|landuse_paved)$/.test(m.group) ? true : 'paved');
      else if (m.group === 'building') this.raster(m, false);
      else if (m.group === 'water') this.raster(m, 'water');
    }
    // Water without a deck above it (bridges keep their surface) is out of bounds.
    for (let k = 0; k < N; k++) if (!Number.isNaN(this.water[k]) && !this.paved[k] && !(this.top[k] > this.water[k] + 0.5)) this.block[k] = SOLID;
    if (objects) this.addObjects(objects);
  }

  // Trunks, posts and furniture (circles) and barriers (thick polylines) block their cells.
  addObjects({ points, lines }) {
    const c = this.cell;
    const mark = (x, y, r) => {
      const R = Math.max(r, c * 0.45);
      for (let yy = y - R; yy <= y + R + 1e-6; yy += c * 0.5) for (let xx = x - R; xx <= x + R + 1e-6; xx += c * 0.5) {
        if (Math.hypot(xx - x, yy - y) > R) continue;
        const k = this.idx(xx, yy);
        if (k >= 0) this.block[k] = SOLID;
      }
    };
    for (let i = 0; i < points.length; i += 3) mark(points[i], points[i + 1], points[i + 2]);
    for (const l of lines) {
      const P = l.pts;
      for (let i = 0; i + 3 < P.length; i += 2) {
        const ax = P[i], ay = P[i + 1], bx = P[i + 2], by = P[i + 3];
        const L = Math.hypot(bx - ax, by - ay), m = Math.max(1, Math.ceil(L / (c * 0.5)));
        for (let s = 0; s <= m; s++) mark(ax + ((bx - ax) * s) / m, ay + ((by - ay) * s) / m, l.w / 2);
      }
    }
  }

  idx(x, y) {
    const i = Math.round((x + this.half) / this.cell), j = Math.round((y + this.half) / this.cell);
    if (i < 0 || j < 0 || i >= this.n || j >= this.n) return -1;
    return j * this.n + i;
  }

  // Upward-facing triangles; positions are three.js coordinates (x, h, -y).
  raster(m, walk) {
    const P = m.positions, I = m.indices, c = this.cell, h0 = this.half, n = this.n;
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t] * 3, b = I[t + 1] * 3, d = I[t + 2] * 3;
      const ax = P[a], ay = -P[a + 2], ah = P[a + 1];
      const bx = P[b], by = -P[b + 2], bh = P[b + 1];
      const cx = P[d], cy = -P[d + 2], ch = P[d + 1];
      const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
      if (Math.abs(area) < 1e-6) continue;
      // Upward in ENU: three.js normal y > 0 means counter-clockwise seen from above in (x, -z).
      const ex = bx - ax, ez = P[b + 2] - P[a + 2], fx = cx - ax, fz = P[d + 2] - P[a + 2];
      const ny = ez * fx - ex * fz;
      const len = Math.hypot(ny, (bh - ah) * fz - ez * (ch - ah), ex * (ch - ah) - (bh - ah) * fx);
      if (ny < 0.35 * len) continue;
      const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) + h0) / c)), i1 = Math.min(n - 1, Math.floor((Math.max(ax, bx, cx) + h0) / c));
      const j0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) + h0) / c)), j1 = Math.min(n - 1, Math.floor((Math.max(ay, by, cy) + h0) / c));
      for (let j = j0; j <= j1; j++) {
        const y = j * c - h0;
        for (let i = i0; i <= i1; i++) {
          const x = i * c - h0;
          const w1 = ((bx - x) * (cy - y) - (cx - x) * (by - y)) / area;
          const w2 = ((cx - x) * (ay - y) - (ax - x) * (cy - y)) / area;
          const w3 = 1 - w1 - w2;
          if (w1 < -1e-6 || w2 < -1e-6 || w3 < -1e-6) continue;
          const h = w1 * ah + w2 * bh + w3 * ch, k = j * n + i;
          if (walk === 'water') { if (!(h <= this.water[k])) this.water[k] = h; }
          else if (walk) {
            if (walk === 'paved') this.paved[k] = 1;
            if (!(h <= this.top[k])) this.top[k] = h;
            if (!(h >= this.low[k])) this.low[k] = h;
          } else if (h > this.block[k]) this.block[k] = h;
        }
      }
    }
  }

  // Layer of one cell nearest to the reference height (stepping up at most `climb`).
  cellH(k, ref, climb) {
    const t = this.top[k], l = this.low[k];
    if (Number.isNaN(t)) return NaN;
    if (t - l < 2) return t;
    const okT = t <= ref + climb, okL = l <= ref + climb;
    if (okT && okL) return Math.abs(t - ref) < Math.abs(l - ref) ? t : l;
    return okL ? l : t;
  }

  // Interpolated surface height near ref; NaN where nothing walkable was rasterised.
  height(x, y, ref = 0, climb = 1.2) {
    const c = this.cell, n = this.n;
    const fx = (x + this.half) / c, fy = (y + this.half) / c;
    const i = Math.floor(fx), j = Math.floor(fy), u = fx - i, v = fy - j;
    let s = 0, w = 0;
    for (const [di, dj, ww] of [[0, 0, (1 - u) * (1 - v)], [1, 0, u * (1 - v)], [0, 1, (1 - u) * v], [1, 1, u * v]]) {
      const ii = i + di, jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= n || jj >= n || ww <= 0) continue;
      const h = this.cellH(jj * n + ii, ref, climb);
      if (Number.isNaN(h)) continue;
      s += h * ww; w += ww;
    }
    return w > 0 ? s / w : NaN;
  }

  // Inside a building (its roof is clearly above the feet).
  blocked(x, y, h) {
    if (Math.abs(x) > this.half - 0.5 || Math.abs(y) > this.half - 0.5) return true;
    const k = this.idx(x, y);
    return k >= 0 && this.block[k] > h + 0.6;
  }
}
