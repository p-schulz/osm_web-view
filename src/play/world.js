// Walkable surface heights and building blocking, rasterised from the generated meshes.
// Two height layers per cell (lowest and highest walkable surface) keep bridges and the
// roads beneath them apart: a query picks the layer closest to the current height.
// Building roofs are walkable from above (the walls block from below), and roof stairs are
// walkable on foot only (footOnly; vehicles treat them as solid). What has no ground floor
// (canopies, raised building parts, buildings over a passage way) is overhead: it blocks only
// what reaches up into it (ovLow..ovTop), so people and cars pass beneath.

const WALKABLE = new Set(['road', 'junction', 'parking', 'sidewalk', 'path', 'cycleway', 'bus_lane',
  'pedestrian_area', 'island', 'ground', 'crossing', 'landcover', 'parking_lot', 'landuse', 'landuse_paved']);
const SOLID = 1e6;   // block height of obstacles that stop everything (trunks, posts, walls)
const OB = 4;            // bucket size of the exact obstacle hash (m)
const POST_TOP = 6;      // posts and trunks stop what is less than this above their ground
const CAR_CLEAR = 0.3;   // vehicles roll over barriers lower than this (kerbs)

// Parameter of the point on segment a-b nearest (px, py), 0..1.
function segT(ax, ay, bx, by, px, py) {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  return L2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)) : 0;
}
function segDist(ax, ay, bx, by, px, py) {
  const t = segT(ax, ay, bx, by, px, py);
  return Math.hypot(ax + (bx - ax) * t - px, ay + (by - ay) * t - py);
}
// Distance from segment a-b to the rectangle [-l, l] × [-w, w] (0 when they touch).
export function segBoxDist(ax, ay, bx, by, l, w) {
  // Liang-Barsky clip: does the segment enter the rectangle?
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay;
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
    return true;
  };
  if (clip(-dx, ax + l) && clip(dx, l - ax) && clip(-dy, ay + w) && clip(dy, w - ay)) return 0;
  const toBox = (x, y) => Math.hypot(Math.max(Math.abs(x) - l, 0), Math.max(Math.abs(y) - w, 0));
  let d = Math.min(toBox(ax, ay), toBox(bx, by));
  for (const [qx, qy] of [[l, w], [l, -w], [-l, w], [-l, -w]]) d = Math.min(d, segDist(ax, ay, bx, by, qx, qy));
  return d;
}

export class WorldGrid {
  constructor(meshes, half, objects = null, features = null) {
    this.half = half;
    this.features = features;
    this.cell = Math.max(1, half / 1000);   // 1 m cells up to 2 × 2 km
    this.n = Math.ceil((2 * half) / this.cell) + 1;
    const N = this.n * this.n;
    this.top = new Float32Array(N).fill(NaN);
    this.low = new Float32Array(N).fill(NaN);
    this.block = new Float32Array(N).fill(-Infinity);
    this.ovLow = new Float32Array(N).fill(Infinity);
    this.ovTop = new Float32Array(N).fill(-Infinity);
    // Objects rasterised coarsely (posts SOLID, barriers their top), for the police navigation
    // grid only; collisions use the exact shapes in this.obs (see addObjects).
    this.objTop = new Float32Array(N).fill(-Infinity);
    this.obs = new Map(); this.obsStamp = 0;
    this.fallen = [];        // poles knocked down since the game last looked (see knockDown)
    this.pass = new Uint8Array(N);      // under a passage way (tunnel=building_passage, covered=yes)
    this.water = new Float32Array(N).fill(NaN);
    this.paved = new Uint8Array(N);
    this.footOnly = new Uint8Array(N);
    for (const m of meshes) {
      if (WALKABLE.has(m.group)) this.raster(m, /^(ground|landcover|landuse|landuse_paved)$/.test(m.group) ? true : 'paved');
      else if (m.group === 'stairs') this.rasterStairs(m);
      else if (m.group === 'building') { this.raster(m, false); this.raster(m, 'roof'); }
      else if (m.group === 'water') this.raster(m, 'water');
    }
    this.finishStairs();
    // Buildings over a passage way: overhead with about 3 m of clearance above the way.
    for (let k = 0; k < N; k++) {
      if (!this.pass[k] || !(this.block[k] > -Infinity) || this.block[k] >= SOLID) continue;
      const g = Number.isNaN(this.low[k]) ? this.top[k] : this.low[k];
      if (Number.isNaN(g)) continue;
      this.ovTop[k] = Math.max(this.ovTop[k], this.block[k]);
      this.ovLow[k] = Math.min(this.ovLow[k], g + 3);
      this.block[k] = -Infinity;
    }
    // Water without a deck above it (bridges keep their surface) is out of bounds.
    for (let k = 0; k < N; k++) if (!Number.isNaN(this.water[k]) && !this.paved[k] && !this.footOnly[k] && !(this.top[k] > this.water[k] + 0.5)) this.block[k] = SOLID;
    if (objects) this.addObjects(objects);
  }

  // Trunks, posts and furniture (circles) and barriers (thick polylines). Collisions use their
  // exact shapes, kept in a hash of OB-metre buckets; the coarse raster (objTop) only feeds the
  // police navigation grid. Barriers with a height (fences, walls, hedges) block up to their
  // top: walking never gets past them, a jump does; posts and trunks stop everything up to
  // POST_TOP above their ground.
  addObjects({ points, lines, knock }) {
    for (let i = 0; i < points.length; i += 3) this.addShape(points[i], points[i + 1], points[i], points[i + 1], points[i + 2], null);
    for (const l of lines) {
      const P = l.pts;
      for (let i = 0; i + 3 < P.length; i += 2) this.addShape(P[i], P[i + 1], P[i + 2], P[i + 3], l.w / 2, l.h ?? null);
    }
    // Lamp posts and sign posts a vehicle can run over: their circles carry the pole.
    for (const k of knock ?? []) {
      for (const sh of this.shapesIn(k.x - 0.05, k.y - 0.05, k.x + 0.05, k.y + 0.05)) {
        if (sh.ax === sh.bx && sh.ay === sh.by && Math.abs(sh.ax - k.x) < 0.02 && Math.abs(sh.ay - k.y) < 0.02 && sh.r <= 0.25) { sh.knock = k; break; }
      }
    }
    const c = this.cell;
    const mark = (x, y, r, h = null) => {
      const R = Math.max(r, c * 0.45);
      for (let yy = y - R; yy <= y + R + 1e-6; yy += c * 0.5) for (let xx = x - R; xx <= x + R + 1e-6; xx += c * 0.5) {
        if (Math.hypot(xx - x, yy - y) > R) continue;
        const k = this.idx(xx, yy);
        if (k < 0 || this.footOnly[k]) continue;                  // roof stairs stay passable
        const g = Number.isNaN(this.low[k]) ? this.top[k] : this.low[k];
        this.objTop[k] = h == null || Number.isNaN(g) ? SOLID : Math.max(this.objTop[k], g + h);
      }
    };
    for (let i = 0; i < points.length; i += 3) mark(points[i], points[i + 1], points[i + 2]);
    for (const l of lines) {
      const P = l.pts;
      for (let i = 0; i + 3 < P.length; i += 2) {
        const ax = P[i], ay = P[i + 1], bx = P[i + 2], by = P[i + 3];
        const L = Math.hypot(bx - ax, by - ay), m = Math.max(1, Math.ceil(L / (c * 0.5)));
        for (let s = 0; s <= m; s++) mark(ax + ((bx - ax) * s) / m, ay + ((by - ay) * s) / m, l.w / 2, l.h ?? null);
      }
    }
  }

  idx(x, y) {
    const i = Math.round((x + this.half) / this.cell), j = Math.round((y + this.half) / this.cell);
    if (i < 0 || j < 0 || i >= this.n || j >= this.n) return -1;
    return j * this.n + i;
  }

  // Stairs are narrow and steep: sample their treads every 0.25 m and give each touched cell
  // the mean height of its samples (no cell beside or under a flight is missed).
  rasterStairs(m) {
    const P = m.positions, I = m.indices, N = this.n * this.n;
    this.stSum ??= new Float32Array(N); this.stCnt ??= new Uint16Array(N);
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t] * 3, b = I[t + 1] * 3, d = I[t + 2] * 3;
      const ax = P[a], ay = -P[a + 2], ah = P[a + 1], bx = P[b], by = -P[b + 2], bh = P[b + 1], cx = P[d], cy = -P[d + 2], ch = P[d + 1];
      const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
      if (Math.abs(area) < 1e-6) continue;
      const ex = bx - ax, ez = P[b + 2] - P[a + 2], fx = cx - ax, fz = P[d + 2] - P[a + 2];
      const ny = ez * fx - ex * fz, len = Math.hypot(ny, (bh - ah) * fz - ez * (ch - ah), ex * (ch - ah) - (bh - ah) * fx);
      if (ny < 0.35 * len) continue;
      // A fixed lattice (cell centres of 0.25 m), so abutting treads share the samples.
      const X0 = Math.floor(Math.min(ax, bx, cx) / 0.25) * 0.25 + 0.125, Y0 = Math.floor(Math.min(ay, by, cy) / 0.25) * 0.25 + 0.125;
      for (let y = Y0; y <= Math.max(ay, by, cy); y += 0.25) for (let x = X0; x <= Math.max(ax, bx, cx); x += 0.25) {
        const w1 = ((bx - x) * (cy - y) - (cx - x) * (by - y)) / area, w2 = ((cx - x) * (ay - y) - (ax - x) * (cy - y)) / area, w3 = 1 - w1 - w2;
        if (w1 < -1e-6 || w2 < -1e-6 || w3 < -1e-6) continue;
        const k = this.idx(x, y);
        if (k < 0) continue;
        this.stSum[k] += w1 * ah + w2 * bh + w3 * ch; this.stCnt[k]++;
      }
    }
  }
  finishStairs() {
    if (!this.stCnt) return;
    for (let k = 0; k < this.stCnt.length; k++) {
      if (!this.stCnt[k]) continue;
      const h = this.stSum[k] / this.stCnt[k];
      this.footOnly[k] = 1;
      // Two layers per cell: stairs over a roof (a flight between roofs, a top landing) would
      // push the roof out between them and the ground. Inside a building the ground is out of
      // reach, so there the roof stays as the lower layer.
      const T = this.top[k], L = this.low[k];
      if (!(h <= T) && T - L > 2 && this.block[k] > -Infinity && this.block[k] < SOLID) this.low[k] = T;
      if (!(h <= this.top[k])) this.top[k] = h;
      if (!(h >= this.low[k])) this.low[k] = h;
    }
    this.stSum = this.stCnt = null;
  }

  // Upward-facing triangles; positions are three.js coordinates (x, h, -y).
  raster(m, walk) {
    const P = m.positions, I = m.indices, c = this.cell, h0 = this.half, n = this.n, tf = m.triFeature, F = this.features;
    for (let t = 0; t < I.length; t += 3) {
      const f = tf && F ? F[tf[t / 3]] : null;
      const under = walk === false && f?.under != null ? f.under : null;
      const passage = !!walk && walk !== 'water' && !!f?.tags && (f.tags.tunnel === 'building_passage' || f.tags.covered === 'yes');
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
            if (walk === 'stairs') this.footOnly[k] = 1;
            if (passage) this.pass[k] = 1;
            if (!(h <= this.top[k])) this.top[k] = h;
            if (!(h >= this.low[k])) this.low[k] = h;
          } else if (under != null) {
            if (h > this.ovTop[k]) this.ovTop[k] = h;
            if (under < this.ovLow[k]) this.ovLow[k] = under;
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

  // Interpolated surface height near ref; NaN where nothing walkable was rasterised. Only
  // neighbours on the same level as the nearest cell take part, so narrow stairs and roof
  // edges keep their height instead of blending with the ground beside them.
  height(x, y, ref = 0, climb = 1.2) {
    const c = this.cell, n = this.n;
    const fx = (x + this.half) / c, fy = (y + this.half) / c;
    const i = Math.floor(fx), j = Math.floor(fy), u = fx - i, v = fy - j;
    // Stairs rise about 0.8 m per cell: between stair cells the surface is interpolated
    // across larger steps, so it reads as the ramp it is.
    const k0 = this.idx(x, y), f0 = k0 >= 0 && this.footOnly[k0] === 1, h0 = k0 >= 0 ? this.cellH(k0, ref, f0 ? climb + 0.9 : climb) : NaN;
    let s = 0, w = 0;
    for (const [di, dj, ww] of [[0, 0, (1 - u) * (1 - v)], [1, 0, u * (1 - v)], [0, 1, (1 - u) * v], [1, 1, u * v]]) {
      const ii = i + di, jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= n || jj >= n || ww <= 0) continue;
      const k = jj * n + ii, fk = this.footOnly[k] === 1;
      const h = this.cellH(k, ref, fk || f0 ? climb + 0.9 : climb);
      if (Number.isNaN(h) || (!Number.isNaN(h0) && Math.abs(h - h0) > (fk && f0 ? 1.7 : 0.8))) continue;
      s += h * ww; w += ww;
    }
    return w > 0 ? s / w : h0;
  }

  // A segment (a circle when a = b) of radius r; h: its top above the ground (null: a post).
  addShape(ax, ay, bx, by, r, h) {
    const sh = { ax, ay, bx, by, r, h, q: 0 };
    const i0 = Math.floor((Math.min(ax, bx) - r) / OB), i1 = Math.floor((Math.max(ax, bx) + r) / OB);
    const j0 = Math.floor((Math.min(ay, by) - r) / OB), j1 = Math.floor((Math.max(ay, by) + r) / OB);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const key = i * 65536 + j;
      let b = this.obs.get(key);
      if (!b) this.obs.set(key, b = []);
      b.push(sh);
    }
  }
  // Shapes whose buckets meet the box [x0, x1] × [y0, y1], each once per call.
  *shapesIn(x0, y0, x1, y1) {
    const stamp = ++this.obsStamp;
    for (let i = Math.floor(x0 / OB); i <= Math.floor(x1 / OB); i++) for (let j = Math.floor(y0 / OB); j <= Math.floor(y1 / OB); j++) {
      const b = this.obs.get(i * 65536 + j);
      if (b) for (const sh of b) if (sh.q !== stamp) { sh.q = stamp; yield sh; }
    }
  }
  // Ground at (x, y): the lower layer (objects stand on the ground, not on bridges).
  ground(x, y) {
    const k = this.idx(x, y);
    if (k < 0) return NaN;
    return Number.isNaN(this.low[k]) ? this.top[k] : this.low[k];
  }
  // Does a shape stop something at height h touching it at (x, y)? Posts stop everything up to
  // POST_TOP above their ground, barriers up to their top (`clear`: what may pass above it).
  stops(sh, x, y, h, clear) {
    const g = this.ground(x, y);
    if (Number.isNaN(g)) return true;
    return sh.h == null ? h < g + POST_TOP : g + sh.h > h + clear;
  }
  // An object within rad of the point (x, y) that stops something at height h.
  objectAt(x, y, h, rad, clear = 0.02) {
    const k = this.idx(x, y);
    if (k >= 0 && this.footOnly[k] && h > this.ground(x, y) + 1) return false;   // on roof stairs: passable
    for (const sh of this.shapesIn(x - rad, y - rad, x + rad, y + rad)) {
      if (sh.gone) continue;
      if (segDist(sh.ax, sh.ay, sh.bx, sh.by, x, y) < sh.r + rad && this.stops(sh, x, y, h, clear)) return true;
    }
    return false;
  }

  // Inside a building or against a wall (the obstacle is clearly above the feet; parapets
  // of 0.7 m can be stepped over), or within rad of an object.
  // head: the height the body reaches above h (overhead things lower than that block);
  // step: what can be stepped over on foot (in the air the feet must clear the edge).
  blocked(x, y, h, head = 1.9, step = 0.8, rad = 0.25) {
    return this.cellBlocked(x, y, h, head, step) || this.objectAt(x, y, h, rad);
  }
  cellBlocked(x, y, h, head = 1.9, step = 0.8) {
    if (Math.abs(x) > this.half - 0.5 || Math.abs(y) > this.half - 0.5) return true;
    const k = this.idx(x, y);
    return k >= 0 && (this.block[k] > h + step || (this.ovTop[k] > h + step && this.ovLow[k] < h + head));
  }
  // For vehicles (H: their height) at one point: also stairs above the wheels; objects within rad.
  blockedCar(x, y, h, H = 2.0, rad = 0.1) {
    return this.cellBlockedCar(x, y, h, H) || this.objectAt(x, y, h, rad, CAR_CLEAR);
  }
  cellBlockedCar(x, y, h, H = 2.0) {
    if (this.cellBlocked(x, y, h, H + 0.2)) return true;
    const k = this.idx(x, y);
    // Stairs and catwalks block between the wheels' top and the roof (high catwalks span over).
    return k >= 0 && this.footOnly[k] === 1 && this.top[k] > h + 0.4 && this.top[k] < h + H + 0.6;
  }
  // A vehicle body {x, y, yaw, L, W} at height h: buildings, stairs and water along its outline
  // (every metre or less), objects against the exact rectangle. With `smash` (an array), poles
  // that can be knocked down do not block: they are collected there instead.
  carBlocked(x, y, yaw, L, W, h, H = 2.0, smash = null) {
    const cx = Math.cos(yaw), cy = Math.sin(yaw), l = L / 2, w = W / 2;
    const nl = Math.max(2, Math.ceil(L / 0.9)), nw = Math.max(2, Math.ceil(W / 0.9));
    const at = (a, b) => this.cellBlockedCar(x + a * cx - b * cy, y + a * cy + b * cx, h, H);
    for (let i = 0; i <= nl; i++) { const a = -l + (L * i) / nl; if (at(a, w) || at(a, -w)) return true; }
    for (let i = 1; i < nw; i++) { const b = -w + (W * i) / nw; if (at(l, b) || at(-l, b)) return true; }
    const R = Math.hypot(l, w);
    for (const sh of this.shapesIn(x - R, y - R, x + R, y + R)) {
      if (sh.gone) continue;
      // The shape in the body's frame, then its distance to the rectangle.
      const ax = (sh.ax - x) * cx + (sh.ay - y) * cy, ay = -(sh.ax - x) * cy + (sh.ay - y) * cx;
      const bx = (sh.bx - x) * cx + (sh.by - y) * cy, by = -(sh.bx - x) * cy + (sh.by - y) * cx;
      if (segBoxDist(ax, ay, bx, by, l, w) >= sh.r) continue;
      // Where it touches: the point of the shape nearest the body's centre.
      const t = segT(sh.ax, sh.ay, sh.bx, sh.by, x, y), px = sh.ax + (sh.bx - sh.ax) * t, py = sh.ay + (sh.by - sh.ay) * t;
      const k = this.idx(px, py);
      if (k >= 0 && this.footOnly[k] && h > this.ground(px, py) + 1) continue;
      if (!this.stops(sh, px, py, h, CAR_CLEAR)) continue;
      if (smash && sh.knock) { smash.push(sh); continue; }
      return true;
    }
    return false;
  }
  // A pole run over (or blown away): it stops blocking, and the game draws it falling along
  // (vx, vy). Returns false when it was already down.
  knockDown(sh, vx, vy, speed) {
    if (sh.gone || !sh.knock) return false;
    sh.gone = true;
    this.fallen.push({ ...sh.knock, vx, vy, speed });
    return true;
  }
  // Poles within r of (x, y) (a blast), pushed away from the centre.
  knockNear(x, y, r, speed = 8) {
    let n = 0;
    for (const sh of this.shapesIn(x - r, y - r, x + r, y + r)) {
      if (!sh.knock || sh.gone) continue;
      const dx = sh.ax - x, dy = sh.ay - y, d = Math.hypot(dx, dy);
      if (d < r && this.knockDown(sh, dx / (d || 1), dy / (d || 1), speed)) n++;
    }
    return n;
  }
}
