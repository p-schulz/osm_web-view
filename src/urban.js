// Built-up ("urban") ground: where the city is dense enough, the open ground between
// buildings is paved rather than grass. The density is the share of built surface
// (building footprints plus 0.6 x road surface) in a 120 m window, on a 10 m grid. The
// threshold drops inside urban place polygons (suburb, quarter, neighbourhood, city block).
// Mapped land cover (parks, grass, woods, water) is draped on top, so it stays green.
//
// The mask is contoured with marching squares on the smoothed density, so the outline is
// smooth, then simplified. Result: polygons [{outer, holes}] in local metres.

import { pointInRing } from './network.js';
import { clipPolygon, polygonArea } from './geom.js';
import { URBAN_PLACE } from './districts.js';

export const URBAN = { cell: 10, window: 120, threshold: 0.16, thresholdInPlace: 0.06, roadWeight: 0.6 };

export function urbanDensity(net, regions, opt = URBAN) {
  const half = net.half, cs = opt.cell, n = Math.ceil((2 * half) / cs) + 2;   // one cell margin
  const x0 = -half - cs;
  const built = new Float32Array(n * n);
  const addAt = (x, y, a) => {
    const i = Math.floor((x - x0) / cs), j = Math.floor((y - x0) / cs);
    if (i >= 0 && j >= 0 && i < n && j < n) built[j * n + i] += a;
  };
  // Buildings: footprints sampled on a 2.5 m sub-grid, else centres with a typical area.
  const sub = 2.5;
  if (net.footprints?.length) {
    for (const fp of net.footprints) {
      if (fp.part) continue;
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const q of fp.outer) { bx0 = Math.min(bx0, q.x); by0 = Math.min(by0, q.y); bx1 = Math.max(bx1, q.x); by1 = Math.max(by1, q.y); }
      let hits = 0;
      for (let y = Math.floor(by0 / sub) * sub + sub / 2; y < by1; y += sub) for (let x = Math.floor(bx0 / sub) * sub + sub / 2; x < bx1; x += sub) {
        if (pointInRing({ x, y }, fp.outer)) { addAt(x, y, sub * sub); hits++; }
      }
      // Footprints smaller than the sub-grid still count.
      if (!hits) addAt((bx0 + bx1) / 2, (by0 + by1) / 2, Math.abs(polygonArea(fp.outer)));
    }
  } else for (const c of net.buildingCentres ?? []) addAt(c.x, c.y, 120);
  // Roads: carriageway plus sidewalks, sampled every 2 m.
  for (const e of net.road.edges) {
    const w = e.prof.hwL + e.prof.hwR + (e.prof.left.has ? e.prof.left.width : 0) + (e.prof.right.has ? e.prof.right.width : 0);
    for (let k = 0; k < e.pts.length - 1; k++) {
      const a = e.pts[k], b = e.pts[k + 1], L = Math.hypot(b.x - a.x, b.y - a.y), m = Math.max(1, Math.round(L / 2));
      for (let s = 0; s < m; s++) addAt(a.x + ((b.x - a.x) * (s + 0.5)) / m, a.y + ((b.y - a.y) * (s + 0.5)) / m, (w * L * opt.roadWeight) / m);
    }
  }
  // Box filter (summed-area table) over the window.
  const S = new Float64Array((n + 1) * (n + 1));
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) S[(j + 1) * (n + 1) + i + 1] = built[j * n + i] + S[j * (n + 1) + i + 1] + S[(j + 1) * (n + 1) + i] - S[j * (n + 1) + i];
  const r = Math.max(1, Math.round(opt.window / cs / 2));
  // Threshold per cell: lower inside urban place polygons.
  const thr = new Float32Array(n * n).fill(opt.threshold);
  for (const reg of regions ?? []) {
    if (!(reg.kind === 'place' && URBAN_PLACE.test(reg.place ?? '') && reg.place !== 'city' && reg.place !== 'town')) continue;
    for (const { outer, holes } of reg.rings) {
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const p = { x: x0 + (i + 0.5) * cs, y: x0 + (j + 0.5) * cs };
        if (pointInRing(p, outer) && !holes.some(h => pointInRing(p, h))) thr[j * n + i] = opt.thresholdInPlace;
      }
    }
  }
  // Land cells: the sea (from coastlines) does not count as open ground, so waterfront
  // blocks are as dense as inland ones. Sea cells themselves never become built-up.
  const land = new Float32Array(n * n).fill(1);
  for (const c of (net.areasParsed?.covers ?? []).filter(c => c.sea)) {
    for (let j = 0; j < n; j++) {
      const y = x0 + (j + 0.5) * cs, xs = [];
      for (const ring of [c.outer, ...c.holes]) for (let k = 0; k < ring.length; k++) {
        const a = ring[k], b = ring[(k + 1) % ring.length];
        if ((a.y > y) !== (b.y > y)) xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
      }
      xs.sort((p, q) => p - q);
      for (let m = 0; m + 1 < xs.length; m += 2) {
        for (let i = Math.max(0, Math.ceil((xs[m] - x0) / cs - 0.5)); i <= Math.min(n - 1, Math.floor((xs[m + 1] - x0) / cs - 0.5)); i++) land[j * n + i] = 0;
      }
    }
  }
  const L = new Float64Array((n + 1) * (n + 1));
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) L[(j + 1) * (n + 1) + i + 1] = land[j * n + i] + L[j * (n + 1) + i + 1] + L[(j + 1) * (n + 1) + i] - L[j * (n + 1) + i];
  const field = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - r), b = Math.min(n, i + r + 1), c = Math.max(0, j - r), d = Math.min(n, j + r + 1);
    const box = (T) => T[d * (n + 1) + b] - T[c * (n + 1) + b] - T[d * (n + 1) + a] + T[c * (n + 1) + a];
    const cells = Math.max(box(L), 0.3 * (b - a) * (d - c));
    field[j * n + i] = land[j * n + i] ? box(S) / (cells * cs * cs) - thr[j * n + i] : -1;
  }
  return { n, cs, x0, field };
}

// Marching squares on cell-centre values: closed loops with the positive side on the left
// (outer rings counter-clockwise, holes clockwise).
function contours({ n, cs, x0, field }) {
  // Pad with a negative border so every contour closes.
  const N = n + 2, F = new Float32Array(N * N).fill(-1);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) F[(j + 1) * N + i + 1] = field[j * n + i];
  const X = i => x0 + (i - 0.5) * cs;      // padded index -> coordinate of the cell centre
  const v = (i, j) => F[j * N + i];
  // Edge points keyed by edge id: horizontal edge (i,j)-(i+1,j) and vertical (i,j)-(i,j+1).
  const pt = (i, j, horiz) => {
    const a = v(i, j), b = horiz ? v(i + 1, j) : v(i, j + 1), t = a / (a - b);
    return horiz ? { x: X(i) + t * cs, y: X(j) } : { x: X(i), y: X(j) + t * cs };
  };
  const key = (i, j, horiz) => (j * N + i) * 2 + (horiz ? 0 : 1);
  const next = new Map(), P = new Map();
  const seg = (a, b) => { next.set(a.k, b.k); P.set(a.k, a.p); P.set(b.k, b.p); };
  for (let j = 0; j < N - 1; j++) for (let i = 0; i < N - 1; i++) {
    // Corners: 0 (i,j), 1 (i+1,j), 2 (i+1,j+1), 3 (i,j+1); edges: bottom, right, top, left.
    const c0 = v(i, j) > 0, c1 = v(i + 1, j) > 0, c2 = v(i + 1, j + 1) > 0, c3 = v(i, j + 1) > 0;
    const code = (c0 ? 1 : 0) | (c1 ? 2 : 0) | (c2 ? 4 : 0) | (c3 ? 8 : 0);
    if (code === 0 || code === 15) continue;
    const E = [
      { k: key(i, j, true), get p() { return pt(i, j, true); } },
      { k: key(i + 1, j, false), get p() { return pt(i + 1, j, false); } },
      { k: key(i, j + 1, true), get p() { return pt(i, j + 1, true); } },
      { k: key(i, j, false), get p() { return pt(i, j, false); } },
    ];
    const S = (a, b) => seg({ k: E[a].k, p: E[a].p }, { k: E[b].k, p: E[b].p });
    // Edge e joins corner e and corner e+1 (counter-clockwise). A segment runs from the edge
    // where the walk goes from inside to outside to the edge where it comes back in, which
    // keeps the inside on its left.
    const pos = [c0, c1, c2, c3];
    if (code === 5 || code === 10) {
      const centre = (v(i, j) + v(i + 1, j) + v(i + 1, j + 1) + v(i, j + 1)) / 4 > 0;
      if (code === 5) { if (centre) { S(0, 1); S(2, 3); } else { S(0, 3); S(2, 1); } }
      else if (centre) { S(3, 0); S(1, 2); } else { S(1, 0); S(3, 2); }
    } else {
      let out = -1, inn = -1;
      for (let e = 0; e < 4; e++) {
        if (pos[e] && !pos[(e + 1) % 4]) out = e;
        if (!pos[e] && pos[(e + 1) % 4]) inn = e;
      }
      S(out, inn);
    }
  }
  const loops = [], done = new Set();
  for (const start of next.keys()) {
    if (done.has(start)) continue;
    const loop = [];
    let k = start;
    for (let guard = 0; guard < 1e6 && !done.has(k) && next.has(k); guard++) { done.add(k); loop.push(P.get(k)); k = next.get(k); }
    if (loop.length >= 3 && k === start) loops.push(loop);
  }
  return loops;
}

// Douglas-Peucker on a closed ring.
function simplify(ring, tol) {
  if (ring.length < 8) return ring;
  const keep = new Uint8Array(ring.length);
  const rec = (a, b) => {
    let best = -1, bd = tol;
    const A = ring[a], B = ring[b % ring.length], dx = B.x - A.x, dy = B.y - A.y, L = Math.hypot(dx, dy) || 1;
    for (let k = a + 1; k < b; k++) {
      const d = Math.abs((ring[k].x - A.x) * dy - (ring[k].y - A.y) * dx) / L;
      if (d > bd) { bd = d; best = k; }
    }
    if (best >= 0) { keep[best] = 1; rec(a, best); rec(best, b); }
  };
  const m = ring.length >> 1;
  keep[0] = keep[m] = 1;
  rec(0, m); rec(m, ring.length);
  return ring.filter((_, k) => keep[k]);
}

export function urbanAreas(net, regions, opt = URBAN) {
  const D = urbanDensity(net, regions, opt);
  const half = net.half;
  const loops = contours(D).map(l => simplify(l, 1.2)).filter(l => l.length >= 3);
  const outers = [], holes = [];
  for (const l of loops) {
    const a = polygonArea(l);
    if (Math.abs(a) < 400) continue;                 // specks
    (a > 0 ? outers : holes).push({ ring: l, area: Math.abs(a) });
  }
  const polys = outers.map(o => ({ outer: o.ring, holes: [], area: o.area }));
  for (const h of holes) {
    let best = null;
    for (const p of polys) if (p.area > h.area && pointInRing(h.ring[0], p.outer) && (!best || p.area < best.area)) best = p;
    if (best) best.holes.push(h.ring);
  }
  const out = [];
  for (const p of polys) {
    const outer = clipPolygon(p.outer, half);
    if (outer.length < 3) continue;
    const hs = p.holes.map(h => clipPolygon(h, half)).filter(h => h.length >= 3);
    const area = Math.abs(polygonArea(outer)) - hs.reduce((s, h) => s + Math.abs(polygonArea(h)), 0);
    if (area > 400) out.push({ cls: 'urban', outer, holes: hs, area });
  }
  return { areas: out, density: D };
}
