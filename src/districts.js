// Districts and regions from OSM: administrative boundaries (admin_level 7-11) and place
// polygons (place=city ... city_block, mapped as ways or multipolygons). Where an area has
// no sub-municipal polygons, districts fall back to Voronoi cells around place nodes
// (suburb, quarter, neighbourhood; else village, town, city), marked as approximate.
//
// Output (all in local metres):
//   regions: {id, name, kind ('admin' | 'place' | 'nodes'), level, place, adminLevel,
//             rings: [{outer, holes}], area, parent, label: {x, y}, osm}
//   grid:    finest region id per 10 m cell (-1 = none), for constant-time lookups
//   lines:   border polylines with heights, labels: name positions with heights.

import { assembleRings, pointInRing } from './network.js';
import { clipPolygon, polygonArea } from './geom.js';

// Finer regions get higher levels; place values sit between the admin levels they match.
const PLACE_LEVEL = { city: 8, town: 8, village: 8.5, borough: 9, suburb: 9.5, hamlet: 9.5, quarter: 10, neighbourhood: 10.5, city_block: 11.5 };
export const PLACE_RE = '^(city|town|village|hamlet|borough|suburb|quarter|neighbourhood|city_block)$';
const NODE_FINE = /^(suburb|quarter|neighbourhood|borough)$/;
const NODE_COARSE = /^(city|town|village|hamlet)$/;
export const URBAN_PLACE = /^(city|town|borough|suburb|quarter|neighbourhood|city_block)$/;

const levelOf = t => {
  if (t.boundary === 'administrative') {
    const l = parseInt(t.admin_level, 10);
    return l >= 7 && l <= 11 ? l : null;
  }
  return t.place && PLACE_LEVEL[t.place] != null ? PLACE_LEVEL[t.place] : null;
};
const nameOf = t => t?.name ?? t?.['name:en'] ?? null;

export function parseDistricts(net) {
  const osm = net.osm, half = net.half, proj = net.proj;
  const regions = [], places = [];
  if (!osm) return { regions, places };
  const cache = new Map();
  const P = id => {
    let p = cache.get(id);
    if (!p) { const n = osm.nodes.get(id); if (!n) return null; p = proj.forward(n.lat, n.lon); cache.set(id, p); }
    return p;
  };
  const ringPts = ids => { const r = ids.map(P); return r.some(q => !q) ? null : r.map(q => ({ x: q.x, y: q.y })); };
  const add = (t, polys, osmRef) => {
    const name = nameOf(t), level = levelOf(t);
    if (!name || level == null) return;
    const rings = [];
    let area = 0;
    for (const { outer, holes } of polys) {
      const o = clipPolygon(outer, half);
      if (o.length < 3) continue;
      const hs = holes.map(h => clipPolygon(h, half)).filter(h => h.length >= 3);
      const a = Math.abs(polygonArea(o)) - hs.reduce((s, h) => s + Math.abs(polygonArea(h)), 0);
      if (a < 50) continue;
      rings.push({ outer: o, holes: hs });
      area += a;
    }
    if (!rings.length) return;
    regions.push({ name, kind: t.boundary === 'administrative' ? 'admin' : 'place', level, place: t.place ?? null,
      adminLevel: t.admin_level ? +t.admin_level : null, rings, area, osm: osmRef, tags: t });
  };
  for (const w of osm.ways) {
    const t = w.tags;
    if (!t.place || w.nodes.length < 4 || w.nodes[0] !== w.nodes[w.nodes.length - 1]) continue;
    const r = ringPts(w.nodes.slice(0, -1));
    if (r) add(t, [{ outer: r, holes: [] }], { type: 'way', id: w.id });
  }
  const wayById = new Map(osm.ways.map(w => [w.id, w]));
  for (const rel of osm.relations ?? []) {
    const t = rel.tags;
    if (!(t.boundary === 'administrative' || (t.place && (t.type === 'multipolygon' || t.type === 'boundary')))) continue;
    if (levelOf(t) == null) continue;
    const parts = { outer: [], inner: [] };
    for (const m of rel.members) {
      const w = m.type === 'way' && wayById.get(m.ref);
      if (w && m.role !== 'subarea') parts[m.role === 'inner' ? 'inner' : 'outer'].push(w.nodes.filter(id => osm.nodes.has(id)));
    }
    const inners = assembleRings(parts.inner).map(ringPts).filter(Boolean);
    const polys = assembleRings(parts.outer).map(ringPts).filter(Boolean).map(o => ({ outer: o, holes: inners.filter(h => pointInRing(h[0], o)) }));
    add(t, polys, { type: 'relation', id: rel.id });
  }
  // The same area is often mapped twice (admin boundary and place polygon): keep the first.
  const seen = new Set();
  for (let i = regions.length - 1; i >= 0; i--) {
    const r = regions[i], k = `${r.name}|${Math.round(r.area / 1000)}`;
    if (seen.has(k)) regions.splice(i, 1); else seen.add(k);
  }
  for (const [id, n] of osm.nodes) {
    const t = n.tags;
    if (!t?.place || !nameOf(t) || !(NODE_FINE.test(t.place) || NODE_COARSE.test(t.place))) continue;
    const p = proj.forward(n.lat, n.lon);
    places.push({ name: nameOf(t), place: t.place, x: p.x, y: p.y, id });
  }
  return { regions, places };
}

// Convex Voronoi cell of site i, clipped to the square extent.
function voronoiCell(sites, i, half) {
  let poly = [{ x: -half, y: -half }, { x: half, y: -half }, { x: half, y: half }, { x: -half, y: half }];
  const a = sites[i];
  for (let j = 0; j < sites.length && poly.length; j++) {
    if (j === i) continue;
    const b = sites[j];
    const nx = b.x - a.x, ny = b.y - a.y, c = (b.x * b.x + b.y * b.y - a.x * a.x - a.y * a.y) / 2;
    const inside = p => p.x * nx + p.y * ny <= c;
    const out = [];
    for (let k = 0; k < poly.length; k++) {
      const p = poly[k], q = poly[(k + 1) % poly.length], ip = inside(p), iq = inside(q);
      if (ip) out.push(p);
      if (ip !== iq) {
        const t = (c - (p.x * nx + p.y * ny)) / ((q.x - p.x) * nx + (q.y - p.y) * ny);
        out.push({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
      }
    }
    poly = out;
  }
  return poly;
}

// Even-odd scanline fill of a region's rings into a grid of cell centres.
function rasterize(region, n, cs, half, visit) {
  for (const { outer, holes } of region.rings) {
    const rings = [outer, ...holes];
    let y0 = Infinity, y1 = -Infinity;
    for (const q of outer) { y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); }
    const j0 = Math.max(0, Math.floor((y0 + half) / cs)), j1 = Math.min(n - 1, Math.floor((y1 + half) / cs));
    for (let j = j0; j <= j1; j++) {
      const yc = -half + (j + 0.5) * cs, xs = [];
      for (const r of rings) for (let k = 0; k < r.length; k++) {
        const a = r[k], b = r[(k + 1) % r.length];
        if ((a.y > yc) !== (b.y > yc)) xs.push(a.x + ((yc - a.y) * (b.x - a.x)) / (b.y - a.y));
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const i0 = Math.max(0, Math.ceil((xs[k] + half) / cs - 0.5)), i1 = Math.min(n - 1, Math.floor((xs[k + 1] + half) / cs - 0.5));
        for (let i = i0; i <= i1; i++) visit(j * n + i);
      }
    }
  }
}

// Final districts: finest region per cell, node-based fallback, parents, borders, labels.
// top(x, y) gives the surface height for border lines and labels.
export function buildDistricts(net, parsed, top, cs = 10) {
  const half = net.half, n = Math.max(1, Math.round((2 * half) / cs));
  cs = (2 * half) / n;
  const regions = parsed.regions.slice().sort((a, b) => a.level - b.level || b.area - a.area);
  const total = 4 * half * half;
  // Sub-municipal polygons covering less than 40 % of the extent: add node-based districts.
  const fineArea = regions.filter(r => r.level >= 9).reduce((s, r) => s + r.area, 0);
  let mode = regions.length ? 'polygons' : 'none';
  if (fineArea < 0.4 * total) {
    const near = parsed.places.filter(p => Math.abs(p.x) < half * 3 && Math.abs(p.y) < half * 3);
    let sites = near.filter(p => NODE_FINE.test(p.place));
    if (sites.length < 2) sites = near.filter(p => NODE_COARSE.test(p.place));
    // One site per name (places are sometimes mapped twice).
    const byName = new Map();
    for (const s of sites) if (!byName.has(s.name) || Math.hypot(s.x, s.y) < Math.hypot(byName.get(s.name).x, byName.get(s.name).y)) byName.set(s.name, s);
    sites = [...byName.values()];
    if (sites.length >= 1) {
      mode = regions.length ? 'mixed' : 'nodes';
      const lvl = sites.every(s => NODE_COARSE.test(s.place)) ? 8.2 : 9.2;
      const polyByName = new Map(regions.map(r => [r.name, r]));
      sites.forEach((s, i) => {
        const cell = sites.length === 1 ? [{ x: -half, y: -half }, { x: half, y: -half }, { x: half, y: half }, { x: -half, y: half }] : voronoiCell(sites, i, half);
        if (cell.length < 3) return;
        // A place mapped both as polygon and as node: the node's cell extends the polygon.
        regions.push({ name: s.name, kind: 'nodes', level: lvl, place: s.place, adminLevel: null, rings: [{ outer: cell, holes: [] }],
          area: Math.abs(polygonArea(cell)), osm: { type: 'node', id: s.id }, approximate: true, site: s, alias: polyByName.get(s.name) ?? null });
      });
    }
  }
  // Finest region per cell. Polygons first, coarse to fine (ties: smaller area later). Node
  // cells then fill what only a municipality (or nothing) covers, inside the municipality
  // that holds their place node, so they do not spill over a border.
  const polys = regions.filter(r => r.kind !== 'nodes').sort((a, b) => a.level - b.level || b.area - a.area);
  const nodes = regions.filter(r => r.kind === 'nodes' && !r.alias);
  const aliases = regions.filter(r => r.kind === 'nodes' && r.alias);
  regions.length = 0;
  regions.push(...polys, ...nodes);
  regions.forEach((r, id) => { r.id = id; });
  const grid = new Int16Array(n * n).fill(-1);
  for (const r of polys) rasterize(r, n, cs, half, k => { const cur = grid[k]; if (cur < 0 || regions[cur].level <= r.level) grid[k] = r.id; });
  const inRegion = (r, p) => r.rings.some(({ outer, holes }) => pointInRing(p, outer) && !holes.some(h => pointInRing(p, h)));
  // Polygons are clipped to the extent, so a place node outside it is tested at the nearest
  // point inside.
  const lim = half - 0.5;
  const homeOf = site => {
    const p = { x: Math.max(-lim, Math.min(lim, site.x)), y: Math.max(-lim, Math.min(lim, site.y)) };
    return polys.filter(q => q.level < 9 && inRegion(q, p)).sort((a, b) => a.area - b.area)[0] ?? null;
  };
  const polyGrid = grid.slice();
  for (const r of [...nodes, ...aliases]) {
    const M = homeOf(r.site), target = r.alias ? r.alias.id : r.id;
    r.home = M;
    rasterize(r, n, cs, half, k => {
      const cur = polyGrid[k];
      if (cur < 0 ? !M : regions[cur].level < 9 && (!M || cur === M.id)) grid[k] = target;
    });
  }
  const cells = regions.map(() => ({ sx: 0, sy: 0, c: 0 }));
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const id = grid[j * n + i];
    if (id < 0) continue;
    const s = cells[id];
    s.sx += -half + (i + 0.5) * cs; s.sy += -half + (j + 0.5) * cs; s.c++;
  }
  for (const r of regions) {
    // Label at the centre of the cells the region owns (or of its outline), moved onto an
    // owned cell if the centre falls outside.
    const s = cells[r.id];
    let p;
    if (s.c) {
      p = { x: s.sx / s.c, y: s.sy / s.c };
      const i = Math.floor((p.x + half) / cs), j = Math.floor((p.y + half) / cs);
      if (grid[Math.min(n - 1, Math.max(0, j)) * n + Math.min(n - 1, Math.max(0, i))] !== r.id) {
        let best = Infinity, q = p;
        for (let jj = 0; jj < n; jj++) for (let ii = 0; ii < n; ii++) {
          if (grid[jj * n + ii] !== r.id) continue;
          const x = -half + (ii + 0.5) * cs, y = -half + (jj + 0.5) * cs, d = (x - p.x) ** 2 + (y - p.y) ** 2;
          if (d < best) { best = d; q = { x, y }; }
        }
        p = q;
      }
    } else {
      const o = r.rings[0].outer;
      p = { x: o.reduce((a, q) => a + q.x, 0) / o.length, y: o.reduce((a, q) => a + q.y, 0) / o.length };
    }
    r.cells = s.c;
    r.label = { x: p.x, y: p.y, h: top(p.x, p.y) };
  }
  // Parent: the finest coarser region around the label point.
  for (const r of regions) {
    if (r.kind === 'nodes') { r.parent = r.home ? r.home.id : -1; continue; }
    let best = null;
    for (const q of regions) if (q !== r && q.level < r.level && q.name !== r.name && inRegion(q, r.label) && (!best || q.level > best.level || (q.level === best.level && q.area < best.area))) best = q;
    r.parent = best ? best.id : -1;
  }
  // Borders: ring edges that do not lie on the extent boundary, resampled every 4 m.
  const ownsBorder = (id, x, y) => {
    const i0 = Math.floor((x + half) / cs), j0 = Math.floor((y + half) / cs);
    let mine = false, other = false;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const i = i0 + di, j = j0 + dj;
      if (i < 0 || j < 0 || i >= n || j >= n) continue;
      const g = grid[j * n + i];
      if (g === id) mine = true; else other = true;
    }
    return mine && other;
  };
  const lines = [];
  const onEdge = (a, b) => (Math.abs(a.x) > half - 0.05 && Math.abs(b.x) > half - 0.05 && Math.sign(a.x) === Math.sign(b.x)) ||
    (Math.abs(a.y) > half - 0.05 && Math.abs(b.y) > half - 0.05 && Math.sign(a.y) === Math.sign(b.y));
  for (const r of regions) {
    if (r.kind === 'nodes' && !r.cells) continue;
    for (const { outer, holes } of r.rings) for (const ring of [outer, ...holes]) {
      let cur = [];
      const flush = () => { if (cur.length >= 6) lines.push({ id: r.id, level: r.level, pts: Float32Array.from(cur) }); cur = []; };
      for (let k = 0; k < ring.length; k++) {
        const a = ring[k], b = ring[(k + 1) % ring.length];
        if (onEdge(a, b)) { flush(); continue; }
        const L = Math.hypot(b.x - a.x, b.y - a.y), m = Math.max(1, Math.ceil(L / 4));
        for (let s = cur.length ? 1 : 0; s <= m; s++) {
          const x = a.x + ((b.x - a.x) * s) / m, y = a.y + ((b.y - a.y) * s) / m;
          // Node-based cells: only where the grid really changes owner next to this region.
          if (r.kind === 'nodes' && !ownsBorder(r.id, x, y)) { flush(); continue; }
          cur.push(x, y, top(x, y));
        }
      }
      flush();
    }
  }
  const out = regions.map(r => ({
    id: r.id, name: r.name, kind: r.kind, level: r.level, place: r.place, adminLevel: r.adminLevel, area: Math.round(r.area),
    cells: r.cells, parent: r.parent, label: r.label, osm: r.osm, approximate: !!r.approximate,
    rings: r.rings.map(({ outer, holes }) => ({ outer: Float32Array.from(outer.flatMap(q => [q.x, q.y])), holes: holes.map(h => Float32Array.from(h.flatMap(q => [q.x, q.y]))) })),
  }));
  return { mode, cs, n, half, grid, regions: out, lines };
}

// Lookup helpers (also used on the main thread with the transferred result).
export function districtIdAt(D, x, y) {
  if (!D?.grid) return -1;
  const i = Math.floor((x + D.half) / D.cs), j = Math.floor((y + D.half) / D.cs);
  if (i < 0 || j < 0 || i >= D.n || j >= D.n) return -1;
  return D.grid[j * D.n + i];
}
// Names from the finest district outwards, e.g. ['Monte-Carlo', 'Monaco'].
export function districtChain(D, id) {
  const out = [];
  for (let k = id, guard = 0; k >= 0 && guard < 8; k = D.regions[k].parent, guard++) if (out[out.length - 1] !== D.regions[k].name) out.push(D.regions[k].name);
  return out;
}
