// Exterior steel stairs from the ground to flat roofs, on the side of the building away from
// the street (the entrance faces the street). A flight runs along one wall, or turns once
// around an outside corner on a landing; at the top a landing reaches over the parapet.
// Treads and landings face up (walkable in free roam); the risers are open, as on steel
// stairs; stringers, the handrail on the open side and the support posts are vertical.
//
// Generator axes: x east, y north, h up.

import { convexHull } from './geom.js';

const RISE = 0.2, TAN = 0.8;       // step rise [m] and slope (about 39 degrees)
const W = 1.3, GAP = 0.35;         // flight width, gap to the wall (keeps the walk line clear of wall cells)
const LAND = 1.4;                  // landing length

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a, b, k = 1) => ({ x: a.x + b.x * k, y: a.y + b.y * k });
const len = v => Math.hypot(v.x, v.y);
const unit = v => { const l = len(v) || 1; return { x: v.x / l, y: v.y / l }; };

// ctx: { groundAt(x, y) (highest walkable surface: nothing may rise above a tread),
// footAt(x, y) (lowest: where the first step starts), roadNear(p) -> nearest road point or null, free(p) -> no other
// building, road or the extent edge there, inOwn(p) -> inside this building }
// outer: footprint ring, counter-clockwise. top: roof height; parapet: its height above the
// roof (0 without). Returns the plan or null.
export function planStairs(outer, top, parapet, ctx) {
  const n = outer.length;
  const c = outer.reduce((a, q) => ({ x: a.x + q.x / n, y: a.y + q.y / n }), { x: 0, y: 0 });
  const road = ctx.roadNear(c);
  const away = road ? unit(sub(c, road)) : null;
  const H = top + parapet + 0.02;
  // Edges with their outward normal (right side of a CCW ring) and how much they face away.
  const E = [];
  for (let i = 0; i < n; i++) {
    const a = outer[i], b = outer[(i + 1) % n], d = sub(b, a), L = len(d);
    if (L < 2) { E.push(null); continue; }
    const u = unit(d), nn = { x: u.y, y: -u.x };
    E.push({ i, a, b, u, n: nn, L, back: away ? nn.x * away.x + nn.y * away.y : 0 });
  }
  const order = E.filter(Boolean).sort((p, q) => q.back - p.back || q.L - p.L);
  const off = GAP + W / 2;
  // A flight along an edge from distance s0 to s1 (s from a to b), rising with s or against it.
  const strip = (e, s0, s1) => ({ e, s0, s1, p0: add(add(e.a, e.u, s0), e.n, off), p1: add(add(e.a, e.u, s1), e.n, off) });
  const clear = (P, Q, nrm, h0, h1) => {
    const L = len(sub(Q, P)), m = Math.max(2, Math.ceil(L / 0.7));
    for (let k = 0; k <= m; k++) {
      const t = k / m, p = { x: P.x + (Q.x - P.x) * t, y: P.y + (Q.y - P.y) * t }, h = h0 + (h1 - h0) * t;
      for (const o of [-W / 2 + 0.05, 0, W / 2 + 0.15]) {
        const q = add(p, nrm, o);
        if (!ctx.free(q) || ctx.inOwn(q)) return false;
        if (ctx.groundAt(q.x, q.y) > h + 0.02 && k > 0) return false;
      }
    }
    return true;
  };
  const approach = (foot, dir) => [0.6, 1.4].every(d => { const q = add(foot, dir, -d); return ctx.free(q) && !ctx.inOwn(q); });
  // The roof next to the top landing is clear of rooftop equipment.
  const arrive = (Ld, nrm) => [0.2, 0.5, 0.8].every(t => [1.0, 2.2].every(d => {
    const q = add({ x: Ld.p0.x + (Ld.p1.x - Ld.p0.x) * t, y: Ld.p0.y + (Ld.p1.y - Ld.p0.y) * t }, nrm, -(off + d));
    return !ctx.roofFree || ctx.roofFree(q);
  }));
  for (const e of order) {
    if (e.back < -0.2 && !ctx.anySide) break;   // not on the street side (anySide: as a last resort)
    // Straight: the flight runs up toward one end of the wall, the landing after it.
    for (const up of [1, -1]) {
      const g0 = (ctx.footAt ?? ctx.groundAt)(...xy(up > 0 ? add(add(e.a, e.u, 0.3), e.n, off) : add(add(e.b, e.u, -0.3), e.n, off)));
      const run = (H - g0) / TAN;
      if (H - g0 < 2.5 || run + LAND + 0.6 > e.L) continue;
      const s0 = up > 0 ? 0.3 : e.L - 0.3, s1 = s0 + up * run, s2 = s1 + up * LAND;
      const F = strip(e, s0, s1), Ld = strip(e, s1, s2);
      // Room to walk up to the first step.
      if (!approach(F.p0, { x: e.u.x * up, y: e.u.y * up }) || !arrive(Ld, e.n)) continue;
      if (!clear(F.p0, F.p1, e.n, g0, H) || !clear(Ld.p0, Ld.p1, e.n, H, H)) continue;
      return { flights: [{ from: F.p0, to: F.p1, nrm: e.n, h0: g0, h1: H }], landings: [{ from: Ld.p0, to: Ld.p1, nrm: e.n, h: H, wall: e }], top: H, g0 };
    }
    // Around an outside corner: up along this wall to a corner landing, then along the next.
    for (const [e1, e2, rev] of [[e, E[(e.i + 1) % n], false], [E[(e.i - 1 + n) % n], e, true]]) {
      if (!e1 || !e2) continue;
      const cross = e1.u.x * e2.u.y - e1.u.y * e2.u.x;
      if (cross < 0.5) continue;   // only clearly convex corners (CCW: left turns)
      // Flight 1 rises along e1 toward its end b; flight 2 continues along e2 from its start a.
      const avail1 = e1.L - 0.3, avail2 = e2.L - LAND - 0.3;
      // The foot height decides the run, the run where the foot is: settle it in two passes.
      const footAt = ctx.footAt ?? ctx.groundAt;
      const mid = add(add(e1.a, e1.u, e1.L / 2), e1.n, off);
      let g0 = footAt(mid.x, mid.y), run = 0, r1 = 0, r2 = 0;
      for (let pass = 0; pass < 2; pass++) {
        run = (H - g0) / TAN;
        r1 = Math.min(avail1, run * avail1 / (avail1 + avail2) + 0.5); r2 = run - r1;
        const foot = add(add(e1.a, e1.u, Math.max(0, e1.L - r1)), e1.n, off);
        if (pass === 0) g0 = footAt(foot.x, foot.y);
      }
      if (H - g0 < 2.5 || avail1 + avail2 < run || avail1 < 2 || avail2 < 2) continue;
      if (r2 < 1 || r2 > avail2 || r1 > avail1) continue;
      const hc = g0 + r1 * TAN;
      const F1 = strip(e1, e1.L - r1, e1.L), cornerC = add(add(e1.b, e1.n, off), e2.n, off);
      if (!approach(F1.p0, e1.u)) continue;
      if (!arrive(strip(e2, r2, r2 + LAND), e2.n)) continue;
      const F2 = strip(e2, 0, r2), Ld = strip(e2, r2, r2 + LAND);
      // The corner landing: the square beyond the corner, spanning both flights.
      const cl = { from: add(cornerC, e1.u, -W / 2), to: add(cornerC, e1.u, W / 2), nrm: e1.n, h: hc };
      if (!clear(F1.p0, F1.p1, e1.n, g0, hc) || !clear(cl.from, cl.to, e1.n, hc, hc) || !clear(F2.p0, F2.p1, e2.n, hc, H) || !clear(Ld.p0, Ld.p1, e2.n, H, H)) continue;
      void rev;
      // The corner landing covers both flight ends and the square beyond the corner.
      const poly = convexHull([add(F1.p1, e1.n, -W / 2), add(F1.p1, e1.n, W / 2), add(F2.p0, e2.n, -W / 2), add(F2.p0, e2.n, W / 2),
        add(cornerC, e1.u, -W / 2), add(cornerC, e1.u, W / 2), add(add(cornerC, e1.u, W / 2), e1.n, W / 2), add(add(cornerC, e1.u, -W / 2), e1.n, W / 2)]);
      return { flights: [{ from: F1.p0, to: F1.p1, nrm: e1.n, h0: g0, h1: hc }, { from: F2.p0, to: F2.p1, nrm: e2.n, h0: hc, h1: H }],
        landings: [{ ...cl, poly, wall: null, corner: true }, { from: Ld.p0, to: Ld.p1, nrm: e2.n, h: H, wall: e2 }], top: H, g0 };
    }
  }
  return null;
}
const xy = p => [p.x, p.y];

// Geometry of a plan into a mesh buffer; groundAt for the support posts.
export function emitStairs(buf, plan, groundAt, f) {
  const quad = (pts, nrm, h) => buf.face(pts, { x: nrm.x, y: nrm.y, h }, f);
  let tris = 0;
  for (const F of plan.flights) {
    const d = sub(F.to, F.from), L = len(d), u = unit(d), nr = F.nrm;
    const steps = Math.max(1, Math.round((F.h1 - F.h0) / RISE)), run = L / steps, rise = (F.h1 - F.h0) / steps;
    const side = (p, k) => add(p, nr, k);
    for (let i = 0; i < steps; i++) {
      const a = add(F.from, u, i * run), b = add(F.from, u, (i + 1) * run), h0 = F.h0 + i * rise, h1 = h0 + rise;
      // Tread (open riser).
      quad([{ ...side(a, -W / 2), h: h1 }, { ...side(b, -W / 2), h: h1 }, { ...side(b, W / 2), h: h1 }, { ...side(a, W / 2), h: h1 }], { x: 0, y: 0 }, 1);
      tris += 2;
      void h0;
    }
    // Stringers on both sides (both faces), the handrail on the open side.
    for (const k of [-W / 2 - 0.02, W / 2 + 0.02]) {
      const A = side(F.from, k), B = side(F.to, k);
      for (const s of [1, -1]) quad([{ ...A, h: F.h0 - 0.28 }, { ...B, h: F.h1 - 0.28 }, { ...B, h: F.h1 + 0.06 }, { ...A, h: F.h0 + 0.06 }], { x: nr.x * s, y: nr.y * s }, 0);
      tris += 4;
    }
    // The handrail on the open side (both sides of a catwalk between roofs).
    for (const k of F.bridge ? [W / 2 + 0.02, -W / 2 - 0.02] : [W / 2 + 0.02]) {
      const A = side(F.from, k), B = side(F.to, k);
      for (const s of [1, -1]) quad([{ ...A, h: F.h0 + 0.86 }, { ...B, h: F.h1 + 0.86 }, { ...B, h: F.h1 + 0.95 }, { ...A, h: F.h0 + 0.95 }], { x: nr.x * s, y: nr.y * s }, 0);
      tris += 4;
      for (let s = 0; s <= L + 1e-6; s += Math.max(1.2, L / Math.ceil(L / 3))) {
        const p = add(A, u, Math.min(s, L)), h = F.h0 + (Math.min(s, L) / L) * (F.h1 - F.h0);
        tris += post(buf, p, h + 0.02, h + 0.9, 0.05, f);
      }
    }
    // Support posts down to the ground (or the lower roof) under the open side; catwalks span free.
    if (!F.bridge) for (const t of [0.4, 0.8]) {
      if (F.h0 + (F.h1 - F.h0) * t < 1.2) continue;
      const p = add(add(F.from, u, L * t), nr, W / 2 - 0.1), h = F.h0 + (F.h1 - F.h0) * t - 0.28;
      tris += post(buf, p, groundAt(p.x, p.y) - 0.1, h, 0.12, f);
    }
  }
  for (const Ld of plan.landings) {
    const d = sub(Ld.to, Ld.from), u = unit(d), nr = Ld.nrm;
    const P = landingPoly(Ld);
    quad(P.map(p => ({ ...p, h: Ld.h })), { x: 0, y: 0 }, 1);
    const cx = P.reduce((a, q) => a + q.x / P.length, 0), cy = P.reduce((a, q) => a + q.y / P.length, 0);
    for (let i = 0; i < P.length; i++) {
      const a = P[i], b = P[(i + 1) % P.length], m = { x: (a.x + b.x) / 2 - cx, y: (a.y + b.y) / 2 - cy };
      quad([{ ...a, h: Ld.h - 0.14 }, { ...b, h: Ld.h - 0.14 }, { ...b, h: Ld.h }, { ...a, h: Ld.h }], m, 0);
    }
    tris += 2 * P.length + P.length - 2;
    if (Ld.corner) { const p = { x: cx, y: cy }; tris += post(buf, p, groundAt(p.x, p.y) - 0.1, Ld.h - 0.14, 0.12, f); continue; }
    // Rail along the open side.
    const A = add(Ld.from, nr, W / 2 + 0.02), B = add(Ld.to, nr, W / 2 + 0.02);
    for (const s of [1, -1]) quad([{ ...A, h: Ld.h + 0.86 }, { ...B, h: Ld.h + 0.86 }, { ...B, h: Ld.h + 0.95 }, { ...A, h: Ld.h + 0.95 }], { x: nr.x * s, y: nr.y * s }, 0);
    tris += 4 + post(buf, A, Ld.h, Ld.h + 0.9, 0.05, f) + post(buf, B, Ld.h, Ld.h + 0.9, 0.05, f);
    if (!Ld.wall || Ld.h > 1.5) {
      const p = add(add(Ld.from, u, len(d) / 2), nr, W / 2 - 0.1);
      tris += post(buf, p, groundAt(p.x, p.y) - 0.1, Ld.h - 0.14, 0.12, f);
    }
  }
  return tris;
}

// Outline of a landing: the corner polygon, or the rectangle along its wall; at the top the
// landing reaches over the wall and the parapet onto the roof.
export function landingPoly(Ld) {
  if (Ld.poly) return Ld.poly;
  const nr = Ld.nrm, P = [add(Ld.from, nr, -W / 2), add(Ld.to, nr, -W / 2), add(Ld.to, nr, W / 2), add(Ld.from, nr, W / 2)];
  if (Ld.wall) { P[0] = add(P[0], nr, -(GAP + 0.6)); P[1] = add(P[1], nr, -(GAP + 0.6)); }
  return P;
}

// Square post (four sides) from h0 to h1.
function post(buf, p, h0, h1, s, f) {
  if (h1 - h0 < 0.05) return 0;
  const r = s / 2, C = [[r, r], [-r, r], [-r, -r], [r, -r]].map(([a, b]) => ({ x: p.x + a, y: p.y + b }));
  for (let i = 0; i < 4; i++) {
    const a = C[i], b = C[(i + 1) % 4];
    buf.face([{ ...a, h: h0 }, { ...b, h: h0 }, { ...b, h: h1 }, { ...a, h: h1 }], { x: (a.x + b.x) / 2 - p.x, y: (a.y + b.y) / 2 - p.y, h: 0 }, f);
  }
  return 8;
}

// The walkable line of a plan (foot to roof), for tests and free roam.
export function stairPath(plan) {
  const pts = [];
  for (let i = 0; i < plan.flights.length; i++) {
    const F = plan.flights[i];
    pts.push({ x: F.from.x, y: F.from.y, h: F.h0 }, { x: F.to.x, y: F.to.y, h: F.h1 });
    const Ld = plan.landings[i];
    if (Ld) { const m = { x: (Ld.from.x + Ld.to.x) / 2, y: (Ld.from.y + Ld.to.y) / 2 }; pts.push({ ...m, h: Ld.h }); }
  }
  return pts;
}

// ---------- links between roofs ----------
// roofs: flat roofs { outer (CCW), holes, top, parapet, units: rooftop equipment {x, y, r} }.
// ctx: { inside(p, ring), solidAt(p, h, except) -> a building there that reaches above h - 3,
// groundAt(x, y), nearStairs(p) }.
// Two kinds, at most one per pair of roofs and MAX_LINKS per roof:
// - steps: two roofs share a wall and differ by STEP_MIN or more: a flight on the lower roof
//   along the wall of the higher one, its top landing reaching over onto the higher roof;
// - bridge: two roofs face each other across a gap of BRIDGE_MIN..BRIDGE_MAX m (an alley, a
//   courtyard, a narrow street): a catwalk from roof to roof, with steps where they differ.
// Each plan is drawn like roof stairs (emitStairs) and walked like them (stairPath).
const STEP_MIN = 1.2, BRIDGE_MIN = 1.2, BRIDGE_MAX = 8.5, MAX_LINKS = 4;
export function planRoofLinks(roofs, ctx) {
  const off = GAP + W / 2;
  const edgesOf = R => R.edges ??= R.outer.map((a, i) => {
    const b = R.outer[(i + 1) % R.outer.length], d = sub(b, a), L = len(d);
    if (L < 2) return null;
    const u = unit(d);
    return { i, a, b, u, n: { x: u.y, y: -u.x }, L };
  }).filter(Boolean);
  const dot = (a, b) => a.x * b.x + a.y * b.y;
  const strip = (e, s0, s1) => ({ p0: add(add(e.a, e.u, s0), e.n, off), p1: add(add(e.a, e.u, s1), e.n, off) });
  // On roof R, at least m inside its outline and clear of its holes and equipment.
  const onRoof = (R, p, m = 0.35) => {
    if (!ctx.inside(p, R.outer) || R.holes.some(hl => ctx.inside(p, hl))) return false;
    for (let i = 0; i < R.outer.length; i++) {
      const a = R.outer[i], b = R.outer[(i + 1) % R.outer.length], t = Math.max(0, Math.min(1, dot(sub(p, a), sub(b, a)) / (dot(sub(b, a), sub(b, a)) || 1)));
      if (len(sub(p, add(a, sub(b, a), t))) < m) return false;
    }
    return !R.units.some(u => Math.hypot(u.x - p.x, u.y - p.y) < u.r + 0.5);
  };
  const along = (P, Q, step = 0.5) => { const L = len(sub(Q, P)), m = Math.max(1, Math.ceil(L / step)); return Array.from({ length: m + 1 }, (_, k) => add(P, sub(Q, P), k / m)); };

  // Stairs on the lower roof lo along edge e of the higher roof hi (e.n points into lo), within [s0, s1] of e.
  const steps = (hi, lo, e, s0, s1) => {
    const H = hi.top + hi.parapet + 0.02, rise = H - lo.top;
    if (rise < STEP_MIN || rise > 24) return null;
    const run = rise / TAN;
    if (s1 - s0 < run + LAND + 0.9) return null;
    for (const up of [1, -1]) {
      const a = up > 0 ? s0 + 0.3 : s1 - 0.3, b = a + up * run, c = b + up * LAND;
      const F = strip(e, a, b), Ld = strip(e, b, c), dir = { x: e.u.x * up, y: e.u.y * up };
      const band = (P, Q) => along(P, Q).flatMap(p => [add(p, e.n, -W / 2 + 0.05), add(p, e.n, W / 2 + 0.15)]);
      const pts = [...band(F.p0, F.p1), ...band(Ld.p0, Ld.p1), add(F.p0, dir, -0.7), add(F.p0, dir, -1.4)];
      if (!pts.every(p => onRoof(lo, p, 0.3) && !ctx.solidAt(p, lo.top, [lo, hi]) && !ctx.nearStairs(p))) continue;
      // Room on the higher roof beyond the top landing.
      const arr = [0.2, 0.5, 0.8].flatMap(t => [1.0, 2.0].map(d => add(add(Ld.p0, sub(Ld.p1, Ld.p0), t), e.n, -(off + d))));
      if (!arr.every(p => onRoof(hi, p, 0.2))) continue;
      return { kind: 'steps', flights: [{ from: F.p0, to: F.p1, nrm: e.n, h0: lo.top, h1: H }],
        landings: [{ from: Ld.p0, to: Ld.p1, nrm: e.n, h: H, wall: e }], base: lo.top, top: H, into: { x: -e.n.x, y: -e.n.y }, lo, hi };
    }
    return null;
  };
  // A catwalk from roof A across the gap d in front of its edge ea to roof B, at s along ea.
  const bridge = (A, B, ea, d, s0, s1) => {
    if (s1 - s0 < W + 1.2) return null;
    const m = (s0 + s1) / 2, pE = add(ea.a, ea.u, m);
    const pA = add(pE, ea.n, -0.95), pB = add(pE, ea.n, d + 0.95);
    const HA = A.top + A.parapet + 0.02, HB = B.top + B.parapet + 0.02, Ltot = d + 1.9;
    if (Math.abs(HA - HB) > (Ltot - 0.8) * TAN) return null;
    const side = q => [add(q, ea.u, -W / 2), q, add(q, ea.u, W / 2)];
    if (!side(pA).every(p => onRoof(A, p, 0.2)) || !side(pB).every(p => onRoof(B, p, 0.2))) return null;
    // Room to step off at both ends.
    if (![1.0, 2.0].every(k => onRoof(A, add(pA, ea.n, -k), 0.3) && onRoof(B, add(pB, ea.n, k), 0.3))) return null;
    const flat = Math.abs(HA - HB) < 0.25, h = Math.max(HA, HB);
    for (const p of along(pA, pB).flatMap(side)) {
      if (ctx.solidAt(p, Math.min(HA, HB), [A, B]) || ctx.nearStairs(p)) return null;
      const g = ctx.groundAt(p.x, p.y);
      if (!ctx.inside(p, A.outer) && !ctx.inside(p, B.outer) && g > Math.min(HA, HB) - 2.4) return null;   // headroom below
    }
    // Upward from the lower end (emitStairs climbs from h0 to h1; its first tread is one rise
    // up, so start a rise lower: the first tread is level with the low end's parapet).
    const [P, Q, h0, h1] = flat ? [pA, pB, h, h] : HA < HB ? [pA, pB, HA - RISE, HB] : [pB, pA, HB - RISE, HA];
    const dir = unit(sub(Q, P));
    return { kind: 'bridge', flights: [{ from: P, to: Q, nrm: ea.u, h0, h1, bridge: true }], landings: [], top: h1, into: dir, lo: A, hi: B };
  };

  // Pairs of roofs whose outlines come within BRIDGE_MAX of each other.
  const G = new Map(), K = (i, j) => i * 100003 + j, C = 20;
  roofs.forEach((R, idx) => {
    R.idx = idx; R.links = 0;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of R.outer) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    R.box = { x0, y0, x1, y1 };
    for (let i = Math.floor((x0 - BRIDGE_MAX) / C); i <= Math.floor((x1 + BRIDGE_MAX) / C); i++) for (let j = Math.floor((y0 - BRIDGE_MAX) / C); j <= Math.floor((y1 + BRIDGE_MAX) / C); j++) {
      if (!G.has(K(i, j))) G.set(K(i, j), []);
      G.get(K(i, j)).push(R);
    }
  });
  const plans = [], seen = new Set();
  for (const A of roofs) {
    const near = new Set();
    for (let i = Math.floor(A.box.x0 / C); i <= Math.floor(A.box.x1 / C); i++) for (let j = Math.floor(A.box.y0 / C); j <= Math.floor(A.box.y1 / C); j++) for (const B of G.get(K(i, j)) ?? []) if (B.idx > A.idx) near.add(B);
    for (const B of near) {
      if (A.links >= MAX_LINKS) break;
      if (B.links >= MAX_LINKS || seen.has(A.idx * 1e6 + B.idx)) continue;
      if (B.box.x0 > A.box.x1 + BRIDGE_MAX || A.box.x0 > B.box.x1 + BRIDGE_MAX || B.box.y0 > A.box.y1 + BRIDGE_MAX || A.box.y0 > B.box.y1 + BRIDGE_MAX) continue;
      seen.add(A.idx * 1e6 + B.idx);
      // Facing edges (anti-parallel), their gap along A's normal and their overlap along A's edge.
      const cands = [];
      for (const ea of edgesOf(A)) for (const eb of edgesOf(B)) {
        if (dot(ea.u, eb.u) > -0.97) continue;
        const da = dot(sub(eb.a, ea.a), ea.n), db = dot(sub(eb.b, ea.a), ea.n), d = (da + db) / 2;
        if (Math.abs(da - db) > 0.6 || d < -0.6 || d > BRIDGE_MAX) continue;
        const t1 = dot(sub(eb.a, ea.a), ea.u), t2 = dot(sub(eb.b, ea.a), ea.u);
        const s0 = Math.max(0, Math.min(t1, t2)), s1 = Math.min(ea.L, Math.max(t1, t2));
        if (s1 - s0 < 2.5) continue;
        cands.push({ ea, eb, d, s0, s1, touch: d < 0.6 });
      }
      cands.sort((p, q) => (q.touch - p.touch) || (q.s1 - q.s0) - (p.s1 - p.s0));
      for (const c of cands) {
        let plan = null;
        if (c.touch) {
          // On B's edge the same overlap, in B's own coordinates.
          const u1 = dot(sub(add(c.ea.a, c.ea.u, c.s0), c.eb.a), c.eb.u), u2 = dot(sub(add(c.ea.a, c.ea.u, c.s1), c.eb.a), c.eb.u);
          plan = A.top >= B.top ? steps(A, B, c.ea, c.s0, c.s1) : steps(B, A, c.eb, Math.min(u1, u2), Math.max(u1, u2));
        } else if (c.d >= BRIDGE_MIN) plan = bridge(A, B, c.ea, c.d, c.s0, c.s1);
        if (!plan) continue;
        plans.push(plan); A.links++; B.links++;
        // Later links keep clear of this one.
        for (const F of plan.flights) for (const p of along(F.from, F.to, 1)) ctx.mark?.(p);
        for (const Ld of plan.landings) ctx.mark?.(add(Ld.from, sub(Ld.to, Ld.from), 0.5));
        break;
      }
    }
  }
  return plans;
}
