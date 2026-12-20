// 2D geometry helpers. Points are {x, y, h} (east, north, height) in metres.

export const len = (x, y) => Math.hypot(x, y);
export const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
export const lerp = (a, b, t) => a + (b - a) * t;
export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function norm(x, y) {
  const l = Math.hypot(x, y);
  return l > 1e-12 ? { x: x / l, y: y / l } : { x: 1, y: 0 };
}
export const left = d => ({ x: -d.y, y: d.x });
export const cross = (a, b) => a.x * b.y - a.y * b.x;
export const dot = (a, b) => a.x * b.x + a.y * b.y;

// Remove consecutive near-duplicate points.
export function dedupe(pts, eps = 0.01) {
  const out = [];
  for (const p of pts) {
    if (!out.length || dist(out[out.length - 1], p) > eps) out.push(p);
  }
  return out;
}

export function cumulative(pts) {
  const s = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) s[i] = s[i - 1] + dist(pts[i - 1], pts[i]);
  return s;
}

function interp(a, b, t) {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), h: lerp(a.h ?? 0, b.h ?? 0, t), lift: lerp(a.lift ?? 0, b.lift ?? 0, t), bridge: lerp(a.bridge ?? 0, b.bridge ?? 0, t) };
}

export function pointAt(pts, cum, s) {
  const n = pts.length;
  if (s <= 0) return { ...pts[0], seg: 0 };
  if (s >= cum[n - 1]) return { ...pts[n - 1], seg: n - 2 };
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid; else hi = mid;
  }
  const t = (s - cum[lo]) / Math.max(cum[hi] - cum[lo], 1e-12);
  return { ...interp(pts[lo], pts[hi], t), seg: lo };
}

// Sub-polyline between arclengths s0 < s1.
export function slice(pts, cum, s0, s1) {
  const a = pointAt(pts, cum, s0);
  const b = pointAt(pts, cum, s1);
  const out = [{ x: a.x, y: a.y, h: a.h, lift: a.lift, bridge: a.bridge }];
  for (let i = a.seg + 1; i <= b.seg; i++) {
    if (cum[i] > s0 + 1e-6 && cum[i] < s1 - 1e-6) out.push(pts[i]);
  }
  out.push({ x: b.x, y: b.y, h: b.h, lift: b.lift, bridge: b.bridge });
  return dedupe(out, 1e-4);
}

// Per-vertex left normals with miter scaling. End vertices use the segment normal,
// so cap points are exact perpendiculars (junctions rely on this).
export function frames(pts, maxMiter = 2.5) {
  const n = pts.length;
  const out = new Array(n);
  const seg = [];
  for (let i = 0; i < n - 1; i++) seg.push(norm(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y));
  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1) {
      const d = seg[i === 0 ? 0 : n - 2];
      out[i] = { nx: -d.y, ny: d.x, m: 1, tx: d.x, ty: d.y };
      continue;
    }
    const d0 = seg[i - 1], d1 = seg[i];
    const n0 = left(d0), n1 = left(d1);
    let mx = n0.x + n1.x, my = n0.y + n1.y;
    let l = Math.hypot(mx, my);
    if (l < 1e-6) { mx = n0.x; my = n0.y; l = 1; }
    mx /= l; my /= l;
    const c = mx * n0.x + my * n0.y;
    const m = Math.min(1 / Math.max(c, 1e-6), maxMiter);
    const t = norm(d0.x + d1.x, d0.y + d1.y);
    out[i] = { nx: mx, ny: my, m, tx: t.x, ty: t.y };
  }
  return out;
}

// Offset polyline at lateral distance o (left positive), or per-vertex offsets if o is an array.
// On bends tighter than the offset the inner side would fold back on itself ("swallowtail");
// runs of reversed segments are collapsed, keeping the end points fixed.
export function offsetPts(pts, fr, o) {
  const out = pts.map((p, i) => {
    const d = Array.isArray(o) ? o[i] : o;
    return { x: p.x + fr[i].nx * fr[i].m * d, y: p.y + fr[i].ny * fr[i].m * d, h: p.h };
  });
  return unfold(pts, out);
}

export function unfold(base, q) {
  const n = q.length;
  const rev = i => {
    const dx = base[i + 1].x - base[i].x, dy = base[i + 1].y - base[i].y;
    return (q[i + 1].x - q[i].x) * dx + (q[i + 1].y - q[i].y) * dy < -1e-9;
  };
  for (let iter = 0; iter < 8; iter++) {
    let changed = false;
    for (let i = 0; i < n - 1; i++) {
      if (!rev(i)) continue;
      let j = i;                                   // run of reversed segments i..j
      while (j + 1 < n - 1 && rev(j + 1)) j++;
      let c;
      if (i === 0) c = q[0];
      else if (j + 1 === n - 1) c = q[n - 1];
      else c = { x: (q[i].x + q[j + 1].x) / 2, y: (q[i].y + q[j + 1].y) / 2 };
      for (let k = i; k <= j + 1; k++) q[k] = { x: c.x, y: c.y, h: q[k].h };
      changed = true;
      i = j;
    }
    if (!changed) break;
  }
  return q;
}

// Dash intervals [s0, s1] along a length L, starting with a gap of `phase`.
export function dashes(L, dash, gap, margin = 0, phase = 0) {
  const out = [];
  const period = dash + gap;
  let s = margin + phase;
  while (s < L - margin - 0.2) {
    const e = Math.min(s + dash, L - margin);
    if (e - s > 0.2) out.push([s, e]);
    s += period;
  }
  return out;
}

export function polygonArea(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j].x * pts[i].y - pts[i].x * pts[j].y;
  return a / 2;
}

export function segmentsCross(a, b, c, d) { return segIntersect(a, b, c, d); }

function segIntersect(a, b, c, d) {
  const r = { x: b.x - a.x, y: b.y - a.y };
  const s = { x: d.x - c.x, y: d.y - c.y };
  const den = cross(r, s);
  if (Math.abs(den) < 1e-12) return false;
  const q = { x: c.x - a.x, y: c.y - a.y };
  const t = cross(q, s) / den;
  const u = cross(q, r) / den;
  return t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6;
}

export function isSimplePolygon(pts) {
  const n = pts.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segIntersect(a, b, pts[j], pts[(j + 1) % n])) return false;
    }
  }
  return true;
}

export function convexHull(pts) {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(sub(lower[lower.length - 1], lower[lower.length - 2]), sub(q, lower[lower.length - 2])) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(sub(upper[upper.length - 1], upper[upper.length - 2]), sub(q, upper[upper.length - 2])) <= 0) upper.pop();
    upper.push(q);
  }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });

// Liang-Barsky clip of segment a-b against square [-h,h]^2. Returns [t0, t1] or null.
export function clipSegment(a, b, h) {
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  const p = [-dx, dx, -dy, dy];
  const q = [a.x + h, h - a.x, a.y + h, h - a.y];
  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-12) { if (q[i] < 0) return null; continue; }
    const r = q[i] / p[i];
    if (p[i] < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
    else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return [t0, t1];
}

// Sutherland-Hodgman clip of a polygon against square [-h,h]^2.
export function clipPolygon(poly, h) {
  const edges = [
    p => p.x >= -h, p => p.x <= h, p => p.y >= -h, p => p.y <= h,
  ];
  const isect = [
    (a, b) => ({ t: (-h - a.x) / (b.x - a.x) }), (a, b) => ({ t: (h - a.x) / (b.x - a.x) }),
    (a, b) => ({ t: (-h - a.y) / (b.y - a.y) }), (a, b) => ({ t: (h - a.y) / (b.y - a.y) }),
  ];
  let out = poly;
  for (let k = 0; k < 4; k++) {
    const inp = out;
    out = [];
    for (let i = 0; i < inp.length; i++) {
      const cur = inp[i], prev = inp[(i + inp.length - 1) % inp.length];
      const ci = edges[k](cur), pi = edges[k](prev);
      if (ci) {
        if (!pi) out.push(interp(prev, cur, isect[k](prev, cur).t));
        out.push(cur);
      } else if (pi) out.push(interp(prev, cur, isect[k](prev, cur).t));
    }
    if (!out.length) break;
  }
  return out;
}

// Uniform grid spatial index over segments.
export class SegmentGrid {
  constructor(cell = 20) { this.cell = cell; this.map = new Map(); }
  key(i, j) { return i * 73856093 ^ j * 19349663; }
  insert(a, b, data) {
    const c = this.cell;
    const i0 = Math.floor(Math.min(a.x, b.x) / c), i1 = Math.floor(Math.max(a.x, b.x) / c);
    const j0 = Math.floor(Math.min(a.y, b.y) / c), j1 = Math.floor(Math.max(a.y, b.y) / c);
    const item = { a, b, data };
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const k = this.key(i, j);
      let arr = this.map.get(k);
      if (!arr) this.map.set(k, arr = []);
      arr.push(item);
    }
  }
  query(p, r) {
    const c = this.cell, out = new Set();
    for (let i = Math.floor((p.x - r) / c); i <= Math.floor((p.x + r) / c); i++)
      for (let j = Math.floor((p.y - r) / c); j <= Math.floor((p.y + r) / c); j++) {
        const arr = this.map.get(this.key(i, j));
        if (arr) for (const it of arr) out.add(it);
      }
    return out;
  }
}

export function closestOnSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / l2, 0, 1) : 0;
  return { x: a.x + dx * t, y: a.y + dy * t, t };
}
