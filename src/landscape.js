// Land cover, vegetation, barriers and street furniture from OSM.
//
// Land cover polygons (parks, grass, woods, water, parking lots, pitches, ...) are draped onto
// the ground: on terrain they are clipped against the ground triangles and lie exactly in
// their planes, slightly lifted, so nothing pokes through. Trees come from mapped trees, tree
// rows and a deterministic scatter in woods and parks that keeps clear of ways, buildings
// and water. Barriers are extruded along their ways; furniture stands on the sidewalk or
// ground. The function also returns obstacle outlines for the free-roam collision grid.

import earcut from '../vendor/earcut.js';
import { clipPolygon, clipSegment, SegmentGrid, closestOnSegment, frames, offsetPts, dedupe, norm, polygonArea } from './geom.js';
import { assembleRings, pointInRing } from './network.js';
import { parseLength } from './profile.js';
import { seaAreas } from './coast.js';
import { emitProps } from './props.js';
import { emitParked, bikeMesh, BIKE_COLOURS } from './parked.js';
import { LHT } from './profile.js';

// Draw order (lift) and look per land cover class.
export const COVER = {
  farmland:   { group: 'landcover', mat: 'farmland', z: 1 },
  grass:      { group: 'landcover', mat: 'grass', z: 2 },
  park:       { group: 'landcover', mat: 'grass', z: 2, trees: 26 },
  wood:       { group: 'landcover', mat: 'forest_floor', z: 3, trees: 6.5 },
  scrub:      { group: 'landcover', mat: 'forest_floor', z: 3, shrubs: 4.5 },
  sand:       { group: 'landcover', mat: 'sand', z: 4 },
  pitch:      { group: 'landcover', mat: 'pitch', z: 5, lines: true },
  playground: { group: 'landcover', mat: 'playground', z: 5 },
  parking:    { group: 'parking_lot', mat: 'road', z: 6 },
  water:      { group: 'water', mat: 'water', z: 7 },
  sea:        { group: 'water', mat: 'sea', z: 7 },
};

export function coverClass(t) {
  if (!t || t.building || t.highway || t['area:highway']) return null;
  if (t.amenity === 'parking' && !/underground|multi-storey|rooftop/.test(t.parking ?? '')) return 'parking';
  if (t.natural === 'water' || t.waterway === 'riverbank' || t.landuse === 'reservoir' || t.landuse === 'basin' ||
      t.leisure === 'swimming_pool' || t.amenity === 'fountain') return 'water';
  if (t.leisure === 'pitch' || t.leisure === 'track') return 'pitch';
  if (t.leisure === 'playground') return 'playground';
  if (t.natural === 'beach' || t.natural === 'sand') return 'sand';
  if (t.landuse === 'forest' || t.natural === 'wood') return 'wood';
  if (t.natural === 'scrub' || t.natural === 'heath') return 'scrub';
  if (/^(park|garden|dog_park|common)$/.test(t.leisure ?? '') || /^(village_green|recreation_ground)$/.test(t.landuse ?? '')) return 'park';
  if (/^(grass|meadow|cemetery|allotments|orchard|vineyard|plant_nursery|greenfield|flowerbed)$/.test(t.landuse ?? '') ||
      t.natural === 'grassland' || t.natural === 'wetland') return 'grass';
  if (/^(farmland|farmyard|construction|brownfield|landfill|quarry)$/.test(t.landuse ?? '')) return 'farmland';
  return null;
}

// Land use: what an area is used for, drawn as a paved ground layer under the land cover
// (Cityscapes "ground"). Green spaces inside it come from the mapped land cover.
export const LANDUSE = {
  residential: { group: 'landuse_paved', mat: 'lu_residential', z: 0.3 },
  military:    { group: 'landuse_paved', mat: 'lu_military', z: 0.35 },
  industrial:  { group: 'landuse_paved', mat: 'lu_industrial', z: 0.4 },
  railway:     { group: 'landuse_paved', mat: 'lu_railway', z: 0.45 },
  commercial:  { group: 'landuse_paved', mat: 'lu_commercial', z: 0.5 },
  retail:      { group: 'landuse_paved', mat: 'lu_retail', z: 0.55 },
  education:   { group: 'landuse_paved', mat: 'lu_education', z: 0.6 },
  civic:       { group: 'landuse_paved', mat: 'lu_civic', z: 0.65 },
};

export function landUseClass(t) {
  if (!t || t.building || t.highway || t['area:highway']) return null;
  const l = t.landuse;
  if (l === 'residential') return 'residential';
  if (l === 'commercial') return 'commercial';
  if (l === 'retail') return 'retail';
  if (l === 'industrial' || l === 'port' || l === 'depot') return 'industrial';
  if (l === 'railway') return 'railway';
  if (l === 'military') return 'military';
  if (l === 'education' || /^(school|university|college|kindergarten)$/.test(t.amenity ?? '')) return 'education';
  if (l === 'religious' || l === 'institutional' || /^(hospital|townhall|courthouse|police|fire_station)$/.test(t.amenity ?? '')) return 'civic';
  return null;
}

// Closed ways and multipolygons classified as land cover or land use, clipped to the extent.
export function parseAreas(net) {
  const osm = net.osm, half = net.half, proj = net.proj;
  const covers = [], uses = [];
  if (!osm) return { covers, uses };
  const cache = new Map();
  const P = id => {
    let p = cache.get(id);
    if (!p) { const n = osm.nodes.get(id); if (!n) return null; p = proj.forward(n.lat, n.lon); cache.set(id, p); }
    return p;
  };
  const ringPts = ids => { const r = ids.map(P); return r.some(q => !q) ? null : r.map(q => ({ x: q.x, y: q.y })); };
  const classify = t => { const c = coverClass(t); if (c) return [covers, c]; const u = landUseClass(t); return u ? [uses, u] : null; };
  const wayById = new Map(osm.ways.map(w => [w.id, w]));
  for (const w of osm.ways) {
    const k = classify(w.tags);
    if (!k || w.nodes.length < 4 || w.nodes[0] !== w.nodes[w.nodes.length - 1]) continue;
    const r = ringPts(w.nodes.slice(0, -1));
    if (r) k[0].push({ cls: k[1], outer: r, holes: [], tags: w.tags, osm: { type: 'way', id: w.id } });
  }
  for (const rel of osm.relations ?? []) {
    if (rel.tags.type !== 'multipolygon') continue;
    const k = classify(rel.tags);
    if (!k) continue;
    const parts = { outer: [], inner: [] };
    for (const m of rel.members) {
      const w = m.type === 'way' && wayById.get(m.ref);
      if (w) parts[m.role === 'inner' ? 'inner' : 'outer'].push(w.nodes.filter(id => osm.nodes.has(id)));
    }
    const inners = assembleRings(parts.inner).map(ringPts).filter(Boolean);
    for (const ring of assembleRings(parts.outer).map(ringPts).filter(Boolean)) {
      k[0].push({ cls: k[1], outer: ring, holes: inners.filter(h => pointInRing(h[0], ring)), tags: rel.tags, osm: { type: 'relation', id: rel.id } });
    }
  }
  // Sea from coastlines (already clipped to the extent).
  if (osm.ways.some(w => w.tags.natural === 'coastline')) covers.push(...seaAreas(net));
  for (const c of [...covers, ...uses]) {
    c.outer = clipPolygon(c.outer, half);
    c.holes = c.holes.map(h => clipPolygon(h, half)).filter(h => h.length >= 3);
    c.area = c.outer.length >= 3 ? Math.abs(polygonArea(c.outer)) - c.holes.reduce((a, h) => a + Math.abs(polygonArea(h)), 0) : 0;
  }
  return { covers, uses };
}

// Land use around a point: the smallest enclosing area.
export function landUseAt(uses, p) {
  let best = null;
  for (const c of uses) {
    if (c.area <= 1 || (best && c.area >= best.area)) continue;
    if (pointInRing(p, c.outer) && !c.holes.some(h => pointInRing(p, h))) best = c;
  }
  return best?.cls ?? null;
}

const BARRIER = {
  hedge:          { group: 'vegetation', mat: 'hedge', w: 0.9, h: 1.4 },
  fence:          { group: 'fence', mat: 'fence', w: 0.06, h: 1.4 },
  wall:           { group: 'wall', mat: 'wall', w: 0.3, h: 1.8 },
  city_wall:      { group: 'wall', mat: 'wall', w: 1.2, h: 4 },
  retaining_wall: { group: 'wall', mat: 'wall', w: 0.4, h: 1.2 },
  guard_rail:     { group: 'guard_rail', mat: 'guard_rail', w: 0.12, h: 0.8, h0: 0.4 },
};

// Point objects: matched against node tags in order.
const FURNITURE = [
  ['street_lamp', t => t.highway === 'street_lamp'],
  ['bus_stop', t => t.highway === 'bus_stop' || (t.public_transport === 'platform' && t.bus === 'yes')],
  ['bench', t => t.amenity === 'bench' || t.leisure === 'picnic_table'],
  ['waste_basket', t => t.amenity === 'waste_basket' || t.amenity === 'recycling' && t.recycling_type === 'container'],
  ['bollard', t => t.barrier === 'bollard'],
  ['fire_hydrant', t => t.emergency === 'fire_hydrant' && t['fire_hydrant:type'] !== 'underground'],
  ['post_box', t => t.amenity === 'post_box'],
  ['street_cabinet', t => t.man_made === 'street_cabinet'],
  ['advertising_column', t => t.advertising === 'column'],
  ['telephone', t => t.amenity === 'telephone'],
  ['bicycle_parking', t => t.amenity === 'bicycle_parking'],
];

const hash = (a, b = 0) => {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d); h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};

// Local height of the sea surface (0 m above sea level).
export const SEA_LEVEL = net => (net.terrain ? -net.terrain.originElevation : 0);

// Height of a draped layer above the ground, by draw order z.
export const liftOf = (G, z) => (G.flat ? 0.0008 + 0.0024 * z : 0.01 * z);

export function emitLandscape(ms, net, o, feat, G, surface, counts) {
  const osm = net.osm;
  // knock: lamp posts free roam can run over ({ x, y, h, H, kind: 'lamp', f, lamp: index in lamps }).
  const out = { points: [], lines: [], lamps: [], seats: [], trees: [], knock: [] };
  if (!osm) return out;
  const half = net.half;
  const proj = net.proj;
  const cache = new Map();
  const P = id => {
    let p = cache.get(id);
    if (!p) { const n = osm.nodes.get(id); if (!n) return null; p = proj.forward(n.lat, n.lon); cache.set(id, p); }
    return p;
  };
  const ground = G.sample;
  const flat = G.flat;

  // ---------- land cover and land use ----------
  const areas = net.areasParsed ?? parseAreas(net);
  const covers = areas.covers;
  const live = covers.filter(c => c.area > 1);
  const inCover = (c, p) => pointInRing(p, c.outer) && !c.holes.some(h => pointInRing(p, h));
  if (o.landuse !== false) {
    for (const c of areas.uses) {
      if (c.area <= 1) continue;
      const k = LANDUSE[c.cls];
      const f = feat({ kind: 'landuse', cls: c.cls, [c.osm.type === 'way' ? 'wayIds' : 'relationIds']: [c.osm.id], tags: c.tags, area: Math.round(c.area) });
      drape(ms.get(k.group, k.mat), c, G, liftOf(G, k.z), f);
      counts.landuse++;
    }
  }
  if (o.landcover !== false) {
    for (const c of live) {
      const k = COVER[c.cls];
      const f = feat({ kind: 'landcover', cls: c.cls, [c.osm.type === 'way' ? 'wayIds' : 'relationIds']: [c.osm.id], tags: c.tags, area: Math.round(c.area) });
      const lift = liftOf(G, k.z);
      // On terrain the sea is a flat surface at sea level, not draped over the DEM (which
      // includes bathymetry); the ground below it is pushed under sea level.
      if (c.sea && !G.flat && net.terrain) drape(ms.get(k.group, k.mat), c, { ...G, H: new Float32Array(G.N * G.N).fill(SEA_LEVEL(net)) }, 0, f);
      else drape(ms.get(k.group, k.mat), c, G, lift, f);
      counts.landcover++;
      if (k.lines) pitchLines(ms.get('landcover', 'marking_white'), c, ground, lift + (flat ? 0.0012 : 0.01), f);
    }
  }

  // ---------- obstacles for scatter placement ----------
  const ways = new SegmentGrid(20);
  for (const e of net.road.edges) {
    const w = Math.max(e.prof.hwL + (e.prof.left.has ? e.prof.left.width : 0), e.prof.hwR + (e.prof.right.has ? e.prof.right.width : 0));
    for (let k = 0; k < e.pts.length - 1; k++) ways.insert(e.pts[k], e.pts[k + 1], { w, road: e, k });
  }
  for (const e of net.path.edges) for (let k = 0; k < e.pts.length - 1; k++) ways.insert(e.pts[k], e.pts[k + 1], { w: e.prof.width / 2, path: e });
  for (const e of net.rail?.edges ?? []) for (let k = 0; k < e.pts.length - 1; k++) ways.insert(e.pts[k], e.pts[k + 1], { w: e.prof.width / 2 + 0.5 });
  const nearWay = (p, extra) => {
    for (const it of ways.query(p, 30)) {
      const c = closestOnSegment(p, it.a, it.b);
      if (Math.hypot(c.x - p.x, c.y - p.y) < it.data.w + extra) return true;
    }
    return false;
  };
  // Carriageways: a point more than 0.3 m inside a road's edge on the same level (the road is
  // drawn wider than the street is, or the object is mapped loosely). Barriers leave those
  // parts out; posts, lamps and trees move to the curb on their side. Either way they neither
  // stand on the road nor stop the traffic.
  const carriageway = q => {
    let best = null;
    for (const it of ways.query(q, 25)) {
      const e = it.data.road;
      if (!e || e.prof.bridge || e.prof.layer < 0) continue;
      const c = closestOnSegment(q, it.a, it.b), d = Math.hypot(c.x - q.x, c.y - q.y);
      const left = (it.b.x - it.a.x) * (q.y - it.a.y) - (it.b.y - it.a.y) * (q.x - it.a.x) > 0;
      const hw = left ? e.prof.hwL : e.prof.hwR;
      if (d < hw - 0.3 && (!best || hw - d > best.depth)) best = { c, d, left, hw, depth: hw - d, t: norm(it.b.x - it.a.x, it.b.y - it.a.y) };
    }
    return best;
  };
  // null: no room beside the road (a median between two carriageways drawn too wide).
  const toCurb = (q, gap = 0.6) => {
    for (let i = 0; i < 3; i++) {
      const hit = carriageway(q);
      if (!hit) { if (i) counts.movedToCurb = (counts.movedToCurb ?? 0) + 1; return q; }
      const s = hit.left ? 1 : -1, nx = -hit.t.y * s, ny = hit.t.x * s;
      q = { ...q, x: hit.c.x + nx * (hit.hw + gap), y: hit.c.y + ny * (hit.hw + gap) };
    }
    counts.droppedOnRoad = (counts.droppedOnRoad ?? 0) + 1;
    return null;
  };
  net.toCurb = toCurb;          // for mapped traffic signs (signs.js runs after this)
  const offRoads = line => {
    const D = densifyLine(line, 1), inside = D.map(q => !!carriageway(q));
    if (!inside.some(Boolean)) return [line];
    const runs = [];
    let cur = [];
    D.forEach((q, i) => { if (inside[i]) { if (cur.length >= 2) runs.push(cur); cur = []; } else cur.push(q); });
    if (cur.length >= 2) runs.push(cur);
    counts.barriersClipped = (counts.barriersClipped ?? 0) + 1;
    return runs;
  };
  const bGrid = new Map();
  const bKey = (i, j) => i * 100003 + j;
  // Buildings and their roof stairs.
  for (const fp of [...net.footprints, ...(net.stairFootprints ?? [])]) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of fp.outer) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    for (let i = Math.floor(x0 / 25); i <= Math.floor(x1 / 25); i++) for (let j = Math.floor(y0 / 25); j <= Math.floor(y1 / 25); j++) {
      if (!bGrid.has(bKey(i, j))) bGrid.set(bKey(i, j), []);
      bGrid.get(bKey(i, j)).push(fp);
    }
  }
  const inBuilding = (p, pad = 0) => {
    for (const fp of bGrid.get(bKey(Math.floor(p.x / 25), Math.floor(p.y / 25))) ?? []) {
      if (pointInRing(p, fp.outer)) return true;
      if (pad > 0) for (let i = 0, j = fp.outer.length - 1; i < fp.outer.length; j = i++) {
        const c = closestOnSegment(p, fp.outer[j], fp.outer[i]);
        if (Math.hypot(c.x - p.x, c.y - p.y) < pad) return true;
      }
    }
    return false;
  };
  const bare = live.filter(c => /^(water|sea|parking|pitch|playground|sand)$/.test(c.cls));
  const onBare = p => bare.some(c => inCover(c, p));

  // ---------- trees ----------
  const treesOut = [];
  const addTree = (x, y, H, R, conifer, f, shrub = false) => {
    if (!shrub) { const q = toCurb({ x, y }, 0.9); if (!q) return; ({ x, y } = q); }
    if (Math.abs(x) > half || Math.abs(y) > half) return;
    treesOut.push({ x, y, H, R, conifer, f, shrub });
  };
  if (o.trees !== false) {
    for (const [id, n] of osm.nodes) {
      const t = n.tags;
      if (t?.natural !== 'tree') continue;
      const p = proj.forward(n.lat, n.lon);
      const r = hash(id, 7);
      const H = Math.min(40, parseLength(t.height) ?? parseLength(t.est_height) ?? 7 + r * 7);
      const R = (parseLength(t.diameter_crown) ?? H * (0.45 + 0.2 * hash(id, 3))) / 2;
      addTree(p.x, p.y, H, R, t.leaf_type === 'needleleaved', feat({ kind: 'tree', nodeId: id, tags: t, height: +H.toFixed(1) }));
    }
    for (const w of osm.ways) {
      if (w.tags.natural !== 'tree_row') continue;
      const pts = w.nodes.map(P).filter(Boolean);
      const f = feat({ kind: 'tree_row', wayIds: [w.id], tags: w.tags });
      // One tree every 9 m, starting 4 m in.
      let acc = 0, next = 4;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1], L = Math.hypot(b.x - a.x, b.y - a.y);
        while (next <= acc + L) {
          const s = next - acc, r = hash(w.id, Math.round(next * 10));
          const H = parseLength(w.tags.height) ?? 8 + 5 * r;
          addTree(a.x + ((b.x - a.x) * s) / L, a.y + ((b.y - a.y) * s) / L, H, H * 0.3, w.tags.leaf_type === 'needleleaved', f);
          next += 9;
        }
        acc += L;
      }
    }
    // Scatter: jittered grid, deterministic per position.
    const budget = o.maxTrees ?? 12000;
    const scatterArea = live.reduce((a, c) => a + (COVER[c.cls].trees ? c.area / COVER[c.cls].trees ** 2 : COVER[c.cls].shrubs ? c.area / COVER[c.cls].shrubs ** 2 : 0), 0);
    const thin = Math.max(1, Math.sqrt(scatterArea / Math.max(1, budget - treesOut.length)));
    for (const c of live) {
      const k = COVER[c.cls];
      const sp0 = k.trees ?? k.shrubs;
      if (!sp0) continue;
      const sp = sp0 * thin;
      const f = feat({ kind: k.shrubs ? 'shrubs' : 'trees', cls: c.cls, [c.osm.type === 'way' ? 'wayIds' : 'relationIds']: [c.osm.id], tags: c.tags, scattered: true });
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of c.outer) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
      const lt = c.tags.leaf_type;
      for (let i = Math.floor(x0 / sp); i <= Math.ceil(x1 / sp); i++) for (let j = Math.floor(y0 / sp); j <= Math.ceil(y1 / sp); j++) {
        const p = { x: (i + 0.15 + 0.7 * hash(i, j)) * sp, y: (j + 0.15 + 0.7 * hash(j + 7919, i)) * sp };
        if (!inCover(c, p) || onBare(p)) continue;
        const R = k.shrubs ? 1 + hash(i, j + 3) : 2.3 + 2.4 * hash(i + 11, j);
        if (nearWay(p, R * 0.6 + 0.8) || inBuilding(p, R * 0.6)) continue;
        const r = hash(i * 3, j * 5);
        const conifer = lt === 'needleleaved' || (lt === 'mixed' && r < 0.5) || (!lt && c.cls === 'wood' && r < 0.25);
        if (k.shrubs) addTree(p.x, p.y, 1.2 + r, R, false, f, true);
        else addTree(p.x, p.y, (conifer ? 12 : 9) + 9 * r, conifer ? R * 0.75 : R, conifer, f);
      }
    }
    for (const t of treesOut) {
      const h0 = ground(t.x, t.y) - 0.15;
      tree(ms, t, h0);
      out.points.push(t.x, t.y, t.shrub ? 0.5 : Math.max(0.3, 0.12 + t.H * 0.012));
      // For Christmas lights: street trees (near a road or path) are the lit ones.
      if (!t.shrub) out.trees.push(t.x, t.y, h0, t.H, t.R, t.conifer ? 1 : 0, nearWay(t, 12) ? 1 : 0);
    }
    counts.trees = treesOut.filter(t => !t.shrub).length;
    counts.shrubs = treesOut.length - counts.trees;
  }

  // ---------- barriers ----------
  if (o.furniture !== false) {
    for (const w of osm.ways) {
      const def = BARRIER[w.tags.barrier];
      if (!def || (def.group === 'vegetation' && o.trees === false)) continue;
      const W = parseLength(w.tags.width) ?? def.w, Hh = parseLength(w.tags.height) ?? def.h;
      const f = feat({ kind: 'barrier', cls: w.tags.barrier, wayIds: [w.id], tags: w.tags, height: Hh });
      const all = w.nodes.map(P);
      if (all.some(q => !q)) continue;
      for (const piece of clipLine(all, half).flatMap(offRoads)) {
        const pts = densifyLine(piece, flat ? 1e9 : 4).map(q => ({ ...q, h: ground(q.x, q.y) }));
        if (pts.length < 2) continue;
        extrude(ms.get(def.group, def.mat), pts, W, (def.h0 ?? 0), Hh, f);
        out.lines.push({ pts: Float32Array.from(pts.flatMap(q => [q.x, q.y])), w: Math.max(W, 0.3), h: Hh });   // h: free roam jumps over
        counts.barriers++;
      }
    }
  }

  // ---------- street furniture ----------
  if (o.furniture !== false) {
    const roadDir = p => {
      let best = null, bd = 25;
      for (const it of ways.query(p, 25)) {
        if (!it.data.road && !it.data.path) continue;
        const c = closestOnSegment(p, it.a, it.b), d = Math.hypot(c.x - p.x, c.y - p.y);
        if (d < bd) { bd = d; best = { c, t: norm(it.b.x - it.a.x, it.b.y - it.a.y), d, data: it.data, a: it.a, b: it.b }; }
      }
      return best;
    };
    for (const [id, n] of osm.nodes) {
      const t = n.tags;
      if (!t) continue;
      const kind = FURNITURE.find(([, test]) => test(t))?.[0];
      if (!kind) continue;
      let p = proj.forward(n.lat, n.lon);
      if (Math.abs(p.x) > half - 0.5 || Math.abs(p.y) > half - 0.5) continue;
      const near = roadDir(p);
      // Objects mapped on a road centreline (bus stops, lamps) move to the right-hand curb.
      if (near?.data.road && near.d < 0.5) {
        const e = near.data.road, nx = -near.t.y, ny = near.t.x;
        const lh = /^(gb|ie|jp|au|nz|in|za)$/.test(o.countryCode ?? '');
        const side = lh ? 1 : -1;
        const hw = side > 0 ? e.prof.hwL : e.prof.hwR;
        p = { x: p.x + nx * side * (hw + 0.6), y: p.y + ny * side * (hw + 0.6) };
      } else p = toCurb(p);
      if (!p) continue;
      const h = surface(p.x, p.y);
      const yaw = near ? Math.atan2(near.t.y, near.t.x) : hash(id) * Math.PI;
      // Facing the road: unit vector from the object toward the nearest way.
      const toWay = near && near.d > 0.01 ? norm(near.c.x - p.x, near.c.y - p.y) : { x: Math.cos(yaw + Math.PI / 2), y: Math.sin(yaw + Math.PI / 2) };
      const f = feat({ kind: 'furniture', cls: kind, nodeId: id, tags: t });
      const r = furniture(ms, kind, p, h, yaw, toWay, t, f, o, counts, out.seats, id);
      if (r?.pts) out.lines.push(r);            // a row (bicycle parking)
      else if (r > 0) out.points.push(p.x, p.y, r);
      if (kind === 'street_lamp') {
        out.lamps.push(p.x + toWay.x * 1.3, p.y + toWay.y * 1.3, h, parseLength(t.height) ?? 6);
        out.knock.push({ x: p.x, y: p.y, h, H: parseLength(t.height) ?? 6, kind: 'lamp', f, lamp: out.lamps.length / 4 - 1 });
      }
      counts.furniture++;
    }

    // Street lamps where the map has none: along streets with a sidewalk (on the road or mapped
    // separately), 0.7 m behind the curb, about every 30 m (both sides on wide streets, alternating sides on narrow ones),
    // clear of junction ends, crossings, buildings, other objects and mapped lamps.
    if (o.inferLamps !== false) {
      const G20 = new Map(), key = (x, y) => `${Math.floor(x / 20)},${Math.floor(y / 20)}`;
      const put = (grid, q) => { const k = key(q.x, q.y); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(q); };
      const near = (grid, q, r, rOf = () => 0) => {
        const i0 = Math.floor(q.x / 20), j0 = Math.floor(q.y / 20);
        for (let i = i0 - 1; i <= i0 + 1; i++) for (let j = j0 - 1; j <= j0 + 1; j++) for (const m of grid.get(`${i},${j}`) ?? []) if (Math.hypot(m.x - q.x, m.y - q.y) < r + rOf(m)) return true;
        return false;
      };
      for (let i = 0; i < out.lamps.length; i += 4) put(G20, { x: out.lamps[i], y: out.lamps[i + 1] });
      const objs = new Map(), keep = new Map();
      for (let i = 0; i < out.points.length; i += 3) put(objs, { x: out.points[i], y: out.points[i + 1], r: out.points[i + 2] });
      for (const c of net.crossingNodes ?? []) put(keep, { x: c.x, y: c.y });
      for (const c of net.crossings ?? []) for (const q of c.pts) put(keep, q);
      for (const e of net.road.edges) {
        const p = e.prof, T = e.tp;
        // A side with a sidewalk, drawn on the road or mapped as its own way beside it.
        const walk = sd => sd?.has || sd?.src === 'separate' || sd?.src === 'separate-detected';
        if (!T || p.bridge || p.layer < 0 || (!walk(p.left) && !walk(p.right))) continue;
        const { P, cumP } = T, Ltot = cumP[cumP.length - 1];
        if (Ltot < 16) continue;
        const wide = p.travel >= 7 || /^(trunk|primary|secondary)/.test(p.cls), H = wide ? 8 : 6, step = wide ? 32 : 26;
        const at = (s, lat) => {
          let i = 1;
          while (i < P.length - 1 && cumP[i] < s) i++;
          const a = P[i - 1], b = P[i], seg = cumP[i] - cumP[i - 1] || 1, t = Math.max(0, Math.min(1, (s - cumP[i - 1]) / seg));
          const tx = (b.x - a.x) / seg, ty = (b.y - a.y) / seg;
          return { x: a.x + (b.x - a.x) * t - ty * lat, y: a.y + (b.y - a.y) * t + tx * lat, tx, ty };
        };
        const sides = [];
        if (walk(p.left)) sides.push([1, p.hwL]);
        if (walk(p.right)) sides.push([-1, p.hwR]);
        let k = 0;
        for (let sl = 9 + hash(e.wayIds?.[0] ?? 0, 5) * 8; sl < Ltot - 9; sl += step, k++) {
          for (const [sd, hw] of sides) {
            if (!wide && sides.length === 2 && (k % 2 === 0) !== (sd > 0)) continue;
            const c = at(sl + (wide && sd < 0 ? step / 2 : 0), sd * (hw + 0.7));
            if (Math.abs(c.x) > half - 2 || Math.abs(c.y) > half - 2) continue;
            if (near(G20, c, wide ? 16 : 13) || near(keep, c, 5) || near(objs, c, 0.8, m => m.r) || inBuilding(c, 0.8) || carriageway(c)) continue;
            const toWay = { x: sd * c.ty, y: -sd * c.tx };     // back toward the carriageway
            const h = surface(c.x, c.y);
            const f = feat({ kind: 'furniture', cls: 'street_lamp', inferred: true, wayIds: e.wayIds });
            furniture(ms, 'street_lamp', c, h, Math.atan2(c.ty, c.tx), toWay, { highway: 'street_lamp', height: String(H) }, f, o, counts, out.seats, 0);
            out.points.push(c.x, c.y, 0.2);
            out.lamps.push(c.x + toWay.x * 1.3, c.y + toWay.y * 1.3, h, H);
            out.knock.push({ x: c.x, y: c.y, h, H, kind: 'lamp', f, lamp: out.lamps.length / 4 - 1 });
            put(G20, c); put(objs, { x: c.x, y: c.y, r: 0.2 });
            counts.lampsInferred = (counts.lampsInferred ?? 0) + 1;
          }
        }
      }
    }
  }
  // ---------- procedural props and ground decals in open spaces ----------
  if (o.props !== false) {
    const P = emitProps(ms, {
      half, G, ground, nearWay, inBuilding, onBare, ways,
      covers: covers.filter(c => c.area > 1), uses: areas.uses.filter(c => c.area > 1), urban: net.urbanParsed ?? [],
      plazaTris: net.plazaTris ?? [], footprints: net.footprints, roads: net.road.edges, paths: net.path.edges,
      obstacles: out.points, liftOf: z => liftOf(G, z),
      coverZ: Object.fromEntries(Object.entries(COVER).map(([k, v]) => [k, v.z])),
      useZ: Object.fromEntries(Object.entries(LANDUSE).map(([k, v]) => [k, v.z])),
    }, o, feat, counts);
    out.points.push(...P.points);
    out.lines.push(...P.lines);
    out.seats.push(...P.seats);
    out.neon = P.neon;
  }

  // ---------- parked cars and bicycles ----------
  if (o.parkedVehicles !== false) {
    // Keep crossings, bus stops, signals and hydrants clear.
    const avoid = [];
    for (const c of net.crossingNodes ?? []) avoid.push({ x: c.x, y: c.y, r: 5 });
    for (const c of net.crossings ?? []) for (const q of c.pts) avoid.push({ x: q.x, y: q.y, r: 5 });
    for (const [, n] of osm.nodes) {
      const t = n.tags;
      if (!t) continue;
      const r = t.highway === 'bus_stop' ? 13 : t.highway === 'traffic_signals' ? 8 : t.emergency === 'fire_hydrant' ? 2.5 : t.highway === 'crossing' ? 5 : 0;
      if (r) { const q = proj.forward(n.lat, n.lon); avoid.push({ x: q.x, y: q.y, r }); }
    }
    const R = emitParked(ms, net, {
      half, ground, liftOf: z => liftOf(G, z), inBuilding, nearWay, avoid, curbHeight: o.curbHeight ?? 0.15,
      lots: covers.filter(c => c.cls === 'parking' && c.area > 1),
      leftHand: o.drivingSide === 'left' || (o.drivingSide !== 'right' && LHT.has(o.countryCode)),
    }, o, feat, counts);
    out.parked = R.parked;
  }
  out.points = Float32Array.from(out.points);
  out.lamps = Float32Array.from(out.lamps);
  out.trees = Float32Array.from(out.trees);
  return out;
}

// ---------- geometry ----------

// Land cover: flat ground gets the triangulated polygon; terrain gets the polygon cut along
// the ground triangles, each piece in the plane of its ground triangle.
export function drape(buf, c, G, lift, f) {
  if (G.flat && !G.H) {
    const flatArr = [], holeIdx = [];
    const rings = [c.outer, ...c.holes];
    rings.forEach((r, k) => { if (k) holeIdx.push(flatArr.length / 2); for (const q of r) flatArr.push(q.x, q.y); });
    const all = rings.flat();
    const idx = earcut(flatArr, holeIdx.length ? holeIdx : undefined);
    const vi = all.map(q => buf.v(q.x, q.y, G.h + lift, q.x, q.y));
    for (let t = 0; t < idx.length; t += 3) buf.tUp(vi[idx[t]], vi[idx[t + 1]], vi[idx[t + 2]], f);
    return;
  }
  const { half, n, N, step, H } = G;
  const rings = [c.outer, ...c.holes];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of c.outer) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
  const i0 = Math.max(0, Math.floor((x0 + half) / step)), i1 = Math.min(n - 1, Math.floor((x1 + half) / step));
  const j0 = Math.max(0, Math.floor((y0 + half) / step)), j1 = Math.min(n - 1, Math.floor((y1 + half) / step));
  // Cells touched by any ring edge need clipping; the rest are fully in or out (scanline).
  const touched = new Set();
  for (const r of rings) for (let k = 0; k < r.length; k++) {
    const a = r[k], b = r[(k + 1) % r.length];
    const L = Math.hypot(b.x - a.x, b.y - a.y), m = Math.max(1, Math.ceil(L / (step * 0.25)));
    for (let s = 0; s <= m; s++) {
      const x = a.x + ((b.x - a.x) * s) / m, y = a.y + ((b.y - a.y) * s) / m;
      const i = Math.floor((x + half) / step), j = Math.floor((y + half) / step);
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) touched.add((j + dj) * N + (i + di));
    }
  }
  const X = i => -half + i * step;
  const V = (i, j) => ({ x: X(i), y: X(j), h: H[j * N + i] + lift });
  const emit = (tri) => {
    const [a, b, d] = tri.map(q => buf.v(q.x, q.y, q.h, q.x, q.y));
    buf.tUp(a, b, d, f);
  };
  for (let j = j0; j <= j1; j++) {
    // Scanline crossings at the cell-centre row.
    const yc = X(j) + step / 2;
    const xs = [];
    for (const r of rings) for (let k = 0; k < r.length; k++) {
      const a = r[k], b = r[(k + 1) % r.length];
      if ((a.y > yc) !== (b.y > yc)) xs.push(a.x + ((yc - a.y) * (b.x - a.x)) / (b.y - a.y));
    }
    xs.sort((p, q) => p - q);
    for (let i = i0; i <= i1; i++) {
      const A = V(i, j), B = V(i + 1, j), C = V(i, j + 1), D = V(i + 1, j + 1);
      if (!touched.has(j * N + i)) {
        const xc = X(i) + step / 2;
        let inside = false;
        for (const x of xs) { if (x < xc) inside = !inside; else break; }
        if (inside) { emit([A, B, D]); emit([A, D, C]); }
        continue;
      }
      const triArea = Math.abs(polygonArea([A, B, D]));
      for (const T of [[A, B, D], [A, D, C]]) {
        const piece = clipToTriangle(c.outer, T);
        if (piece.length < 3) continue;
        // Holes clipped to the same triangle are cut out exactly (earcut with holes); a hole
        // that covers the whole triangle drops it.
        const hs = c.holes.map(h => clipToTriangle(h, T)).filter(h => h.length >= 3);
        if (hs.some(h => Math.abs(polygonArea(h)) > triArea * 0.999)) continue;
        const pts = [...piece], fl = [], holeIdx = [];
        for (const h of hs) { holeIdx.push(pts.length); pts.push(...h); }
        for (const q of pts) fl.push(q.x, q.y);
        const idx = earcut(fl, holeIdx.length ? holeIdx : undefined);
        for (let t = 0; t < idx.length; t += 3) {
          const tri = [pts[idx[t]], pts[idx[t + 1]], pts[idx[t + 2]]];
          if (Math.abs(polygonArea(tri)) < 1e-4) continue;     // slivers along cell diagonals
          emit(tri.map(q => ({ x: q.x, y: q.y, h: planeH(T, q.x, q.y) })));
        }
      }
    }
  }
}

function planeH([A, B, C], x, y) {
  const den = (B.y - C.y) * (A.x - C.x) + (C.x - B.x) * (A.y - C.y);
  const l1 = ((B.y - C.y) * (x - C.x) + (C.x - B.x) * (y - C.y)) / den;
  const l2 = ((C.y - A.y) * (x - C.x) + (A.x - C.x) * (y - C.y)) / den;
  return A.h * l1 + B.h * l2 + C.h * (1 - l1 - l2);
}

// Sutherland-Hodgman: subject polygon (any shape) against a convex triangle.
function clipToTriangle(poly, T) {
  const ccw = (T[1].x - T[0].x) * (T[2].y - T[0].y) - (T[1].y - T[0].y) * (T[2].x - T[0].x) > 0;
  let out = poly;
  for (let k = 0; k < 3 && out.length; k++) {
    const a = T[k], b = T[(k + 1) % 3];
    const side = p => ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) * (ccw ? 1 : -1) >= 0;
    const inp = out;
    out = [];
    for (let i = 0; i < inp.length; i++) {
      const cur = inp[i], prev = inp[(i + inp.length - 1) % inp.length];
      const ci = side(cur), pi = side(prev);
      if (ci !== pi) {
        const ex = cur.x - prev.x, ey = cur.y - prev.y;
        const den = (b.x - a.x) * ey - (b.y - a.y) * ex;
        const t = Math.abs(den) < 1e-12 ? 0 : -((b.x - a.x) * (prev.y - a.y) - (b.y - a.y) * (prev.x - a.x)) / den;
        out.push({ x: prev.x + ex * t, y: prev.y + ey * t });
      }
      if (ci) out.push(cur);
    }
  }
  return dedupe(out, 1e-4);
}

// White outline 0.6 m inside a pitch.
function pitchLines(buf, c, ground, lift, f) {
  const r = c.outer;
  if (r.length < 3) return;
  const ccw = polygonArea(r) > 0;
  const ring = [...r, r[0]];
  const fr = frames(ring);
  const s = ccw ? 1 : -1;
  const A = offsetPts(ring, fr, s * 0.6), B = offsetPts(ring, fr, s * 0.72);
  const h = q => ({ x: q.x, y: q.y, h: ground(q.x, q.y) + lift });
  buf.strip(A.map(h), B.map(h), f, i => [A[i].x, A[i].y], i => [B[i].x, B[i].y]);
}

function clipLine(pts, half) {
  const pieces = [];
  let cur = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const c = clipSegment(a, b, half);
    if (!c) { if (cur) { pieces.push(cur); cur = null; } continue; }
    const at = t => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    if (!cur) cur = [at(c[0])];
    else if (c[0] > 1e-9) { pieces.push(cur); cur = [at(c[0])]; }
    cur.push(at(c[1]));
    if (c[1] < 1 - 1e-9) { pieces.push(cur); cur = null; }
  }
  if (cur) pieces.push(cur);
  return pieces.map(p => dedupe(p, 0.01)).filter(p => p.length >= 2);
}
function densifyLine(pts, step) {
  const out = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1], m = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step);
    for (let k = 1; k <= m; k++) out.push({ x: a.x + ((b.x - a.x) * k) / m, y: a.y + ((b.y - a.y) * k) / m });
  }
  return out;
}

// Box swept along a polyline: two walls, a top and end caps.
function extrude(buf, pts, W, h0, Hh, f) {
  const fr = frames(pts);
  const L = offsetPts(pts, fr, W / 2), R = offsetPts(pts, fr, -W / 2);
  const bot = pts.map(q => q.h + h0 - (h0 ? 0 : 0.15)), top = pts.map(q => q.h + h0 + Hh - (h0 ? h0 : 0));
  buf.wall(L, top, bot, 1, f);
  buf.wall(R, top, bot, -1, f);
  buf.strip(L.map((q, i) => ({ x: q.x, y: q.y, h: top[i] })), R.map((q, i) => ({ x: q.x, y: q.y, h: top[i] })), f, i => [L[i].x, L[i].y], i => [R[i].x, R[i].y]);
  const m = pts.length - 1;
  const t0 = { x: -fr[0].tx, y: -fr[0].ty }, t1 = { x: fr[m].tx, y: fr[m].ty };
  buf.cap(L[0], R[0], top[0], bot[0], top[0], bot[0], t0, f);
  buf.cap(L[m], R[m], top[m], bot[m], top[m], bot[m], t1, f);
}

// Low-poly tree: hexagonal trunk and a faceted crown (broadleaved) or cone (conifer).
function tree(ms, t, h0) {
  const { x, y, H, R, conifer, f, shrub } = t;
  const bark = ms.get('vegetation', 'trunk');
  const leaf = ms.get('vegetation', conifer ? 'foliage_conifer' : 'foliage');
  const seed = hash(Math.round(x * 10), Math.round(y * 10));
  if (!shrub) {
    const rt = 0.12 + H * 0.012, ht = h0 + H * (conifer ? 0.3 : 0.5);
    const ring = [];
    for (let k = 0; k < 6; k++) { const a = (k / 6) * Math.PI * 2 + seed; ring.push({ x: x + Math.cos(a) * rt, y: y + Math.sin(a) * rt }); }
    for (let k = 0; k < 6; k++) {
      const a = ring[k], b = ring[(k + 1) % 6];
      bark.face([{ ...a, h: h0 }, { ...b, h: h0 }, { ...b, h: ht }, { ...a, h: ht }], { x: (a.x + b.x) / 2 - x, y: (a.y + b.y) / 2 - y, h: 0 }, f);
    }
  }
  const tri = (a, b, c) => {
    const cx = (a.x + b.x + c.x) / 3, cy = (a.y + b.y + c.y) / 3, ch = (a.h + b.h + c.h) / 3;
    leaf.face([a, b, c], { x: cx - x, y: cy - y, h: ch - (h0 + H * 0.62) }, f);
  };
  const K = conifer ? 8 : 7;
  const ringAt = (r, h, rot) => {
    const out = [];
    for (let k = 0; k < K; k++) {
      const a = (k / K) * Math.PI * 2 + rot, j = 0.85 + 0.3 * hash(k, Math.round(seed * 1e4));
      out.push({ x: x + Math.cos(a) * r * j, y: y + Math.sin(a) * r * j, h });
    }
    return out;
  };
  if (conifer) {
    const base = ringAt(R, h0 + H * 0.22, seed);
    const top = { x, y, h: h0 + H };
    const mid = { x, y, h: h0 + H * 0.22 };
    for (let k = 0; k < K; k++) {
      const a = base[k], b = base[(k + 1) % K];
      tri(a, b, top);
      leaf.face([a, mid, b], { x: 0, y: 0, h: -1 }, f);
    }
    return;
  }
  const hb = shrub ? h0 + 0.1 : h0 + H * 0.38;
  const r1 = ringAt(R * 0.92, shrub ? h0 + H * 0.45 : h0 + H * 0.58, seed);
  const r2 = ringAt(R * 0.75, shrub ? h0 + H * 0.85 : h0 + H * 0.86, seed + Math.PI / K);
  const bot = { x, y, h: hb }, top = { x: x + (seed - 0.5) * 0.4, y, h: h0 + H };
  for (let k = 0; k < K; k++) {
    const a = r1[k], b = r1[(k + 1) % K], c = r2[k], d = r2[(k + 1) % K];
    tri(bot, b, a);
    tri(a, b, d); tri(a, d, c);
    tri(c, d, top);
  }
}

// Street furniture; returns the collision radius (0: none).
// Seats ({x, y, h, yaw, kind, sit}) go to `seats` for the pedestrian simulation.
function furniture(ms, kind, p, h, yaw, toWay, t, f, o = {}, counts = {}, seats = [], id = 0) {
  const box = (group, mat, cx, cy, ux, uy, len, wid, z0, z1) => {
    const vx = -uy, vy = ux;
    const corners = [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([a, b]) => ({ x: cx + ux * a * len / 2 + vx * b * wid / 2, y: cy + uy * a * len / 2 + vy * b * wid / 2 }));
    ms.get(group, mat).box(corners, z0, z1, f);
  };
  const cyl = (group, mat, cx, cy, r, z0, z1, sides = 8) => {
    const buf = ms.get(group, mat);
    const ring = [];
    for (let k = 0; k < sides; k++) { const a = (k / sides) * Math.PI * 2; ring.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r }); }
    for (let k = 0; k < sides; k++) {
      const a = ring[k], b = ring[(k + 1) % sides];
      buf.face([{ ...a, h: z0 }, { ...b, h: z0 }, { ...b, h: z1 }, { ...a, h: z1 }], { x: (a.x + b.x) / 2 - cx, y: (a.y + b.y) / 2 - cy, h: 0 }, f);
    }
    buf.face(ring.map(q => ({ ...q, h: z1 })), { x: 0, y: 0, h: 1 }, f);
  };
  const ux = Math.cos(yaw), uy = Math.sin(yaw);
  switch (kind) {
    case 'street_lamp': {
      const H = parseLength(t.height) ?? 6;
      cyl('pole', 'pole_metal', p.x, p.y, 0.08, h - 0.1, h + H, 6);
      // Arm toward the road and a lamp head.
      const ax = p.x + toWay.x * 1.3, ay = p.y + toWay.y * 1.3;
      box('pole', 'pole_metal', (p.x + ax) / 2, (p.y + ay) / 2, toWay.x, toWay.y, 1.4, 0.08, h + H - 0.1, h + H);
      box('street_light', 'lamp', ax, ay, toWay.x, toWay.y, 0.6, 0.28, h + H - 0.25, h + H - 0.05);
      return 0.2;
    }
    case 'bus_stop': {
      cyl('pole', 'pole_metal', p.x, p.y, 0.05, h - 0.1, h + 2.6, 6);
      box('traffic_sign', 'sign', p.x, p.y, toWay.x, toWay.y, 0.05, 0.5, h + 2.1, h + 2.6);
      const face = Math.atan2(toWay.y, toWay.x);
      if (t.shelter !== 'no') {
        // Shelter behind the stop, parallel to the road, open toward it, with a bench.
        const bx = p.x - toWay.x * 1.4 + ux * 2.6, by = p.y - toWay.y * 1.4 + uy * 2.6;
        box('furniture', 'shelter_glass', bx - toWay.x * 0.65, by - toWay.y * 0.65, ux, uy, 3.6, 0.06, h, h + 2.3);
        box('furniture', 'shelter_frame', bx, by, ux, uy, 3.8, 1.5, h + 2.3, h + 2.42);
        for (const s of [-1, 1]) box('furniture', 'shelter_glass', bx + ux * s * 1.8, by + uy * s * 1.8, toWay.x, toWay.y, 1.3, 0.06, h, h + 2.3);
        const sx = bx - toWay.x * 0.33, sy = by - toWay.y * 0.33;
        box('furniture', 'bench_wood', sx, sy, ux, uy, 2.6, 0.4, h + 0.42, h + 0.47);
        for (const s of [-1, 1]) box('furniture', 'pole_metal', sx + ux * s * 1.1, sy + uy * s * 1.1, ux, uy, 0.06, 0.38, h - 0.05, h + 0.42);
        for (const s of [-0.85, 0, 0.85]) seats.push({ x: sx + ux * s - toWay.x * 0.05, y: sy + uy * s - toWay.y * 0.05, h, yaw: face, kind: 'stop', sit: true });
      }
      // Standing room next to the pole, on the side away from the shelter, facing the road.
      for (let k = 0; k < 4; k++) {
        const along = -0.6 - k * 0.95 + (hash(id, k) - 0.5) * 0.4, back = 0.7 + hash(id, k + 9) * 1.1;
        seats.push({ x: p.x + ux * along - toWay.x * back, y: p.y + uy * along - toWay.y * back, h, yaw: face + (hash(id, k + 17) - 0.5) * 0.9, kind: 'stop', sit: false });
      }
      return 0.15;
    }
    case 'bench': {
      const fx = -toWay.x, fy = -toWay.y;    // back toward away from the way
      box('furniture', 'bench_wood', p.x, p.y, ux, uy, 1.8, 0.45, h + 0.42, h + 0.48);
      box('furniture', 'bench_wood', p.x + fx * 0.22, p.y + fy * 0.22, ux, uy, 1.8, 0.05, h + 0.5, h + 0.9);
      for (const s of [-1, 1]) box('furniture', 'pole_metal', p.x + ux * s * 0.75, p.y + uy * s * 0.75, ux, uy, 0.06, 0.45, h - 0.05, h + 0.42);
      for (const s of [-0.45, 0.45]) seats.push({ x: p.x + ux * s - fx * 0.05, y: p.y + uy * s - fy * 0.05, h, yaw: Math.atan2(-fy, -fx), kind: 'bench', sit: true });
      return 0.6;
    }
    case 'waste_basket': cyl('furniture', 'bin', p.x, p.y, 0.25, h - 0.05, h + 0.9); return 0.3;
    case 'bollard': cyl('furniture', 'bollard', p.x, p.y, 0.1, h - 0.05, h + 0.9, 6); return 0.15;
    case 'fire_hydrant':
      cyl('furniture', 'hydrant', p.x, p.y, 0.14, h - 0.05, h + 0.65);
      cyl('furniture', 'hydrant', p.x, p.y, 0.09, h + 0.65, h + 0.8);
      return 0.25;
    case 'post_box': box('furniture', 'post_box', p.x, p.y, ux, uy, 0.5, 0.4, h - 0.05, h + 1.2); return 0.35;
    case 'street_cabinet': box('furniture', 'cabinet', p.x, p.y, ux, uy, 0.9, 0.4, h - 0.05, h + 1.3); return 0.5;
    case 'advertising_column': cyl('furniture', 'ad_column', p.x, p.y, 0.6, h - 0.05, h + 3, 12); return 0.7;
    case 'telephone': box('furniture', 'shelter_frame', p.x, p.y, ux, uy, 0.9, 0.9, h - 0.05, h + 2.3); return 0.55;
    case 'bicycle_parking': {
      // Hoops along the way, a bicycle in about 60 % of them (bikes are procedural).
      const k = Math.max(2, Math.min(10, parseInt(t.capacity, 10) / 2 || 5));
      const vx = -uy, vy = ux;
      for (let i = 0; i < k; i++) {
        const s = (i - (k - 1) / 2) * 0.8, cx = p.x + ux * s, cy = p.y + uy * s;
        for (const d of [-0.3, 0.3]) box('furniture', 'pole_metal', cx + vx * d, cy + vy * d, ux, uy, 0.05, 0.05, h - 0.05, h + 0.8);
        box('furniture', 'pole_metal', cx, cy, vx, vy, 0.65, 0.05, h + 0.75, h + 0.8);
        if (o.parkedVehicles !== false && hash(Math.round(p.x * 10) + i, Math.round(p.y * 10)) < 0.6) {
          bikeMesh(ms, { x: cx, y: cy }, Math.atan2(vy, vx) + (hash(i, Math.round(p.x)) < 0.5 ? 0 : Math.PI), h, Math.floor(hash(i * 7, Math.round(p.y)) * BIKE_COLOURS), f);
          counts.parkedBikes = (counts.parkedBikes ?? 0) + 1;
        }
      }
      // Collision: a capsule along the row, as deep as a parked bicycle is long.
      const e = (k - 1) * 0.4;
      return { pts: Float32Array.of(p.x - ux * e, p.y - uy * e, p.x + ux * e, p.y + uy * e), w: 1.8 };
    }
    default: return 0;
  }
}
