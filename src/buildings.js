// Simple building generator: extruded footprints with roofs.
//
// Heights: height / min_height, building:levels / building:min_level / roof:levels,
// roof:height; otherwise a default by building type (deterministic per OSM id, so the same
// data always gives the same city). Roofs: flat, gabled, hipped, pyramidal and skillion
// (half-hipped and mansard map to hipped, dome / onion / round to pyramidal), defined as a
// height field over the footprint's oriented bounding box: the minimum of a few planes.
// The footprint is cut into one piece per plane, and wall tops follow the roof at every
// vertex, including where creases cross the outline (gables).
// building:part polygons replace the outline they lie in (Simple 3D Buildings).

import earcut from '../vendor/earcut.js';
import { parseLength } from './profile.js';
import { convexHull, polygonArea, frames, offsetPts, SegmentGrid, closestOnSegment } from './geom.js';
import { disc, rect } from './decals.js';
import { planStairs, emitStairs, stairPath, landingPoly, planRoofLinks } from './stairs.js';

export const LEVEL_H = 3.0;

const TYPE = {
  house: [2], detached: [2], semidetached_house: [2], terrace: [2, 3], bungalow: [1], farm: [2], cabin: [1],
  residential: [3, 6], apartments: [4, 7], dormitory: [4, 6],
  commercial: [3, 5], retail: [1, 3], office: [4, 8], supermarket: [1], hotel: [5, 8],
  industrial: [2], warehouse: [2], manufacture: [2], hangar: [3],
  school: [3], university: [4], college: [3], kindergarten: [1, 2], hospital: [5], public: [3, 4], civic: [3, 4], government: [4], train_station: [2],
  church: [5], cathedral: [8], chapel: [3], mosque: [4], temple: [3], synagogue: [4],
  garage: [1], garages: [1], carport: [1], shed: [1], hut: [1], kiosk: [1], service: [1], container: [1], toilets: [1],
  parking: [3, 5], transformer_tower: [2], roof: [1],
};
const PITCHED_BY_DEFAULT = new Set(['house', 'detached', 'semidetached_house', 'terrace', 'bungalow', 'farm', 'cabin', 'church', 'chapel', 'barn', 'farm_auxiliary']);
const INDUSTRIAL = new Set(['industrial', 'warehouse', 'manufacture', 'hangar', 'garage', 'garages', 'shed', 'service', 'barn', 'farm_auxiliary', 'container', 'transformer_tower']);
// Small or special buildings get no roof stairs.
const NO_STAIRS = new Set(['garage', 'garages', 'carport', 'shed', 'hut', 'kiosk', 'container', 'toilets', 'roof', 'transformer_tower', 'service', 'cabin', 'church', 'cathedral', 'chapel', 'mosque', 'temple', 'synagogue']);
const COMMERCIAL = new Set(['commercial', 'retail', 'office', 'supermarket', 'hotel', 'school', 'university', 'college', 'hospital', 'public', 'civic', 'government', 'train_station', 'parking']);

const hash = id => { let x = Math.abs(id | 0) * 2654435761 >>> 0; x ^= x >>> 15; return (x >>> 0) / 4294967296; };
const num = v => { const n = parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : null; };

// Minimum-area oriented bounding box: centre, long axis u (half A), short axis v (half B).
function obb(pts) {
  const hull = convexHull(pts);
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    if (l < 1e-6) continue;
    const ux = (b.x - a.x) / l, uy = (b.y - a.y) / l;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of hull) {
      const u = p.x * ux + p.y * uy, v = -p.x * uy + p.y * ux;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) best = { area, ux, uy, u0, u1, v0, v1 };
  }
  if (!best) return null;
  let { ux, uy, u0, u1, v0, v1 } = best;
  if (u1 - u0 < v1 - v0) { [ux, uy] = [-uy, ux]; [u0, u1, v0, v1] = [v0, v1, -u1, -u0]; }
  const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
  return { cx: cu * ux - cv * uy, cy: cu * uy + cv * ux, u: { x: ux, y: uy }, v: { x: -uy, y: ux }, A: (u1 - u0) / 2, B: (v1 - v0) / 2 };
}

// Roof as min over planes z_k(p) = a_k * du + b_k * dv + c_k (du, dv local OBB coordinates),
// scaled by the roof height. Returns null for flat roofs.
function roofPlanes(shape, box, acrossTag) {
  let { A, B } = box;
  let swap = acrossTag;
  if (swap) [A, B] = [B, A];
  const P = (a, b, c) => ({ a, b, c, swap });
  switch (shape) {
    case 'gabled': return [P(0, -1 / B, 1), P(0, 1 / B, 1)];
    case 'hipped': return [P(0, -1 / B, 1), P(0, 1 / B, 1), P(-1 / B, 0, A / B), P(1 / B, 0, A / B)];
    case 'pyramidal': return [P(0, -1 / B, 1), P(0, 1 / B, 1), P(-1 / A, 0, 1), P(1 / A, 0, 1)];
    case 'skillion': return [P(0, -0.5 / B, 0.5)];
    default: return null;
  }
}

const SHAPE_ALIAS = { half_hipped: 'hipped', mansard: 'hipped', gambrel: 'gabled', saltbox: 'gabled', dome: 'pyramidal', onion: 'pyramidal', round: 'gabled', cone: 'pyramidal', side_hipped: 'hipped' };

// Generic buildings (building=yes) take a type from the land use around them.
const FROM_LANDUSE = { commercial: 'commercial', retail: 'retail', industrial: 'industrial', railway: 'industrial', education: 'school', civic: 'public' };

export function buildingSpec(fp) {
  const t = fp.tags;
  let type = t.building && t.building !== 'yes' ? t.building : (t['building:part'] && t['building:part'] !== 'yes' ? t['building:part'] : 'yes');
  if (type === 'yes' && !fp.part && FROM_LANDUSE[fp.landuse]) type = FROM_LANDUSE[fp.landuse];
  const area = Math.abs(polygonArea(fp.outer));
  const levels = num(t['building:levels']), roofLevels = num(t['roof:levels']), minLevel = num(t['building:min_level']);
  let shape = t['roof:shape'] ?? null;
  shape = SHAPE_ALIAS[shape] ?? shape;
  if (!shape) shape = PITCHED_BY_DEFAULT.has(type) && fp.outer.length <= 8 && !fp.holes.length ? 'gabled' : 'flat';
  if (fp.holes.length && shape !== 'flat') shape = 'flat';
  let height = parseLength(t.height) ?? parseLength(t.est_height);
  let roofH = parseLength(t['roof:height']) ?? (roofLevels != null ? roofLevels * LEVEL_H : null);
  const minH = parseLength(t.min_height) ?? (minLevel != null ? minLevel * LEVEL_H : 0);
  let estimated = false, includesRoof = true;   // OSM height includes the roof
  if (height == null) {
    let lv = levels;
    if (lv == null) {
      estimated = true;
      const r = TYPE[type];
      if (r) lv = r[0] + Math.floor(hash(fp.osm.id) * ((r[1] ?? r[0]) - r[0] + 1));
      else lv = area < 40 ? 1 : area < 160 ? 2 : area < 600 ? 3 + Math.floor(hash(fp.osm.id) * 2) : 4 + Math.floor(hash(fp.osm.id) * 3);
    }
    const levelH = INDUSTRIAL.has(type) && levels == null ? 4.0 : LEVEL_H;
    height = lv * levelH + (roofLevels ?? 0) * LEVEL_H + 0.5;
    includesRoof = roofLevels != null;   // otherwise the roof goes on top of the levels
  }
  return { type, shape, height, roofH, minH, estimated, includesRoof, levels, canopy: type === 'roof' || type === 'carport' };
}

// Sutherland-Hodgman clip of a polygon by the half-plane n·p <= c.
function clipHalf(poly, nx, ny, c) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const da = nx * a.x + ny * a.y - c, db = nx * b.x + ny * b.y - c;
    if (da <= 0) out.push(a);
    if ((da < 0 && db > 0) || (da > 0 && db < 0)) {
      const t = da / (da - db);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return out;
}

export function emitBuildings(ms, net, o, feat, groundAt, counts) {
  const fps = net.footprints ?? [];
  if (!fps.length) return;
  // Nearest road direction, for doors that face the street.
  const grid = new SegmentGrid(30);
  for (const e of net.road.edges) for (let k = 0; k < e.pts.length - 1; k++) grid.insert(e.pts[k], e.pts[k + 1], null);
  o._roadNear = p => {
    let best = null, bd = 60;
    for (const it of grid.query(p, 60)) {
      const c = closestOnSegment(p, it.a, it.b), d = Math.hypot(c.x - p.x, c.y - p.y);
      if (d < bd) { bd = d; best = c; }
    }
    return best;
  };
  // Outlines with parts inside are replaced by their parts.
  const parts = fps.filter(f => f.part);
  const centroid = r => r.reduce((a, q) => ({ x: a.x + q.x / r.length, y: a.y + q.y / r.length }), { x: 0, y: 0 });
  const inside = (p, ring) => {
    let c = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
    }
    return c;
  };
  const partC = parts.map(f => centroid(f.outer));
  // Roof stairs: where they may stand (no other building, road, earlier stairs, the edge).
  net.stairs = []; net.stairFootprints = [];
  if (o.roofStairs !== false) {
    const fGrid = new Map(), K = (i, j) => i * 100003 + j;
    for (const fp of fps) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of fp.outer) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
      for (let i = Math.floor(x0 / 25); i <= Math.floor(x1 / 25); i++) for (let j = Math.floor(y0 / 25); j <= Math.floor(y1 / 25); j++) {
        if (!fGrid.has(K(i, j))) fGrid.set(K(i, j), []);
        fGrid.get(K(i, j)).push(fp);
      }
    }
    const rGrid = new SegmentGrid(30);
    // Per segment: the carriageway's half width, and with the sidewalks (street-side stairs keep off those).
    for (const e of net.road.edges) {
      const n = Math.max(e.prof.hwL ?? 3, e.prof.hwR ?? 3) + 0.4;
      const w = Math.max((e.prof.hwL ?? 3) + (e.prof.left?.has ? e.prof.left.width : 0), (e.prof.hwR ?? 3) + (e.prof.right?.has ? e.prof.right.width : 0)) + 0.4;
      for (let k = 0; k < e.pts.length - 1; k++) rGrid.insert(e.pts[k], e.pts[k + 1], { n, w });
    }
    for (const e of net.path?.edges ?? []) { const n = Math.max(e.prof?.hwL ?? 1, e.prof?.hwR ?? 1) + 0.4; for (let k = 0; k < e.pts.length - 1; k++) rGrid.insert(e.pts[k], e.pts[k + 1], { n, w: n }); }
    const taken = new Map();
    o._stairs = {
      fGrid, rGrid, taken, half: net.half, out: net.stairs, fps: net.stairFootprints, cand: [],
      roofs: [], solids: [], links: net.roofLinks = [],
      // Inside another building or within 0.8 m of its walls (free roam's 1 m cells).
      inOther: (p, own) => (fGrid.get(K(Math.floor(p.x / 25), Math.floor(p.y / 25))) ?? []).some(fp => {
        if (fp === own) return false;
        if (inside(p, fp.outer)) return true;
        for (let i = 0, j = fp.outer.length - 1; i < fp.outer.length; j = i++) {
          const c = closestOnSegment(p, fp.outer[j], fp.outer[i]);
          if (Math.hypot(c.x - p.x, c.y - p.y) < 0.8) return true;
        }
        return false;
      }),
      nearRoad: (p, wide = false) => [...rGrid.query(p, 20)].some(it => { const c = closestOnSegment(p, it.a, it.b); return Math.hypot(c.x - p.x, c.y - p.y) < (wide ? it.data.w : it.data.n); }),
      nearStairs: p => (taken.get(K(Math.floor(p.x / 4), Math.floor(p.y / 4))) ?? []).some(q => Math.hypot(q.x - p.x, q.y - p.y) < 1.6),
      mark: p => { for (const [di, dj] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) { const k = K(Math.floor(p.x / 4) + di, Math.floor(p.y / 4) + dj); if (!taken.has(k)) taken.set(k, []); taken.get(k).push(p); } },
      inside,
    };
  }
  for (const fp of fps) {
    if (!fp.part && parts.length && partC.some(c => inside(c, fp.outer))) { counts.buildingOutlinesReplaced++; continue; }
    emitOne(ms, fp, buildingSpec(fp), o, feat, groundAt, counts);
  }
}

// Roof stairs for the candidates collected while building, on the walkable surface that the
// generator has by then (ground mesh, roads, sidewalks): groundAt(x, y).
export function emitRoofStairs(ms, o, groundAt, counts, footAt = groundAt) {
  const S = o._stairs;
  if (!S) return;
  for (const { outer, top, parapet, fp, fB } of S.cand) {
    const ctx = {
      groundAt, footAt, roadNear: o._roadNear ?? (() => null), inOwn: p => S.inside(p, outer),
      roofFree: p => !(fp._units ?? []).some(u => Math.hypot(u.x - p.x, u.y - p.y) < u.r + 0.9),
      free: p => Math.abs(p.x) < S.half - 3 && Math.abs(p.y) < S.half - 3 && !S.inOther(p, fp) && !S.nearRoad(p) && !S.nearStairs(p),
    };
    // Away from the street where possible; else on any side, but off the sidewalks.
    const plan = planStairs(outer, top, parapet, ctx) ?? planStairs(outer, top, parapet, { ...ctx, anySide: true, free: p => ctx.free(p) && !S.nearRoad(p, true) });
    if (!plan) continue;
    counts.roofStairTris = (counts.roofStairTris ?? 0) + emitStairs(ms.get('stairs', 'stair_steel'), plan, footAt, fB);
    counts.roofStairs = (counts.roofStairs ?? 0) + 1;
    const path = stairPath(plan);
    for (let i = 0; i < path.length - 1; i++) for (let t = 0; t <= 1; t += 0.25) S.mark({ x: path[i].x + (path[i + 1].x - path[i].x) * t, y: path[i].y + (path[i + 1].y - path[i].y) * t });
    const LT = plan.landings[plan.landings.length - 1];
    S.out.push({ path, top, roof: top, building: fp.osm.id, into: { x: -LT.nrm.x, y: -LT.nrm.y } });
    // Their outlines keep trees, props and parked cars away.
    for (const F of plan.flights) {
      const a = F.from, b = F.to, n = F.nrm, w = 0.85;
      S.fps.push({ outer: [{ x: a.x + n.x * w, y: a.y + n.y * w }, { x: b.x + n.x * w, y: b.y + n.y * w }, { x: b.x - n.x * w, y: b.y - n.y * w }, { x: a.x - n.x * w, y: a.y - n.y * w }] });
    }
    for (const L of plan.landings) S.fps.push({ outer: landingPoly(L) });
  }
  S.cand = [];
  emitRoofLinks(ms, S, groundAt, counts);
}

// Stairs between touching roofs of different heights and catwalks across narrow gaps (see
// planRoofLinks); their walk lines go to net.roofLinks for free roam.
function emitRoofLinks(ms, S, groundAt, counts) {
  if (!S.roofs.length) return;
  const G = new Map(), K = (i, j) => i * 100003 + j;
  for (const b of S.solids) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of b.outer) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    for (let i = Math.floor(x0 / 20); i <= Math.floor(x1 / 20); i++) for (let j = Math.floor(y0 / 20); j <= Math.floor(y1 / 20); j++) {
      if (!G.has(K(i, j))) G.set(K(i, j), []);
      G.get(K(i, j)).push(b);
    }
  }
  const plans = planRoofLinks(S.roofs, {
    inside: S.inside, groundAt, nearStairs: S.nearStairs, mark: S.mark,
    solidAt: (p, h, except) => (G.get(K(Math.floor(p.x / 20), Math.floor(p.y / 20))) ?? []).some(b => b.top > h - 3 && !except.some(r => r.fp === b.fp) && S.inside(p, b.outer)),
  });
  const buf = ms.get('stairs', 'stair_steel');
  for (const L of plans) {
    counts.roofStairTris = (counts.roofStairTris ?? 0) + emitStairs(buf, L, () => L.base ?? 0, L.lo.fB);
    if (L.kind === 'bridge') counts.roofBridges = (counts.roofBridges ?? 0) + 1;
    else counts.roofSteps = (counts.roofSteps ?? 0) + 1;
    S.links.push({ kind: L.kind, path: stairPath(L), roof: L.kind === 'bridge' ? null : L.hi.top, top: L.top, into: L.into, from: L.lo.fp.osm.id, to: L.hi.fp.osm.id });
  }
}

// Facade by building type, varied per building (deterministic by OSM id).
function facadeFor(spec, fp) {
  const h = hash(fp.osm.id * 7 + 3);
  if (INDUSTRIAL.has(spec.type)) return h < 0.6 ? 'facade_industrial' : 'facade_brick_dark';
  if (COMMERCIAL.has(spec.type)) return h < 0.55 ? 'facade_commercial' : h < 0.85 ? 'facade_concrete' : 'facade_brick';
  if ((spec.levels ?? spec.height / LEVEL_H) >= 5) return h < 0.45 ? 'facade_concrete' : h < 0.75 ? 'facade_brick' : 'facade_residential';
  return h < 0.45 ? 'facade_brick' : 'facade_residential';
}

// Box with unit UVs on every face (equipment): centre c, axis u (length L), width W.
function unitBox(buf, c, u, L, W, h0, h1, f) {
  const v = { x: -u.y, y: u.x };
  const P = (a, b) => ({ x: c.x + u.x * a + v.x * b, y: c.y + u.y * a + v.y * b });
  const q = [P(-L / 2, -W / 2), P(L / 2, -W / 2), P(L / 2, W / 2), P(-L / 2, W / 2)];
  const top = q.map((p, i) => buf.v(p.x, p.y, h1, [0, 1, 1, 0][i], [0, 0, 1, 1][i]));
  buf.tUp(top[0], top[1], top[2], f); buf.tUp(top[0], top[2], top[3], f);
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const id = [buf.v(a.x, a.y, h0, 0, 0), buf.v(b.x, b.y, h0, 1, 0), buf.v(b.x, b.y, h1, 1, 0.35), buf.v(a.x, a.y, h1, 0, 0.35)];
    // CCW footprint: the outside of edge a->b is on the right.
    buf.t(id[0], id[1], id[2], f); buf.t(id[0], id[2], id[3], f);
  }
}

// Parapet around a flat roof, and rooftop equipment: HVAC units, exhaust fans, skylights and
// a helipad on tall buildings. Positions are deterministic per building.
function rooftop(ms, fp, outer, top, height, wallBuf, f, counts) {
  const area = Math.abs(polygonArea(outer));
  if (area < 40) return 0;
  const ring = [...outer, outer[0]];
  const fr = frames(ring);
  const inner = offsetPts(ring, fr, 0.3);
  const innerArea = Math.abs(polygonArea(inner.slice(0, -1)));
  const H = 0.7;
  let parapet = 0;
  if (innerArea > area * 0.5) {
    parapet = H;
    wallBuf.wall(ring, ring.map(() => top + H), ring.map(() => top), -1, f);
    const par = ms.get('building', 'parapet');
    par.wall(inner, inner.map(() => top + H), inner.map(() => top), 1, f);
    par.strip(ring.map(q => ({ x: q.x, y: q.y, h: top + H })), inner.map(q => ({ x: q.x, y: q.y, h: top + H })), f, i => [ring[i].x, ring[i].y], i => [inner[i].x, inner[i].y]);
  }
  const poly = inner.slice(0, -1);
  const inside = (p, margin) => {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
      const cl = closestOnSegment(p, a, b);
      if (Math.hypot(cl.x - p.x, cl.y - p.y) < margin) return false;
    }
    return c;
  };
  const box = obb(outer);
  if (!box) return parapet;
  const placed = [];
  fp._units = placed;    // rooftop equipment, kept clear of the roof stairs' landing
  const id = fp.osm.id;
  const free = (p, r) => placed.every(q => Math.hypot(q.x - p.x, q.y - p.y) > q.r + r + 0.8);
  const spot = (r, k0) => {
    for (let k = 0; k < 30; k++) {
      const a = (hash(id * 31 + k0 * 97 + k) * 2 - 1) * box.A, b = (hash(id * 17 + k0 * 89 + k * 3 + 1) * 2 - 1) * box.B;
      const p = { x: box.cx + box.u.x * a + box.v.x * b, y: box.cy + box.u.y * a + box.v.y * b };
      if (inside(p, r + 0.6) && free(p, r)) { placed.push({ ...p, r }); return p; }
    }
    return null;
  };
  // Helipad first (needs the middle), then skylights, units and fans.
  if (height >= 35 && innerArea >= 450) {
    const c = { x: box.cx, y: box.cy }, r = Math.min(7, Math.sqrt(innerArea) / 3);
    if (inside(c, r)) { disc(ms.get('building', 'helipad'), c.x, c.y, top + 0.04, r, f, Math.atan2(box.u.y, box.u.x), 24); placed.push({ ...c, r }); counts.rooftopUnits++; }
  }
  if (innerArea > 300) for (let k = 0; k < Math.min(3, Math.floor(innerArea / 300)); k++) {
    const p = spot(1.6, 10 + k);
    if (p) { rect(ms.get('building', 'skylight'), p, box.u, 2.6, 1.6, top + 0.12, f); counts.rooftopUnits++; }
  }
  for (let k = 0; k < Math.min(6, Math.floor(innerArea / 160) + 1); k++) {
    const p = spot(1.2, 20 + k);
    if (p) { unitBox(ms.get('building', 'roof_hvac'), p, box.u, 1.9, 1.2, top, top + 1.1, f); counts.rooftopUnits++; }
  }
  for (let k = 0; k < Math.min(4, Math.floor(innerArea / 220)); k++) {
    const p = spot(0.8, 40 + k);
    if (!p) continue;
    const ringPts = [];
    for (let i = 0; i < 8; i++) { const a = (i / 8) * Math.PI * 2; ringPts.push({ x: p.x + Math.cos(a) * 0.75, y: p.y + Math.sin(a) * 0.75 }); }
    const metal = ms.get('building', 'parapet');
    metal.wall([...ringPts, ringPts[0]], ringPts.concat(ringPts[0]).map(() => top + 0.45), ringPts.concat(ringPts[0]).map(() => top), -1, f);
    disc(ms.get('building', 'roof_fan'), p.x, p.y, top + 0.45, 0.75, f, 0, 8);
    counts.rooftopUnits++;
  }
  return parapet;
}

// Roller door on the wall facing the street (hazard frame on industrial buildings).
function door(ms, outer, base, wallTop, groundAt, near, hazard, f) {
  let best = null;
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i], b = outer[(i + 1) % outer.length];
    const L = Math.hypot(b.x - a.x, b.y - a.y);
    if (L < 3.5) continue;
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const nOut = { x: (b.y - a.y) / L, y: -(b.x - a.x) / L };   // CCW ring: outside on the right
    const r = near(m);
    const score = r ? ((r.x - m.x) * nOut.x + (r.y - m.y) * nOut.y) / (Math.hypot(r.x - m.x, r.y - m.y) + 1e-6) : L / 100;
    if (!best || score > best.score) best = { score, a, b, L, m, nOut };
  }
  if (!best) return false;
  const { a, b, L, m, nOut } = best;
  const t = { x: (b.x - a.x) / L, y: (b.y - a.y) / L };
  const W = Math.min(hazard ? 4.5 : 2.6, L * 0.6), g0 = groundAt(m.x, m.y);
  const Hd = Math.min(hazard ? 4.2 : 2.3, wallTop - g0 - 0.4);
  if (Hd < 1.8) return false;
  const buf = ms.get('building', hazard ? 'roller_door_hazard' : 'roller_door');
  const off = 0.03;
  const P = (s, z) => ({ x: m.x + t.x * s + nOut.x * off, y: m.y + t.y * s + nOut.y * off, h: z });
  const q = [P(-W / 2, g0), P(W / 2, g0), P(W / 2, g0 + Hd), P(-W / 2, g0 + Hd)];
  // u runs left to right as seen from outside (against t on the right-hand outside).
  const id = q.map((p, i) => buf.v(p.x, p.y, p.h, [1, 0, 0, 1][i], [0, 0, 1, 1][i]));
  buf.t(id[0], id[1], id[2], f); buf.t(id[0], id[2], id[3], f);
  return true;
}

function emitOne(ms, fp, spec, o, feat, groundAt, counts) {
  // Rings: outer counter-clockwise, holes clockwise.
  const ccw = r => (polygonArea(r) >= 0 ? r : [...r].reverse());
  const cw = r => (polygonArea(r) < 0 ? r : [...r].reverse());
  const outer = ccw(fp.outer), holes = fp.holes.map(cw);
  if (outer.length < 3 || Math.abs(polygonArea(outer)) < 2) return;
  const all = [outer, ...holes];
  const gs = outer.map(q => groundAt(q.x, q.y));
  const gMin = Math.min(...gs), gMax = Math.max(...gs);
  const base = spec.minH > 0 ? gMax + spec.minH : gMin - 0.3;
  const box = obb(outer);
  let planes = box ? roofPlanes(spec.shape, box, fp.tags['roof:orientation'] === 'across') : null;
  let roofH = 0;
  if (planes) {
    const B = fp.tags['roof:orientation'] === 'across' ? box.A : box.B;
    roofH = spec.roofH ?? Math.min(8, (spec.shape === 'skillion' ? 2 * B * 0.21 : B * 0.7));
    if (roofH < 0.3) planes = null;
  }
  const eave = gMax + spec.height - (spec.includesRoof && planes ? roofH : 0);
  const top = Math.max(eave, base + 2);
  const local = q => {
    const dx = q.x - box.cx, dy = q.y - box.cy;
    let du = dx * box.u.x + dy * box.u.y, dv = dx * box.v.x + dy * box.v.y;
    return planes?.[0]?.swap ? [dv, -du] : [du, dv];
  };
  const planeZ = (pl, q) => { const [du, dv] = local(q); return pl.a * du + pl.b * dv + pl.c; };
  const roofZ = q => (planes ? roofH * Math.max(0, Math.min(1, Math.min(...planes.map(pl => planeZ(pl, q))))) : 0);

  const fB = feat({
    kind: 'building', cls: spec.type, wayIds: fp.osm.type === 'way' ? [fp.osm.id] : [], relationIds: fp.osm.type === 'relation' ? [fp.osm.id] : [],
    tags: fp.tags, height: +(top + roofH - Math.max(base, gMin)).toFixed(2), roof: planes ? spec.shape : 'flat', estimated: spec.estimated, part: fp.part,
    landuse: fp.landuse ?? undefined,
    // Underside height of what has no ground floor (canopies, raised parts): free roam walks under it.
    under: spec.canopy ? +(top - 0.3).toFixed(2) : spec.minH > 0 ? +base.toFixed(2) : undefined,
  });
  const facade = facadeFor(spec, fp);
  const wallBuf = ms.get('building', facade);
  const roofBuf = ms.get('building', planes ? 'roof_tiles' : 'roof_flat');

  if (spec.canopy) {
    // Roof slab on (invisible) posts: top and underside only.
    const flat = outer.flatMap(q => [q.x, q.y]);
    const idx = earcut(flat);
    for (const [h, down] of [[top, false], [top - 0.3, true]]) {
      const vi = outer.map(q => roofBuf.v(q.x, q.y, h, q.x, q.y));
      for (let t = 0; t < idx.length; t += 3) roofBuf.tUp(vi[idx[t]], vi[idx[t + 1]], vi[idx[t + 2]], fB, down);
    }
    counts.buildings++;
    return;
  }

  // Walls; insert points where roof creases cross the outline so gables are exact.
  for (const ring of all) {
    const pts = [];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      pts.push(a);
      if (!planes || planes.length < 2) continue;
      const ts = [];
      for (let k = 0; k < planes.length; k++) for (let j = k + 1; j < planes.length; j++) {
        const fa = planeZ(planes[k], a) - planeZ(planes[j], a), fb = planeZ(planes[k], b) - planeZ(planes[j], b);
        if (fa * fb < 0) ts.push(fa / (fa - fb));
      }
      ts.sort((x, y) => x - y).forEach(t => pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }));
    }
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const l = Math.hypot(b.x - a.x, b.y - a.y);
      if (l < 1e-4) continue;
      const ta = top + roofZ(a), tb = top + roofZ(b);
      const v = [wallBuf.v(a.x, a.y, base, s, 0), wallBuf.v(b.x, b.y, base, s + l, 0), wallBuf.v(b.x, b.y, tb, s + l, tb - base), wallBuf.v(a.x, a.y, ta, s, ta - base)];
      // Rings run CCW (outer) / CW (holes): the outside is on the right.
      wallBuf.t(v[0], v[1], v[2], fB); wallBuf.t(v[0], v[2], v[3], fB);
      s += l;
    }
  }

  // Doors and rooftops.
  const wallTop = top;
  if (o.decals !== false && !fp.part) {
    if (/^(garage|garages)$/.test(spec.type) || (INDUSTRIAL.has(spec.type) && /^(industrial|warehouse|manufacture|hangar)$/.test(spec.type))) {
      if (door(ms, outer, base, wallTop, groundAt, o._roadNear ?? (() => null), !/^(garage|garages)$/.test(spec.type), fB)) counts.doors++;
    }
  }
  const parapet = !planes && o.decals !== false && !holes.length ? rooftop(ms, fp, outer, top, top - gMin, wallBuf, fB, counts) : 0;
  // Exterior stairs up to a flat roof, on the side away from the street: planned once the
  // ground is built (emitRoofStairs).
  const S = o._stairs;
  const roofArea = Math.abs(polygonArea(outer));
  if (S && !planes && !holes.length && !fp.part && !NO_STAIRS.has(spec.type) && top - gMin <= 40 && roofArea >= 40 && (roofArea >= 1000 || hash(fp.osm.id * 13 + 5) < 0.75)) {
    S.cand.push({ outer, top, parapet, fp, fB });
  }
  // Every building, for the links between roofs: its outline and height (what a catwalk must
  // not pass through), and the flat roofs they may connect.
  if (S) {
    S.solids.push({ outer, top: planes ? top + roofH : top, fp });
    if (!planes && !spec.canopy && !(spec.minH > 0) && top - gMin <= 60 && roofArea >= 25) S.roofs.push({ outer, holes, top, parapet, fp, fB, units: fp._units ?? [] });
  }

  // Roof: flat cap with holes, or one piece per plane.
  if (!planes) {
    const flat = [], holeIdx = [];
    all.forEach((r, k) => { if (k) holeIdx.push(flat.length / 2); for (const q of r) flat.push(q.x, q.y); });
    const pts = all.flat();
    const idx = earcut(flat, holeIdx.length ? holeIdx : undefined);
    const vi = pts.map(q => roofBuf.v(q.x, q.y, top, q.x, q.y));
    for (let t = 0; t < idx.length; t += 3) roofBuf.tUp(vi[idx[t]], vi[idx[t + 1]], vi[idx[t + 2]], fB);
  } else {
    for (let k = 0; k < planes.length; k++) {
      // Region where plane k is the lowest: plane_k - plane_j <= 0 for all j (half-planes).
      let piece = outer;
      for (let j = 0; j < planes.length && piece.length >= 3; j++) {
        if (j === k) continue;
        const dk = planes[k], dj = planes[j];
        // (a_k - a_j) du + (b_k - b_j) dv + (c_k - c_j) <= 0, in world coordinates.
        const da = dk.a - dj.a, db = dk.b - dj.b, dc = dk.c - dj.c;
        let ax = box.u.x * da + box.v.x * db, ay = box.u.y * da + box.v.y * db;
        if (dk.swap) { ax = box.v.x * da - box.u.x * db; ay = box.v.y * da - box.u.y * db; }
        piece = clipHalf(piece, ax, ay, ax * box.cx + ay * box.cy - dc);
      }
      if (piece.length < 3) continue;
      const idx = earcut(piece.flatMap(q => [q.x, q.y]));
      const vi = piece.map(q => roofBuf.v(q.x, q.y, top + roofZ(q), q.x, q.y));
      for (let t = 0; t < idx.length; t += 3) roofBuf.tUp(vi[idx[t]], vi[idx[t + 1]], vi[idx[t + 2]], fB);
    }
  }
  counts.buildings++;
  if (spec.estimated) counts.buildingsEstimated++;
}
