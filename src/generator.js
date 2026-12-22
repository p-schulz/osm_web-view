// Procedural mesh generation from the road/path network.

import { ROAD_CLASSES, LHT, turnLanes } from './profile.js';
import { solveJunction } from './junction.js';
import { MeshSet } from './meshbuf.js';
import { cumulative, slice, frames, offsetPts, pointAt, dedupe, norm, dist, SegmentGrid, closestOnSegment, polygonArea } from './geom.js';
import earcut from '../vendor/earcut.js';
import { laneMarkings, parkingMarks, controlLine, turnArrow, turnKinds, crossingMarks, laneInterval } from './markings.js';
import { addGround, groundSampler, WALL_FOOT } from './ground.js';
import { emitLandscape, parseAreas, landUseAt } from './landscape.js';
import { emitSigns } from './signs.js';
import { emitNeon } from './neon.js';
import { parseDistricts, buildDistricts } from './districts.js';
import { urbanAreas } from './urban.js';
import { buildRailGraph } from './traffic/rail.js';
import { drape, liftOf } from './landscape.js';
import { curbShadow, curbShadowAlong, disc, stencil, chevrons, expansionJoint, pointOff, DECAL_DH } from './decals.js';
import { emitRails } from './rail.js';
import { bridgeStructure, pierObstacles, isDeck, BRIDGE } from './bridges.js';
import { emitBuildings, emitRoofStairs } from './buildings.js';
import { buildTraffic, armCrosswalkS } from './traffic/graph.js';

export const DEFAULTS = {
  half: 300,
  inferSidewalks: true,
  builtUpOnly: true,        // inferred sidewalks only in built-up areas
  sidewalkWidth: 2.0,
  curbHeight: 0.15,
  includePaths: true,
  includeAreas: true,
  includeTunnels: false,
  elevateBridges: true,
  bridgeHeight: 5.5,
  rampGrade: 0.06,
  markings: true,
  parking: true,
  inferParking: true,       // parallel street parking on residential streets in built-up areas
  controls: true,           // stop / give-way lines and turn arrows
  crossings: true,
  crossingWidth: 3.0,
  terrain: false,           // AWS Terrain Tiles (off by default; the page checkbox)
  ground: true,
  railways: true,
  railDetail: true,         // sleepers
  bridgeStructures: true,   // deck slab, parapets, piers
  buildings: true,
  roofStairs: true,         // exterior stairs up to flat roofs, away from the street
  landcover: true,          // parks, grass, woods, water, parking lots, pitches
  trees: true,              // mapped trees, tree rows, scattered trees in woods and parks, hedges
  furniture: true,          // fences, walls, guard rails, lamps, benches, bins, bollards, ...
  inferLamps: true,         // street lamps along streets with sidewalks where none are mapped
  landuse: true,            // residential, commercial, industrial, ... as a ground tint
  signs: true,              // mapped and derived traffic signs
  decals: true,             // curb shadows, manholes, potholes, joints, road text, rooftops, doors
  shopSigns: true,          // neon signs for shops, bars, restaurants, hotels
  urbanGround: true,        // paved ground in built-up areas instead of grass
  props: true,              // procedural props and ground decals in open spaces (not from OSM)
  parkedVehicles: true,     // parked cars in parking bands and lots, parked bicycles (procedural)
  propDensity: 1,           // 0.5 sparse, 1 normal, 2 dense
  districts: true,          // district limits and names from boundaries and place tags
  maxTrees: 12000,
  markingStyle: 'auto',     // auto | eu | us
  drivingSide: 'auto',      // auto | right | left
  countryCode: null,
};

const DECK = 1.0;         // bridge deck thickness (skirt depth)
const MAX_TRIM = 40;      // max distance an edge is cut back from a junction centre
const CONTROL_RANGE = 40; // stop / signal nodes this close to a junction belong to its approach
// Sub-centimetre lift by road rank: coplanar overlaps (imperfect mapping) resolve
// deterministically instead of z-fighting.
const rankLift = p => (ROAD_CLASSES[p.cls]?.rank ?? 0) * 0.0005;

// Leaving-orientation view of an edge end: left/right as seen walking away from the junction.
// Width of the raised zone outside a curb: cycle track plus sidewalk.
const trackW = q => (q?.kind === 'track' ? q.width : 0);
const laneW = q => (q?.kind === 'lane' ? q.width : 0);
function zoneWidths(p) {
  const sw = q => (q?.has ? q.width : 0);
  return { L: sw(p.left) + trackW(p.cycL), R: sw(p.right) + trackW(p.cycR) };
}

function leavingProfile(e, atStart) {
  const p = e.prof;
  const z = zoneWidths(p);
  return atStart ? { hwL: p.hwL, hwR: p.hwR, swL: z.L, swR: z.R }
    : { hwL: p.hwR, hwR: p.hwL, swL: z.R, swR: z.L };
}

function leavingPts(e, atStart) { return atStart ? e.pts : [...e.pts].reverse(); }

// Median split for acute corners: along the leaving polyline of `A`, the boundary on side
// `side` (+1 left, -1 right) is limited to its share of the distance to B's centreline.
function squeezeProfile(A, B, side, wA, wB, swA, swB) {
  const PA = A.pts, PB = B.pts, cumA = cumulative(PA);
  const LA = cumA[cumA.length - 1];
  const s = [], off = [];
  let sFree = Infinity, sFreeSw = Infinity, over = 0;
  const hitDist = (p, n) => {
    let best = Infinity;
    for (let k = 0; k < PB.length - 1; k++) {
      const a = PB[k], b = PB[k + 1];
      const ex = b.x - a.x, ey = b.y - a.y;
      const den = n.x * ey - n.y * ex;
      if (Math.abs(den) < 1e-12) continue;
      const qx = a.x - p.x, qy = a.y - p.y;
      const tau = (qx * ey - qy * ex) / den;        // along n
      const u = (qx * n.y - qy * n.x) / den;        // along segment
      if (tau > 0 && u >= -1e-9 && u <= 1 + 1e-9 && tau < best) best = tau;
    }
    return best;
  };
  for (let sl = 0; sl <= Math.min(LA, 250); sl += 1) {
    const p = pointAt(PA, cumA, Math.max(sl, 0.25));
    const a = PA[p.seg], b = PA[p.seg + 1];
    const t = norm(b.x - a.x, b.y - a.y);
    const n = { x: -t.y * side, y: t.x * side };
    const d = sl === 0 ? 0 : hitDist(p, n);
    const o = Math.min(wA, (d * wA) / (wA + wB));
    s.push(sl); off.push(o);
    // First arclength from which the condition holds for the rest of the sampled range.
    if (o < wA - 1e-6) sFree = Infinity; else if (sFree === Infinity) sFree = sl;
    if (d < wA + wB + swA + swB + 0.5) sFreeSw = Infinity; else if (sFreeSw === Infinity) sFreeSw = sl;
    if (sFree !== Infinity && sFreeSw !== Infinity) { if (++over > 3) break; } else over = 0;
  }
  return { s, off, sFree, sFreeSw: Math.max(sFreeSw, sFree) };
}

export function generate(net, opts) {
  const t0 = performance.now();
  const o = { ...DEFAULTS, ...opts };
  const ms = new MeshSet();
  const features = [];
  const feat = f => features.push(f) - 1;
  const hc = o.curbHeight;
  const foot = net.terrain ? WALL_FOOT : 0;   // walls reach below the conformed ground
  const counts = { stopLines: 0, giveWayLines: 0, turnArrows: 0, medianCorners: 0, railLength: 0, railFlush: 0, sleepers: 0, bridgeSpans: 0, piers: 0,
    buildings: 0, buildingsEstimated: 0, buildingOutlinesReplaced: 0, roofStairs: 0, roofStairTris: 0, landcover: 0, landuse: 0, trees: 0, shrubs: 0, barriers: 0, furniture: 0, signs: 0,
    stencils: 0, manholes: 0, potholes: 0, expansionJoints: 0, islandChevrons: 0, neonSigns: 0, rooftopUnits: 0, doors: 0, urbanAreas: 0, urbanArea: 0, districts: 0, parkedCars: 0, parkedBikes: 0, lotStalls: 0 };
  // Pier footing: the lower of terrain and the graded way nearby (cuttings), flat: 0.
  let groundLookup = null, obstacleGrid = null;
  const groundAt = (x, y, sink = 0.3) => {
    groundLookup ??= surfaceLookup([net.road, net.path], net.terrain);
    const t = net.terrain ? net.terrain.sample(x, y) : 0;
    return Math.min(t, groundLookup({ x, y })) - sink;
  };
  const obstacles = () => (obstacleGrid ??= pierObstacles(net));

  const road = net.road, path = net.path;
  for (const e of [...road.edges, ...path.edges, ...(net.rail?.edges ?? [])]) {
    e.cum = cumulative(e.pts); e.L = e.cum[e.cum.length - 1];
    e.squeeze = { left: [], right: [] };
  }
  const style = {
    us: o.markingStyle === 'us' || (o.markingStyle === 'auto' && ['us', 'ca'].includes(o.countryCode)),
    leftHand: o.drivingSide === 'left' || (o.drivingSide === 'auto' && LHT.has(o.countryCode)),
    // Countries where cycle lanes are usually red/green surfaced, and bus lanes red.
    colouredCycle: ['nl', 'dk', 'be', 'fr', 'us', 'ca', 'gb', 'ie', 'es', 'pt', 'au', 'nz'].includes(o.countryCode),
    redBus: ['gb', 'ie', 'us', 'ca', 'fr', 'es', 'au', 'nz', 'cz', 'pl'].includes(o.countryCode),
  };

  // ---------- junction solving ----------
  const dirAt = (e, atStart, s0 = 6) => {
    const s = Math.min(e.L * 0.5, s0);
    const J = atStart ? e.pts[0] : e.pts[e.pts.length - 1];
    const q = pointAt(e.pts, e.cum, atStart ? s : e.L - s);
    return norm(q.x - J.x, q.y - J.y);
  };
  const solveNet = (g, isPath) => {
    for (const j of g.junctions.values()) {
      const n = j.ends.length;
      if (n < 2) continue;
      if (isPath && net.roadInfo.has(j.id)) continue;
      const desc = j.ends.map(end => {
        const e = end.edge;
        const other = g.junctions.get(end.atStart ? e.b : e.a);
        const otherJ = other.ends.length >= 2 && !(isPath && net.roadInfo.has(other.id));
        const lp = leavingProfile(e, end.atStart);
        return {
          dir: dirAt(e, end.atStart),
          hwL: lp.hwL, hwR: lp.hwR,
          r: isPath ? Math.min(1.0, e.prof.width * 0.4) : e.prof.curbRadius,
          swL: isPath ? 0 : lp.swL, swR: isPath ? 0 : lp.swR,
          maxTrim: Math.min(MAX_TRIM, e.L * (e.a === e.b ? 0.45 : otherJ ? 0.48 : 0.9)),
          minTrim: 0,
        };
      });
      if (n === 2) {
        const dw = Math.max(Math.abs(desc[0].hwL - desc[1].hwR), Math.abs(desc[0].hwR - desc[1].hwL));
        const mt = Math.min(0.3 + dw * 2, desc[0].maxTrim, desc[1].maxTrim);
        desc[0].minTrim = desc[1].minTrim = mt;
      } else desc.forEach(d => (d.minTrim = Math.min(0.5, d.maxTrim)));
      // Second pass: re-aim each end at the point where it will actually be cut.
      const sol0 = solveJunction(j, desc);
      j.ends.forEach((end, idx) => { desc[idx].dir = dirAt(end.edge, end.atStart, Math.max(3, sol0.trims[idx])); });
      const sol = solveJunction(j, desc);
      j.sol = sol; j.desc = desc;
      j.ends.forEach((end, idx) => {
        end.trim = sol.trims[idx];
        end.contL = end.contR = false;
        end.dir = desc[idx].dir;
      });
      for (const c of sol.corners) {
        if (c.sidewalk || c.joint) { j.ends[c.i].contL = true; j.ends[c.j].contR = true; }
        if (c.type !== 'median') continue;
        // Acute corner: both carriageways share the median between their centrelines.
        counts.medianCorners++;
        const ei = j.ends[c.i], ej = j.ends[c.j], di = desc[c.i], dj = desc[c.j];
        const A = { pts: leavingPts(ei.edge, ei.atStart) }, B = { pts: leavingPts(ej.edge, ej.atStart) };
        const qi = squeezeProfile(A, B, 1, di.hwL, dj.hwR, di.swL, dj.swR);
        const qj = squeezeProfile(B, A, -1, dj.hwR, di.hwL, dj.swR, di.swL);
        // Store in edge orientation.
        ei.edge.squeeze[ei.atStart ? 'left' : 'right'].push({ fromStart: ei.atStart, ...qi });
        ej.edge.squeeze[ej.atStart ? 'right' : 'left'].push({ fromStart: ej.atStart, ...qj });
      }
    }
  };
  solveNet(road, false);
  solveNet(path, true);

  const endOf = (g, e, atStart) => g.junctions.get(atStart ? e.a : e.b).ends.find(x => x.edge === e && x.atStart === atStart);

  // Edge polyline between trims, with extra vertices inside squeeze zones, plus per-vertex
  // boundary limits (bL, bR) and the arclength window outside all squeeze zones.
  const prepare = (e, tA, tB, lift) => {
    let P = slice(e.pts, e.cum, tA, e.L - tB);
    const extra = [];
    for (const side of ['left', 'right']) for (const q of e.squeeze[side]) {
      for (const sl of q.s) {
        const sE = q.fromStart ? sl : e.L - sl;
        if (sE > tA + 0.05 && sE < e.L - tB - 0.05) extra.push(sE - tA);
      }
    }
    if (extra.length) {
      const cum0 = cumulative(P);
      const at = new Set(cum0.map(v => v.toFixed(3)));
      const marks = [...cum0, ...extra.filter(v => !at.has(v.toFixed(3)))].sort((a, b) => a - b);
      P = dedupe(marks.map(v => pointAt(P, cum0, v)).map(q => ({ x: q.x, y: q.y, h: q.h, lift: q.lift, bridge: q.bridge })), 0.02);
    }
    P = P.map(q => ({ x: q.x, y: q.y, h: q.h + lift, lift: q.lift ?? 0, bridge: q.bridge ?? 0 }));
    const cumP = cumulative(P);
    const limit = (side, base) => P.map((_, i) => {
      const sE = tA + cumP[i];
      let b = base;
      for (const q of e.squeeze[side]) {
        const sl = q.fromStart ? sE : e.L - sE;
        if (sl >= q.s[q.s.length - 1]) continue;
        const k = Math.min(Math.floor(sl), q.s.length - 2);
        const f = Math.max(0, Math.min(1, sl - q.s[k]));
        b = Math.min(b, q.off[k] + (q.off[k + 1] - q.off[k]) * f);
      }
      return b;
    });
    const bL = limit('left', e.prof.hwL), bR = limit('right', e.prof.hwR);
    // Window where both sides are at full width (markings live here).
    let w0 = tA, w1 = e.L - tB;
    for (const side of ['left', 'right']) for (const q of e.squeeze[side]) {
      if (q.fromStart) w0 = Math.max(w0, Math.min(q.sFree, e.L));
      else w1 = Math.min(w1, e.L - Math.min(q.sFree, e.L));
    }
    const swOk = side => P.map((_, i) => {
      const sE = tA + cumP[i];
      return e.squeeze[side].every(q => (q.fromStart ? sE : e.L - sE) >= q.sFreeSw - 1e-6);
    });
    return { P, cumP, bL, bR, w0: w0 - tA, w1: w1 - tA, swOkL: swOk('left'), swOkR: swOk('right') };
  };

  // Contiguous index runs where pred(i) holds.
  const runs = (n, pred) => {
    const out = [];
    let s = -1;
    for (let i = 0; i <= n; i++) {
      if (i < n && pred(i)) { if (s < 0) s = i; }
      else if (s >= 0) { if (i - s >= 2) out.push([s, i - 1]); s = -1; }
    }
    return out;
  };

  // ---------- districts ----------
  // Land use around each road decides its asphalt and sidewalk paving (residential,
  // commercial, industrial); without land use data the neutral materials stay.
  net.areasParsed = parseAreas(net);
  const DISTRICT = { residential: 'residential', commercial: 'commercial', retail: 'commercial', civic: 'commercial', education: 'commercial',
    industrial: 'industrial', railway: 'industrial', military: 'industrial' };
  const uses = net.areasParsed.uses;
  for (const e of road.edges) {
    const mid = pointAt(e.pts, e.cum, e.L / 2);
    e.district = uses.length ? DISTRICT[landUseAt(uses, mid)] ?? null : null;
    e.roadMat = e.prof.material === 'road' && e.district ? 'road_' + e.district : e.prof.material;
    e.swMat = e.district ? 'sidewalk_' + e.district : 'sidewalk';
  }
  const zebraIds = new Set();
  for (const c of net.crossings) if (c.style === 'zebra') for (const q of c.pts) zebraIds.add(q.id);
  for (const cn of net.crossingNodes ?? []) if (cn.style === 'zebra') zebraIds.add(cn.id);
  const hashF = (a, b) => { let x = Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b); x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d); return ((x ^ (x >>> 13)) >>> 0) / 4294967296; };

  // ---------- road edges ----------
  for (const e of road.edges) {
    const p = e.prof;
    const fRoad = feat({ kind: 'road', cls: p.cls, wayIds: e.wayIds, tags: e.way.tags, width: p.width, travel: p.travel, lanes: p.lanes, oneway: p.oneway, length: e.L });
    const endA = endOf(road, e, true), endB = endOf(road, e, false);
    let tA = endA.trim ?? 0, tB = endB.trim ?? 0;
    if (tA + tB > e.L - 0.02) { const f = (e.L - 0.02) / Math.max(tA + tB, 1e-9); tA *= f; tB *= f; }
    const G = prepare(e, tA, tB, rankLift(p));
    const { P, cumP, bL, bR } = G;
    if (P.length < 2) continue;
    const fr = frames(P);
    const n = P.length, last = n - 1;
    // Cross-section bands from the centre out: travel lanes | cycle lane | parking | curb,
    // each clipped by the squeeze boundary (bL, bR).
    const half = p.travel / 2;
    const tL = bL.map(b => Math.min(half, b)), tR = bR.map(b => Math.min(half, b));
    const cLw = laneW(p.cycL), cRw = laneW(p.cycR);
    const kL = bL.map(b => Math.min(half + cLw, b)), kR = bR.map(b => Math.min(half + cRw, b));
    const Tl = offsetPts(P, fr, tL), Tr = offsetPts(P, fr, tR.map(v => -v));
    const Kl = cLw ? offsetPts(P, fr, kL) : Tl, Kr = cRw ? offsetPts(P, fr, kR.map(v => -v)) : Tr;
    const Ol = offsetPts(P, fr, bL), Or = offsetPts(P, fr, bR.map(v => -v));
    // Wall depth below the surface: deck slab on bridges, embankment wall down to the ground
    // on lifted approaches, a short foot elsewhere on terrain.
    const deckDepth = P.map(q => (isDeck(q) ? BRIDGE.road.depth : Math.max(q.lift, foot)));
    const uvAt = (lat, i) => [lat, tA + cumP[i]];
    ms.get('road', e.roadMat).strip(Tl, Tr, fRoad, i => uvAt(tL[i], i), i => uvAt(-tR[i], i));
    const cycMat = style.colouredCycle ? 'cycleway' : e.roadMat;
    if (cLw) ms.get('cycleway', cycMat).strip(Kl, Tl, fRoad, i => uvAt(kL[i], i), i => uvAt(tL[i], i));
    if (cRw) ms.get('cycleway', cycMat).strip(Tr, Kr, fRoad, i => uvAt(-tR[i], i), i => uvAt(-kR[i], i));
    if (p.parkL) ms.get('parking', e.roadMat).strip(Ol, Kl, fRoad, i => uvAt(bL[i], i), i => uvAt(kL[i], i));
    if (p.parkR) ms.get('parking', e.roadMat).strip(Kr, Or, fRoad, i => uvAt(-kR[i], i), i => uvAt(-bR[i], i));

    const nS = { x: fr[0].nx, y: fr[0].ny }, nE = { x: fr[last].nx, y: fr[last].ny };
    endA.cap = { L: Ol[0], R: Or[0], nL: nS, h: P[0].h, t: { x: fr[0].tx, y: fr[0].ty } };
    endB.cap = { L: Or[last], R: Ol[last], nL: { x: -nE.x, y: -nE.y }, h: P[last].h, t: { x: -fr[last].tx, y: -fr[last].ty } };
    // Trimmed centreline and sidewalk availability for the traffic graph.
    e.tp = { P, fr, cumP, tA, tB, w0: Math.max(0, G.w0), w1: Math.min(cumP[last], G.w1), bL, bR,
      sw: { L: P.map((_, i) => bL[i] >= p.hwL - 1e-6 && G.swOkL[i]), R: P.map((_, i) => bR[i] >= p.hwR - 1e-6 && G.swOkR[i]) } };

    // Raised zone outside the curb: cycle track, then sidewalk (left: +1, right: -1),
    // only where the boundary is at full width.
    for (const [side, s, b, full, swOk, cyc] of [['left', 1, bL, p.hwL, G.swOkL, p.cycL], ['right', -1, bR, p.hwR, G.swOkR, p.cycR]]) {
      const sw = p[side];
      const tw = trackW(cyc);
      const zone = tw + (sw.has ? sw.width : 0);
      const outerB = s > 0 ? Ol : Or;
      const swRuns = zone > 0 ? runs(n, i => b[i] >= full - 1e-6 && swOk[i]) : [];
      if (!swRuns.length && (foot > 0 || P.some(q => q.lift > 0.3 || isDeck(q)))) {
        const g = P.some(q => q.lift > 0.3 || isDeck(q)) ? ms.get('bridge', 'bridge') : ms.get('road', e.roadMat);
        g.wall(outerB, outerB.map(q => q.h), outerB.map((q, i) => q.h - deckDepth[i]), s, fRoad);
      }
      if (!swRuns.length) continue;
      const fSw = feat({ kind: 'sidewalk', inferred: sw.src === 'inferred', width: sw.width, track: tw || undefined, wayIds: e.wayIds, tags: e.way.tags, side });
      const buf = ms.get('sidewalk', e.swMat);
      for (const [i0, i1] of swRuns) {
        const idx = []; for (let i = i0; i <= i1; i++) idx.push(i);
        const Pi = idx.map(i => P[i]), Fi = idx.map(i => fr[i]);
        const curb = idx.map(i => outerB[i]);
        const outer = offsetPts(Pi, Fi, idx.map(() => s * (full + zone)));
        const up = q => ({ x: q.x, y: q.y, h: q.h + hc });
        const cT = curb.map(up), oT = outer.map(up);
        // Paving UVs: u = distance from the curb, v = along the street (flags follow the curb).
        const uv = (arr, u0) => i => [u0, tA + cumP[idx[i]]];
        const band = (bufB, A, B, uA, uB) => (s > 0 ? bufB.strip(B, A, fSw, uv(B, uB), uv(A, uA)) : bufB.strip(A, B, fSw, uv(A, uA), uv(B, uB)));
        if (tw) {
          const mid = offsetPts(Pi, Fi, idx.map(() => s * (full + tw))).map(up);
          band(ms.get('cycleway', 'cycleway'), cT, mid, 0, tw);
          if (zone > tw) band(buf, mid, oT, 0, zone - tw);
        } else band(buf, cT, oT, 0, zone);
        if (o.decals !== false) curbShadowAlong(ms.get('curb_shadow', 'curb_shadow'), P, fr, idx, s * full, s * 0.45, fRoad);
        ms.get('curb', 'curb').wall(curb, cT.map(q => q.h), curb.map(q => q.h), -s, fSw);
        const bot = outer.map((q, k) => q.h - deckDepth[idx[k]]);
        // Paving down to the road level, concrete below (deck fascia, retaining wall).
        buf.wall(outer, oT.map(q => q.h), outer.map(q => q.h), s, fSw);
        if (deckDepth.some(d => d > foot + 1e-6)) ms.get('bridge', 'bridge').wall(outer, outer.map(q => q.h), bot, s, fSw);
        else buf.wall(outer, outer.map(q => q.h), bot, s, fSw);
        const m = curb.length - 1;
        const contStart = i0 === 0 && (s > 0 ? endA.contL : endA.contR);
        const contEnd = i1 === last && (s > 0 ? endB.contR : endB.contL);
        const tS = { x: fr[i0].tx, y: fr[i0].ty }, tE = { x: fr[i1].tx, y: fr[i1].ty };
        if (!contStart) buf.cap(curb[0], outer[0], cT[0].h, curb[0].h, oT[0].h, bot[0], { x: -tS.x, y: -tS.y }, fSw);
        if (!contEnd) buf.cap(curb[m], outer[m], cT[m].h, curb[m].h, oT[m].h, bot[m], tE, fSw);
      }
    }

    if (o.bridgeStructures && P.some(isDeck)) {
      const z = zoneWidths(p);
      const ext = P.map((_, i) => ({ l: bL[i] + (bL[i] >= p.hwL - 1e-6 ? z.L : 0), r: bR[i] + (bR[i] >= p.hwR - 1e-6 ? z.R : 0) }));
      const top = P.map((q, i) => ({ l: q.h + (ext[i].l > bL[i] ? hc : 0), r: q.h + (ext[i].r > bR[i] ? hc : 0) }));
      bridgeStructure(ms, P, fr, ext, top, 'road', fRoad, groundAt, obstacles(), counts);
    }

    // Markings inside the full-width window.
    const m0 = Math.max(0, G.w0), m1 = Math.min(cumP[last], G.w1);
    // Controls are always derived (the traffic graph uses them); drawn only if enabled.
    e.ctl = approachControls(net, road, e, endA, endB, o, style);
    const ctl = o.controls ? e.ctl : null;
    if (o.markings && m1 - m0 > 2) {
      const Pm = slice(P, cumP, m0, m1);
      const frm = frames(Pm);
      const Lm = m1 - m0;
      const zones = {};
      if (ctl?.turnToEnd) zones.fwd = [[Math.max(0, 1 - 30 / Lm), 1]];
      if (ctl?.turnToStart) zones.bwd = [[0, Math.min(1, 30 / Lm)]];
      if (p.markings) laneMarkings(ms, Pm, frm, p, fRoad, style, zones);
      if (p.parkL || p.parkR) parkingMarks(ms, P, cumP, p, fRoad, { L: bL, R: bR });
      roadStencils(e, P, cumP, m0, m1, fRoad);
    }
    if (o.decals !== false) roadDecals(e, P, cumP, bL, bR, m0, m1, fRoad);
    if (ctl) {
      for (const c of ctl.lines) {
        const s = c.s - tA;
        if (s < Math.max(m0, 0.3) || s > Math.min(m1, cumP[last] - 0.3)) continue;
        controlLine(ms, P, cumP, s, c.lo, c.hi, c.kind, fRoad);
        counts[c.kind === 'stop' ? 'stopLines' : 'giveWayLines']++;
      }
      for (const a of ctl.arrows) {
        const s = a.s - tA;
        if (a.sign > 0 ? s - 0 < m0 || s + 5 > m1 : s > m1 || s - 5 < m0) continue;
        turnArrow(ms, P, cumP, s, a.sign, a.u, a.kinds, fRoad);
        counts.turnArrows++;
      }
    }
  }

  // Painted words: SLOW before zebras, STOP before stop-sign lines, BUS on bus lanes.
  function roadStencils(e, P, cumP, m0, m1, f) {
    const p = e.prof, buf = ms.get('marking', 'marking_white'), lw = p.travel / p.lanes;
    const lanesOf = toEnd => {
      const iv = laneInterval(p, toEnd, style.leftHand);
      if (!iv) return [];
      const k = toEnd ? p.lanesFwd : p.lanesBwd;
      return Array.from({ length: k }, (_, i) => ({ i, u: toEnd ? iv[1] - (i + 0.5) * lw : iv[0] + (i + 0.5) * lw }));
    };
    const put = (word, sNear, toEnd, lanes) => {
      const dir = toEnd ? 1 : -1, L = 2.8;
      const far = sNear + dir * L;
      if (Math.min(sNear, far) < m0 + 1 || Math.max(sNear, far) > m1 - 1) return;
      for (const ln of lanes) stencil(buf, P, cumP, sNear, ln.u, dir, word, lw, f);
      counts.stencils++;
    };
    for (let k = 1; k < e.pts.length - 1; k++) {
      if (!zebraIds.has(e.pts[k].id)) continue;
      const sc = e.cum[k] - e.tp.tA;
      for (const toEnd of [true, false]) put('SLOW', sc - (toEnd ? 1 : -1) * 16, toEnd, lanesOf(toEnd));
    }
    for (const l of e.ctl?.lines ?? []) {
      if (l.src !== 'stop') continue;
      put('STOP', l.s - e.tp.tA - (l.toEnd ? 1 : -1) * 6.5, l.toEnd, lanesOf(l.toEnd));
    }
    for (const toEnd of [true, false]) {
      const b = toEnd ? p.bus.fwd : p.bus.bwd, all = lanesOf(toEnd);
      const bus = all.filter(ln => b.idx.includes(ln.i) || (b.outer > 0 && (style.leftHand ? ln.i < b.outer : ln.i >= all.length - b.outer)));
      if (!bus.length) continue;
      for (let s = m0 + 12; s < m1 - 12; s += 70) put('BUS', toEnd ? s : m1 - (s - m0), toEnd, bus);
    }
  }

  // Manholes in the lanes, potholes by district and class, expansion joints at deck ends.
  function roadDecals(e, P, cumP, bL, bR, m0, m1, f) {
    const p = e.prof;
    if (!/^road/.test(e.roadMat)) return;
    const lw = p.travel / p.lanes, id = e.index + 1;
    let k = 0;
    for (let s = m0 + 8 + hashF(id, 1) * 20; s < m1 - 6; s += 32 + hashF(id, k + 2) * 30, k++) {
      const lane = Math.floor(hashF(id, k + 50) * p.lanes);
      const q = pointOff(P, cumP, s, -p.travel / 2 + (lane + 0.5) * lw + (hashF(id, k + 90) - 0.5) * 0.6);
      disc(ms.get('road', 'manhole'), q.x, q.y, q.h + DECAL_DH, 0.33, f, hashF(id, k + 7) * 6, 10);
      counts.manholes++;
    }
    const rough = e.district === 'industrial' ? 0.4 : e.district === 'residential' ? 0.22 : e.district === 'commercial' ? 0.08 : 0.14;
    const cls = /^(unclassified|service|track|road)$/.test(p.cls) ? 0.15 : /^(motorway|trunk|primary)/.test(p.cls) ? -0.1 : 0;
    k = 0;
    for (let s = m0 + 5; s < m1 - 5; s += 22, k++) {
      if (hashF(id, k + 300) > rough + cls) continue;
      const u = (hashF(id, k + 400) - 0.5) * Math.max(0.5, p.travel - 1.2);
      const q = pointOff(P, cumP, s + hashF(id, k + 500) * 15, u);
      disc(ms.get('road', 'pothole'), q.x, q.y, q.h + DECAL_DH * 0.8, 0.25 + hashF(id, k + 600) * 0.4, f, hashF(id, k + 700) * 6, 12);
      counts.potholes++;
    }
    const L = cumP[cumP.length - 1];
    if (isDeck(P[0]) && L > 2) { expansionJoint(ms.get('road', 'expansion_joint'), P, cumP, 0.4, bL[0], bR[0], f); counts.expansionJoints++; }
    if (isDeck(P[P.length - 1]) && L > 2) { expansionJoint(ms.get('road', 'expansion_joint'), P, cumP, L - 0.4, bL[P.length - 1], bR[P.length - 1], f); counts.expansionJoints++; }
    for (let i = 1; i < P.length; i++) {
      if (isDeck(P[i]) === isDeck(P[i - 1])) continue;
      expansionJoint(ms.get('road', 'expansion_joint'), P, cumP, isDeck(P[i]) ? cumP[i] + 0.3 : cumP[i - 1] - 0.3, bL[i], bR[i], f);
      counts.expansionJoints++;
    }
  }

  // ---------- road junctions ----------
  for (const j of road.junctions.values()) {
    if (j.ends.length < 2 || !j.sol) continue;
    const ways = new Set();
    let widest = j.ends[0];
    for (const end of j.ends) {
      end.edge.wayIds.forEach(w => ways.add(w));
      if (end.edge.prof.width > widest.edge.prof.width) widest = end;
    }
    const fJ = feat({ kind: 'junction', nodeId: j.id, wayIds: [...ways], degree: j.ends.length, tags: j.tags });
    const { order, corners } = j.sol;
    const n = order.length;
    const hJ = j.h + rankLift(widest.edge.prof);
    for (const c of corners) {
      const ei = j.ends[c.i], ej = j.ends[c.j];
      if (!ei.cap || !ej.cap) continue;
      if (c.arc.length) c.arc = trimArc(j, c.arc, ei.cap.L, ei.dir, ej.cap.R, ej.dir);
      if (c.outer?.length) {
        const oA = { x: ei.cap.L.x + ei.cap.nL.x * c.wa, y: ei.cap.L.y + ei.cap.nL.y * c.wa };
        const oB = { x: ej.cap.R.x - ej.cap.nL.x * c.wb, y: ej.cap.R.y - ej.cap.nL.y * c.wb };
        c.outer = trimArc(j, c.outer, oA, ei.dir, oB, ej.dir);
      }
    }
    // Corner arcs take their heights from the two adjacent caps (sloped junctions).
    for (const c of corners) {
      const ci = j.ends[c.i].cap, cj = j.ends[c.j].cap;
      const h0 = ci?.L.h ?? hJ, h1 = cj?.R.h ?? hJ;
      c.arc = withHeights(c.arc, h0, h1);
      if (c.outer?.length) c.outer = withHeights(c.outer, h0, h1);
    }
    const ring = [];
    for (let k = 0; k < n; k++) {
      const cap = j.ends[order[k]].cap;
      if (!cap) continue;
      ring.push(cap.R, cap.L);
      ring.push(...corners[k].arc);
    }
    const poly = dedupe(ring, 0.005);
    if (poly.length > 2 && dist(poly[0], poly[poly.length - 1]) < 0.005) poly.pop();
    ms.get('junction', widest.edge.roadMat ?? widest.edge.prof.material).polygon(poly, fJ, { x: j.x, y: j.y, h: hJ });

    const deck = Math.max(j.lift > 0.3 ? Math.min(DECK, j.lift) : 0, foot);
    for (const c of corners) {
      const ci = j.ends[c.i].cap, cj = j.ends[c.j].cap;
      if (!ci || !cj) continue;
      const swBuf = ms.get('sidewalk', widest.edge.swMat ?? 'sidewalk');
      const fC = (c.sidewalk || c.joint) ? feat({ kind: 'sidewalk', corner: true, nodeId: j.id, wayIds: [...ways] }) : -1;
      if (c.sidewalk) {
        const curb = dedupe([ci.L, ...c.arc, cj.R], 0.005);
        const oA = { x: ci.L.x + ci.nL.x * c.wa, y: ci.L.y + ci.nL.y * c.wa, h: ci.L.h };
        const oB = { x: cj.R.x - cj.nL.x * c.wb, y: cj.R.y - cj.nL.y * c.wb, h: cj.R.h };
        const outer = dedupe([oA, ...c.outer, oB], 0.005);
        const topPoly = [...curb, ...[...outer].reverse()].map(q => ({ x: q.x, y: q.y, h: q.h + hc }));
        if (o.decals !== false && curb.length > 1) {
          const inner = curb.map(q => { const d = norm(j.x - q.x, j.y - q.y); return { x: q.x + d.x * 0.45, y: q.y + d.y * 0.45, h: q.h }; });
          curbShadow(ms.get('curb_shadow', 'curb_shadow'), curb, inner, fJ);
        }
        swBuf.polygon(topPoly, fC);
        ms.get('curb', 'curb').wall(curb, curb.map(q => q.h + hc), curb.map(q => q.h), 1, fC);
        swBuf.wall(outer, outer.map(q => q.h + hc), outer.map(q => q.h - deck), -1, fC);
        const ei = j.desc[c.i], ej = j.desc[c.j];
        if (!(ei.swL > 0)) swBuf.cap(ci.L, oA, ci.L.h + hc, ci.L.h, oA.h + hc, oA.h, ci.t, fC);
        if (!(ej.swR > 0)) swBuf.cap(cj.R, oB, cj.R.h + hc, cj.R.h, oB.h + hc, oB.h, cj.t, fC);
      } else if (c.joint) {
        const K = Math.max(1, Math.ceil(Math.abs(Math.PI - c.phi) / (Math.PI / 12)));
        const a0 = Math.atan2(ci.nL.y, ci.nL.x);
        let a1 = Math.atan2(-cj.nL.y, -cj.nL.x);
        while (a1 - a0 > Math.PI) a1 -= 2 * Math.PI;
        while (a0 - a1 > Math.PI) a1 += 2 * Math.PI;
        const curb = [], outer = [];
        for (let k = 0; k <= K; k++) {
          const t = k / K;
          const q = { x: ci.L.x + (cj.R.x - ci.L.x) * t, y: ci.L.y + (cj.R.y - ci.L.y) * t, h: ci.L.h + (cj.R.h - ci.L.h) * t };
          const a = a0 + (a1 - a0) * t, w = c.wa + (c.wb - c.wa) * t;
          curb.push(q);
          outer.push({ x: q.x + Math.cos(a) * w, y: q.y + Math.sin(a) * w, h: q.h });
        }
        const T = q => ({ x: q.x, y: q.y, h: q.h + hc });
        const cT = curb.map(T), oT = outer.map(T);
        swBuf.strip(oT, cT, fC, i => [oT[i].x, oT[i].y], i => [cT[i].x, cT[i].y]);
        ms.get('curb', 'curb').wall(curb, cT.map(q => q.h), curb.map(q => q.h), 1, fC);
        swBuf.wall(outer, oT.map(q => q.h), outer.map(q => q.h - deck), -1, fC);
      } else if (deck && c.type !== 'median') {
        const rim = dedupe([ci.L, ...c.arc, cj.R], 0.005);
        const g = j.lift > 0.3 ? ms.get('bridge', 'bridge') : ms.get('junction', widest.edge.roadMat ?? widest.edge.prof.material);
        g.wall(rim, rim.map(q => q.h), rim.map(q => q.h - deck), -1, fJ);
      }
    }
  }

  // ---------- paths ----------
  const raiseOf = e => e.prof.raise;
  const jRaise = new Map();
  for (const j of path.junctions.values()) {
    if (j.ends.length >= 2 && !net.roadInfo.has(j.id)) jRaise.set(j.id, Math.max(...j.ends.map(x => raiseOf(x.edge))));
  }
  for (const e of path.edges) {
    const p = e.prof;
    const fP = feat({ kind: 'path', cls: p.cls, sidewalk: p.sidewalk, wayIds: e.wayIds, tags: e.way.tags, width: p.width, length: e.L });
    const endA = endOf(path, e, true), endB = endOf(path, e, false);
    const roadA = net.roadInfo.get(e.a), roadB = net.roadInfo.get(e.b);
    let tA = roadA ? roadA.hw : (endA.trim ?? 0);
    let tB = roadB ? roadB.hw : (endB.trim ?? 0);
    if (tA + tB > e.L - 0.3) {
      if (roadA || roadB) continue;           // path lies within a carriageway
      const f = (e.L - 0.02) / Math.max(tA + tB, 1e-9); tA *= f; tB *= f;
    }
    const G = prepare(e, tA, tB, 0);
    const { P, cumP, bL, bR } = G;
    if (P.length < 2) continue;
    const fr = frames(P);
    const Ltot = cumP[cumP.length - 1];
    const r0 = raiseOf(e);
    const rA = jRaise.get(e.a) ?? r0, rB = jRaise.get(e.b) ?? r0;
    const ramp = Math.min(1.5, Ltot / 3);
    const raise = i => {
      const s = cumP[i];
      let r = r0;
      if (rA !== r0 && s < ramp) r = rA + (r0 - rA) * (s / ramp);
      if (rB !== r0 && Ltot - s < ramp) r = rB + (r0 - rB) * ((Ltot - s) / ramp);
      return r;
    };
    const lift = arr => arr.map((q, i) => ({ x: q.x, y: q.y, h: q.h + raise(i) }));
    const Lb = offsetPts(P, fr, bL), Rb = offsetPts(P, fr, bR.map(v => -v));
    const Lt = lift(Lb), Rt = lift(Rb);
    const buf = ms.get(p.group, p.material);
    buf.strip(Lt, Rt, fP, i => [bL[i], tA + cumP[i]], i => [-bR[i], tA + cumP[i]]);
    const deck = P.some(q => q.lift > 0.3 || isDeck(q));
    const bot = P.map(q => q.h - (isDeck(q) ? BRIDGE.path.depth : Math.max(q.lift, foot)));
    const sideBuf = deck ? ms.get('bridge', 'bridge') : buf;
    sideBuf.wall(Lb, Lt.map(q => q.h), bot, 1, fP);
    sideBuf.wall(Rb, Rt.map(q => q.h), bot, -1, fP);
    const last = P.length - 1;
    endA.cap = { L: Lt[0], R: Rt[0], h: Lt[0].h };
    endB.cap = { L: Rt[last], R: Lt[last], h: Lt[last].h };
    e.tp = { P: P.map((q, i) => ({ x: q.x, y: q.y, h: q.h + raise(i) })), fr, cumP, tA, tB };
    const isJ = (id, end) => jRaise.has(id) && end.trim != null;
    const tS = { x: fr[0].tx, y: fr[0].ty }, tE = { x: fr[last].tx, y: fr[last].ty };
    if (!isJ(e.a, endA)) buf.cap(Lb[0], Rb[0], Lt[0].h, bot[0], Rt[0].h, bot[0], { x: -tS.x, y: -tS.y }, fP);
    if (!isJ(e.b, endB)) buf.cap(Lb[last], Rb[last], Lt[last].h, bot[last], Rt[last].h, bot[last], tE, fP);
    if (o.bridgeStructures && P.some(isDeck)) {
      bridgeStructure(ms, P, fr, P.map((_, i) => ({ l: bL[i], r: bR[i] })), P.map((q, i) => ({ l: Lt[i].h, r: Rt[i].h })), 'path', fP, groundAt, obstacles(), counts);
    }
  }
  for (const j of path.junctions.values()) {
    if (!j.sol || !jRaise.has(j.id)) continue;
    let widest = j.ends[0];
    for (const end of j.ends) if (end.edge.prof.width > widest.edge.prof.width) widest = end;
    const fJ = feat({ kind: 'path', junction: true, nodeId: j.id, wayIds: [...new Set(j.ends.flatMap(x => x.edge.wayIds))] });
    const hTop = j.h + jRaise.get(j.id);
    const ring = [];
    const { order, corners } = j.sol;
    for (const c of corners) {
      const ei = j.ends[c.i], ej = j.ends[c.j];
      if (ei.cap && ej.cap && c.arc.length) c.arc = trimArc(j, c.arc, ei.cap.L, ei.dir, ej.cap.R, ej.dir);
    }
    for (let k = 0; k < order.length; k++) {
      const cap = j.ends[order[k]].cap;
      if (!cap) continue;
      ring.push(cap.R, cap.L);
      for (const q of corners[k].arc) ring.push({ x: q.x, y: q.y, h: hTop });
    }
    const poly = dedupe(ring, 0.005);
    if (poly.length > 2 && dist(poly[0], poly[poly.length - 1]) < 0.005) poly.pop();
    const buf = ms.get(widest.edge.prof.group, widest.edge.prof.material);
    buf.polygon(poly, fJ, { x: j.x, y: j.y, h: hTop });
    for (const c of corners) {
      const ci = j.ends[c.i].cap, cj = j.ends[c.j].cap;
      if (!ci || !cj || c.type === 'median') continue;
      const rim = dedupe([ci.L, ...c.arc.map(q => ({ x: q.x, y: q.y, h: hTop })), cj.R], 0.005);
      buf.wall(rim, rim.map(q => q.h), rim.map(() => j.h), -1, fJ);
    }
  }

  // ---------- crossings ----------
  if (o.crossings) {
    for (const c of net.crossings) {
      if (c.style === 'none') continue;
      const pts = dedupe(c.pts);
      if (pts.length < 2) continue;
      const cum = cumulative(pts);
      const L = cum[cum.length - 1];
      const fX = feat({ kind: 'crossing', style: c.style, wayIds: [c.way.id], tags: c.way.tags });
      const intervals = [];
      pts.forEach((q, k) => {
        const info = net.roadInfo.get(q.id);
        if (!info) return;
        const a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)];
        const tc = norm(b.x - a.x, b.y - a.y);
        const sin = Math.abs(tc.x * info.ty - tc.y * info.tx);
        const ext = Math.max(0.5, info.hw - 0.4) / Math.max(sin, 0.35);
        intervals.push([Math.max(0, cum[k] - ext), Math.min(L, cum[k] + ext)]);
      });
      if (!intervals.length) intervals.push([Math.min(0.5, L * 0.1), L - Math.min(0.5, L * 0.1)]);
      for (const [s0, s1] of intervals) {
        if (s1 - s0 < 0.5) continue;
        crossingMarks(ms, slice(pts, cum, s0, s1), c.style, c.width, fX, style.us);
      }
    }
    for (const cn of net.crossingNodes) {
      const fX = feat({ kind: 'crossing', style: cn.style, nodeId: cn.id, tags: cn.tags });
      const nx = -cn.ty, ny = cn.tx, ext = Math.max(0.5, cn.hw - 0.4);
      const pts = [{ x: cn.x - nx * ext, y: cn.y - ny * ext, h: cn.h }, { x: cn.x + nx * ext, y: cn.y + ny * ext, h: cn.h }];
      crossingMarks(ms, pts, cn.style, o.crossingWidth, fX, style.us);
    }
  }

  // ---------- pedestrian areas, traffic islands and ground ----------
  // Area heights follow the graded network nearby (not raw DEM), so squares and islands
  // meet the adjacent roads and paths; far from the network the DEM is used.
  const terrain = net.terrain;
  const surfaceH = surfaceLookup([road, path], terrain);

  // ---------- railways ----------
  if (net.rail?.edges.length) emitRails(ms, net, o, feat, surfaceLookup([road], terrain, true), counts, { groundAt, obstacles });

  // ---------- buildings ----------
  // Generic buildings take their style from the land use.
  if (o.landuse !== false && net.areasParsed.uses.length) {
    for (const fp of net.footprints) {
      const c = fp.outer.reduce((a, q) => ({ x: a.x + q.x / fp.outer.length, y: a.y + q.y / fp.outer.length }), { x: 0, y: 0 });
      fp.landuse = landUseAt(net.areasParsed.uses, c);
    }
  }
  if (o.buildings) emitBuildings(ms, net, o, feat, (x, y) => groundAt(x, y, 0), counts);
  const neon = o.buildings && o.shopSigns !== false ? emitNeon(ms, net, o, feat, (x, y) => groundAt(x, y, 0), counts) : [];

  const areaTris = [];
  net.plazaTris = [];
  for (const a of net.areas) {
    const ref = a.osm.type === 'relation' ? { relationIds: [a.osm.id] } : { wayIds: [a.osm.id] };
    const fA = feat({ kind: 'area', cls: a.cls, island: !!a.island, ...ref, tags: a.osm.tags });
    const lift = a.island ? hc : 0.02;
    const rings = [a.pts, ...a.holes].map(r => r.map(q => ({ x: q.x, y: q.y, h: surfaceH(q) })));
    const flat = [], holeIdx = [];
    rings.forEach((r, k) => { if (k) holeIdx.push(flat.length / 2); for (const q of r) flat.push(q.x, q.y); });
    const all = rings.flat();
    const idx = earcut(flat, holeIdx.length ? holeIdx : undefined);
    const buf = a.island ? ms.get('island', 'sidewalk') : ms.get('pedestrian_area', a.material);
    const vi = all.map(q => buf.v(q.x, q.y, q.h + lift, q.x, q.y));
    for (let t = 0; t < idx.length; t += 3) {
      buf.tUp(vi[idx[t]], vi[idx[t + 1]], vi[idx[t + 2]], fA);
      areaTris.push([all[idx[t]], all[idx[t + 1]], all[idx[t + 2]]]);
      if (!a.island) net.plazaTris.push([all[idx[t]], all[idx[t + 1]], all[idx[t + 2]]]);
    }
    if (a.island && o.markings && o.decals !== false) {
      // Chevron hatching ahead of both noses of the island (along its longest extent).
      const R = rings[0];
      let best = null;
      for (let i = 0; i < R.length; i++) for (let k = i + 1; k < R.length; k++) {
        const d = dist(R[i], R[k]);
        if (!best || d > best.d) best = { d, a: R[i], b: R[k] };
      }
      if (best && best.d > 2) {
        const ax = norm(best.b.x - best.a.x, best.b.y - best.a.y);
        let wMax = 0;
        for (const q of R) wMax = Math.max(wMax, Math.abs((q.x - best.a.x) * -ax.y + (q.y - best.a.y) * ax.x));
        const w = Math.max(0.5, Math.min(2, wMax / 2 + 0.3));
        const fC = feat({ kind: 'marking', cls: 'chevrons', wayIds: a.osm.type === 'way' ? [a.osm.id] : [] });
        for (const [nose, dir] of [[best.a, { x: -ax.x, y: -ax.y }], [best.b, ax]]) {
          chevrons(ms.get('marking', 'marking_white'), nose, dir, w, 8, (x, y) => surfaceH({ x, y }), fC);
          counts.islandChevrons++;
        }
      }
    }
    if (a.island) {
      // Curb walls: outer ring faces outward, holes face into the hole.
      rings.forEach((r, k) => {
        const closed = [...r, r[0]];
        const ccw = polygonArea(r) > 0;
        const side = (k === 0) === ccw ? -1 : 1;
        ms.get('curb', 'curb').wall(closed, closed.map(q => q.h + hc), closed.map(q => q.h - foot), side, fA);
      });
    }
  }
  const G = addGround(ms, net, o, o.ground ? feat({ kind: 'ground' }) : -1, areaTris);
  G.sample = groundSampler(G);
  const top = topSurface(net, G.sample, hc);
  // Roof stairs stand on what is walkable there now (ground, roads, sidewalks).
  if (o.buildings && o.roofStairs !== false) emitRoofStairs(ms, o, (x, y) => Math.max(top(x, y), G.sample(x, y)), counts, (x, y) => Math.min(top(x, y), G.sample(x, y)));
  // Districts and built-up (paved) ground.
  const parsedD = o.districts !== false || o.urbanGround !== false ? parseDistricts(net) : { regions: [], places: [] };
  net.urbanParsed = [];
  if (o.urbanGround !== false && o.ground !== false) {
    for (const a of urbanAreas(net, parsedD.regions).areas) {
      net.urbanParsed.push(a);
      const f = feat({ kind: 'landuse', cls: 'urban', derived: 'building and road density', area: Math.round(a.area) });
      drape(ms.get('landuse_paved', 'lu_urban'), a, G, liftOf(G, 0.2), f);
      counts.urbanAreas++; counts.urbanArea += Math.round(a.area);
    }
  }
  const districts = o.districts !== false ? buildDistricts(net, parsedD, top) : null;
  counts.districts = districts?.regions.length ?? 0;
  const objects = o.landcover || o.trees || o.furniture || o.landuse || o.props || o.parkedVehicles
    ? emitLandscape(ms, net, o, feat, G, top, counts) : { points: new Float32Array(0), lines: [], lamps: new Float32Array(0) };
  objects.neon = Float32Array.from([...neon, ...(objects.neon ?? [])]);
  objects.stairs = net.stairs ?? [];
  objects.roofLinks = net.roofLinks ?? [];
  if (o.signs) {
    const { points: posts, knock } = emitSigns(ms, net, o, feat, top, counts, style);
    if (posts.length) objects.points = Float32Array.from([...objects.points, ...posts]);
    objects.knock = [...(objects.knock ?? []), ...knock];
  }

  const traffic = o.traffic === false ? null : buildTraffic(net, o, style);
  // Seats on benches and picnic tables, and waiting spots at bus stops, for the pedestrians.
  if (traffic) traffic.seats = objects.seats ?? [];
  // Street names per road edge (lane paths refer to their edge), for directions in free roam.
  if (traffic) traffic.streets = net.road.edges.map(e => e.way?.tags?.name ?? e.way?.tags?.ref ?? '');
  // Trams and trains run on the railway network.
  if (traffic && net.rail?.edges.length) traffic.rail = buildRailGraph(net, style.leftHand);
  const fallbacks = ms.list().reduce((a, b) => a + (b.fallbacks ?? 0), 0);
  const meshes = ms.list().map(b => b.toArrays());
  const tris = {};
  for (const m of meshes) tris[m.group] = (tris[m.group] ?? 0) + m.indices.length / 3;
  return {
    meshes,
    features,
    traffic,
    objects,
    districts,
    stats: {
      ...net.stats,
      ...counts,
      roadEdges: road.edges.length,
      railEdges: net.rail?.edges.length ?? 0,
      roadJunctions: [...road.junctions.values()].filter(j => j.ends.length >= 3).length,
      pathEdges: path.edges.length,
      triangles: Object.values(tris).reduce((a, b) => a + b, 0),
      polygonFallbacks: fallbacks,
      trianglesByGroup: tris,
      ms: Math.round(performance.now() - t0),
    },
  };
}

// Top surface for objects standing on the street side: carriageway, sidewalk (plus curb),
// path, else the ground.
function topSurface(net, ground, hc) {
  const grid = new SegmentGrid(20);
  for (const e of net.road.edges) for (let k = 0; k < e.pts.length - 1; k++) grid.insert(e.pts[k], e.pts[k + 1], { e, road: true });
  for (const e of net.path.edges) for (let k = 0; k < e.pts.length - 1; k++) grid.insert(e.pts[k], e.pts[k + 1], { e, road: false });
  return (x, y) => {
    const q = { x, y };
    let best = Infinity, h = ground(x, y);
    for (const it of grid.query(q, 15)) {
      const c = closestOnSegment(q, it.a, it.b), d = Math.hypot(c.x - x, c.y - y);
      const p = it.data.e.prof, sh = it.a.h + (it.b.h - it.a.h) * c.t;
      let top = null;
      if (it.data.road) {
        const left = (it.b.x - it.a.x) * (y - it.a.y) - (it.b.y - it.a.y) * (x - it.a.x) > 0;
        const hw = left ? p.hwL : p.hwR, sw = left ? p.left : p.right;
        if (d <= hw) top = sh;
        else if (sw.has && d <= hw + sw.width + 0.3) top = sh + hc;
      } else if (d <= p.width / 2 + 0.2) top = sh + (typeof p.raise === 'number' ? p.raise : 0.03);
      if (top != null && d < best) { best = d; h = top; }
    }
    return h;
  };
}

// Height of the nearest graded way within 25 m (lifted decks excluded), else the terrain.
// roadSurface: include the rank lift of the carriageway (flush rails sit on top of it).
function surfaceLookup(graphs, terrain, roadSurface = false) {
  const grid = new SegmentGrid(30);
  for (const g of graphs) for (const e of g.edges) for (let k = 0; k < e.pts.length - 1; k++) {
    if (e.pts[k].lift > 0.3 || e.pts[k + 1].lift > 0.3) continue;
    grid.insert(e.pts[k], e.pts[k + 1], roadSurface ? rankLift(e.prof) : 0);
  }
  return q => {
    let best = Infinity, h = terrain ? terrain.sample(q.x, q.y) : 0;
    for (const it of grid.query(q, 25)) {
      const c = closestOnSegment(q, it.a, it.b), d = Math.hypot(c.x - q.x, c.y - q.y);
      if (d < best && d < 25) { best = d; h = it.a.h + (it.b.h - it.a.h) * c.t + it.data; }
    }
    return h;
  };
}

function withHeights(arc, h0, h1) {
  const n = arc.length;
  return arc.map((q, k) => ({ x: q.x, y: q.y, h: n > 1 ? h0 + ((h1 - h0) * k) / (n - 1) : (h0 + h1) / 2 }));
}

// Drops corner arc points that overshoot the actual edge caps (curved edges).
function trimArc(J, arc, capI, dirI, capJ, dirJ) {
  const along = (q, d) => (q.x - J.x) * d.x + (q.y - J.y) * d.y;
  const li = along(capI, dirI) + 0.01, lj = along(capJ, dirJ) + 0.01;
  return arc.filter(q => along(q, dirI) <= li && along(q, dirJ) <= lj);
}

/**
 * Stop / give-way lines and turn arrows for one road edge.
 * Sources: traffic_signals / stop / give_way on the junction node (all approaches for
 * signals; minor-road approaches for signs unless stop=all), or on edge nodes, where the
 * `direction` tag selects the approach and untagged nodes near a junction belong to the
 * approach toward that junction; untagged mid-block signals control both directions.
 * Returns lines in edge arclength.
 */
function approachControls(net, road, e, endA, endB, o, style) {
  const p = e.prof;
  const lines = [], arrows = [];
  const kindOf = hw => (hw === 'traffic_signals' || hw === 'stop' ? 'stop' : hw === 'give_way' ? 'give_way' : null);
  const crossingAt = [];
  e.pts.forEach((q, k) => { if (q.tags?.highway === 'crossing' || net.crossingWayNodes?.has(q.id)) crossingAt.push(e.cum[k]); });
  // Unmarked crossings at junction arms (pedestrian graph) also keep the stop line clear.
  for (const [end, atEnd] of [[endA, false], [endB, true]]) {
    const s = armCrosswalkS(net, e, end, atEnd);
    if (s != null) crossingAt.push(s);
  }
  const deg = id => road.junctions.get(id)?.ends.length ?? 0;
  const lineFor = (toEnd, sNode, isCrossing) => {
    // Line before the node, and before a crossing just ahead of it, in travel coordinates.
    const sign = toEnd ? 1 : -1;
    const clear = o.crossingWidth / 2 + 1;
    let tau = sNode * sign - (isCrossing ? clear : 0.5);
    // A crossing just ahead of the line, or up to 12 m behind it, gets the line in front of it.
    for (const sc of [...crossingAt].sort((x, y) => (y - x) * sign)) {
      const ahead = sc * sign - tau;
      if (ahead > -12 && ahead < 12) tau = Math.min(tau, sc * sign - clear);
    }
    return tau * sign;
  };
  const add = (toEnd, s, kind, src, node) => {
    const iv = laneInterval(p, toEnd, style.leftHand);
    if (!iv) return;
    lines.push({ s, lo: iv[0], hi: iv[1], kind, toEnd, src, node });
  };
  const capS = toEnd => (toEnd ? e.L - (endB.trim ?? 0) - 1.0 : (endA.trim ?? 0) + 1.0);
  const done = new Set();

  // Junction node controls.
  for (const [end, toEnd] of [[endB, true], [endA, false]]) {
    const J = road.junctions.get(toEnd ? e.b : e.a);
    if (!J || J.ends.length < 3) continue;
    const kind = kindOf(J.tags?.highway);
    if (!kind) continue;
    if (kind !== 'stop' || J.tags.highway === 'stop') {
      const ranks = J.ends.map(x => ROAD_CLASSES[x.edge.prof.cls]?.rank ?? 0);
      const all = J.tags.highway === 'traffic_signals' || J.tags.stop === 'all' || Math.min(...ranks) === Math.max(...ranks);
      if (!all && (ROAD_CLASSES[p.cls]?.rank ?? 0) >= Math.max(...ranks)) continue;
    }
    add(toEnd, lineFor(toEnd, capS(toEnd) + (toEnd ? 0.5 : -0.5), false), kind, J.tags.highway, J.id);
    done.add(toEnd);
  }
  // Edge node controls.
  e.pts.forEach((q, k) => {
    const kind = kindOf(q.tags?.highway);
    if (!kind || k === 0 || k === e.pts.length - 1) return;
    const s = e.cum[k];
    const seg = e.segs[Math.min(k, e.segs.length - 1)];
    const dirTag = q.tags.direction ?? q.tags['traffic_signals:direction'];
    const isCrossing = !!q.tags.crossing || net.crossingWayNodes?.has(q.id);
    let dirs;
    if (dirTag === 'forward' || dirTag === 'backward') dirs = [(dirTag === 'forward') === seg.fwd];
    else if (s <= CONTROL_RANGE && deg(e.a) >= 3 && s <= e.L - s) dirs = [false];
    else if (e.L - s <= CONTROL_RANGE && deg(e.b) >= 3) dirs = [true];
    else dirs = kind === 'stop' && q.tags.highway === 'traffic_signals' ? [true, false] : [];
    for (const toEnd of dirs) {
      if (done.has(toEnd) && (toEnd ? e.L - s : s) <= CONTROL_RANGE) continue;
      let sl = lineFor(toEnd, s, isCrossing);
      sl = toEnd ? Math.min(sl, capS(toEnd)) : Math.max(sl, capS(toEnd));
      add(toEnd, sl, kind, q.tags.highway, q.id);
      if ((toEnd ? e.L - s : s) <= CONTROL_RANGE) done.add(toEnd);
    }
  });

  // Turn arrows from turn:lanes of the way at each end.
  const res = { lines, arrows, turnToEnd: false, turnToStart: false };
  for (const toEnd of [true, false]) {
    const J = road.junctions.get(toEnd ? e.b : e.a);
    if (!J || J.ends.length < 3) continue;
    const seg = toEnd ? e.segs[e.segs.length - 1] : e.segs[0];
    const along = toEnd ? seg.fwd : !seg.fwd;
    const n = toEnd ? p.lanesFwd : p.lanesBwd;
    const tl = n ? turnLanes(seg.way.tags, along, n) : null;
    if (!tl) continue;
    res[toEnd ? 'turnToEnd' : 'turnToStart'] = true;
    const iv = laneInterval(p, toEnd, style.leftHand);
    const lw = p.travel / p.lanes;
    const stop = lines.find(l => l.toEnd === toEnd && (toEnd ? e.L - l.s : l.s) < CONTROL_RANGE)?.s ?? capS(toEnd);
    const sign = toEnd ? 1 : -1;
    for (const back of [3, 25]) {
      const tip = stop - sign * back;
      const tail = tip - sign * 5;
      if (toEnd ? tail < (endA.trim ?? 0) + 2 : tail > e.L - (endB.trim ?? 0) - 2) break;
      tl.forEach((v, i) => {
        const kinds = turnKinds(v);
        // Lane i is counted from the left in travel direction.
        const u = toEnd ? iv[1] - (i + 0.5) * lw : iv[0] + (i + 0.5) * lw;
        if (kinds.length) arrows.push({ s: tail, sign, u, kinds });
      });
    }
  }
  return res;
}

// Road graph as plain JSON for downstream simulation tools.
export function networkJSON(net, origin) {
  const edges = net.road.edges.map((e, i) => ({
    id: i,
    from: e.a, to: e.b,
    wayIds: e.wayIds,
    class: e.prof.cls,
    width: +e.prof.width.toFixed(2),
    travelWidth: +e.prof.travel.toFixed(2),
    offsetLeft: +e.prof.hwL.toFixed(2), offsetRight: +e.prof.hwR.toFixed(2),
    lanes: e.prof.lanes, lanesForward: e.prof.lanesFwd, lanesBackward: e.prof.lanesBwd,
    oneway: e.prof.oneway,
    parkingLeft: e.prof.parkL, parkingRight: e.prof.parkR,
    sidewalkLeft: e.prof.left.has ? { width: e.prof.left.width, source: e.prof.left.src } : null,
    sidewalkRight: e.prof.right.has ? { width: e.prof.right.width, source: e.prof.right.src } : null,
    bridge: e.prof.bridge, layer: e.prof.layer,
    points: e.pts.map(q => [+q.x.toFixed(3), +q.y.toFixed(3), +q.h.toFixed(3)]),
  }));
  const junctions = [...net.road.junctions.values()].map(j => ({
    id: j.id, x: +j.x.toFixed(3), y: +j.y.toFixed(3), h: +j.h.toFixed(3),
    control: j.tags?.highway ?? null,
    edges: j.ends.map(x => ({ edge: x.edge.index, end: x.atStart ? 'start' : 'end' })),
  }));
  return {
    generator: 'osm-mesh-generator',
    origin,
    crs: 'Local ENU tangent plane at origin (WGS84). x = east [m], y = north [m], h = up [m] relative to the origin elevation.',
    attribution: '© OpenStreetMap contributors, ODbL 1.0',
    edges, junctions,
  };
}
