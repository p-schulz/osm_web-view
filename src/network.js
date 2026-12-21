// Builds the topological road and path networks from parsed OSM data:
// classify -> project -> clip -> (densify) -> heights -> split into edges between junctions.

import { createProjection } from './geo.js';
import { classifyWay, areaKind, roadProfile, pathProfile, flipRoadProfile, roadProfileKey, pathProfileKey, railProfile, railProfileKey, isTunnel, isBridge, crossingStyle, parseLength } from './profile.js';
import { dist, clipSegment, clipPolygon, cumulative, pointAt, SegmentGrid, closestOnSegment, norm } from './geom.js';

class MaxHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(v, k) {
    const a = this.a; a.push([v, k]);
    let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] >= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] > a[m][0]) m = l;
        if (r < a.length && a[r][0] > a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
}

// Clip a node polyline to [-half, half]^2. Returns pieces of point objects.
function clipPolyline(ids, P, half, nextId) {
  const pieces = [];
  let cur = null;
  for (let i = 0; i < ids.length - 1; i++) {
    const a = P(ids[i]), b = P(ids[i + 1]);
    const c = clipSegment(a, b, half);
    if (!c) { if (cur) { pieces.push(cur); cur = null; } continue; }
    const [t0, t1] = c;
    const at = t => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, h: 0, id: nextId() });
    if (!cur) cur = [t0 > 1e-9 ? at(t0) : a];
    else if (t0 > 1e-9) { pieces.push(cur); cur = [at(t0)]; }
    if (t1 < 1 - 1e-9) { cur.push(at(t1)); pieces.push(cur); cur = null; }
    else cur.push(b);
  }
  if (cur) pieces.push(cur);
  return pieces.filter(p => p.length >= 2);
}

// Insert points so that no segment is longer than `step` (terrain sampling).
function densify(pts, step, nextId) {
  const out = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const n = Math.ceil(dist(a, b) / step);
    for (let k = 1; k < n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n, h: 0, id: nextId() });
    out.push(b);
  }
  return out;
}

/**
 * Heights for every point of every piece:
 *  base  = terrain, smoothed along the network (grading), bridge decks interpolated
 *          between their abutments instead of following the valley below;
 *  lift  = for bridges that actually cross another way, deck at bridgeHeight * max(1, layer)
 *          with ramps at rampGrade on connected ways.
 */
function computeHeights(pieces, terrain, opts, stats) {
  const pts = [], index = new Map();
  const add = p => { let i = index.get(p); if (i === undefined) { i = pts.length; pts.push(p); index.set(p, i); } return i; };
  const adj = [];
  // Links carry a rail flag: track gets stronger smoothing and a gentler grade limit.
  const link = (a, b, L, r) => { (adj[a] ??= []).push([b, L, r]); (adj[b] ??= []).push([a, L, r]); };
  const onBridge = [], offBridge = [];
  for (const pc of pieces) {
    pc.idx = pc.pts.map(add);
    for (let i = 0; i < pc.idx.length; i++) {
      (pc.bridge ? onBridge : offBridge)[pc.idx[i]] = true;
      if (i) link(pc.idx[i - 1], pc.idx[i], dist(pc.pts[i - 1], pc.pts[i]), !!pc.rail);
    }
  }
  const n = pts.length;
  const base = new Float64Array(n);
  // Points used only by bridge pieces have no ground under them.
  const free = new Uint8Array(n);
  for (let i = 0; i < n; i++) free[i] = onBridge[i] && !offBridge[i] ? 1 : 0;

  if (terrain) {
    const d = new Float64Array(n);
    for (let i = 0; i < n; i++) d[i] = terrain.sample(pts[i].x, pts[i].y);
    base.set(d);
    // Screened-Poisson smoothing (Jacobi): data term vs. 1/L-weighted neighbours.
    // Smoothing length ~ L * sqrt(K / L), about 12 m for 8 m point spacing.
    const K = opts.gradeSmoothing ?? 20, KR = 60;
    let cur = Float64Array.from(d), next = new Float64Array(n);
    for (let it = 0; it < 80; it++) {
      for (let i = 0; i < n; i++) {
        if (free[i]) { next[i] = cur[i]; continue; }
        let num = d[i], den = 1;
        for (const [j, L, r] of adj[i] ?? []) {
          if (free[j]) continue;
          const c = (r ? KR : K) / Math.max(L, 2);
          num += c * cur[j]; den += c;
        }
        next[i] = num / den;
      }
      [cur, next] = [next, cur];
    }
    // Grade limiter: DEM artefacts (coasts, cliffs, voids) must not produce walls.
    const gmax = opts.maxGrade ?? 0.2, grail = opts.maxRailGrade ?? 0.035;
    for (let it = 0; it < 300; it++) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        if (free[i]) continue;
        for (const [j, L, r] of adj[i] ?? []) {
          if (j < i || free[j]) continue;
          const dh = cur[j] - cur[i], lim = (r ? grail : gmax) * Math.max(L, 0.5);
          if (Math.abs(dh) <= lim) continue;
          const corr = (Math.abs(dh) - lim) / 2 * Math.sign(dh);
          cur[i] += corr; cur[j] -= corr; moved = true;
        }
      }
      if (!moved) break;
    }
    base.set(cur);
  }

  // Bridge-only points: inverse-distance interpolation from the abutments (graph distance).
  const seen = new Uint8Array(n);
  for (let s = 0; s < n; s++) {
    if (!free[s] || seen[s]) continue;
    const comp = [], anchors = new Set();
    const stack = [s]; seen[s] = 1;
    while (stack.length) {
      const i = stack.pop(); comp.push(i);
      for (const [j] of adj[i] ?? []) {
        if (free[j]) { if (!seen[j]) { seen[j] = 1; stack.push(j); } } else anchors.add(j);
      }
    }
    if (!anchors.size) { const m = comp.reduce((a, i) => a + base[i], 0) / comp.length; comp.forEach(i => (base[i] = m)); continue; }
    const inComp = new Set(comp);
    const wsum = new Map(comp.map(i => [i, 0])), hsum = new Map(comp.map(i => [i, 0]));
    for (const a of anchors) {
      const dd = new Map([[a, 0]]);
      const q = [[0, a]];
      while (q.length) {
        q.sort((x, y) => y[0] - x[0]);
        const [dv, i] = q.pop();
        if (dv > dd.get(i)) continue;
        for (const [j, L] of adj[i] ?? []) {
          if (!inComp.has(j)) continue;
          const nd = dv + L;
          if (nd < (dd.get(j) ?? Infinity)) { dd.set(j, nd); q.push([nd, j]); }
        }
      }
      for (const i of comp) {
        const dv = dd.get(i);
        if (dv === undefined) continue;
        const w = 1 / Math.max(dv, 0.5);
        wsum.set(i, wsum.get(i) + w); hsum.set(i, hsum.get(i) + w * base[a]);
      }
    }
    for (const i of comp) if (wsum.get(i) > 0) base[i] = hsum.get(i) / wsum.get(i);
  }

  // Which bridges cross another way (road, path) at a lower level?
  const lift = new Float64Array(n);
  if (opts.elevateBridges) {
    const grid = new SegmentGrid(30);
    pieces.forEach((pc, k) => { for (let i = 0; i < pc.pts.length - 1; i++) grid.insert(pc.pts[i], pc.pts[i + 1], { k, i }); });
    const crossingWays = new Set();
    for (const pc of pieces) {
      if (!pc.bridge || crossingWays.has(pc.way.id)) continue;
      outer: for (let i = 0; i < pc.pts.length - 1; i++) {
        const a = pc.pts[i], b = pc.pts[i + 1];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        for (const it of grid.query(mid, dist(a, b) / 2 + 1)) {
          const other = pieces[it.data.k];
          if (other.way.id === pc.way.id || (other.bridge && other.layer >= pc.layer)) continue;
          if (it.a.id === a.id || it.a.id === b.id || it.b.id === a.id || it.b.id === b.id) continue;
          if (touches(a, b, it.a, it.b)) { crossingWays.add(pc.way.id); break outer; }
        }
      }
    }
    // Deck heights are lower bounds; everything ramps at rampGrade from the highest deck,
    // so adjacent decks of different layers blend instead of stepping.
    const heap = new MaxHeap();
    for (const pc of pieces) {
      if (!pc.bridge || !crossingWays.has(pc.way.id)) continue;
      const H = opts.bridgeHeight * Math.max(1, pc.layer);
      for (const i of pc.idx) if (H > lift[i]) lift[i] = H;
    }
    for (let i = 0; i < n; i++) if (lift[i] > 0) heap.push(lift[i], i);
    while (heap.size) {
      const [v, i] = heap.pop();
      if (v < lift[i]) continue;
      for (const [j, L, r] of adj[i] ?? []) {
        const c = v - (r ? opts.railRampGrade ?? 0.025 : opts.rampGrade) * L;
        if (c > 0.02 && c > lift[j]) { lift[j] = c; heap.push(c, j); }
      }
    }
    stats.liftedBridges = crossingWays.size;
  }
  for (let i = 0; i < n; i++) { pts[i].h = base[i] + lift[i]; pts[i].lift = lift[i]; pts[i].bridge = onBridge[i] ? 1 : 0; }
}

// Join member ways into closed rings (node id lists without the closing duplicate).
export function assembleRings(ways) {
  const pool = ways.filter(w => w.length >= 2).map(w => [...w]);
  const rings = [];
  while (pool.length) {
    let ring = pool.shift();
    for (let guard = 0; ring[0] !== ring[ring.length - 1] && guard < 10000; guard++) {
      const end = ring[ring.length - 1];
      const k = pool.findIndex(w => w[0] === end || w[w.length - 1] === end);
      if (k < 0) break;
      const w = pool.splice(k, 1)[0];
      ring = ring.concat((w[0] === end ? w : w.reverse()).slice(1));
    }
    if (ring.length >= 4 && ring[0] === ring[ring.length - 1]) rings.push(ring.slice(0, -1));
  }
  return rings;
}

export function pointInRing(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

// Segment intersection including end points (densified points can coincide exactly).
function touches(a, b, c, d) {
  const rx = b.x - a.x, ry = b.y - a.y, sx = d.x - c.x, sy = d.y - c.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return false;
  const qx = c.x - a.x, qy = c.y - a.y;
  const t = (qx * sy - qy * sx) / den, u = (qx * ry - qy * rx) / den;
  return t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9;
}

// Split pieces into edges between junction nodes.
// piece: {pts, way, prof, profRev, key, keyRev}
function buildGraph(pieces, forceJunction) {
  const inc = new Map();
  const add = (id, he) => { let a = inc.get(id); if (!a) inc.set(id, a = []); a.push(he); };
  pieces.forEach((p, pi) => {
    p.visited = new Uint8Array(p.pts.length - 1);
    for (let i = 0; i < p.pts.length - 1; i++) {
      add(p.pts[i].id, { p: pi, seg: i, dir: 1 });
      add(p.pts[i + 1].id, { p: pi, seg: i, dir: -1 });
    }
  });
  const keyOf = (pi, dir) => (dir > 0 ? pieces[pi].key : pieces[pi].keyRev);
  const jset = new Set();
  for (const [id, hs] of inc) {
    if (hs.length !== 2 || forceJunction(id)) { jset.add(id); continue; }
    const [a, b] = hs;
    if (keyOf(a.p, -a.dir) !== keyOf(b.p, b.dir)) jset.add(id);
  }
  const edges = [];
  const ptOf = (he, end) => {
    const p = pieces[he.p];
    return end ? p.pts[he.dir > 0 ? he.seg + 1 : he.seg] : p.pts[he.dir > 0 ? he.seg : he.seg + 1];
  };
  const walk = (startId, h0) => {
    const first = pieces[h0.p];
    const pts = [ptOf(h0, false)];
    const segs = [];   // per segment: OSM way and whether the edge runs along the way direction
    const ways = new Set([first.way.id]);
    let he = h0;
    let endId;
    for (;;) {
      pieces[he.p].visited[he.seg] = 1;
      const q = ptOf(he, true);
      if (dist(q, pts[pts.length - 1]) > 0.01) { pts.push(q); segs.push({ way: pieces[he.p].way, fwd: he.dir > 0 }); }
      else pts[pts.length - 1] = q;
      endId = q.id;
      ways.add(pieces[he.p].way.id);
      if (jset.has(endId)) break;
      const hs = inc.get(endId);
      const other = hs.find(x => !(x.p === he.p && x.seg === he.seg && x.dir === -he.dir));
      if (!other || pieces[other.p].visited[other.seg]) { jset.add(endId); break; }
      he = other;
    }
    pts[0] = ptOf(h0, false);
    edges.push({
      pts, segs,
      prof: h0.dir > 0 ? first.prof : first.profRev,
      way: first.way,
      wayIds: [...ways],
      a: startId,
      b: endId,
    });
  };
  for (const id of [...jset]) {
    for (const he of inc.get(id)) if (!pieces[he.p].visited[he.seg]) walk(id, he);
  }
  // Closed loops without any junction.
  pieces.forEach((p, pi) => {
    for (let i = 0; i < p.visited.length; i++) {
      if (p.visited[i]) continue;
      const id = p.pts[i].id;
      jset.add(id);
      walk(id, { p: pi, seg: i, dir: 1 });
    }
  });
  const kept = edges.filter(e => e.pts.length >= 2);
  const junctions = new Map();
  const jOf = (id, pt) => {
    let j = junctions.get(id);
    if (!j) junctions.set(id, j = { id, x: pt.x, y: pt.y, h: pt.h, lift: pt.lift ?? 0, tags: pt.tags, ends: [] });
    return j;
  };
  kept.forEach((e, i) => {
    e.index = i;
    jOf(e.a, e.pts[0]).ends.push({ edge: e, atStart: true });
    jOf(e.b, e.pts[e.pts.length - 1]).ends.push({ edge: e, atStart: false });
  });
  return { edges: kept, junctions };
}

export function buildNetwork(osm, opts, terrain = null) {
  const proj = createProjection(opts.lat, opts.lon);
  const half = opts.half;
  const stats = { ways: 0, roads: 0, paths: 0, rails: 0, crossings: 0, areas: 0, skippedTunnels: 0, buildings: 0, liftedBridges: 0 };

  const projected = new Map();
  const P = id => {
    let p = projected.get(id);
    if (!p) {
      const n = osm.nodes.get(id);
      p = proj.forward(n.lat, n.lon);
      p.h = 0; p.id = id;
      if (n.tags) p.tags = n.tags;
      projected.set(id, p);
    }
    return p;
  };

  const buildings = [], footprints = [];
  // Underground structures (station levels, garages, elevator shafts below the street) are
  // not drawn: they would stand on the ground above them, often across a road.
  const underground = t => {
    if (t.location === 'underground' || t.location === 'underwater' || t.tunnel === 'yes' || t.tunnel === 'culvert') return true;
    const lv = (t.level ?? '').split(/[;,]/).map(Number).filter(Number.isFinite);
    if (lv.length && Math.max(...lv) < 0) return true;
    return Number(t.layer) < 0 && t.location !== 'surface' && t.height == null && t['building:levels'] == null;
  };
  for (const b of osm.buildings ?? []) {
    const p = proj.forward(b.lat, b.lon);
    if (Math.abs(p.x) < half + 100 && Math.abs(p.y) < half + 100) buildings.push(p);
  }
  const classified = [];
  for (const w0 of osm.ways) {
    const nodes = w0.nodes.filter(id => osm.nodes.has(id));
    if (nodes.length < 2) continue;
    const w = nodes.length === w0.nodes.length ? w0 : { ...w0, nodes };
    const t = w.tags;
    if ((t.building || t['building:part']) && !t.highway) {
      let x = 0, y = 0;
      for (const id of nodes) { const q = P(id); x += q.x; y += q.y; }
      const c = { x: x / nodes.length, y: y / nodes.length };
      if (t.building) buildings.push(c);
      const closed = nodes.length >= 4 && nodes[0] === nodes[nodes.length - 1];
      if (closed && Math.abs(c.x) <= half && Math.abs(c.y) <= half && !underground(t)) {
        footprints.push({ outer: nodes.slice(0, -1).map(P).map(q => ({ x: q.x, y: q.y })), holes: [], tags: t, osm: { type: 'way', id: w.id }, part: !t.building });
      }
      continue;
    }
    const c = classifyWay(w);
    if (!c) continue;
    if (t.indoor === 'yes' || (t.area === 'yes' && c.kind !== 'area')) continue;
    if (!opts.includeTunnels && isTunnel(t)) { stats.skippedTunnels++; continue; }
    if (c.kind === 'path' && !opts.includePaths) continue;
    if (c.kind === 'area' && !opts.includeAreas) continue;
    if (c.kind === 'rail' && opts.railways === false) continue;
    classified.push({ w, c });
  }
  stats.ways = classified.length;
  stats.buildings = buildings.length;
  const hasBuildings = !!osm.hasBuildings || buildings.length > 0;

  let synth = -1;
  const nextId = () => synth--;
  const step = terrain ? (opts.densifyStep ?? 8) : 0;

  const roadPieces = [], pathPieces = [], railPieces = [], crossings = [], areas = [];
  const ring2d = ids => ids.map(P).map(q => ({ x: q.x, y: q.y }));
  for (const { w, c } of classified) {
    if (c.kind === 'area') {
      const poly = clipPolygon(ring2d(w.nodes.slice(0, -1)), half);
      if (poly.length >= 3) { areas.push({ pts: poly, holes: [], osm: { type: 'way', id: w.id, tags: w.tags }, ...c }); stats.areas++; }
      continue;
    }
    const bridge = isBridge(w.tags), layer = parseInt(w.tags.layer, 10) || 0;
    for (let pts of clipPolyline(w.nodes, P, half, nextId)) {
      if (step) pts = densify(pts, step, nextId);
      if (c.kind === 'road') {
        const prof = roadProfile(w, c.cls, opts);
        const profRev = flipRoadProfile(prof);
        roadPieces.push({ pts, way: w, prof, profRev, key: roadProfileKey(prof), keyRev: roadProfileKey(profRev), bridge, layer });
      } else if (c.kind === 'path') {
        const prof = pathProfile(w, c.cls);
        if (prof.raise === 'curb') prof.raise = opts.curbHeight;
        const key = pathProfileKey(prof);
        pathPieces.push({ pts, way: w, prof, profRev: prof, key, keyRev: key, bridge, layer });
      } else if (c.kind === 'rail') {
        const prof = railProfile(w);
        const key = railProfileKey(prof);
        railPieces.push({ pts, way: w, prof, profRev: prof, key, keyRev: key, bridge, layer, rail: true });
      } else if (c.kind === 'crossing') {
        crossings.push({ pts, way: w, style: c.style, width: parseLength(w.tags.width) ?? opts.crossingWidth, bridge, layer });
      }
    }
  }
  stats.roads = roadPieces.length; stats.paths = pathPieces.length; stats.rails = railPieces.length; stats.crossings = crossings.length;

  // Multipolygon areas (pedestrian squares with holes, area:highway relations, buildings).
  const wayById = new Map(osm.ways.map(w => [w.id, w]));
  const relRings = r => {
    const parts = { outer: [], inner: [] };
    for (const m of r.members) {
      const w = m.type === 'way' && wayById.get(m.ref);
      if (w) parts[m.role === 'inner' ? 'inner' : 'outer'].push(w.nodes.filter(id => osm.nodes.has(id)));
    }
    return { outers: assembleRings(parts.outer).map(ring2d), inners: assembleRings(parts.inner).map(ring2d) };
  };
  const buildingRelation = r => {
    const { outers, inners } = relRings(r);
    for (const o of outers) {
      const c = o.reduce((a, q) => ({ x: a.x + q.x / o.length, y: a.y + q.y / o.length }), { x: 0, y: 0 });
      buildings.push(c);
      if (Math.abs(c.x) > half || Math.abs(c.y) > half || underground(r.tags)) continue;
      footprints.push({ outer: o, holes: inners.filter(h => pointInRing(h[0], o)), tags: r.tags, osm: { type: 'relation', id: r.id }, part: false });
    }
  };
  if (osm.relations?.length) {
    for (const r of osm.relations) {
      if (r.tags.type !== 'multipolygon') continue;
      if (r.tags.building) { buildingRelation(r); continue; }
      const c = areaKind(r.tags);
      if (!c) continue;
      if (!opts.includeAreas) continue;
      const { outers, inners } = relRings(r);
      for (const o of outers) {
        const holes = inners.filter(h => pointInRing(h[0], o)).map(h => clipPolygon(h, half)).filter(h => h.length >= 3);
        const poly = clipPolygon(o, half);
        if (poly.length >= 3) { areas.push({ pts: poly, holes, osm: { type: 'relation', id: r.id, tags: r.tags }, ...c }); stats.areas++; }
      }
    }
  }

  stats.buildings = buildings.length;
  computeHeights([...roadPieces, ...pathPieces, ...railPieces, ...crossings], terrain, opts, stats);

  // Road info per node: widest half-width and local tangent (for paths/crossings meeting roads).
  const roadInfo = new Map();
  for (const rp of roadPieces) {
    const hw = Math.max(rp.prof.hwL, rp.prof.hwR);
    const n = rp.pts.length;
    for (let i = 0; i < n; i++) {
      const p = rp.pts[i];
      const a = rp.pts[Math.max(0, i - 1)], b = rp.pts[Math.min(n - 1, i + 1)];
      const t = norm(b.x - a.x, b.y - a.y);
      const cur = roadInfo.get(p.id);
      if (!cur) roadInfo.set(p.id, { hw, tx: t.x, ty: t.y, h: p.h, count: 1, interior: i > 0 && i < n - 1 });
      else {
        cur.count++;
        if (hw > cur.hw) { cur.hw = hw; cur.tx = t.x; cur.ty = t.y; }
      }
    }
  }

  const road = buildGraph(roadPieces, () => false);
  const path = buildGraph(pathPieces, id => roadInfo.has(id));
  const rail = buildGraph(railPieces, id => roadInfo.has(id));
  markEmbeddedRails(rail.edges, road.edges);

  resolveInferredSidewalks(road.edges, pathPieces, hasBuildings ? buildings : null, opts, stats);

  // Crossing nodes mapped only as nodes on roads.
  const crossingWayNodes = new Set();
  for (const c of crossings) for (const p of c.pts) crossingWayNodes.add(p.id);
  const crossingNodes = [];
  if (opts.crossings) {
    for (const [id, info] of roadInfo) {
      if (id < 0 || crossingWayNodes.has(id)) continue;
      const n = osm.nodes.get(id);
      if (n?.tags?.highway !== 'crossing') continue;
      if ((road.junctions.get(id)?.ends.length ?? 2) !== 2) continue;
      const style = crossingStyle(n.tags);
      if (style === 'none') continue;
      const p = P(id);
      crossingNodes.push({ id, x: p.x, y: p.y, h: p.h, ...info, style, tags: n.tags });
    }
  }

  return { proj, half, road, path, rail, crossings, crossingNodes, crossingWayNodes, areas, footprints, buildingCentres: buildings, roadInfo, stats, terrain, osm };
}

// Trams (and light rail) without an embedded tag run in the street when most of their
// length lies inside a carriageway.
function markEmbeddedRails(railEdges, roadEdges) {
  const grid = new SegmentGrid(25);
  for (const e of roadEdges) for (let i = 0; i < e.pts.length - 1; i++) grid.insert(e.pts[i], e.pts[i + 1], e);
  for (const e of railEdges) {
    if (e.prof.embedded !== null) continue;
    if (e.prof.cls !== 'tram' && e.prof.cls !== 'light_rail') { e.prof = { ...e.prof, embedded: false }; continue; }
    const cum = cumulative(e.pts), L = cum[cum.length - 1];
    let inside = 0, n = 0;
    for (let s = Math.min(2, L / 2); s < L; s += 6) {
      n++;
      const p = pointAt(e.pts, cum, s);
      for (const it of grid.query(p, 15)) {
        const q = closestOnSegment(p, it.a, it.b);
        if (Math.hypot(q.x - p.x, q.y - p.y) < Math.min(it.data.prof.hwL, it.data.prof.hwR) - 0.5) { inside++; break; }
      }
    }
    e.prof = { ...e.prof, embedded: n > 0 && inside / n >= 0.6 };
  }
}

// Inferred sidewalks are dropped outside built-up areas, where a separately mapped footway
// runs parallel, and where a parallel carriageway leaves no room (dual-carriageway medians).
function resolveInferredSidewalks(edges, pathPieces, buildings, opts, stats) {
  const grid = new SegmentGrid(25);
  for (const pp of pathPieces) {
    const t = pp.way.tags;
    if (!(pp.prof.sidewalk || ['footway', 'path', 'cycleway', 'pedestrian'].includes(pp.prof.cls))) continue;
    if (t.footway === 'crossing') continue;
    for (let i = 0; i < pp.pts.length - 1; i++) grid.insert(pp.pts[i], pp.pts[i + 1], pp);
  }
  const roadGrid = new SegmentGrid(25);
  for (const e of edges) for (let i = 0; i < e.pts.length - 1; i++) roadGrid.insert(e.pts[i], e.pts[i + 1], e);
  const bgrid = new Map(), BC = 40;
  if (buildings) for (let i = 0; i < buildings.length; i++) {
    const k = Math.floor(buildings[i].x / BC) + ',' + Math.floor(buildings[i].y / BC);
    let a = bgrid.get(k); if (!a) bgrid.set(k, a = []); a.push(i);
  }
  const buildingsNear = (pts, cum, L, R) => {
    const found = new Set();
    for (let s = 0; s <= L; s += 10) {
      const p = pointAt(pts, cum, s);
      for (let gx = Math.floor((p.x - R) / BC); gx <= Math.floor((p.x + R) / BC); gx++)
        for (let gy = Math.floor((p.y - R) / BC); gy <= Math.floor((p.y + R) / BC); gy++)
          for (const i of bgrid.get(gx + ',' + gy) ?? []) if (dist(buildings[i], p) <= R) found.add(i);
    }
    return found.size;
  };
  const sup = stats.sidewalksSuppressed = { rural: 0, separate: 0, parallelRoad: 0 };
  const ws = opts.sidewalkWidth;
  for (const e of edges) {
    const sides = [];
    if (e.prof.left.src === 'inferred') sides.push(['left', 1, e.prof.hwL]);
    if (e.prof.right.src === 'inferred') sides.push(['right', -1, e.prof.hwR]);
    const infPark = !!(e.prof.parkL?.inferred || e.prof.parkR?.inferred);
    if (!sides.length && !infPark) continue;
    const cum = cumulative(e.pts);
    const L = cum[cum.length - 1];
    const prof = { ...e.prof };
    e.prof = prof;

    // Built-up test: explicit urban/rural tagging first, then building density.
    let builtUp = true;
    if (opts.builtUpOnly === false) builtUp = true;
    else if (prof.urban === 'rural') builtUp = false;
    else if (prof.urban !== 'urban' && buildings) {
      const per100 = (buildingsNear(e.pts, cum, L, 60) * 100) / Math.max(L, 40);
      builtUp = per100 >= (opts.builtUpDensity ?? 1.5);
    }
    if (!builtUp) {
      for (const [name] of sides) { prof[name] = { has: false, width: 0, src: 'not-built-up' }; sup.rural++; }
      // Inferred street parking goes too: the cross-section shrinks back to the lanes.
      for (const [k, hw] of [['parkL', 'hwL'], ['parkR', 'hwR']]) {
        if (!prof[k]?.inferred) continue;
        prof[hw] -= prof[k].width; prof.width -= prof[k].width; prof[k] = null;
      }
      if (infPark) stats.parkingDropped = (stats.parkingDropped ?? 0) + 1;
      continue;
    }

    const samples = [];
    const ns = Math.max(1, Math.floor((L * 0.7) / 5));
    for (let k = 0; k < ns; k++) samples.push(L * (0.15 + (0.7 * (k + 0.5)) / ns));
    for (const [name, s, hw] of sides) {
      const near = (g, p, t, R, accept) => {
        const nx = -t.y * s, ny = t.x * s;
        for (const it of g.query(p, R)) {
          if (it.data === e) continue;
          const q = closestOnSegment(p, it.a, it.b);
          const lat = (q.x - p.x) * nx + (q.y - p.y) * ny;
          if (lat < hw * 0.6 || lat > accept(it)) continue;
          const d = norm(it.b.x - it.a.x, it.b.y - it.a.y);
          if (Math.abs(d.x * t.x + d.y * t.y) < 0.87) continue;
          return true;
        }
        return false;
      };
      let pathHits = 0, roadHits = 0;
      for (const sl of samples) {
        const p = pointAt(e.pts, cum, sl);
        const a = e.pts[p.seg], b = e.pts[p.seg + 1];
        const t = norm(b.x - a.x, b.y - a.y);
        if (near(grid, p, t, hw + ws + 7, () => hw + ws + 7)) pathHits++;
        else if (near(roadGrid, p, t, hw + 2 * ws + 16, it => hw + Math.max(it.data.prof.hwL, it.data.prof.hwR) + 2 * ws + 1.5)) roadHits++;
      }
      const n = samples.length;
      if (pathHits / n >= 0.35) { prof[name] = { has: false, width: 0, src: 'separate-detected' }; sup.separate++; }
      else if ((pathHits + roadHits) / n >= 0.5) { prof[name] = { has: false, width: 0, src: 'parallel-road' }; sup.parallelRoad++; }
    }
  }
}
