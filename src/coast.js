// Sea from OSM coastlines. natural=coastline ways run with the land on their left and the
// water on their right; they are joined into chains, clipped to the square extent, and the
// water side is closed along the extent border (walking clockwise from where a coastline leaves
// the square to where the next one enters). Islands (closed counter-clockwise rings) become
// holes. Chains that end inside the extent (truncated extracts) are extended straight out.
//
// Result: [{cls: 'sea', sea: true, outer, holes, area, tags, osm}] in local metres, ready to
// be draped like other water. On terrain the generator lays the sea flat at sea level.

import { polygonArea } from './geom.js';
import { pointInRing } from './network.js';

export function seaAreas(net) {
  const osm = net.osm, h = net.half, proj = net.proj;
  if (!osm) return [];
  const ways = osm.ways.filter(w => w.tags.natural === 'coastline' && w.nodes.length >= 2);
  if (!ways.length) return [];
  const cache = new Map();
  const P = id => {
    let p = cache.get(id);
    if (!p) { const n = osm.nodes.get(id); if (!n) return null; p = proj.forward(n.lat, n.lon); cache.set(id, p); }
    return p;
  };

  // Chains in coastline direction: a way continues where the next one starts.
  const byStart = new Map();
  for (const w of ways) { const a = byStart.get(w.nodes[0]) ?? []; a.push(w); byStart.set(w.nodes[0], a); }
  const used = new Set(), chains = [];
  for (const w0 of ways) {
    if (used.has(w0)) continue;
    used.add(w0);
    let ids = [...w0.nodes];
    // Forward.
    for (let guard = 0; guard < 10000; guard++) {
      const nx = (byStart.get(ids[ids.length - 1]) ?? []).find(w => !used.has(w));
      if (!nx || ids[0] === ids[ids.length - 1]) break;
      used.add(nx); ids = ids.concat(nx.nodes.slice(1));
    }
    // Backward.
    for (let guard = 0; guard < 10000 && ids[0] !== ids[ids.length - 1]; guard++) {
      const pv = ways.find(w => !used.has(w) && w.nodes[w.nodes.length - 1] === ids[0]);
      if (!pv) break;
      used.add(pv); ids = pv.nodes.slice(0, -1).concat(ids);
    }
    const pts = ids.map(P).filter(Boolean).map(q => ({ x: q.x, y: q.y }));
    if (pts.length >= 2) chains.push({ pts, closed: ids[0] === ids[ids.length - 1], id: w0.id });
  }

  const inside = p => Math.abs(p.x) < h && Math.abs(p.y) < h;
  const islands = [], lagoons = [], polylines = [];
  let boxIsSea = false;
  for (const c of chains) {
    let pts = c.pts;
    if (c.closed) {
      const ring = pts.slice(0, -1);
      if (ring.length < 3) continue;
      const ccw = polygonArea(ring) > 0;
      if (ring.every(inside)) { (ccw ? islands : lagoons).push(ring); continue; }
      // A ring that crosses the border is clipped like an open chain, starting outside.
      const k = ring.findIndex(p => !inside(p));
      if (k < 0) continue;
      pts = [...ring.slice(k), ...ring.slice(0, k), ring[k]];
      if (!crossesBox(pts, h)) {
        // Entirely around the extent: water ring (clockwise) around it means open sea.
        if (!ccw && pointInRing({ x: 0, y: 0 }, ring)) boxIsSea = true;
        continue;
      }
      polylines.push({ pts, id: c.id });
      continue;
    }
    // Truncated chain ends inside the extent: extend them straight out of the square.
    pts = [...pts];
    const far = 4 * h;
    if (inside(pts[0])) {
      const a = pts[0], b = pts[1], L = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      pts.unshift({ x: a.x + ((a.x - b.x) / L) * far, y: a.y + ((a.y - b.y) / L) * far });
    }
    if (inside(pts[pts.length - 1])) {
      const a = pts[pts.length - 1], b = pts[pts.length - 2], L = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      pts.push({ x: a.x + ((a.x - b.x) / L) * far, y: a.y + ((a.y - b.y) / L) * far });
    }
    polylines.push({ pts, id: c.id });
  }

  // Clip to the square: pieces that enter and leave through the border.
  const pieces = [];
  for (const pl of polylines) for (const q of clipPolyline(pl.pts, h)) pieces.push({ ...q, id: pl.id });

  const T = 8 * h;
  const corners = [[0, -h, h], [2 * h, h, h], [4 * h, h, -h], [6 * h, -h, -h]];
  const waters = [];
  if (pieces.length) {
    const left = new Set(pieces);
    let guard = 0;
    while (left.size && guard++ < 1000) {
      const first = left.values().next().value;
      const ring = [];
      let cur = first, ok = false;
      for (let step = 0; step < pieces.length + 1; step++) {
        left.delete(cur);
        ring.push(...cur.pts);
        // Next entry clockwise from this exit.
        let best = null, bd = Infinity;
        for (const p of pieces) {
          const d = (((p.tA - cur.tB) % T) + T) % T;
          if (d < bd && (left.has(p) || p === first)) { bd = d; best = p; }
        }
        if (!best) break;
        // Square corners passed on the way, in walking order.
        const cs = [];
        for (const [tc, x, y] of corners) {
          const d = (((tc - cur.tB) % T) + T) % T;
          if (d > 1e-9 && d < bd) cs.push({ x, y, d });
        }
        cs.sort((a, b) => a.d - b.d);
        for (const c of cs) ring.push({ x: c.x, y: c.y });
        if (best === first) { ok = true; break; }
        cur = best;
      }
      if (ok && ring.length >= 3) waters.push({ outer: ring, holes: [] });
    }
  } else if (islands.length || boxIsSea) {
    waters.push({ outer: [{ x: -h, y: h }, { x: h, y: h }, { x: h, y: -h }, { x: -h, y: -h }], holes: [] });
  }
  for (const r of lagoons) waters.push({ outer: r, holes: [] });
  for (const isl of islands) {
    const w = waters.find(w => pointInRing(isl[0], w.outer));
    if (w) w.holes.push(isl);
  }
  const out = [];
  for (const w of waters) {
    const area = Math.abs(polygonArea(w.outer)) - w.holes.reduce((s, r) => s + Math.abs(polygonArea(r)), 0);
    if (area > 25) out.push({ cls: 'sea', sea: true, outer: w.outer, holes: w.holes, area, tags: { natural: 'coastline' }, osm: { type: 'way', id: ways[0].id } });
  }
  return out;
}

// Position along the square's border, clockwise from the top-left corner (0 .. 8h).
function borderT(p, h) {
  const dTop = Math.abs(p.y - h), dRight = Math.abs(p.x - h), dBottom = Math.abs(p.y + h), dLeft = Math.abs(p.x + h);
  const m = Math.min(dTop, dRight, dBottom, dLeft);
  if (m === dTop) return p.x + h;
  if (m === dRight) return 2 * h + (h - p.y);
  if (m === dBottom) return 4 * h + (h - p.x);
  return 6 * h + (p.y + h);
}

// Liang-Barsky interval of segment a-b inside the square, or null.
function clipT(a, b, h) {
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  for (const [p, q] of [[-dx, a.x + h], [dx, h - a.x], [-dy, a.y + h], [dy, h - a.y]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
    else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return t1 - t0 > 1e-9 ? [t0, t1] : null;
}
function crossesBox(pts, h) {
  for (let k = 0; k < pts.length - 1; k++) if (clipT(pts[k], pts[k + 1], h)) return true;
  return false;
}

// Pieces of a polyline (starting outside) inside the square: {pts, tA, tB} with border
// positions of the entry and the exit.
function clipPolyline(pts, h) {
  const out = [];
  let cur = null;
  const at = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  for (let k = 0; k < pts.length - 1; k++) {
    const a = pts[k], b = pts[k + 1], iv = clipT(a, b, h);
    if (!iv) { if (cur) { out.push(cur); cur = null; } continue; }
    const [t0, t1] = iv;
    if (!cur) {
      const e = at(a, b, t0);
      cur = { pts: [e], tA: borderT(e, h) };
    }
    if (t1 < 1) {
      const x = at(a, b, t1);
      cur.pts.push(x);
      cur.tB = borderT(x, h);
      out.push(cur);
      cur = null;
    } else cur.pts.push({ x: b.x, y: b.y });
  }
  return out.filter(p => p.tB != null && p.pts.length >= 2);
}
