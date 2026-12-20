// Road decals: curb shadows, manholes, potholes, bridge expansion joints, painted stencil text
// (blocky pixel letters stretched along the lane) and chevron hatching at island noses.
// Everything lies a few millimetres above the surface it decorates.

import { pointAt, offsetPts, norm } from './geom.js';

export const DECAL_DH = 0.006;

// Point at arclength s on P, shifted by lateral u (left of P positive), with the tangent.
function at(P, cum, s, u) {
  const q = pointAt(P, cum, s);
  const a = P[q.seg], b = P[Math.min(q.seg + 1, P.length - 1)];
  const t = norm(b.x - a.x, b.y - a.y);
  return { x: q.x - t.y * u, y: q.y + t.x * u, h: q.h, t };
}

// Dark gradient strip along a curb line toward the road: u = 0 at the curb, 1 inside.
export function curbShadow(buf, curb, inner, f, lift = 0.004) {
  const up = (q) => ({ x: q.x, y: q.y, h: q.h + lift });
  buf.strip(curb.map(up), inner.map(up), f, () => [0.02, 0.5], () => [0.98, 0.5]);
}
export function curbShadowAlong(buf, P, fr, idx, curbOff, inward, f) {
  const Pi = idx.map(i => P[i]), Fi = idx.map(i => fr[i]);
  const curb = offsetPts(Pi, Fi, idx.map(() => curbOff));
  const inner = offsetPts(Pi, Fi, idx.map(() => curbOff - inward));
  curbShadow(buf, curb, inner, f);
}

// Flat disc (decal) with unit UVs, rotated by rot.
export function disc(buf, x, y, h, r, f, rot = 0, sides = 16) {
  const c = buf.v(x, y, h, 0.5, 0.5);
  const ring = [];
  for (let k = 0; k < sides; k++) {
    const a = (k / sides) * Math.PI * 2;
    ring.push(buf.v(x + Math.cos(a) * r, y + Math.sin(a) * r, h, 0.5 + Math.cos(a + rot) * 0.5, 0.5 + Math.sin(a + rot) * 0.5));
  }
  for (let k = 0; k < sides; k++) buf.tUp(c, ring[k], ring[(k + 1) % sides], f);
}

// Rectangle centred at c with axis a (unit, length L along it) and width W across; unit UVs
// (u across, v along).
export function rect(buf, c, a, L, W, h, f) {
  const n = { x: -a.y, y: a.x };
  const p = (s, u) => ({ x: c.x + a.x * s + n.x * u, y: c.y + a.y * s + n.y * u });
  const q = [p(-L / 2, -W / 2), p(-L / 2, W / 2), p(L / 2, W / 2), p(L / 2, -W / 2)];
  const uv = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const id = q.map((pt, i) => buf.v(pt.x, pt.y, h, uv[i][0], uv[i][1]));
  buf.tUp(id[0], id[1], id[2], f); buf.tUp(id[0], id[2], id[3], f);
}

// 5 x 7 pixel font, rows top to bottom.
const FONT = {
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
};

// Word painted on a lane: letters stand along the travel direction (bottom row nearest to
// the approaching driver), read left to right across the lane. s0: arclength of the bottom
// edge on P; u: lane centre; dir: +1 travel along P, -1 against it.
export function stencil(buf, P, cum, s0, u, dir, word, laneW, f, length = 2.8) {
  const n = word.length;
  const width = Math.min(laneW * 0.78, 0.55 * n + 0.3);
  const cw = width / (6 * n - 1), ch = length / 7;
  const quad = (a0, a1, l0, l1) => {
    const pts = [[a0, l0], [a0, l1], [a1, l1], [a1, l0]].map(([s, lat]) => at(P, cum, s, lat));
    const id = pts.map(q => buf.v(q.x, q.y, q.h + 0.013, q.x, q.y));
    buf.tUp(id[0], id[1], id[2], f); buf.tUp(id[0], id[2], id[3], f);
  };
  for (let li = 0; li < n; li++) {
    const g = FONT[word[li]];
    if (!g) continue;
    for (let row = 0; row < 7; row++) {
      const line = g[row];
      let c = 0;
      while (c < 5) {
        if (line[c] !== '1') { c++; continue; }
        let e = c;
        while (e + 1 < 5 && line[e + 1] === '1') e++;
        const col0 = li * 6 + c, col1 = li * 6 + e + 1;
        // Along: rows from the far end (top) to the near end (bottom).
        const a0 = s0 + dir * (6 - row) * ch, a1 = a0 + dir * ch;
        // Across: the driver's left is +u when travelling along P.
        const l0 = u + dir * (width / 2 - col0 * cw), l1 = u + dir * (width / 2 - col1 * cw);
        quad(Math.min(a0, a1), Math.max(a0, a1), Math.min(l0, l1), Math.max(l0, l1));
        c = e + 1;
      }
    }
  }
  return length;
}

// Chevron hatching ahead of an island nose: a triangle from the nose (base, width 2w) to an
// apex `len` metres out, filled with diagonal stripes and outlined.
export function chevrons(buf, nose, axis, w, len, hAt, f) {
  const perp = { x: -axis.y, y: axis.x };
  const A = { x: nose.x + perp.x * w, y: nose.y + perp.y * w }, B = { x: nose.x - perp.x * w, y: nose.y - perp.y * w };
  const T = { x: nose.x + axis.x * len, y: nose.y + axis.y * len };
  const tri = [A, B, T];
  const band = (p0, p1, wd) => {
    const d = norm(p1.x - p0.x, p1.y - p0.y), m = { x: -d.y * wd / 2, y: d.x * wd / 2 };
    const q = [{ x: p0.x + m.x, y: p0.y + m.y }, { x: p1.x + m.x, y: p1.y + m.y }, { x: p1.x - m.x, y: p1.y - m.y }, { x: p0.x - m.x, y: p0.y - m.y }];
    const id = q.map(pt => buf.v(pt.x, pt.y, hAt(pt.x, pt.y) + 0.012, pt.x, pt.y));
    buf.tUp(id[0], id[1], id[2], f); buf.tUp(id[0], id[2], id[3], f);
  };
  band(A, T, 0.15); band(B, T, 0.15);
  // Stripes at 45 degrees to the axis, clipped to the triangle.
  const dir = norm(axis.x + perp.x, axis.y + perp.y), nrm = { x: -dir.y, y: dir.x };
  const proj = p => (p.x - nose.x) * nrm.x + (p.y - nose.y) * nrm.y;
  const ps = tri.map(proj), lo = Math.min(...ps), hi = Math.max(...ps);
  for (let o = lo + 0.6; o < hi - 0.2; o += 1.2) {
    // Intersect the line {proj = o} with the triangle edges.
    const hits = [];
    for (let k = 0; k < 3; k++) {
      const p = tri[k], q = tri[(k + 1) % 3], a = proj(p), b = proj(q);
      if ((a - o) * (b - o) <= 0 && a !== b) { const t = (o - a) / (b - a); hits.push({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t }); }
    }
    if (hits.length >= 2) band(hits[0], hits[1], 0.3);
  }
}

// Expansion joint across the carriageway at arclength s of P (deck start or end).
export function expansionJoint(buf, P, cum, s, left, right, f) {
  const q = at(P, cum, s, (left - right) / 2);
  rect(buf, q, q.t, 0.45, left + right, q.h + DECAL_DH, f);
}

export { at as pointOff };
