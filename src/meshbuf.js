// Growable triangle buffers. Vertices are stored in three.js convention:
// X = east, Y = up, Z = south (= -north). UVs are in metres.

import earcut from '../vendor/earcut.js';
import { isSimplePolygon, convexHull, polygonArea } from './geom.js';

export class MeshBuf {
  constructor(group, material) {
    this.group = group;
    this.material = material;
    this.pos = [];
    this.uv = [];
    this.idx = [];
    this.tri = [];   // feature index per triangle
  }
  get vertexCount() { return this.pos.length / 3; }
  v(x, y, h, u, w) {
    this.pos.push(x, h, -y);
    this.uv.push(u, w);
    return this.pos.length / 3 - 1;
  }
  t(a, b, c, f) { this.idx.push(a, b, c); this.tri.push(f); }

  // Triangle whose winding is corrected to face up (+Y).
  tUp(a, b, c, f, down = false) {
    const p = this.pos;
    // In (x, north) the cross product sign; north = -z.
    const ax = p[a * 3], ay = -p[a * 3 + 2], bx = p[b * 3], by = -p[b * 3 + 2], cx = p[c * 3], cy = -p[c * 3 + 2];
    const cr = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(cr) < 1e-10) return;
    if ((cr > 0) !== down) this.t(a, b, c, f); else this.t(a, c, b, f);
  }

  // Strip between two polylines A (left) and B (right) of equal length; faces up (or down).
  strip(A, B, f, uvA, uvB, down = false) {
    const n = A.length;
    const ia = new Array(n), ib = new Array(n);
    for (let i = 0; i < n; i++) {
      const ua = uvA(i), ub = uvB(i);
      ia[i] = this.v(A[i].x, A[i].y, A[i].h, ua[0], ua[1]);
      ib[i] = this.v(B[i].x, B[i].y, B[i].h, ub[0], ub[1]);
    }
    const tri = down ? (a, b, c) => this.tUp(a, c, b, f, true) : (a, b, c) => this.tUp(a, b, c, f);
    for (let i = 0; i < n - 1; i++) {
      tri(ia[i], ib[i], ib[i + 1]);
      tri(ia[i], ib[i + 1], ia[i + 1]);
    }
  }

  // Vertical wall along a polyline. side = +1 faces the left of the travel direction, -1 the right.
  // top/bottom are per-point heights.
  wall(pts, top, bot, side, f) {
    const n = pts.length;
    if (n < 2) return;
    let s = 0;
    const it = [], ib = [];
    for (let i = 0; i < n; i++) {
      if (i > 0) s += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      it.push(this.v(pts[i].x, pts[i].y, top[i], s, top[i]));
      ib.push(this.v(pts[i].x, pts[i].y, bot[i], s, bot[i]));
    }
    for (let i = 0; i < n - 1; i++) {
      if (top[i] - bot[i] < 1e-4 && top[i + 1] - bot[i + 1] < 1e-4) continue;
      if (Math.abs(pts[i + 1].x - pts[i].x) + Math.abs(pts[i + 1].y - pts[i].y) < 1e-6) continue;
      if (side < 0) { this.t(ib[i], ib[i + 1], it[i + 1], f); this.t(ib[i], it[i + 1], it[i], f); }
      else { this.t(ib[i], it[i + 1], ib[i + 1], f); this.t(ib[i], it[i], it[i + 1], f); }
    }
  }

  // Vertical quad from p to q, oriented so its normal points along `face` (2D vector).
  cap(p, q, top0, bot0, top1, bot1, face, f) {
    const dx = q.x - p.x, dy = q.y - p.y;
    // left normal of p->q is (-dy, dx)
    const side = (-dy * face.x + dx * face.y) >= 0 ? 1 : -1;
    this.wall([p, q], [top0, top1], [bot0, bot1], side, f);
  }

  // Convex planar face in any orientation (fan), wound so its normal points along
  // `face` = {x, y, h} (east, north, up). UVs default to metres (x + y, h); uvs overrides.
  face(pts, face, f, uvs = null) {
    if (pts.length < 3) return;
    const id = pts.map((p, i) => this.v(p.x, p.y, p.h, uvs ? uvs[i][0] : p.x + p.y, uvs ? uvs[i][1] : p.h));
    const P = this.pos;
    for (let i = 1; i < pts.length - 1; i++) {
      const a = id[0], b = id[i], c = id[i + 1];
      const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
      const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (nx * nx + ny * ny + nz * nz < 1e-14) continue;
      // three.js axes: x = east, y = up, z = -north
      if (nx * face.x + ny * face.h - nz * face.y >= 0) this.t(a, b, c, f); else this.t(a, c, b, f);
    }
  }

  // Box with a horizontal footprint (4 corners CCW or CW) from h0 to h1, no bottom.
  box(corners, h0, h1, f) {
    const top = corners.map(c => ({ x: c.x, y: c.y, h: h1 }));
    this.face(top, { x: 0, y: 0, h: 1 }, f);
    const cx = corners.reduce((a, c) => a + c.x, 0) / 4, cy = corners.reduce((a, c) => a + c.y, 0) / 4;
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      const mx = (a.x + b.x) / 2 - cx, my = (a.y + b.y) / 2 - cy;
      this.face([{ x: a.x, y: a.y, h: h0 }, { x: b.x, y: b.y, h: h0 }, { x: b.x, y: b.y, h: h1 }, { x: a.x, y: a.y, h: h1 }], { x: mx, y: my, h: 0 }, f);
    }
  }

  // Planar polygon (outer ring, no holes) at per-vertex heights; faces up; planar UVs.
  // Non-simple rings fall back to a fan around `center` (or the convex hull without one).
  polygon(pts, f, center = null) {
    if (pts.length < 3) return 0;
    let ring = pts;
    let tris = null;
    if (isSimplePolygon(ring)) {
      const flat = [];
      for (const p of ring) flat.push(p.x, p.y);
      tris = earcut(flat);
      // Earcut drops triangles on degenerate input; check coverage.
      let a = 0;
      for (let i = 0; i < tris.length; i += 3) {
        const A = ring[tris[i]], B = ring[tris[i + 1]], C = ring[tris[i + 2]];
        a += Math.abs((B.x - A.x) * (C.y - A.y) - (B.y - A.y) * (C.x - A.x)) / 2;
      }
      if (Math.abs(a - Math.abs(polygonArea(ring))) > 0.05 * Math.abs(polygonArea(ring)) + 0.01) tris = null;
    }
    if (!tris && center) {
      const c = this.v(center.x, center.y, center.h ?? 0, center.x, center.y);
      const base = pts.map(p => this.v(p.x, p.y, p.h ?? 0, p.x, p.y));
      for (let i = 0; i < pts.length; i++) this.tUp(c, base[i], base[(i + 1) % pts.length], f);
      this.fallbacks = (this.fallbacks ?? 0) + 1;
      return pts.length;
    }
    if (!tris) {
      ring = convexHull(pts);
      if (ring.length < 3) return 0;
      tris = [];
      for (let i = 1; i < ring.length - 1; i++) tris.push(0, i, i + 1);
    }
    const base = ring.map(p => this.v(p.x, p.y, p.h ?? 0, p.x, p.y));
    for (let i = 0; i < tris.length; i += 3) this.tUp(base[tris[i]], base[tris[i + 1]], base[tris[i + 2]], f);
    return tris.length / 3;
  }

  toArrays() {
    return {
      group: this.group,
      material: this.material,
      positions: new Float32Array(this.pos),
      uvs: new Float32Array(this.uv),
      indices: new Uint32Array(this.idx),
      triFeature: new Int32Array(this.tri),
    };
  }
}

export class MeshSet {
  constructor() { this.map = new Map(); }
  get(group, material = group) {
    const k = group + '/' + material;
    let b = this.map.get(k);
    if (!b) this.map.set(k, b = new MeshBuf(group, material));
    return b;
  }
  list() { return [...this.map.values()].filter(b => b.idx.length); }
}
