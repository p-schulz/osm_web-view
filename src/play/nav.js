// Coarse navigation grid for free-roam agents (police cars, officers): 2 m cells, free where
// the world grid has a surface and nothing blocks it (buildings, trunks, posts, cars parked at
// the curb). Lanes are cheapest, other paved ground costs more and open ground most, so
// pursuers keep to the streets. A* with 8 neighbours, line-of-sight smoothing of the result.
// clear(..., road) also asks for a straight line that stays on the lanes.

export class NavGrid {
  // extra: { paths: traffic lane paths (flat x, y, h), parked: [{x, y, yaw, L, W}] }
  constructor(world, extra = {}, cell = 2) {
    this.world = world;
    this.cell = cell;
    this.half = world.half;
    this.n = Math.ceil((2 * world.half) / cell);
    const n = this.n, N = n * n;
    this.cost = new Uint8Array(N);       // 0 blocked, 1 lane, 3 paved, 6 open ground
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = (i + 0.5) * cell - this.half, y = (j + 0.5) * cell - this.half;
      let free = 0, paved = 0;
      for (const [dx, dy] of [[0, 0], [-0.6, -0.6], [0.6, -0.6], [-0.6, 0.6], [0.6, 0.6]]) {
        const k = world.idx(x + dx * cell, y + dy * cell);
        if (k < 0 || (world.footOnly?.[k] && world.top[k] - world.low[k] < 4.5)) continue;   // stairs; catwalks high above are no obstacle
        const h = world.top[k];
        const g = Math.min(h, world.low[k]);
        if (Number.isNaN(h) || world.block[k] > g + 0.6 || world.objTop[k] > g || (world.ovTop[k] > g + 0.6 && world.ovLow[k] < g + 2.2)) continue;
        free++;
        if (world.paved[k]) paved++;
      }
      this.cost[j * n + i] = free >= 4 ? (paved >= 3 ? 3 : 6) : 0;
    }
    // Lanes (cells within 1.6 m of a lane centreline).
    for (const P of extra.paths ?? []) {
      const q = P.pts;
      for (let k = 0; k + 3 < q.length; k += 3) {
        const ax = q[k], ay = q[k + 1], bx = q[k + 3], by = q[k + 4], L = Math.hypot(bx - ax, by - ay), m = Math.max(1, Math.ceil(L / (cell * 0.5)));
        for (let s = 0; s <= m; s++) {
          const x = ax + ((bx - ax) * s) / m, y = ay + ((by - ay) * s) / m;
          for (const [dx, dy] of [[0, 0], [1.6, 0], [-1.6, 0], [0, 1.6], [0, -1.6]]) { const c = this.cellOf(x + dx, y + dy); if (c >= 0 && this.cost[c]) this.cost[c] = 1; }
        }
      }
    }
    // Cars parked at the curb block their cells.
    for (const v of extra.parked ?? []) {
      const c = Math.cos(v.yaw), s = Math.sin(v.yaw);
      for (let a = -v.L / 2; a <= v.L / 2 + 1e-6; a += v.L / 4) for (const b of [-v.W / 2 + 0.2, 0, v.W / 2 - 0.2]) {
        const k = this.cellOf(v.x + a * c - b * s, v.y + a * s + b * c);
        if (k >= 0 && this.cost[k] !== 1) this.cost[k] = 0;
      }
    }
  }
  cellOf(x, y) {
    const i = Math.floor((x + this.half) / this.cell), j = Math.floor((y + this.half) / this.cell);
    return i < 0 || j < 0 || i >= this.n || j >= this.n ? -1 : j * this.n + i;
  }
  centre(k) { return { x: ((k % this.n) + 0.5) * this.cell - this.half, y: (Math.floor(k / this.n) + 0.5) * this.cell - this.half }; }
  free(x, y) { const k = this.cellOf(x, y); return k >= 0 && this.cost[k] > 0; }
  // Nearest free cell within r cells.
  snap(x, y, r = 6) {
    const k0 = this.cellOf(x, y);
    if (k0 >= 0 && this.cost[k0]) return k0;
    const n = this.n, i0 = Math.floor((x + this.half) / this.cell), j0 = Math.floor((y + this.half) / this.cell);
    for (let d = 1; d <= r; d++) for (let dj = -d; dj <= d; dj++) for (let di = -d; di <= d; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== d) continue;
      const i = i0 + di, j = j0 + dj;
      if (i < 0 || j < 0 || i >= n || j >= n) continue;
      if (this.cost[j * n + i]) return j * n + i;
    }
    return -1;
  }
  // Straight line between two points stays on free cells (half-cell steps); with maxCost,
  // only on cells at most that expensive.
  clear(ax, ay, bx, by, maxCost = 255) {
    const L = Math.hypot(bx - ax, by - ay), m = Math.ceil(L / (this.cell * 0.5));
    for (let s = 1; s < m; s++) {
      const k = this.cellOf(ax + ((bx - ax) * s) / m, ay + ((by - ay) * s) / m);
      if (k < 0 || !this.cost[k] || this.cost[k] > maxCost) return false;
    }
    return true;
  }
  // A* from a to b; returns smoothed waypoints (excluding the start) or null.
  path(ax, ay, bx, by, maxNodes = 30000) {
    const s = this.snap(ax, ay), t = this.snap(bx, by);
    if (s < 0 || t < 0) return null;
    if (s === t || this.clear(ax, ay, bx, by, this.cost[s])) return [{ x: bx, y: by }];
    const n = this.n, N = n * n;
    const g = this.g ??= new Float32Array(N), from = this.from ??= new Int32Array(N), seen = this.seen ??= new Uint32Array(N);
    this.stamp = (this.stamp ?? 0) + 1;
    const st = this.stamp, ti = t % n, tj = Math.floor(t / n);
    const hfun = k => { const di = Math.abs((k % n) - ti), dj = Math.abs(Math.floor(k / n) - tj); return Math.max(di, dj) + 0.414 * Math.min(di, dj); };
    // Binary heap of [f, k].
    const heap = [];
    const push = (f, k) => { heap.push([f, k]); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    g[s] = 0; from[s] = -1; seen[s] = st;
    push(hfun(s), s);
    let found = false, count = 0;
    while (heap.length && count++ < maxNodes) {
      const [, k] = pop();
      if (k === t) { found = true; break; }
      const i = k % n, j = Math.floor(k / n);
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const ii = i + di, jj = j + dj;
        if (ii < 0 || jj < 0 || ii >= n || jj >= n) continue;
        const q = jj * n + ii, c = this.cost[q];
        if (!c) continue;
        if (di && dj && (!this.cost[j * n + ii] || !this.cost[jj * n + i])) continue;   // no corner cutting
        const ng = g[k] + c * (di && dj ? 1.414 : 1);
        if (seen[q] === st && ng >= g[q]) continue;
        seen[q] = st; g[q] = ng; from[q] = k;
        push(ng + hfun(q), q);
      }
    }
    if (!found) return null;
    const cells = [];
    for (let k = t; k >= 0; k = from[k]) cells.push(k);
    cells.reverse();
    // Smoothing: skip ahead to the farthest cell still in clear sight.
    const out = [];
    let cur = { x: ax, y: ay }, i = 0;
    while (i < cells.length - 1) {
      let j = Math.min(cells.length - 1, i + 40);
      while (j > i + 1) { const c = this.centre(cells[j]); if (this.clear(cur.x, cur.y, c.x, c.y, Math.max(this.cost[cells[i]], this.cost[cells[j]]))) break; j--; }
      cur = this.centre(cells[j]);
      out.push(cur);
      i = j;
    }
    out.push({ x: bx, y: by });
    return out;
  }
}
