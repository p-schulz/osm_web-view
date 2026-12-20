// Traffic graph from the generated network: lanes, junction connectors with conflict zones
// and priorities, signal controllers, crosswalks and the pedestrian walking graph.
// Output is plain data (typed arrays, numbers, small objects): it crosses the worker
// boundary and drives src/traffic/sim.js.

import { ROAD_CLASSES, turnLanes, crossingStyle, parseLength } from '../profile.js';
import { cumulative, pointAt, offsetPts, norm, dist, closestOnSegment, SegmentGrid, slice, frames } from '../geom.js';
import { laneInterval, turnKinds } from '../markings.js';

export const ARM_CW = { off: 2.0, width: 3.0 };   // unmarked junction-arm crossing: centre from the cap, width
const CONTROL_RANGE = 45;
const ZONE_W = 2.4;          // two connectors closer than this conflict
const SIG = { Y: 3, AR: 2, RY: 1, PED_CLEAR: 5 };
const NO_PEDS = new Set(['motorway', 'trunk', 'motorway_link', 'trunk_link']);

const rankOf = cls => ROAD_CLASSES[cls]?.rank ?? 0;
const trackW = q => (q?.kind === 'track' ? q.width : 0);
const isRoundabout = t => t?.junction === 'roundabout' || t?.junction === 'circular';
const hash = n => { let h = (n | 0) ^ 0x9e3779b9; h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };

// Speed limit in m/s from maxspeed or class defaults (urban / rural).
const URBAN_KMH = { motorway: 120, trunk: 80, primary: 50, secondary: 50, tertiary: 50, unclassified: 50, residential: 30, living_street: 7, road: 30, busway: 50, service: 15, track: 15 };
const RURAL_KMH = { motorway: 130, trunk: 100, primary: 100, secondary: 90, tertiary: 80, unclassified: 70, residential: 50, living_street: 7, road: 50, busway: 60, service: 20, track: 25 };
export function speedLimit(tags, cls, urban) {
  const v = String(tags?.maxspeed ?? '').trim();
  let m = v.match(/^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh)?$/i);
  if (m) return (+m[1] * (m[2]?.toLowerCase() === 'mph' ? 1.609 : 1)) / 3.6;
  if (/zone:?(\d+)/i.test(v)) return +v.match(/zone:?(\d+)/i)[1] / 3.6;
  if (/urban/i.test(v)) return 50 / 3.6;
  if (/rural/i.test(v)) return 100 / 3.6;
  if (/walk|living_street/i.test(v)) return 7 / 3.6;
  if (v === 'none') return 140 / 3.6;
  const base = cls.replace('_link', '');
  const tab = urban === 'rural' ? RURAL_KMH : URBAN_KMH;
  return ((tab[base] ?? 50) * (cls.endsWith('_link') ? 0.8 : 1)) / 3.6;
}

// Arclength (untrimmed edge coordinates) of the unmarked crossing at one end of a road
// edge, or null. Needs sidewalks on both sides, a real junction and no mapped crossing near.
export function armCrosswalkS(net, e, end, atEnd) {
  const p = e.prof, road = net.road;
  if (!end || !p.left.has || !p.right.has || NO_PEDS.has(p.cls)) return null;
  const J = road.junctions.get(atEnd ? e.b : e.a);
  if (!J || J.ends.length < 3 || !(end.contL || end.contR)) return null;
  const trimA = atEnd ? (road.junctions.get(e.a)?.ends.find(x => x.edge === e && x.atStart)?.trim ?? 0) : (end.trim ?? 0);
  const trimB = atEnd ? (end.trim ?? 0) : (road.junctions.get(e.b)?.ends.find(x => x.edge === e && !x.atStart)?.trim ?? 0);
  const Lt = e.L - trimA - trimB;
  if (Lt < 2 * (ARM_CW.off + ARM_CW.width) + 4) return null;
  const sCap = atEnd ? e.L - trimB : trimA;
  for (let k = 1; k < e.pts.length - 1; k++) {
    const q = e.pts[k];
    if (q.tags?.highway === 'crossing' || net.crossingWayNodes?.has(q.id)) {
      if (Math.abs(e.cum[k] - sCap) < 20) return null;
    }
  }
  return atEnd ? sCap - ARM_CW.off : sCap + ARM_CW.off;
}

// Polyline helpers on {x, y, h} arrays.
function toF32(pts) {
  const a = new Float32Array(pts.length * 3);
  pts.forEach((q, i) => { a[i * 3] = q.x; a[i * 3 + 1] = q.y; a[i * 3 + 2] = q.h; });
  return a;
}
function dedupeKeep(pts, eps = 0.02) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    if (dist(pts[i], out[out.length - 1]) > eps) out.push(pts[i]);
  }
  if (out.length === 1) out.push({ ...pts[pts.length - 1], x: pts[pts.length - 1].x + 0.01 });
  return out;
}
// Piecewise-linear map between two monotone arclength arrays.
function mapS(src, dst, s) {
  const n = src.length;
  if (s <= src[0]) return dst[0] + (s - src[0]);
  if (s >= src[n - 1]) return dst[n - 1] + (s - src[n - 1]);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (src[m] <= s) lo = m; else hi = m; }
  const t = (s - src[lo]) / Math.max(src[hi] - src[lo], 1e-9);
  return dst[lo] + (dst[hi] - dst[lo]) * t;
}
function sliceRange(pts, cum, s0, s1) {
  const a = pointAt(pts, cum, s0), b = pointAt(pts, cum, s1);
  const out = [{ x: a.x, y: a.y, h: a.h }];
  for (let i = a.seg + 1; i <= b.seg; i++) if (cum[i] > s0 + 1e-3 && cum[i] < s1 - 1e-3) out.push({ x: pts[i].x, y: pts[i].y, h: pts[i].h });
  out.push({ x: b.x, y: b.y, h: b.h });
  return out;
}
const heading = (a, b) => norm(b.x - a.x, b.y - a.y);
const signedAngle = (a, b) => Math.atan2(a.x * b.y - a.y * b.x, a.x * b.x + a.y * b.y);

// Lateral acceleration limit -> speed limit per vertex (null if never binding).
function curveSpeeds(pts, vmax, aLat = 2.0) {
  const n = pts.length;
  const vc = new Float32Array(n).fill(vmax);
  let binding = false;
  for (let i = 1; i < n - 1; i++) {
    const d0 = heading(pts[i - 1], pts[i]), d1 = heading(pts[i], pts[i + 1]);
    const ang = Math.abs(signedAngle(d0, d1));
    const l = (dist(pts[i - 1], pts[i]) + dist(pts[i], pts[i + 1])) / 2;
    if (ang < 1e-4 || l < 1e-3) continue;
    const k = ang / l;
    const v = Math.max(2.5, Math.sqrt(aLat / k));
    if (v < vmax) { vc[i] = v; binding = true; }
  }
  return binding ? vc : null;
}

function bezier(p0, t0, p1, t1) {
  const c = dist(p0, p1);
  let h0 = c / 3, h1 = c / 3;
  const ang = Math.abs(signedAngle(t0, t1));
  if (ang > 0.15) {
    // Tangent intersection p0 + t0 a = p1 - t1 b.
    const den = t0.x * t1.y - t0.y * t1.x;
    if (Math.abs(den) > 1e-6) {
      const dx = p1.x - p0.x, dy = p1.y - p0.y;
      const a = (dx * t1.y - dy * t1.x) / den;
      const b = (dx * t0.y - dy * t0.x) / den;
      if (a > 0.05 && b > 0.05 && a < 3 * c + 5 && b < 3 * c + 5) {
        const k = (4 / 3) * Math.tan(ang / 4) / Math.tan(ang / 2);
        h0 = a * k; h1 = b * k;
      }
    }
  }
  const c0 = { x: p0.x + t0.x * h0, y: p0.y + t0.y * h0 }, c1 = { x: p1.x - t1.x * h1, y: p1.y - t1.y * h1 };
  const n = Math.max(3, Math.min(24, Math.ceil(c / 1.2)));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const b0 = u * u * u, b1 = 3 * u * u * t, b2 = 3 * u * t * t, b3 = t * t * t;
    out.push({ x: b0 * p0.x + b1 * c0.x + b2 * c1.x + b3 * p1.x, y: b0 * p0.y + b1 * c0.y + b2 * c1.y + b3 * p1.y, h: p0.h + (p1.h - p0.h) * t });
  }
  return out;
}

// Conflict zones between two polylines: arclength intervals where they come closer than W.
function zones(A, cumA, B, cumB, W = ZONE_W) {
  const sample = (P, cum) => {
    const L = cum[cum.length - 1], n = Math.max(2, Math.ceil(L / 0.5));
    const out = [];
    for (let i = 0; i <= n; i++) { const s = (L * i) / n; const q = pointAt(P, cum, s); out.push({ x: q.x, y: q.y, s }); }
    return out;
  };
  const sa = sample(A, cumA), sb = sample(B, cumB);
  let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
  const W2 = W * W;
  for (const p of sa) for (const q of sb) {
    const d2 = (p.x - q.x) ** 2 + (p.y - q.y) ** 2;
    if (d2 < W2) {
      if (p.s < a0) a0 = p.s; if (p.s > a1) a1 = p.s;
      if (q.s < b0) b0 = q.s; if (q.s > b1) b1 = q.s;
    }
  }
  return a0 === Infinity ? null : { a0, a1, b0, b1 };
}

export function buildTraffic(net, o, style) {
  const road = net.road, path = net.path;
  const lh = !!style.leftHand;
  const hc = o.curbHeight ?? 0.15;
  const half = net.half;
  const paths = [];
  const lanesOf = new Map();
  const ctrls = [];
  const heads = [];

  // ---------- lanes ----------
  for (const e of road.edges) {
    if (!e.tp) continue;
    const p = e.prof;
    const Lc = e.tp.cumP[e.tp.cumP.length - 1];
    if (Lc < 0.3) continue;
    // Lanes run in the full-width window; squeezed ends (acute merges) belong to the
    // junction, where connector conflict zones separate the carriageways.
    let w0 = e.tp.w0 ?? 0, w1 = e.tp.w1 ?? Lc;
    if (w1 - w0 < 1) { w0 = 0; w1 = Lc; }
    const P = w0 > 0.01 || w1 < Lc - 0.01 ? slice(e.tp.P, e.tp.cumP, w0, w1) : e.tp.P;
    const fr = P === e.tp.P ? e.tp.fr : frames(P);
    const cumP = cumulative(P).map(v => v + w0);
    const lw = p.travel / p.lanes;
    const rec = { fwd: [], bwd: [] };
    const vmax = speedLimit(e.way.tags, p.cls, p.urban);
    const roundabout = isRoundabout(e.way.tags);
    for (const toEnd of [true, false]) {
      const iv = laneInterval(p, toEnd, lh);
      if (!iv) continue;
      const k = toEnd ? p.lanesFwd : p.lanesBwd;
      const bus = toEnd ? p.bus.fwd : p.bus.bwd;
      for (let i = 0; i < k; i++) {
        const u = toEnd ? iv[1] - (i + 0.5) * lw : iv[0] + (i + 0.5) * lw;
        const raw = offsetPts(P, fr, u).map((q, j) => ({ x: q.x, y: q.y, h: P[j].h }));
        const rawCum = cumulative(raw);
        const Lr = rawCum[rawCum.length - 1];
        let pts = toEnd ? raw : [...raw].reverse();
        // cs: centreline arclength in travel direction (from the travel start of the edge).
        const cs = toEnd ? Array.from(cumP) : Array.from(cumP).reverse().map(v => Lc - v);
        const ls = toEnd ? Array.from(rawCum) : Array.from(rawCum).reverse().map(v => Lr - v);
        pts = dedupeKeep(pts);
        const cum = cumulative(pts);
        const busLane = bus.idx.includes(i) || (bus.outer > 0 && (lh ? i < bus.outer : i >= k - bus.outer));
        const id = paths.length;
        paths.push({
          id, kind: 'lane', edge: e.index, toEnd, idx: i, n: k, u, w: lw,
          from: toEnd ? e.a : e.b, to: toEnd ? e.b : e.a,
          pts, cum, len: cum[cum.length - 1], cs, ls, Lc,
          cls: p.cls, rank: rankOf(p.cls), vmax, bus: busLane, roundabout,
          next: [], prev: [], cws: [], stops: [], conflicts: [],
        });
        (toEnd ? rec.fwd : rec.bwd).push(id);
      }
    }
    lanesOf.set(e.index, rec);
  }
  trimLaneOverlaps(paths, road);
  // Lane arclength at a trimmed centreline arclength. cs runs in travel direction, so for
  // backward lanes the centreline coordinate is mirrored first.
  const laneSAt = (L, sCentreTrim) => {
    const sTravel = L.toEnd ? sCentreTrim : L.Lc - sCentreTrim;
    return Math.max(0, Math.min(L.len, mapS(L.cs, L.ls, sTravel) - (L.cut0 ?? 0)));
  };

  // ---------- junction analysis ----------
  const edgeEndTrim = (e, atStart) => road.junctions.get(atStart ? e.a : e.b)?.ends.find(x => x.edge === e && x.atStart === atStart)?.trim ?? 0;
  const jInfo = new Map();
  for (const j of road.junctions.values()) {
    const arms = [];
    j.ends.forEach((end, k) => {
      const rec = lanesOf.get(end.edge.index);
      if (!rec) return;
      const e = end.edge;
      arms.push({
        k, end, e,
        arr: (end.atStart ? rec.bwd : rec.fwd).map(id => paths[id]),
        dep: (end.atStart ? rec.fwd : rec.bwd).map(id => paths[id]),
        dir: end.dir ?? (() => { const L = (end.atStart ? rec.fwd : rec.bwd)[0] ?? (end.atStart ? rec.bwd : rec.fwd)[0]; const q = paths[L].pts; return end.atStart ? heading(q[0], q[1]) : heading(q[q.length - 1], q[q.length - 2]); })(),
        rank: rankOf(e.prof.cls),
        roundabout: isRoundabout(e.way.tags),
      });
    });
    jInfo.set(j.id, { j, arms });
  }

  // Stop lines from the generator's controls: per lane at its downstream end.
  const lineOf = (L) => {
    const e = road.edges[L.edge];
    const lines = (e.ctl?.lines ?? []).filter(l => l.toEnd === L.toEnd && (L.toEnd ? e.L - l.s : l.s) <= CONTROL_RANGE);
    if (!lines.length) return null;
    return lines.reduce((a, b) => ((L.toEnd ? b.s > a.s : b.s < a.s) ? b : a));
  };
  const toTrim = (e, s) => s - (e.tp?.tA ?? 0);

  // Signalised junctions: junction node tag or a signal line on any approach.
  const signalised = new Set();
  for (const { j, arms } of jInfo.values()) {
    if (arms.length < 3) continue;
    let sig = j.tags?.highway === 'traffic_signals';
    for (const a of arms) for (const L of a.arr) { const l = lineOf(L); if (l?.src === 'traffic_signals') sig = true; }
    if (sig) signalised.add(j.id);
  }
  // Clusters of signalised junctions joined by short edges share one controller.
  const parent = new Map([...signalised].map(id => [id, id]));
  const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (const e of road.edges) {
    if (signalised.has(e.a) && signalised.has(e.b) && e.a !== e.b && e.L < 45) parent.set(find(e.a), find(e.b));
  }
  const clusters = new Map();
  for (const id of signalised) { const r = find(id); if (!clusters.has(r)) clusters.set(r, []); clusters.get(r).push(id); }
  const ctrlOfJ = new Map();     // junction id -> {c, axis(dir) -> group}
  for (const [root, ids] of clusters) {
    const set = new Set(ids);
    // Dominant axis: the highest-ranked external arm.
    let best = null;
    let cx = 0, cy = 0;
    for (const id of ids) {
      const { j, arms } = jInfo.get(id);
      cx += j.x / ids.length; cy += j.y / ids.length;
      for (const a of arms) {
        const other = a.end.atStart ? a.e.b : a.e.a;
        const internal = set.has(other) && a.e.L < 45;
        const score = a.rank * 1000 + (internal ? 0 : 500) + Math.min(a.e.L, 499);
        if (!best || score > best.score) best = { score, dir: a.dir };
      }
    }
    const theta0 = Math.atan2(best.dir.y, best.dir.x);
    const groupOf = dir => {
      let d = Math.abs(Math.atan2(dir.y, dir.x) - theta0) % Math.PI;
      if (d > Math.PI / 2) d = Math.PI - d;
      return d < Math.PI / 4 ? 0 : 1;
    };
    // Green times by the busiest arm of each group.
    const rk = [0, 0];
    for (const id of ids) for (const a of jInfo.get(id).arms) rk[groupOf(a.dir)] = Math.max(rk[groupOf(a.dir)], a.rank);
    const G = rk.map(r => Math.max(12, Math.min(22, 10 + (r - 3) * 1.5)));
    const phases = junctionPhases(G);
    const cycle = phases.reduce((s, ph) => s + ph.d, 0);
    const c = ctrls.length;
    ctrls.push({ id: c, kind: 'junction', x: cx, y: cy, phases, cycle, offset: hash(root) * cycle, junctions: ids });
    for (const id of ids) ctrlOfJ.set(id, { c, groupOf });
  }

  // Major road at unsignalised junctions: stop/give-way approaches are minor; otherwise the
  // straightest pair of highest-ranked arms. Equal low ranks: none (right before left).
  const majorArms = (info) => {
    const { j, arms } = info;
    const minor = new Set();
    for (const a of arms) for (const L of a.arr) { const l = lineOf(L); if (l && (l.src === 'stop' || l.src === 'give_way')) minor.add(a.k); }
    if (j.tags?.stop === 'all') return null;
    if (minor.size && minor.size < arms.length) return new Set(arms.filter(a => !minor.has(a.k)).map(a => a.k));
    const ranks = arms.map(a => a.rank);
    const rmax = Math.max(...ranks), rmin = Math.min(...ranks);
    if (rmax === rmin && rmax <= 4 && !arms.some(a => a.roundabout)) return null;
    let best = null;
    for (let x = 0; x < arms.length; x++) for (let y = x + 1; y < arms.length; y++) {
      const A = arms[x], B = arms[y];
      const dev = Math.PI - Math.abs(signedAngle(A.dir, B.dir));
      if (dev > (50 * Math.PI) / 180) continue;
      const others = arms.filter((_, i) => i !== x && i !== y).map(a => a.rank);
      if (Math.min(A.rank, B.rank) < Math.max(-1, ...others) - 1) continue;
      const score = A.rank + B.rank - dev;
      if (!best || score > best.score) best = { score, set: new Set([A.k, B.k]) };
    }
    if (best) return best.set;
    const sorted = [...arms].sort((a, b) => b.rank - a.rank);
    return sorted[0].rank > sorted[1].rank || sorted.length > 2 ? new Set([sorted[0].k, sorted[1].k]) : null;
  };

  // ---------- connectors ----------
  const cross = lh ? 'R' : 'L';    // the turn across oncoming traffic
  for (const info of jInfo.values()) {
    const { j, arms } = info;
    if (arms.length < 2) continue;
    const deg = arms.length;
    const sig = ctrlOfJ.get(j.id);
    const major = deg >= 3 && !sig ? majorArms(info) : null;
    const conns = [];
    for (const A of arms) {
      if (!A.arr.length) continue;
      const hin = { x: -A.dir.x, y: -A.dir.y };
      const moves = [];
      for (const B of arms) {
        if (B === A || !B.dep.length) continue;
        const delta = signedAngle(hin, B.dir);
        let kind = 'S';
        if (deg >= 3) {
          if (Math.abs(delta) > (155 * Math.PI) / 180) continue;
          kind = delta > (40 * Math.PI) / 180 ? 'L' : delta < (-40 * Math.PI) / 180 ? 'R' : 'S';
        }
        moves.push({ B, kind, delta });
      }
      if (!moves.length) continue;
      const n = A.arr.length;
      // turn:lanes of the approach (per lane from the left).
      const e = A.e;
      const seg = A.end.atStart ? e.segs[0] : e.segs[e.segs.length - 1];
      const along = A.end.atStart ? !seg.fwd : seg.fwd;
      const tl = deg >= 3 ? turnLanes(seg.way.tags, along, n) : null;
      const hasS = moves.some(m => m.kind === 'S');
      const allowed = (i, kind) => {
        if (tl) {
          const ks = turnKinds(tl[i]);
          const want = kind === 'S' ? 'through' : kind === 'L' ? 'left' : 'right';
          if (ks.length) return ks.includes(want);
        }
        if (n === 1) return true;
        if (kind === 'S') return true;
        if (!hasS) return kind === 'L' ? i <= Math.ceil(n / 2) - 1 : i >= Math.floor(n / 2);
        return kind === 'L' ? i === 0 : i === n - 1;
      };
      for (const m of moves) {
        let src = A.arr.filter((_, i) => allowed(i, m.kind));
        if (!src.length) src = m.kind === 'L' ? [A.arr[0]] : m.kind === 'R' ? [A.arr[n - 1]] : A.arr;
        const all = m.B.dep;
        const normal = all.filter(L => !L.bus);
        const D = normal.length ? normal : all;
        const a = src.length, d = D.length;
        src.forEach((L, i) => {
          let t;
          if (m.kind === 'L') t = Math.min(i, d - 1);
          else if (m.kind === 'R') t = Math.max(0, d - a + i);
          else if (a <= d) t = lh ? i : d - a + i;
          else t = Math.min(d - 1, Math.max(0, Math.round(((i + 0.5) * d) / a - 0.5)));
          conns.push(makeConn(L, D[t], m.kind, A, m.B, false));
        });
        // Bus-only connector into bus lanes from the outermost source lane.
        if (normal.length && normal.length < all.length) {
          const outer = lh ? src[0] : src[src.length - 1];
          for (const T of all.filter(x => x.bus)) conns.push(makeConn(outer, T, m.kind, A, m.B, true));
        }
      }
    }
    // Priority context for conflicts resolved later (after tiny lanes are folded in).
    const jctx = { sig: !!sig, major, arms };
    for (const C of conns) C.jctx = jctx;

    // Lane controls at this junction.
    for (const A of arms) for (const L of A.arr) {
      const e = road.edges[L.edge];
      const l = lineOf(L);
      let stopS = deg >= 3 ? L.len - 0.5 : L.len;
      if (l && deg >= 3) stopS = Math.min(stopS, laneSAt(L, toTrim(e, l.s)));
      L.stopS = Math.max(Math.min(0.3, L.len), stopS);
      L.ctl = deg >= 3 ? (sig ? 'signal' : l?.src === 'stop' ? 'stop' : l?.src === 'give_way' ? 'give_way' : null) : null;
      L.junction = deg >= 3 ? j.id : null;
      if (sig) L.sig = { c: sig.c, g: sig.groupOf(A.dir) };
    }
    // Signal heads: one per signalised approach at the outer curb, at the stop line.
    if (sig) {
      for (const A of arms) {
        if (!A.arr.length) continue;
        const L = A.arr[lh ? 0 : A.arr.length - 1];
        const e = A.e, p = e.prof;
        const q = pointAt(L.pts, L.cum, L.stopS);
        const t = heading(L.pts[Math.max(0, q.seg)], L.pts[Math.min(L.pts.length - 1, q.seg + 1)]);
        // Outer side in travel direction (right in RHT): its edge-lateral sign and curb offset.
        const rightN = lh ? { x: -t.y, y: t.x } : { x: t.y, y: -t.x };
        const outer = (L.toEnd !== lh) ? -1 : 1;
        const off = Math.abs((outer < 0 ? p.hwR : p.hwL) * outer - L.u) + 0.6;
        heads.push({ x: q.x + rightN.x * off, y: q.y + rightN.y * off, h: q.h + hc, yaw: Math.atan2(-t.y, -t.x), c: sig.c, g: L.sig.g, ped: 0 });
      }
    }
  }

  // Which of two connectors at the same junction yields (true: C yields to D).
  function yieldsAt(C, D) {
    const ctx = C.jctx;
    const priority = X => {
      if (ctx.sig) return 0;
      let p = ctx.major ? (ctx.major.has(X.armIn) ? 2 : 0) : 0;
      if (X.rb) p = 3;
      return p;
    };
    const pc = priority(C), pd = priority(D);
    if (pc !== pd) return pc < pd;
    if (C.armIn === D.armIn) {
      // Lane drop / merge from the same approach: the straighter path keeps priority.
      const sc = Math.abs(C.shift), sd = Math.abs(D.shift);
      return sc > sd || (sc === sd && C.src > D.src);
    }
    if ((C.turn === cross) !== (D.turn === cross)) return C.turn === cross;
    // Right before left (left before right in LHT); ties by arm index.
    const armC = ctx.arms.find(a => a.k === C.armIn), armD = ctx.arms.find(a => a.k === D.armIn);
    const side = (A, B) => Math.sign(-A.dir.x * B.dir.y + A.dir.y * B.dir.x);   // >0: B's arm left of A's approach
    const dFromRight = lh ? side(armC, armD) > 0 : side(armC, armD) < 0;
    const cFromRight = lh ? side(armD, armC) > 0 : side(armD, armC) < 0;
    if (dFromRight !== cFromRight) return dFromRight;
    return C.armIn < D.armIn;
  }

  function makeConn(Lin, Lout, kind, A, B, busOnly) {
    const p0 = Lin.pts[Lin.pts.length - 1], p1 = Lout.pts[0];
    const t0 = heading(Lin.pts[Lin.pts.length - 2], p0), t1 = heading(p1, Lout.pts[1]);
    let pts = dist(p0, p1) < 0.05 ? [p0, { x: p0.x + t0.x * 0.05, y: p0.y + t0.y * 0.05, h: p0.h }] : bezier(p0, t0, p1, t1);
    pts = dedupeKeep(pts, 0.005);
    const cum = cumulative(pts);
    const len = cum[cum.length - 1];
    const vmax = Math.min(Lin.vmax, Lout.vmax);
    const id = paths.length;
    const hin = t0;
    const shift = (p1.x - p0.x) * -hin.y + (p1.y - p0.y) * hin.x;
    const C = {
      id, kind: 'conn', src: Lin.id, dst: Lout.id, turn: kind, junction: A.end.atStart ? A.e.a : A.e.b,
      armIn: A.k, armOut: B.k, busOnly, rb: Lin.roundabout, pts, cum, len, vmax, vc: curveSpeeds(pts, vmax),
      next: [Lout.id], prev: [Lin.id], cws: [], stops: [], conflicts: [], rank: Lin.rank, cls: Lin.cls,
      group: Lin.sig ? Lin.sig.g : (ctrlOfJ.get(A.end.atStart ? A.e.a : A.e.b)?.groupOf(A.dir) ?? 0),
      shift,
    };
    paths.push(C);
    Lin.next.push(id); Lout.prev.push(id);
    return C;
  }
  for (const P of paths) if (P.kind === 'lane') P.vc = curveSpeeds(P.pts, P.vmax);

  // ---------- sources and sinks ----------
  // Entering flow per lane at density 1 [veh/s]: moderate urban demand, well below capacity.
  const RATE = { motorway: 0.35, trunk: 0.25, primary: 0.17, secondary: 0.12, tertiary: 0.08, unclassified: 0.04, residential: 0.03, living_street: 0.008, road: 0.02, busway: 0.015, service: 0.01, track: 0.004 };
  for (const L of paths) {
    if (L.kind !== 'lane') continue;
    const jf = road.junctions.get(L.from), jt = road.junctions.get(L.to);
    const boundary = j => j && Math.max(Math.abs(j.x), Math.abs(j.y)) > half - 4;
    const base = RATE[L.cls.replace('_link', '')] ?? 0.03;
    if (jf && jf.ends.length === 1) L.source = (boundary(jf) ? 1 : 0.12) * base * (L.cls.endsWith('_link') ? 0.5 : 1);
    if (!L.next.length) L.sink = boundary(jt) || !jt || jt.ends.length > 1 ? 1 : 2;   // 2: interior dead end (park)
  }

  // ---------- pedestrian graph ----------
  const ped = buildPedGraph(net, o, paths, lanesOf, road, path, hc, lh, ctrls, ctrlOfJ, heads, jInfo, edgeEndTrim, laneSAt);

  // ---------- fold tiny lanes into connectors ----------
  // Lanes shorter than a car between closely spaced junction nodes become part of combined
  // connectors, so a junction cluster is crossed in one decision with one set of zones.
  const TINY = 6;
  const dead = new Set();
  const cwRefs = new Map();
  ped.crosswalks.forEach(cw => cw.paths.forEach(e => { if (!cwRefs.has(e.p)) cwRefs.set(e.p, []); cwRefs.get(e.p).push([cw, e]); }));
  const combine = (A, T, B) => {
    const pts = [...A.pts];
    for (const X of [T, B]) for (const q of X.pts) if (dist(q, pts[pts.length - 1]) > 0.01) pts.push(q);
    const P2 = dedupeKeep(pts, 0.005), cum = cumulative(P2);
    const offT = A.len, offB = A.len + T.len;
    const t0 = heading(A.pts[0], A.pts[1]), t1 = heading(B.pts[B.pts.length - 2], B.pts[B.pts.length - 1]);
    const delta = signedAngle(t0, t1);
    const turn = Math.abs(delta) > (150 * Math.PI) / 180 ? 'U' : delta > (40 * Math.PI) / 180 ? 'L' : delta < (-40 * Math.PI) / 180 ? 'R' : 'S';
    if (turn === 'U') return null;     // no U-turns through junction clusters
    const part = (X, off) => (X.parts ?? [{ c: X.id, off: 0, len: X.len }]).map(q => ({ ...q, off: q.off + off }));
    const vmax = Math.min(A.vmax, T.vmax, B.vmax);
    const C = {
      ...A, id: paths.length, dst: B.dst, turn, pts: P2, cum, len: cum[cum.length - 1], vmax, vc: curveSpeeds(P2, vmax),
      busOnly: A.busOnly || B.busOnly, next: [B.dst], prev: [A.src], conflicts: [],
      cws: [...A.cws, ...T.cws.map(c => ({ ...c, s: c.s + offT })), ...B.cws.map(c => ({ ...c, s: c.s + offB }))],
      stops: [...A.stops, ...T.stops.map(c => ({ ...c, s: c.s + offT })), ...B.stops.map(c => ({ ...c, s: c.s + offB }))],
      parts: [...part(A, 0), { lane: T.id, off: offT, len: T.len }, ...part(B, offB)],
    };
    paths.push(C);
    paths[A.src].next.push(C.id); paths[B.dst].prev.push(C.id);
    for (const [X, off] of [[A, 0], [T, offT], [B, offB]]) for (const [cw, e] of cwRefs.get(X.id) ?? []) {
      const ne = { ...e, p: C.id, s: e.s + off };
      cw.paths.push(ne);
      if (!cwRefs.has(C.id)) cwRefs.set(C.id, []);
      cwRefs.get(C.id).push([cw, ne]);
    }
    return C;
  };
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const T of paths) {
      if (T.kind !== 'lane' || dead.has(T.id) || T.len >= TINY || !T.prev.length || !T.next.length) continue;
      const As = T.prev.filter(id => !dead.has(id)), Bs = T.next.filter(id => !dead.has(id));
      if (!As.length || !Bs.length) continue;
      if (As.some(a => paths[a].len > 120 || (paths[a].parts?.length ?? 1) > 9)) continue;
      for (const a of As) for (const b of Bs) {
        if (paths[a].src === T.id || paths[b].dst === T.id || paths[a].src === paths[b].dst) continue;   // loops
        combine(paths[a], T, paths[b]);
      }
      for (const a of As) { const S = paths[paths[a].src]; S.next = S.next.filter(x => x !== a); dead.add(a); }
      for (const b of Bs) { const D = paths[paths[b].dst]; D.prev = D.prev.filter(x => x !== b); dead.add(b); }
      dead.add(T.id);
      changed = true;
    }
    if (!changed) break;
  }
  // Reindex without the folded paths.
  const live = paths.filter(P => !dead.has(P.id));
  const remap = new Map(live.map((P, i) => [P.id, i]));
  for (const P of live) {
    P.next = P.next.filter(id => remap.has(id)).map(id => remap.get(id));
    P.prev = P.prev.filter(id => remap.has(id)).map(id => remap.get(id));
    if (P.kind === 'conn') {
      P.src = remap.get(P.src); P.dst = remap.get(P.dst);
    }
  }
  for (const cw of ped.crosswalks) cw.paths = cw.paths.filter(e => remap.has(e.p)).map(e => ({ ...e, p: remap.get(e.p) }));
  const orig = [...paths];      // folded pieces keep their junction context for priorities
  live.forEach((P, i) => { P.id = i; });
  paths.length = 0; paths.push(...live);

  // Lanes that lost every continuation (only U-turns ahead) end the trip there.
  for (const L of paths) if (L.kind === 'lane' && !L.next.length && !L.sink) L.sink = 1;

  // ---------- conflict zones ----------
  const conns = paths.filter(P => P.kind === 'conn');
  const cgrid = new Map();
  const cell = 25;
  for (const C of conns) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of C.pts) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    C.bb = [x0, y0, x1, y1];
    for (let i = Math.floor((x0 - ZONE_W) / cell); i <= Math.floor((x1 + ZONE_W) / cell); i++)
      for (let j = Math.floor((y0 - ZONE_W) / cell); j <= Math.floor((y1 + ZONE_W) / cell); j++) {
        const k = i * 100003 + j;
        if (!cgrid.has(k)) cgrid.set(k, []);
        cgrid.get(k).push(C);
      }
  }
  const pieceAt = (C, s) => {
    if (!C.parts) return C;
    for (const q of C.parts) if (s >= q.off - 1e-6 && s <= q.off + q.len + 1e-6) return q.c != null ? orig[q.c] : null;
    return null;
  };
  const done = new Set();
  for (const list of cgrid.values()) for (let x = 0; x < list.length; x++) for (let y = x + 1; y < list.length; y++) {
    let C = list[x], D = list[y];
    if (C.id > D.id) [C, D] = [D, C];
    const key = C.id * 1e6 + D.id;
    if (done.has(key)) continue;
    done.add(key);
    if (!bboxOverlap(C.bb, D.bb, ZONE_W)) continue;
    if (Math.abs(C.pts[0].h - D.pts[0].h) > 3 && Math.abs(C.pts[C.pts.length - 1].h - D.pts[D.pts.length - 1].h) > 3) continue;
    let z;
    if (C.src === D.src) {
      // Same start: only where they meet again after separating.
      const dc = separation(C, D), dd = separation(D, C);
      if (dc >= C.len - 1 || dd >= D.len - 1) continue;
      const tc = sliceRange(C.pts, C.cum, dc + 1, C.len), td = sliceRange(D.pts, D.cum, dd + 1, D.len);
      const zz = zones(tc, cumulative(tc), td, cumulative(td));
      if (!zz) continue;
      z = { a0: zz.a0 + dc + 1, a1: zz.a1 + dc + 1, b0: zz.b0 + dd + 1, b1: zz.b1 + dd + 1 };
    } else z = zones(C.pts, C.cum, D.pts, D.cum);
    if (!z) continue;
    const sc = paths[C.src].sig, sd = paths[D.src].sig;
    const sig = sc && sd && sc.c === sd.c && sc.g !== sd.g;
    let cYields = false;
    if (!sig) {
      const pc = pieceAt(C, (z.a0 + z.a1) / 2), pd = pieceAt(D, (z.b0 + z.b1) / 2);
      if (pc && pd && pc.jctx && pc.jctx === pd.jctx && pc !== pd) cYields = yieldsAt(pc, pd);
      else if (C.rank !== D.rank) cYields = C.rank < D.rank;
      else {
        // Different nodes of one cluster: the vehicle deeper inside keeps going.
        const fc = z.a0 / C.len, fd = z.b0 / D.len;
        cYields = fc < fd || (fc === fd && C.id < D.id);
      }
    }
    C.conflicts.push({ p: D.id, a0: z.a0, a1: z.a1, b0: z.b0, b1: z.b1, y: !sig && cYields ? 1 : 0, sig: sig ? 1 : 0 });
    D.conflicts.push({ p: C.id, a0: z.b0, a1: z.b1, b0: z.a0, b1: z.a1, y: !sig && !cYields ? 1 : 0, sig: sig ? 1 : 0 });
  }
  // Connectors that sweep over other lanes (tight turns, small junctions): the lane has
  // priority; the connector yields and lane traffic stops for vehicles standing in the zone.
  const lgrid = new SegmentGrid(12);
  for (const L of paths) if (L.kind === 'lane') for (let k = 0; k < L.pts.length - 1; k++) lgrid.insert(L.pts[k], L.pts[k + 1], L);
  for (const C of conns) {
    const near = new Set();
    for (const q of C.pts) for (const it of lgrid.query(q, ZONE_W)) near.add(it.data);
    const S = paths[C.src], T = paths[C.dst];
    for (const L of near) {
      if (L === S || L === T || L.edge === S.edge || L.edge === T.edge) continue;
      const [x0, y0, x1, y1] = C.bb, m = ZONE_W + 0.5;
      let s0 = Infinity, s1 = -Infinity;
      for (let k = 0; k < L.pts.length - 1; k++) {
        const a = L.pts[k], b = L.pts[k + 1];
        if (Math.max(a.x, b.x) < x0 - m || Math.min(a.x, b.x) > x1 + m || Math.max(a.y, b.y) < y0 - m || Math.min(a.y, b.y) > y1 + m) continue;
        s0 = Math.min(s0, L.cum[k]); s1 = Math.max(s1, L.cum[k + 1]);
      }
      if (!(s1 > s0)) continue;
      const part = sliceRange(L.pts, L.cum, s0, s1);
      const z = zones(C.pts, C.cum, part, cumulative(part));
      if (!z) continue;
      const hc0 = pointAt(C.pts, C.cum, z.a0).h, hl0 = pointAt(part, cumulative(part), z.b0).h;
      if (Math.abs(hc0 - hl0) > 2.5) continue;
      C.conflicts.push({ p: L.id, a0: z.a0, a1: z.a1, b0: z.b0 + s0, b1: z.b1 + s0, y: 1, sig: 0 });
      L.conflicts.push({ p: C.id, a0: z.b0 + s0, a1: z.b1 + s0, b0: z.a0, b1: z.a1, y: 0, sig: 0 });
    }
  }
  for (const C of conns) { delete C.bb; delete C.shift; delete C.jctx; delete C.parts; delete C.rb; }

  // ---------- pack ----------
  const out = {
    leftHand: lh,
    half,
    paths: paths.map(P => {
      const rest = { ...P };
      delete rest.cs; delete rest.ls;
      return { ...rest, pts: toF32(P.pts), cum: Float32Array.from(P.cum) };
    }),
    ctrls, heads,
    crosswalks: ped.crosswalks,
    ped: ped.graph,
    stats: {
      lanes: paths.filter(p => p.kind === 'lane').length,
      connectors: paths.filter(p => p.kind === 'conn').length,
      conflicts: paths.reduce((s, p) => s + p.conflicts.length, 0) / 2,
      signals: ctrls.length,
      crosswalks: ped.crosswalks.length,
      pedLinks: ped.graph.links.length,
      sources: paths.filter(p => p.source).length,
    },
  };
  return out;
}

// Arclength along A where it gets more than 2.6 m away from B (both start at one point).
function separation(A, B) {
  for (let s = 0; s <= A.len; s += 0.5) {
    const a = pointAt(A.pts, A.cum, s);
    let best = Infinity;
    for (let t = Math.max(0, s - 6); t <= Math.min(B.len, s + 6); t += 0.5) {
      const b = pointAt(B.pts, B.cum, t);
      best = Math.min(best, Math.hypot(a.x - b.x, a.y - b.y));
    }
    if (best > 2.6) return s;
  }
  return A.len;
}

// Lane ends that run into other carriageways (shallow merges, tight junctions) are cut
// back: the overlap then lies on connectors, where conflict zones separate the vehicles.
function trimLaneOverlaps(paths, road) {
  const lanes = paths.filter(p => p.kind === 'lane');
  const grid = new SegmentGrid(12);
  for (const L of lanes) for (let k = 0; k < L.pts.length - 1; k++) grid.insert(L.pts[k], L.pts[k + 1], L);
  const deg = id => road.junctions.get(id)?.ends.length ?? 0;
  const clash = (L, q, atEnd) => {
    for (const it of grid.query(q, 2.4)) {
      const M = it.data;
      if (M === L || M.edge === L.edge) continue;
      if (atEnd && M.from === L.to && deg(L.to) === 2) continue;
      if (!atEnd && M.to === L.from && deg(L.from) === 2) continue;
      const c = closestOnSegment(q, it.a, it.b);
      if (Math.hypot(c.x - q.x, c.y - q.y) > 2.3) continue;
      const h = it.a.h + (it.b.h - it.a.h) * c.t;
      if (Math.abs(h - q.h) < 2.5) return true;
    }
    return false;
  };
  for (const L of lanes) {
    const W = Math.min(40, L.len / 2 - 0.5);
    if (W <= 0) continue;
    let c0 = 0, c1 = L.len;
    for (let s = 0; s <= W; s += 1) if (clash(L, pointAt(L.pts, L.cum, s), false)) c0 = s + 1.0;
    for (let s = L.len; s >= L.len - W; s -= 1) if (clash(L, pointAt(L.pts, L.cum, s), true)) c1 = Math.min(c1, s - 1.0);
    // Long overlaps are parallel carriageways mapped too close together, not merges: keep.
    if (c0 > 25) c0 = 0;
    if (L.len - c1 > 25) c1 = L.len;
    if (c0 === 0 && c1 === L.len) continue;
    if (c1 - c0 < 1) { const m = (c0 + c1) / 2; c0 = Math.max(0, m - 0.5); c1 = Math.min(L.len, m + 0.5); }
    L.trimmed = [c0, c1];
  }
  for (const L of lanes) {
    if (!L.trimmed) continue;
    const [c0, c1] = L.trimmed;
    const pts = sliceRange(L.pts, L.cum, c0, c1);
    L.pts = dedupeKeep(pts);
    L.cum = cumulative(L.pts);
    L.len = L.cum[L.cum.length - 1];
    L.cut0 = c0;
    delete L.trimmed;
  }
}

function bboxOverlap(a, b, m) { return a[0] - m <= b[2] && b[0] - m <= a[2] && a[1] - m <= b[3] && b[1] - m <= a[3]; }

// Fixed-time plan with two vehicle groups (axes) and two pedestrian groups.
// States: 0 red, 1 red-amber, 2 green, 3 amber. Pedestrians: 0 red, 2 green.
function junctionPhases(G) {
  const ph = [];
  for (let g = 0; g < 2; g++) {
    const o = 1 - g;
    const v = s => (g === 0 ? [s, 0] : [0, s]);
    const pg = Math.max(5, G[g] - 6);
    ph.push({ d: pg, v: v(2), p: g === 0 ? [2, 0] : [0, 2] });
    ph.push({ d: G[g] - pg, v: v(2), p: [0, 0] });
    ph.push({ d: SIG.Y, v: v(3), p: [0, 0] });
    ph.push({ d: SIG.AR - SIG.RY, v: [0, 0], p: [0, 0] });
    ph.push({ d: SIG.RY, v: o === 0 ? [1, 0] : [0, 1], p: [0, 0] });
  }
  return ph;
}
// Mid-block pedestrian signal: vehicles group 0, pedestrians group 0.
function midblockPhases(vG = 24, pG = 9) {
  return [
    { d: vG, v: [2], p: [0] },
    { d: SIG.Y, v: [3], p: [0] },
    { d: SIG.AR, v: [0], p: [0] },
    { d: pG, v: [0], p: [2] },
    { d: SIG.PED_CLEAR - SIG.RY, v: [0], p: [0] },
    { d: SIG.RY, v: [1], p: [0] },
  ];
}

// ---------- pedestrian graph ----------
// Chains (sidewalks per road edge side, path centrelines) get nodes at their ends and at
// every attachment point; crosswalks, corner links and snaps join them.
function buildPedGraph(net, o, paths, lanesOf, road, path, hc, lh, ctrls, ctrlOfJ, heads, jInfo, edgeEndTrim, laneSAt) {
  const chains = [];
  const sideChains = new Map();    // `${edge}:${side}` -> [chain]
  const pathChains = new Map();    // path edge index -> chain
  const grid = new SegmentGrid(20);
  const mkChain = (pts, cs, extra) => {
    const cum = cumulative(pts);
    const ch = { id: chains.length, pts, cum, len: cum[cum.length - 1], cs, att: [], nodeAt: null, ...extra };
    chains.push(ch);
    for (let k = 0; k < pts.length - 1; k++) grid.insert(pts[k], pts[k + 1], { ch, k });
    return ch;
  };
  // Chain arclength at a centreline arclength (sidewalks follow the centreline vertices).
  const chainS = (ch, sC) => (ch.cs ? Math.max(0, Math.min(ch.len, mapS(ch.cs, ch.cum, sC))) : Math.max(0, Math.min(ch.len, sC)));

  // Sidewalk chains.
  for (const e of road.edges) {
    if (!e.tp) continue;
    const p = e.prof;
    if (NO_PEDS.has(p.cls)) continue;
    const { P, fr, cumP, sw } = e.tp;
    for (const [side, sgn, flags, has, hw, cyc] of [['L', 1, sw.L, p.left, p.hwL, p.cycL], ['R', -1, sw.R, p.right, p.hwR, p.cycR]]) {
      if (!has.has) continue;
      const lat = sgn * (hw + trackW(cyc) + has.width / 2);
      const O = offsetPts(P, fr, lat).map((q, i) => ({ x: q.x, y: q.y, h: P[i].h + hc }));
      // Runs where the sidewalk exists.
      let i0 = -1;
      const list = [];
      for (let i = 0; i <= P.length; i++) {
        if (i < P.length && flags[i]) { if (i0 < 0) i0 = i; }
        else if (i0 >= 0) {
          if (i - 1 > i0) {
            const pts = O.slice(i0, i), cs = Array.from(cumP).slice(i0, i);
            const d = dedupeIdx(pts, cs);
            if (d.pts.length >= 2) list.push(mkChain(d.pts, d.cs, { edge: e.index, side, lat, width: has.width, s0: cs[0], s1: cs[cs.length - 1], kind: 'sidewalk' }));
          }
          i0 = -1;
        }
      }
      sideChains.set(`${e.index}:${side}`, list);
    }
  }
  // Path chains.
  for (const e of path.edges) {
    if (!e.tp) continue;
    const P = e.tp.P.map(q => ({ x: q.x, y: q.y, h: q.h }));
    const d = dedupeIdx(P, Array.from(e.tp.cumP));
    if (d.pts.length < 2) continue;
    pathChains.set(e.index, mkChain(d.pts, null, { pathEdge: e.index, kind: 'path', width: e.prof.width }));
  }
  const sideChainAt = (edgeIdx, side, sC) => (sideChains.get(`${edgeIdx}:${side}`) ?? []).find(c => sC >= c.s0 - 0.5 && sC <= c.s1 + 0.5);

  // Attachments resolve to nodes after all are known.
  const attach = (ch, s) => { const a = { ch, s: Math.max(0, Math.min(ch.len, s)), node: -1 }; ch.att.push(a); return a; };
  const free = [];    // free nodes {x, y, h, node}
  const freeNode = (q) => { const a = { x: q.x, y: q.y, h: q.h, node: -1 }; free.push(a); return a; };
  const extraLinks = [];   // {a, b, pts, cw}
  const nearest = (q, r, exclude) => {
    let best = null, bd = r;
    for (const it of grid.query(q, r)) {
      if (exclude && exclude(it.data.ch)) continue;
      const c = closestOnSegment(q, it.a, it.b), d = Math.hypot(c.x - q.x, c.y - q.y);
      if (d < bd) { bd = d; best = { ch: it.data.ch, s: it.data.ch.cum[it.data.k] + c.t * (it.data.ch.cum[it.data.k + 1] - it.data.ch.cum[it.data.k]), d }; }
    }
    return best;
  };

  // Corner links around road junctions.
  for (const j of road.junctions.values()) {
    if (!j.sol) continue;
    for (const c of j.sol.corners) {
      if (!(c.sidewalk || c.joint)) continue;
      const ei = j.ends[c.i], ej = j.ends[c.j];
      if (!ei.edge.tp || !ej.edge.tp || !ei.cap || !ej.cap) continue;
      // Leaving-left side of end i, leaving-right side of end j, in edge orientation.
      const si = ei.atStart ? 'L' : 'R', sj = ej.atStart ? 'R' : 'L';
      const Li = ei.edge.tp.cumP[ei.edge.tp.cumP.length - 1], Lj = ej.edge.tp.cumP[ej.edge.tp.cumP.length - 1];
      const chi = sideChainAt(ei.edge.index, si, ei.atStart ? 0 : Li);
      const chj = sideChainAt(ej.edge.index, sj, ej.atStart ? 0 : Lj);
      if (!chi || !chj) continue;
      if ((ei.atStart ? chi.s0 : Li - chi.s1) > 0.6 || (ej.atStart ? chj.s0 : Lj - chj.s1) > 0.6) continue;
      const ai = attach(chi, ei.atStart ? 0 : chi.len), aj = attach(chj, ej.atStart ? 0 : chj.len);
      const pts = [];
      if (c.sidewalk && c.arc?.length && c.outer?.length) {
        const m = c.arc[Math.floor(c.arc.length / 2)], n = c.outer[Math.floor(c.outer.length / 2)];
        pts.push({ x: (m.x + n.x) / 2, y: (m.y + n.y) / 2, h: (m.h + n.h) / 2 + hc });
      }
      extraLinks.push({ a: ai, b: aj, mid: pts, cw: -1 });
    }
  }

  // Path ends: path junctions (centre node), road nodes (snap to sidewalks), dead ends.
  const pathJ = new Map();
  const pathEndsAtRoadNode = new Map();
  for (const e of path.edges) {
    const ch = pathChains.get(e.index);
    if (!ch) continue;
    for (const atStart of [true, false]) {
      const id = atStart ? e.a : e.b;
      const a = attach(ch, atStart ? 0 : ch.len);
      const q = atStart ? ch.pts[0] : ch.pts[ch.pts.length - 1];
      if (net.roadInfo.has(id)) {
        if (!pathEndsAtRoadNode.has(id)) pathEndsAtRoadNode.set(id, []);
        pathEndsAtRoadNode.get(id).push({ a, q });
        const nb = nearest(q, 4.5, c => c === ch || c.kind !== 'sidewalk');
        if (nb) extraLinks.push({ a, b: attach(nb.ch, nb.s), cw: -1 });
        continue;
      }
      const J = path.junctions.get(id);
      if (J && J.ends.length >= 2) {
        let n = pathJ.get(id);
        if (!n) { n = freeNode({ x: J.x, y: J.y, h: q.h }); pathJ.set(id, n); }
        extraLinks.push({ a, b: n, cw: -1 });
      } else {
        const nb = nearest(q, 6, c => c === ch);
        if (nb) extraLinks.push({ a, b: attach(nb.ch, nb.s), cw: -1 });
      }
    }
  }

  // ---------- crosswalks ----------
  const crosswalks = [];
  // Road node id -> [{edge, sC (trimmed centreline arclength)}] for interior and end vertices.
  const nodeOnRoad = new Map();
  for (const e of road.edges) {
    if (!e.tp) continue;
    const Lt = e.tp.cumP[e.tp.cumP.length - 1];
    e.pts.forEach((q, k) => {
      if (q.id == null || q.id < 0) return;
      const sC = e.cum[k] - e.tp.tA;
      if (sC < -0.01 || sC > Lt + 0.01) return;
      if (!nodeOnRoad.has(q.id)) nodeOnRoad.set(q.id, []);
      nodeOnRoad.get(q.id).push({ e, sC: Math.max(0.3, Math.min(Lt - 0.3, sC)) });
    });
  }
  // Path chain attachment at an OSM node id.
  const pathNodeAt = new Map();
  for (const e of path.edges) {
    const ch = pathChains.get(e.index);
    if (!ch) continue;
    e.pts.forEach((q, k) => { if (q.id != null && q.id >= 0) pathNodeAt.set(q.id, { ch, s: e.cum[k] - e.tp.tA }); });
  }
  const cwAt = new Map();      // `${edge}:${round(s)}` -> crosswalk
  const edgeCw = new Map();    // edge index -> [crosswalk]
  const midCtrl = new Map();   // node id -> controller
  const sigJunctionOfEdgeEnd = (e, sC) => {
    const Lt = e.tp.cumP[e.tp.cumP.length - 1];
    for (const [atStart, dC] of [[true, sC], [false, Lt - sC]]) {
      const jid = atStart ? e.a : e.b;
      const sj = ctrlOfJ.get(jid);
      if (sj && dC < CONTROL_RANGE) {
        const end = road.junctions.get(jid).ends.find(x => x.edge === e && x.atStart === atStart);
        return { ...sj, dir: end?.dir };
      }
    }
    return null;
  };
  // Crosswalk across road edge e at trimmed centreline arclength sC.
  const makeCrosswalk = (e, sC, kind, w, nodeId) => {
    const key = `${e.index}:${Math.round(sC)}`;
    if (cwAt.has(key)) return cwAt.get(key);
    const p = e.prof, { P, cumP } = e.tp;
    const q = pointAt(P, cumP, sC);
    const t = heading(P[q.seg], P[Math.min(q.seg + 1, P.length - 1)]);
    const nx = -t.y, ny = t.x;
    const sideNode = (side) => {
      const sgn = side === 'L' ? 1 : -1;
      const has = side === 'L' ? p.left : p.right;
      const ch = has.has ? sideChainAt(e.index, side, sC) : null;
      if (ch) return { a: attach(ch, chainS(ch, sC)), lat: Math.abs(ch.lat) };
      const hw = side === 'L' ? p.hwL : p.hwR;
      const lat = hw + 1.0;
      const pos = { x: q.x + nx * sgn * lat, y: q.y + ny * sgn * lat, h: q.h + hc };
      const a = freeNode(pos);
      const nb = nearest(pos, 4);
      if (nb) extraLinks.push({ a, b: attach(nb.ch, nb.s), cw: -1 });
      return { a, lat };
    };
    const A = sideNode('L'), B = sideNode('R');
    const at = lat => ({ x: q.x + nx * lat, y: q.y + ny * lat });
    const pts = [
      { ...at(A.lat), h: q.h + hc }, { ...at(p.hwL + 0.15), h: q.h + hc }, { ...at(p.hwL - 0.15), h: q.h },
      { ...at(-p.hwR + 0.15), h: q.h }, { ...at(-p.hwR - 0.15), h: q.h + hc }, { ...at(-B.lat), h: q.h + hc },
    ];
    const cw = {
      id: crosswalks.length, kind, edge: e.index, sC, w, x: q.x, y: q.y, h: q.h,
      latA: A.lat, latB: B.lat, len: A.lat + B.lat, ctl: null, paths: [], node: nodeId ?? null,
      tx: t.x, ty: t.y,
    };
    // Lanes crossed: lane arclength at the crosswalk centre and crosswalk parameter at the lane.
    const rec = lanesOf.get(e.index);
    for (const id of [...(rec?.fwd ?? []), ...(rec?.bwd ?? [])]) {
      const L = paths[id];
      L.cws.push({ cw: cw.id, s: laneSAt(L, sC), w, q: A.lat - L.u, hw: L.w / 2 });
      cw.paths.push({ p: id, s: laneSAt(L, sC), q: A.lat - L.u, hw: L.w / 2 });
    }
    // Signal control: a signalised junction within range, a signal node, or its own.
    if (kind === 'signal' || ctrlOfJ.size) {
      const sj = sigJunctionOfEdgeEnd(e, sC);
      if (sj && sj.dir && (kind === 'signal' || kind === 'arm')) {
        cw.ctl = { c: sj.c, g: 1 - sj.groupOf(sj.dir) };
        cw.kind = 'signal';
      } else if (kind === 'signal') {
        const c = ctrls.length;
        const phases = midblockPhases();
        ctrls.push({ id: c, kind: 'mid', x: q.x, y: q.y, phases, cycle: phases.reduce((s, ph) => s + ph.d, 0), offset: hash(nodeId ?? c) * 40 });
        if (nodeId != null) midCtrl.set(nodeId, c);
        cw.ctl = { c, g: 0 };
        for (const pr of cw.paths) paths[pr.p].stops.push({ s: Math.max(0.2, pr.s - w / 2 - 1.2), c, g: 0 });
        // Vehicle heads per direction at the outer curb, pedestrian heads at both ends.
        for (const [toEnd, sgnOuter] of [[true, lh ? 1 : -1], [false, lh ? -1 : 1]]) {
          const any = (toEnd ? rec?.fwd : rec?.bwd)?.length;
          if (!any) continue;
          const sb = sC + (toEnd ? -(w / 2 + 1.2) : (w / 2 + 1.2));
          const qb = pointAt(P, cumP, Math.max(0, Math.min(cumP[cumP.length - 1], sb)));
          const lat = sgnOuter * ((sgnOuter > 0 ? p.hwL : p.hwR) + 0.6);
          const dirT = toEnd ? t : { x: -t.x, y: -t.y };
          heads.push({ x: qb.x + nx * lat, y: qb.y + ny * lat, h: qb.h + hc, yaw: Math.atan2(-dirT.y, -dirT.x), c, g: 0, ped: 0 });
        }
      }
      if (cw.ctl) {
        for (const [lat, sgn] of [[A.lat, 1], [-B.lat, -1]]) {
          const pq = at(lat);
          heads.push({ x: pq.x + t.x * (w / 2 + 0.3), y: pq.y + t.y * (w / 2 + 0.3), h: q.h + hc, yaw: Math.atan2(-ny * sgn, -nx * sgn), c: cw.ctl.c, g: cw.ctl.g, ped: 1 });
        }
      }
    }
    extraLinks.push({ a: A.a, b: B.a, pts, cw: cw.id });
    crosswalks.push(cw);
    cwAt.set(key, cw);
    if (!edgeCw.has(e.index)) edgeCw.set(e.index, []);
    edgeCw.get(e.index).push(cw);
    cw.A = A.a; cw.B = B.a;
    return cw;
  };
  const kindOfTags = (t) => {
    if (!t || (t.highway !== 'crossing' && t.footway !== 'crossing' && t.cycleway !== 'crossing' && !t.crossing)) return 'plain';
    if (t.crossing === 'traffic_signals' || t['crossing:signals'] === 'yes' || t.highway === 'traffic_signals' || t.crossing_ref === 'pelican' || t.crossing_ref === 'toucan' || t.crossing_ref === 'puffin') return 'signal';
    const st = crossingStyle(t);
    if (t.crossing === 'unmarked' || t.crossing === 'informal' || t.crossing === 'no' || st === 'none') return 'plain';
    return 'zebra';
  };
  const roadSpot = (id) => {
    const list = nodeOnRoad.get(id);
    if (!list?.length) return null;
    return list.find(x => x.sC > 0.31 && x.sC < x.e.tp.cumP[x.e.tp.cumP.length - 1] - 0.31) ?? list[0];
  };

  // Mapped crossing ways.
  for (const c of net.crossings) {
    const spots = [];
    c.pts.forEach((q, k) => { const sp = net.roadInfo.has(q.id) ? roadSpot(q.id) : null; if (sp) spots.push({ k, sp }); });
    if (!spots.length) continue;
    const kind = kindOfTags({ ...(c.way.tags ?? {}) });
    let prev = null;
    const endpoint = (q) => {
      const pa = pathNodeAt.get(q.id);
      return pa ? attach(pa.ch, pa.s) : null;
    };
    const first = endpoint(c.pts[0]), last = endpoint(c.pts[c.pts.length - 1]);
    for (let i = 0; i < spots.length; i++) {
      const { sp } = spots[i];
      if (NO_PEDS.has(sp.e.prof.cls)) continue;
      const cw = makeCrosswalk(sp.e, sp.sC, kind, c.width ?? 3, c.pts[spots[i].k].id);
      // Which crosswalk end faces the crossing way's start?
      const q0 = c.pts[Math.max(0, spots[i].k - 1)];
      const sideOfStart = (q0.x - cw.x) * -cw.ty + (q0.y - cw.y) * cw.tx > 0 ? 'A' : 'B';
      const entry = sideOfStart === 'A' ? cw.A : cw.B, exit = sideOfStart === 'A' ? cw.B : cw.A;
      if (i === 0) { if (first) extraLinks.push({ a: first, b: entry, cw: -1 }); }
      else if (prev) extraLinks.push({ a: prev, b: entry, cw: -1 });
      prev = exit;
    }
    if (prev && last) extraLinks.push({ a: prev, b: last, cw: -1 });
  }
  // Crossing nodes on roads (without crossing ways).
  for (const e of road.edges) {
    if (!e.tp || NO_PEDS.has(e.prof.cls)) continue;
    for (let k = 1; k < e.pts.length - 1; k++) {
      const q = e.pts[k];
      if (q.tags?.highway !== 'crossing' || net.crossingWayNodes?.has(q.id)) continue;
      const sp = roadSpot(q.id);
      if (!sp || sp.e !== e) continue;
      makeCrosswalk(e, sp.sC, kindOfTags(q.tags), o.crossingWidth ?? 3, q.id);
    }
  }
  // Paths cut by a road at a shared node: unmarked crossing joining the two path ends.
  for (const [id, ends] of pathEndsAtRoadNode) {
    const sp = roadSpot(id);
    if (!sp || NO_PEDS.has(sp.e.prof.cls)) continue;
    if (ends.length < 2) continue;
    const tags = sp.e.pts.find(q => q.id === id)?.tags;
    const cw = makeCrosswalk(sp.e, sp.sC, kindOfTags(tags), o.crossingWidth ?? 3, id);
    for (const x of ends) {
      const side = (x.q.x - cw.x) * -cw.ty + (x.q.y - cw.y) * cw.tx > 0 ? cw.A : cw.B;
      extraLinks.push({ a: x.a, b: side, cw: -1 });
    }
  }
  // Signal nodes on edges that are not junction approaches: mid-block signals.
  for (const e of road.edges) {
    if (!e.tp || !e.ctl) continue;
    for (const l of e.ctl.lines) {
      if (l.src !== 'traffic_signals' || l.node == null) continue;
      const nearJ = (l.toEnd ? e.L - l.s : l.s) <= CONTROL_RANGE && (road.junctions.get(l.toEnd ? e.b : e.a)?.ends.length ?? 0) >= 3;
      if (nearJ) continue;
      const nodeK = e.pts.findIndex(q => q.id === l.node);
      if (nodeK < 0) continue;
      const sNode = e.cum[nodeK] - e.tp.tA;
      // Signal node that is itself a crossing (highway=traffic_signals + crossing=*).
      if (e.pts[nodeK].tags?.crossing && e.pts[nodeK].tags.crossing !== 'no' && !midCtrl.has(l.node)) {
        if (!(edgeCw.get(e.index) ?? []).some(c => Math.abs(c.sC - sNode) < 15)) {
          makeCrosswalk(e, Math.max(0.3, Math.min(e.tp.cumP[e.tp.cumP.length - 1] - 0.3, sNode)), 'signal', o.crossingWidth ?? 3, l.node);
          continue;
        }
      }
      if (midCtrl.has(l.node) && (edgeCw.get(e.index) ?? []).some(c => c.node === l.node)) continue;
      // A crosswalk within 15 m takes the signal; else a plain signal stop.
      const cwNear = (edgeCw.get(e.index) ?? []).find(c => Math.abs(c.sC - sNode) < 15);
      if (cwNear && cwNear.ctl) continue;
      if (cwNear && !cwNear.ctl) {
        // Upgrade to a signal crossing.
        const c = ctrls.length;
        const phases = midblockPhases();
        ctrls.push({ id: c, kind: 'mid', x: cwNear.x, y: cwNear.y, phases, cycle: phases.reduce((s, ph) => s + ph.d, 0), offset: hash(l.node) * 40 });
        cwNear.ctl = { c, g: 0 }; cwNear.kind = 'signal';
        for (const pr of cwNear.paths) paths[pr.p].stops.push({ s: Math.max(0.2, pr.s - cwNear.w / 2 - 1.2), c, g: 0 });
        continue;
      }
      let c = midCtrl.get(l.node);
      if (c == null) {
        c = ctrls.length;
        const phases = midblockPhases(30, 8);
        const q = e.pts[nodeK];
        ctrls.push({ id: c, kind: 'mid', x: q.x, y: q.y, phases, cycle: phases.reduce((s, ph) => s + ph.d, 0), offset: hash(l.node) * 40 });
        midCtrl.set(l.node, c);
      }
      const rec = lanesOf.get(e.index);
      for (const id of (l.toEnd ? rec?.fwd : rec?.bwd) ?? []) paths[id].stops.push({ s: laneSAt(paths[id], l.s - e.tp.tA), c, g: 0 });
    }
  }
  // Unmarked crossings at junction arms and occasional jaywalking links mid-block.
  const JAY = new Set(['residential', 'unclassified', 'tertiary', 'secondary', 'living_street', 'service', 'road']);
  for (const e of road.edges) {
    if (!e.tp || NO_PEDS.has(e.prof.cls)) continue;
    const Lt = e.tp.cumP[e.tp.cumP.length - 1];
    const ends = [[true, road.junctions.get(e.a)?.ends.find(x => x.edge === e && x.atStart)], [false, road.junctions.get(e.b)?.ends.find(x => x.edge === e && !x.atStart)]];
    for (const [atStart, end] of ends) {
      const s = armCrosswalkS(net, e, end, !atStart);
      if (s == null) continue;
      const sC = s - e.tp.tA;
      if ((edgeCw.get(e.index) ?? []).some(c => Math.abs(c.sC - sC) < 8)) continue;
      makeCrosswalk(e, sC, 'arm', ARM_CW.width, null);
    }
    if (JAY.has(e.prof.cls) && e.prof.left.has && e.prof.right.has && Lt > 45) {
      for (let sC = 18; sC < Lt - 18; sC += 26) {
        if ((edgeCw.get(e.index) ?? []).some(c => Math.abs(c.sC - sC) < 12)) continue;
        makeCrosswalk(e, sC, 'jay', 2.0, null);
      }
    }
  }
  for (const cw of crosswalks) if (cw.kind === 'arm' && !cw.ctl) cw.kind = 'plain_arm';

  // ---------- resolve nodes and links ----------
  const nodes = [];
  const addNode = q => nodes.push(q.x, q.y, q.h) / 3 - 1;
  const links = [];
  const addLink = (a, b, pts, cw, kind) => {
    const P = dedupeKeep(pts, 0.01);
    const cum = cumulative(P);
    links.push({ a, b, pts: toF32(P), len: Math.max(cum[cum.length - 1], 0.05), cw, kind });
  };
  for (const ch of chains) {
    const ss = [0, ch.len, ...ch.att.map(a => a.s)].sort((x, y) => x - y);
    let uniq = [];
    for (const s of ss) if (!uniq.length || s - uniq[uniq.length - 1] > 0.4) uniq.push(s); else if (s === ch.len) uniq[uniq.length - 1] = s;
    if (uniq.length < 2 || ch.len < 0.8) uniq = [0, ch.len];
    const ids = uniq.map(s => { const q = pointAt(ch.pts, ch.cum, s); return addNode(q); });
    ch.nodeS = uniq; ch.nodeIds = ids;
    for (let i = 0; i < uniq.length - 1; i++) addLink(ids[i], ids[i + 1], sliceRange(ch.pts, ch.cum, uniq[i], uniq[i + 1]), -1, ch.kind === 'sidewalk' ? 1 : 2);
    for (const a of ch.att) {
      let best = 0;
      for (let i = 1; i < uniq.length; i++) if (Math.abs(uniq[i] - a.s) < Math.abs(uniq[best] - a.s)) best = i;
      a.node = ids[best];
    }
  }
  for (const f of free) f.node = addNode(f);
  const posOf = n => ({ x: nodes[n * 3], y: nodes[n * 3 + 1], h: nodes[n * 3 + 2] });
  for (const l of extraLinks) {
    const a = l.a.node, b = l.b.node;
    if (a < 0 || b < 0 || a === b) continue;
    if (l.cw >= 0) {
      const pts = [posOf(a), ...l.pts.slice(1, -1), posOf(b)];
      crosswalks[l.cw].link = links.length;
      addLink(a, b, pts, l.cw, 3);
    } else addLink(a, b, [posOf(a), ...(l.mid ?? []), posOf(b)], -1, 0);
  }
  for (const cw of crosswalks) { delete cw.A; delete cw.B; }
  const nNodes = nodes.length / 3;
  const adj = Array.from({ length: nNodes }, () => []);
  links.forEach((l, i) => { adj[l.a].push(i); adj[l.b].push(i); });
  return {
    crosswalks,
    graph: { nodes: Float32Array.from(nodes), links, adj },
  };
}

function dedupeIdx(pts, cs) {
  const P = [pts[0]], C = cs ? [cs[0]] : null;
  for (let i = 1; i < pts.length; i++) {
    if (dist(pts[i], P[P.length - 1]) > 0.02) { P.push(pts[i]); if (C) C.push(cs[i]); }
  }
  return { pts: P, cs: C };
}
