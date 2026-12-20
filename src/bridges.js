// Bridge structures along bridge spans of an edge: deck slab underside, parapets / railings
// and piers. Fascia (deck side faces) are emitted by the surface code, which extends its
// outer walls down by the deck depth on bridge vertices.
//
// A span is a run of polyline vertices that lie on bridge ways (point.bridge === 1).

import { offsetPts, cumulative, pointAt, norm, SegmentGrid, closestOnSegment } from './geom.js';

export const BRIDGE = {
  road: { depth: 1.0, parapet: 1.0, parapetW: 0.3, span: 30 },
  path: { depth: 0.5, parapet: 1.1, parapetW: 0.08, span: 20 },
  rail: { depth: 1.2, parapet: 1.0, parapetW: 0.3, span: 30 },
};

export const isDeck = q => (q.bridge ?? 0) >= 0.999;

export function spans(P) {
  const out = [];
  let s = -1;
  for (let i = 0; i <= P.length; i++) {
    if (i < P.length && isDeck(P[i])) { if (s < 0) s = i; }
    else if (s >= 0) { if (i - s >= 2) out.push([s, i - 1]); s = -1; }
  }
  return out;
}

// Ways that a pier must not stand on: non-deck segments with their half widths.
export function pierObstacles(net) {
  const grid = new SegmentGrid(30);
  const add = (edges, hw) => {
    for (const e of edges) for (let k = 0; k < e.pts.length - 1; k++) {
      const a = e.pts[k], b = e.pts[k + 1];
      if (isDeck(a) && isDeck(b)) continue;
      grid.insert(a, b, hw(e));
    }
  };
  add(net.road.edges, e => Math.max(e.prof.hwL + (e.prof.left?.has ? e.prof.left.width : 0), e.prof.hwR + (e.prof.right?.has ? e.prof.right.width : 0)));
  add(net.path.edges, e => e.prof.width / 2);
  add(net.rail?.edges ?? [], e => e.prof.width / 2);
  return grid;
}

/**
 * P, fr: polyline with frames; ext: [{l, r}] lateral extents (left positive) per vertex;
 * top: per-vertex height of the walking/driving surface at the deck edges {l, r};
 * kind: road | path | rail. ground(x, y): ground height under the bridge.
 */
export function bridgeStructure(ms, P, fr, ext, top, kind, f, ground, obstacles, counts) {
  const c = BRIDGE[kind];
  const deck = ms.get('bridge', 'bridge');
  for (const [i0, i1] of spans(P)) {
    const idx = []; for (let i = i0; i <= i1; i++) idx.push(i);
    const Pi = idx.map(i => P[i]), Fi = idx.map(i => fr[i]);
    const L = offsetPts(Pi, Fi, idx.map(i => ext[i].l)), R = offsetPts(Pi, Fi, idx.map(i => -ext[i].r));
    const down = arr => arr.map(q => ({ x: q.x, y: q.y, h: q.h - c.depth }));
    // Underside (faces down).
    deck.strip(down(L), down(R), f, i => [L[i].x, L[i].y], i => [R[i].x, R[i].y], true);
    // Parapets on both edges: inner wall, top, outer wall (the fascia continues below).
    for (const [s, edge, tops] of [[1, L, idx.map(i => top[i].l)], [-1, R, idx.map(i => top[i].r)]]) {
      const inner = offsetPts(Pi, Fi, idx.map(i => s * (s > 0 ? ext[i].l : ext[i].r) - s * c.parapetW));
      const ph = tops.map(h => h + c.parapet);
      const at = (arr, hs) => arr.map((q, k) => ({ x: q.x, y: q.y, h: hs[k] }));
      deck.wall(inner, ph, tops, -s, f);
      deck.wall(edge, ph, tops, s, f);
      if (s > 0) deck.strip(at(edge, ph), at(inner, ph), f, k => [edge[k].x, edge[k].y], k => [inner[k].x, inner[k].y]);
      else deck.strip(at(inner, ph), at(edge, ph), f, k => [inner[k].x, inner[k].y], k => [edge[k].x, edge[k].y]);
      const last = idx.length - 1;
      deck.face([{ ...edge[0], h: tops[0] }, { ...inner[0], h: tops[0] }, { ...inner[0], h: ph[0] }, { ...edge[0], h: ph[0] }], { x: -Fi[0].tx, y: -Fi[0].ty, h: 0 }, f);
      deck.face([{ ...edge[last], h: tops[last] }, { ...inner[last], h: tops[last] }, { ...inner[last], h: ph[last] }, { ...edge[last], h: ph[last] }], { x: Fi[last].tx, y: Fi[last].ty, h: 0 }, f);
    }
    // Piers at regular spacing, moved off any way passing below.
    const cum = cumulative(Pi), len = cum[cum.length - 1];
    const n = Math.max(1, Math.round(len / c.span));
    for (let k = 1; k < n; k++) {
      for (const shift of [0, 2, -2, 4, -4, 6, -6, 9, -9]) {
        const s = (k * len) / n + shift;
        if (s < 4 || s > len - 4) continue;
        const q = pointAt(Pi, cum, s);
        const a = Pi[q.seg], b = Pi[q.seg + 1];
        const t = norm(b.x - a.x, b.y - a.y), nn = { x: -t.y, y: t.x };
        const el = ext[idx[q.seg]], wl = el.l * 0.6, wr = el.r * 0.6, th = kind === 'path' ? 0.4 : 0.6;
        const topH = q.h - c.depth, g = ground(q.x, q.y);
        if (topH - g < 1.5) break;
        const clear = [...obstacles.query(q, 20)].every(it => {
          const cc = closestOnSegment(q, it.a, it.b);
          const h = it.a.h + (it.b.h - it.a.h) * cc.t;
          return h > topH - 1 || Math.hypot(cc.x - q.x, cc.y - q.y) > it.data + Math.max(wl, wr, th) + 0.5;
        });
        if (!clear) continue;
        const corner = (u, v) => ({ x: q.x + t.x * u + nn.x * v, y: q.y + t.y * u + nn.y * v });
        deck.box([corner(-th, -wr), corner(th, -wr), corner(th, wl), corner(-th, wl)], g - 0.5, topH, f);
        counts.piers++;
        break;
      }
    }
    counts.bridgeSpans++;
  }
}
