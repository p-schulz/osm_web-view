// Microscopic traffic and pedestrian simulation on the traffic graph (src/traffic/graph.js).
// DOM-free and deterministic for a seed: runs in the browser and in Node tests.
//
// Vehicles: IDM car-following, fixed-time signals with an amber dilemma rule, gap acceptance
// at conflict zones of junction connectors (claims keep crossing paths exclusive), no
// blocking of the junction box, yielding at crosswalks with pedestrian anticipation.
// Pedestrians: random walks on the walking graph, crossing rules per crosswalk kind.

import { RailSim } from './rail.js';

export const DT = 0.1;
const RUN = 3.2;            // frightened pedestrians run at this multiple of their walking speed
export const VEHICLE_TYPES = {
  car:   { L: [4.3, 4.9], W: 1.8,  H: 1.45, a: 1.7, b: 2.4, T: 1.15, s0: 2.0 },
  van:   { L: [5.1, 5.6], W: 2.0,  H: 2.05, a: 1.4, b: 2.4, T: 1.3,  s0: 2.0 },
  bus:   { L: [12, 12],   W: 2.55, H: 3.1,  a: 1.0, b: 2.0, T: 1.5,  s0: 2.5 },
  truck: { L: [8.6, 9.4], W: 2.5,  H: 3.4,  a: 0.9, b: 2.0, T: 1.6,  s0: 2.5 },
};
export const CAR_COLOURS = [0xe8e8e8, 0x1d1f22, 0x9aa0a6, 0x5b6168, 0x2c4a7a, 0x8c1c1c, 0xd8d2c4, 0x3a5a40, 0x6b4f3a, 0x1f6fb2];
const A_DILEMMA = 3.2;        // deceleration that still counts as a comfortable stop on amber
const B_COMF = 1.6;           // anticipation for lower speeds ahead
const PED_LOOK = 1.4;         // drivers project pedestrians this far ahead [s]
// Seats: initial occupancy and arrivals per second at a free seat (scaled by pedestrian density).
const SEAT_OCC = { bench: 0.3, picnic: 0.22, stop: 0.4 };
const SEAT_RATE = { bench: 1 / 160, picnic: 1 / 260, stop: 1 / 45 };
// Focus mode (free roam) keeps lanes at this share of the seeding density: what the whole
// network settles to once seeded vehicles have left through sinks and only the sources feed it.
const FOCUS_VEH = Number(globalThis.__focusVeh ?? 0.2);
const PED_MARGIN = 1.0;       // and keep this much extra clearance [m]

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Point on a packed polyline (Float32Array x,y,h) at arclength s; tangent from the segment.
function posAt(pts, cum, s, out) {
  const n = cum.length;
  let lo = 0, hi = n - 1;
  if (s <= 0) { hi = 1; s = Math.max(s, -50); }
  else if (s >= cum[n - 1]) { lo = n - 2; }
  else while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
  hi = lo + 1;
  const l = cum[hi] - cum[lo] || 1e-6;
  const t = (s - cum[lo]) / l;
  const ax = pts[lo * 3], ay = pts[lo * 3 + 1], ah = pts[lo * 3 + 2];
  const bx = pts[hi * 3], by = pts[hi * 3 + 1], bh = pts[hi * 3 + 2];
  out.x = ax + (bx - ax) * t; out.y = ay + (by - ay) * t; out.h = ah + (bh - ah) * t;
  out.tx = (bx - ax) / l; out.ty = (by - ay) / l;
  return out;
}

export class TrafficSim {
  constructor(T, opts = {}) {
    this.T = T;
    this.P = T.paths;
    this.o = { seed: 1, vehicleDensity: 1, pedDensity: 1, jaywalk: true, vehicles: true, peds: true, record: true, ...opts };
    // Mirror index of each pairwise conflict, zone order per connector.
    for (const C of this.P) {
      C.conflicts.forEach(cf => { cf.m = this.P[cf.p].conflicts.findIndex(x => x.p === C.id); });
      if (C.kind !== 'conn') continue;
      C.zorder = C.conflicts.map((_, i) => i).sort((a, b) => C.conflicts[a].a0 - C.conflicts[b].a0);
    }
    // Diverging connectors from one lane stay side by side for a while: a vehicle on a
    // sibling is a leader until its rear has passed the divergence point.
    for (const C of this.P) {
      if (C.kind !== 'conn') continue;
      C.sib = this.P[C.src].next.filter(id => id !== C.id).map(id => ({ id, div: divergence(C, this.P[id]) })).filter(x => x.div > 0.5);
    }
    const G = T.ped;
    this.pedCum = G.links.map(l => {
      const n = l.pts.length / 3, c = new Float32Array(n);
      for (let i = 1; i < n; i++) c[i] = c[i - 1] + Math.hypot(l.pts[i * 3] - l.pts[i * 3 - 3], l.pts[i * 3 + 1] - l.pts[i * 3 - 2]);
      return c;
    });
    this.walkLen = G.links.reduce((s, l) => s + (l.cw < 0 ? l.len : 0), 0);
    this.sources = this.P.filter(p => p.source > 0);
    this.external = [];      // obstacles the simulation does not move: {x, y, h, yaw, L, W}
    this.focus = null;       // free roam: simulate only around a point (see setFocus)
    if (opts.focus) this.setFocus(opts.focus.x, opts.focus.y, opts.focus.r, 0);
    this.reset();
  }

  setOptions(o) {
    Object.assign(this.o, o);
    if (!this.o.vehicles) for (const v of [...this.vehicles]) this.removeVehicle(v);
    if (!this.o.peds) for (const p of [...this.peds]) this.removePed(p);
    if (!this.o.vehicles) this.rail = null;
    else if (!this.rail && this.T.rail?.links?.length) this.rail = new RailSim(this.T.rail, { seed: this.o.seed, vehicleDensity: this.o.vehicleDensity });
  }

  reset() {
    this.refocus = false;
    this.rng = mulberry32(this.o.seed * 9973 + 17);
    this.t = 0;
    this.acc = 0;
    this.nextId = 1;
    this.vehicles = [];
    this.peds = [];
    this.occ = this.P.map(() => []);
    this.claims = this.P.map(p => (p.kind === 'conn' ? p.conflicts.map(() => new Set()) : null));
    const nc = this.T.crosswalks.length;
    this.pedOn = Array.from({ length: nc }, () => []);
    this.pedWait = Array.from({ length: nc }, () => []);
    this.ctrlState = this.T.ctrls.map(() => ({ ph: 0, into: 0 }));
    this.seq = 0;
    this.desperate = false;
    this.updateSignals();
    this.metrics = { spawned: 0, exited: 0, parked: 0, redEntries: 0, pedRedStarts: 0, pedCrossings: 0, blockedOverlaps: 0, forced: 0, seatArrivals: 0, seatLeaves: 0 };
    this.trail = new TrajectoryBuffer(this.o.recordRows ?? 400000);
    this.lastRec = -1;
    this.spawnClock = this.sources.map(() => 0);
    // Seats (benches, picnic tables, bus shelters) and standing spots at bus stops, each with
    // the nearest node of the walking graph (within 30 m) to arrive from and leave to.
    this.seats = (this.T.seats ?? []).map(s => ({ ...s, occ: null, node: -1 }));
    this.idle = 0;
    const PN = this.T.ped?.nodes ?? [];
    for (const s of this.seats) {
      let bd = 900;
      for (let i = 0; i < PN.length; i += 3) { const d = (PN[i] - s.x) ** 2 + (PN[i + 1] - s.y) ** 2; if (d < bd) { bd = d; s.node = i / 3; } }
    }
    // Trams and trains (own random stream, so road traffic stays as it was for a seed).
    this.rail = this.o.vehicles && this.T.rail?.links?.length ? new RailSim(this.T.rail, { seed: this.o.seed, vehicleDensity: this.o.vehicleDensity }) : null;
    this.extAll = this.external ?? [];
    if (this.o.vehicles) this.seedVehicles();
    // Seeded road vehicles standing where a seeded train is (on a level crossing) go.
    if (this.rail) {
      this.rail.updateCars();
      for (const c of this.rail.cars) {
        const cc = Math.cos(c.yaw), cs = Math.sin(c.yaw);
        for (const v of [...this.vehicles]) {
          const dx = v.x - c.x, dy = v.y - c.y;
          if (Math.abs(dx * cc + dy * cs) < c.L / 2 + v.L / 2 && Math.abs(-dx * cs + dy * cc) < c.W / 2 + v.W / 2) this.removeVehicle(v);
        }
      }
    }
    if (this.o.peds) this.seedPeds();
    // Warm-up: let queues and platoons form before the first frame.
    const rec = this.o.record;
    this.o.record = false;
    for (let i = 0; i < (this.o.warmup ?? 30) / DT; i++) this.tick();
    this.o.record = rec;
    this.t = 0;
    this.trail.clear();
  }

  // ---------- signals ----------
  updateSignals() {
    this.T.ctrls.forEach((c, i) => {
      let tc = (this.t + c.offset) % c.cycle;
      let k = 0;
      while (k < c.phases.length - 1 && tc >= c.phases[k].d) { tc -= c.phases[k].d; k++; }
      this.ctrlState[i].ph = k; this.ctrlState[i].into = tc;
    });
  }
  vState(c, g) { const C = this.T.ctrls[c]; return C.phases[this.ctrlState[c].ph].v[g] ?? 0; }
  pState(c, g) { const C = this.T.ctrls[c]; return C.phases[this.ctrlState[c].ph].p?.[g] ?? 0; }
  pGreenLeft(c, g) {
    const C = this.T.ctrls[c], st = this.ctrlState[c];
    let k = st.ph, left = C.phases[k].d - st.into, n = 0;
    if ((C.phases[k].p?.[g] ?? 0) !== 2) return 0;
    while (n++ < C.phases.length) { k = (k + 1) % C.phases.length; if ((C.phases[k].p?.[g] ?? 0) !== 2) break; left += C.phases[k].d; }
    return left;
  }
  // Lamp state of a rendered head: vehicles 0 red, 1 red-amber, 2 green, 3 amber; pedestrians 0 / 2.
  headState(h) { return h.ped ? this.pState(h.c, h.g) : this.vState(h.c, h.g); }

  // ---------- main loop ----------
  step(dtReal) {
    this.acc += dtReal;
    let n = 0;
    while (this.acc >= DT && n < 40) { this.tick(); this.acc -= DT; n++; }
    if (n >= 40) this.acc = 0;
    return n;
  }
  get alpha() { return Math.min(1, this.acc / DT); }

  tick() {
    this.updateSignals();
    if (this.focus) this.focusStep();
    if (this.o.vehicles) {
      if (this.rail) this.rail.step(DT, this);
      this.extAll = this.rail ? this.external.concat(this.rail.obstacles) : this.external;
      this.spawnVehicles();
      for (const v of this.vehicles) this.decide(v);
      for (const v of [...this.vehicles]) this.move(v);
    }
    if (this.o.peds) this.stepPeds();
    this.t += DT;
    if (this.o.record && this.t - this.lastRec >= 0.1 - 1e-6) { this.record(); this.lastRec = this.t; }
  }

  // ---------- focus (free roam) ----------
  // Simulate only a disc of radius r around (x, y). Agents beyond r + 25 m are dropped; new
  // ones appear between rIn (the edge of the view) and r at the seeding densities, so the
  // disc stays populated as it moves. A jump (teleport) reseeds the whole disc. r <= 0: the
  // whole network, as before.
  setFocus(x, y, r, rIn = 0) {
    if (!(r > 0)) { this.focus = null; return; }
    const F = this.focus;
    const jump = !!F && (Math.hypot(x - F.x, y - F.y) > Math.max(60, r * 0.5) || F.r !== r);
    const ri = Math.max(0, Math.min(Math.ceil(rIn / 10) * 10, r - 30));
    if (F && !jump) { F.x = x; F.y = y; F.rIn = ri; return; }
    this.focus = { x, y, r, rIn: ri, acc: 0, walk: null };
    if (this.vehicles) this.refocus = true;      // not while constructing: reset() seeds the disc
  }
  inFocus(x, y, band = false) {
    const F = this.focus;
    if (!F) return true;
    const d2 = (x - F.x) ** 2 + (y - F.y) ** 2;
    return d2 <= F.r * F.r && (!band || d2 >= F.rIn * F.rIn);
  }
  // Points every ~10 m along a lane (x, y, s), with a bounding circle.
  laneSmp(L) {
    const C = this._laneSmp ??= [];
    if (C[L.id]) return C[L.id];
    const n = Math.max(1, Math.round(L.len / 10)), pts = new Float32Array(n * 3), a = {};
    let cx = 0, cy = 0;
    for (let i = 0; i < n; i++) {
      const s = ((i + 0.5) * L.len) / n;
      posAt(L.pts, L.cum, s, a);
      pts[i * 3] = a.x; pts[i * 3 + 1] = a.y; pts[i * 3 + 2] = s;
      cx += a.x / n; cy += a.y / n;
    }
    let rad = 0;
    for (let i = 0; i < n; i++) rad = Math.max(rad, Math.hypot(pts[i * 3] - cx, pts[i * 3 + 1] - cy));
    return (C[L.id] = { pts, cx, cy, rad: rad + L.len / n, step: L.len / n });
  }
  laneNear(L) { const S = this.laneSmp(L), F = this.focus; return Math.hypot(S.cx - F.x, S.cy - F.y) - S.rad <= F.r; }
  // Walking links inside the disc and in the spawn band, as sample positions every ~5 m.
  focusWalk() {
    const F = this.focus, W = F.walk;
    if (W && Math.hypot(F.x - W.x, F.y - W.y) < 15 && W.rIn === F.rIn) return W;
    const G = this.T.ped, r2 = F.r * F.r, ri2 = F.rIn * F.rIn;
    if (!this._pedSmp) {
      this._pedSmp = G.links.map((l, li) => {
        if (l.cw >= 0) return null;
        const n = Math.max(1, Math.round(l.len / 5)), pts = new Float32Array(n * 3), c = this.pedCum[li];
        let cx = 0, cy = 0;
        for (let i = 0; i < n; i++) {
          const q = ((i + 0.5) * l.len) / n, a = posAt(l.pts, c, q, {});
          pts[i * 3] = a.x; pts[i * 3 + 1] = a.y; pts[i * 3 + 2] = q; cx += a.x / n; cy += a.y / n;
        }
        let rad = 0;
        for (let i = 0; i < n; i++) rad = Math.max(rad, Math.hypot(pts[i * 3] - cx, pts[i * 3 + 1] - cy));
        return { pts, cx, cy, rad: rad + l.len / n, step: l.len / n };
      });
    }
    const out = { x: F.x, y: F.y, rIn: F.rIn, disc: [], band: [], discN: 0, bandN: 0, len: 0, bandLen: 0 };
    this._pedSmp.forEach((S, li) => {
      if (!S || Math.hypot(S.cx - F.x, S.cy - F.y) - S.rad > F.r) return;
      let qd = null, qb = null;
      for (let i = 0; i < S.pts.length; i += 3) {
        const d2 = (S.pts[i] - F.x) ** 2 + (S.pts[i + 1] - F.y) ** 2;
        if (d2 > r2) continue;
        (qd ??= []).push(S.pts[i + 2]);
        if (d2 >= ri2) (qb ??= []).push(S.pts[i + 2]);
      }
      if (qd) { out.disc.push({ li, qs: qd }); out.discN += qd.length; out.len += qd.length * S.step; }
      if (qb) { out.band.push({ li, qs: qb }); out.bandN += qb.length; out.bandLen += qb.length * S.step; }
    });
    return (F.walk = out);
  }
  focusStep() {
    const F = this.focus;
    if (this.refocus) {
      this.refocus = false;
      this.dropFar(0);
      if (this.o.vehicles) this.seedVehicles();
      if (this.o.peds) this.seedPeds();
      return;
    }
    F.acc += DT;
    if (F.acc < 0.5) return;
    F.acc = 0;
    this.dropFar(25);
    if (this.o.vehicles) this.refillVehicles();
    if (this.o.peds) this.refillPeds();
  }
  // The band is topped up to the walking density at once (the disc moves with a driving
  // player faster than the trickle of newcomers), and seats entering it get their sitters.
  refillPeds() {
    const F = this.focus, W = this.focusWalk(), r2 = F.r * F.r, ri2 = F.rIn * F.rIn;
    const all = this.o.pedDensity * this.walkLen / 30, cap = Math.min(1, (this.o.maxPeds ?? 1500) / Math.max(all, 1));
    let have = 0;
    for (const p of this.peds) {
      if (p.seat) continue;
      const d2 = (p.x - F.x) ** 2 + (p.y - F.y) ** 2;
      if (d2 <= r2 && d2 >= ri2) have++;
    }
    const want = Math.round((this.o.pedDensity * W.bandLen / 30) * cap);
    for (let i = Math.min(80, want - have); i > 0; i--) this.spawnPed(false);
    for (const s of this.seats) {
      const d2 = (s.x - F.x) ** 2 + (s.y - F.y) ** 2, band = d2 <= r2 && d2 >= ri2;
      if (band && !s.band && !s.occ && this.rng() < Math.min(0.9, (SEAT_OCC[s.kind] ?? 0.3) * this.o.pedDensity)) this.spawnIdler(s, true);
      s.band = band;
    }
  }
  dropFar(margin) {
    const F = this.focus, R2 = (F.r + margin) ** 2;
    for (const v of [...this.vehicles]) if ((v.x - F.x) ** 2 + (v.y - F.y) ** 2 > R2) this.removeVehicle(v);
    for (const p of [...this.peds]) if ((p.x - F.x) ** 2 + (p.y - F.y) ** 2 > R2) this.removePed(p);
  }
  // Lanes in the band below their seeding density get a vehicle now and then.
  refillVehicles() {
    const F = this.focus;
    if (this.o.vehicleDensity <= 0 || this.vehicles.length >= (this.o.maxVehicles ?? 1200)) return;
    const r2 = F.r * F.r, ri2 = F.rIn * F.rIn, at = this._refAt ??= {};
    for (const L of this.P) {
      if (L.kind !== 'lane' || L.bus || !this.laneNear(L)) continue;
      const S = this.laneSmp(L), P = S.pts;
      let nb = 0;
      for (let i = 0; i < P.length; i += 3) { const d2 = (P[i] - F.x) ** 2 + (P[i + 1] - F.y) ** 2; if (d2 <= r2 && d2 >= ri2) nb++; }
      if (!nb) continue;
      let have = 0;
      for (const u of this.occ[L.id]) { const d2 = (u.x - F.x) ** 2 + (u.y - F.y) ** 2; if (d2 <= r2 && d2 >= ri2) have++; }
      const deficit = this.laneDensity(L) * nb * S.step - have;
      if (deficit <= 0 || this.rng() > Math.min(1, deficit) * 0.5) continue;
      // A random band sample on this lane, clear of other vehicles and of obstacles.
      let pick = Math.floor(this.rng() * nb), s = -1;
      for (let i = 0; i < P.length; i += 3) {
        const d2 = (P[i] - F.x) ** 2 + (P[i + 1] - F.y) ** 2;
        if (d2 <= r2 && d2 >= ri2 && pick-- === 0) { s = P[i + 2] + (this.rng() - 0.5) * S.step * 0.8; break; }
      }
      if (s < 6 || s > L.len - 1) continue;
      if (!this.occ[L.id].every(u => Math.abs(u.s - s) > u.L + 9)) continue;
      posAt(L.pts, L.cum, s, at);
      if (this.extAll.some(o => Math.abs(o.x - at.x) < 12 && Math.abs(o.y - at.y) < 12)) continue;
      const v = this.makeVehicle(this.pickType(L), L.id, s);
      v.v = Math.min(L.vmax * v.f, 8 + this.rng() * 6);
      if (L.sig && L.stopS >= s) v.v = Math.min(v.v, Math.sqrt(2 * 2.5 * Math.max(0, L.stopS - s - 1)));
    }
  }

  // ---------- vehicles ----------
  pickType(L) {
    const r = this.rng();
    if (L.rank >= 6 && r < 0.04) return 'bus';
    if (L.rank >= 5 && r < 0.10) return 'truck';
    if (r < 0.22) return 'van';
    return 'car';
  }
  makeVehicle(type, link, s) {
    const ty = VEHICLE_TYPES[type];
    const L = ty.L[0] + (ty.L[1] - ty.L[0]) * this.rng();
    const v = {
      id: this.nextId++, type, L, W: ty.W, H: ty.H, ty,
      f: 0.9 + 0.22 * this.rng(),
      color: type === 'bus' ? 0xd8b21e : type === 'truck' ? [0xf2f2f2, 0x8a1d1d, 0x2d4f8a, 0x4a5a4a][Math.floor(this.rng() * 4)] : CAR_COLOURS[Math.floor(this.rng() * CAR_COLOURS.length)],
      link, s, v: 0, a: 0, odo: s, route: [], back: [], commit: new Set(), held: [],
      ent: new Map(), stopped: -1, wait: 0, gapLead: Infinity,
      age: 0, out: 0, x: 0, y: 0, h: 0, yaw: 0, pitch: 0, px: 0, py: 0, ph: 0, pyaw: 0, ppitch: 0, brake: 0,
    };
    this.vehicles.push(v);
    this.occ[link].push(v);
    this.plan(v);
    this.pose(v); this.pose(v);
    this.metrics.spawned++;
    return v;
  }
  removeVehicle(v) {
    this.releaseAll(v);
    const o = this.occ[v.link], i = o.indexOf(v);
    if (i >= 0) o.splice(i, 1);
    const k = this.vehicles.indexOf(v);
    if (k >= 0) this.vehicles.splice(k, 1);
  }

  seedVehicles() {
    const dens = this.o.vehicleDensity;
    if (dens <= 0) return;
    const at = this._seedAt ??= {};
    for (const L of this.P) {
      if (L.kind !== 'lane' || L.bus) continue;
      if (this.focus && !this.laneNear(L)) continue;
      const k = this.laneDensity(L);
      let s = L.len - this.rng() / k;
      while (s > 6) {
        const type = this.pickType(L);
        const rearOk = this.occ[L.id].every(u => Math.abs(u.s - s) > u.L + 9) &&
          (!this.focus || (posAt(L.pts, L.cum, s, at), this.inFocus(at.x, at.y)));
        if (rearOk) {
          const v = this.makeVehicle(type, L.id, s);
          v.v = Math.min(L.vmax * v.f, 8 + this.rng() * 6);
          // Seeded just before a signal: slow enough to stop at the line if it shows red.
          if (L.sig && L.stopS >= s) v.v = Math.min(v.v, Math.sqrt(2 * 2.5 * Math.max(0, L.stopS - s - 1)));
        }
        s -= Math.max(14, -Math.log(1 - this.rng()) / k);
      }
    }
  }
  // Equilibrium density (veh/m) from the class flow (veh/s per lane) over a typical speed.
  laneDensity(L) {
    const q = (L.rank >= 9 ? 0.3 : L.rank >= 8 ? 0.16 : L.rank >= 7 ? 0.12 : L.rank >= 6 ? 0.08 : L.rank >= 5 ? 0.05 : L.rank >= 4 ? 0.03 : 0.01) * this.o.vehicleDensity;
    return (q / Math.max(L.vmax * 0.8, 4)) * (this.focus ? FOCUS_VEH : 1);
  }
  spawnVehicles() {
    const dens = this.o.vehicleDensity;
    if (dens <= 0 || this.vehicles.length >= (this.o.maxVehicles ?? 1200)) return;
    for (const L of this.sources) {
      if (this.focus && !this.inFocus(L.pts[0], L.pts[1])) continue;     // map edge far from the player
      if (this.rng() > L.source * dens * DT) continue;
      const type = this.pickType(L);
      const ty = VEHICLE_TYPES[type];
      const { rear, lead } = this.laneRear(L);
      if (rear < ty.L[1] + 4) continue;
      // Not into an obstacle at the lane start (a train or closed gate where a road ends at the track).
      const x0 = L.pts[0], y0 = L.pts[1];
      if (this.extAll.some(o => Math.abs(o.x - x0) < 30 && Math.abs(o.y - y0) < 30 && Math.hypot(o.x - x0, o.y - y0) < (o.L ?? 4) / 2 + 8)) continue;
      const v = this.makeVehicle(type, L.id, Math.min(ty.L[0], L.len - 0.1));
      v.v = Math.min(L.vmax * v.f, lead ? lead.v + 2 : L.vmax * v.f);
    }
  }

  // Rear-most occupied position in lane coordinates, including vehicles that have moved on
  // to the following links but still reach back onto the lane.
  laneRear(L) {
    let rear = Infinity, lead = null;
    const visit = (id, off, depth) => {
      for (const u of this.occ[id]) if (off + u.s - u.L < rear) { rear = off + u.s - u.L; lead = u; }
      if (depth < 2 && off + this.P[id].len < 14) for (const n of this.P[id].next) visit(n, off + this.P[id].len, depth + 1);
    };
    visit(L.id, 0, 0);
    return { rear, lead };
  }

  // Route: alternate lanes and connectors, a few links ahead.
  plan(v, avoid = -1) {
    let last = v.route.length ? v.route[v.route.length - 1] : v.link;
    let guard = 0;
    while (v.route.length < 4 && guard++ < 8) {
      const X = this.P[last];
      if (!X.next.length) break;
      let nxt;
      if (X.kind === 'conn') nxt = X.next[0];
      else {
        let cand = X.next.filter(id => v.type === 'bus' || !this.P[id].busOnly);
        if (cand.length > 1 && cand.includes(avoid)) cand = cand.filter(id => id !== avoid);
        if (!cand.length) break;
        const w = cand.map(id => {
          const C = this.P[id];
          let x = C.turn === 'S' ? 0.55 : 0.22;
          if (v.type === 'bus' && C.busOnly) x *= 3;
          const D = this.P[C.dst];
          if (D.sink === 2) x *= 0.3;
          if ((v.type === 'truck' || v.type === 'bus') && D.rank < 4) x *= 0.1;
          // Drivers avoid exits that are backed up (keeps closed loops from filling up).
          let used = 0;
          for (const u of this.occ[D.id]) used += u.L + 2;
          return x * (0.04 + Math.max(0, 1 - used / Math.max(D.len, 1)));
        });
        let r = this.rng() * w.reduce((a, b) => a + b, 0), k = 0;
        while (k < w.length - 1 && (r -= w[k]) > 0) k++;
        nxt = cand[k];
      }
      v.route.push(nxt);
      last = nxt;
    }
  }

  // Seconds to cover d from speed v0 with acceleration a (capped at vmax).
  etaOf(v, d) {
    if (d <= 0) return 0;
    if (v.v > 2) return d / v.v;
    const a = v.ty.a;
    return (-v.v + Math.sqrt(v.v * v.v + 2 * a * d)) / a;
  }

  // Remaining time until vehicle u's rear passes arclength b1 on connector D.
  clearTime(u, D, b1) {
    let rem;
    if (u.link === D.id) rem = b1 - (u.s - u.L);
    else if (u.route[0] === D.id) rem = (this.P[u.link].len - u.s) + b1 + u.L;
    else if (u.back[0] === D.id) rem = b1 - (D.len + u.s - u.L);
    else return 0;
    if (rem <= 0) return 0;
    if (u.v < 0.5 && u.a < 0.3) return 60 + rem;          // standing: no clearance in sight
    if (u.v > 2) return rem / u.v;
    const a = Math.max(u.a, 0.5);
    return (-u.v + Math.sqrt(u.v * u.v + 2 * a * rem)) / a;
  }

  heldBySignal(u, S) {
    if (!S.sig) return false;
    const st = this.vState(S.sig.c, S.sig.g);
    if (st === 0 || st === 1) return !u.commit.has(S.id * 16 + 15);
    if (st === 3) return !u.commit.has(S.id * 16 + 15) && (S.len - u.s) > u.v * u.v / (2 * A_DILEMMA) + 0.6;
    return false;
  }

  // Can v use conflict zone ci of connector C, being dz metres before the zone start?
  zoneFree(v, C, ci, dz, relaxed) {
    if (this.claims[C.id][ci].has(v)) return true;
    const cf = C.conflicts[ci];
    const D = this.P[cf.p];
    const tMe = this.etaOf(v, dz);
    const tClearMe = this.etaOf(v, dz + (cf.a1 - cf.a0) + v.L + 1);
    if (D.kind === 'lane') return this.laneZoneFree(v, cf, D, tClearMe, relaxed);
    const held = this.claims[D.id][cf.m];
    for (const u of held) {
      if (u === v) continue;
      if (this.desperate && u.wait > 20) continue;
      if (tMe < this.clearTime(u, D, cf.b1) + 1.5) { this.zwhy = 'claimed'; return false; }
    }
    this.zwhy = 'yield';
    if (cf.y && !cf.sig) {
      const margin = relaxed ? 0.3 : 1.2;
      for (const u of this.occ[D.id]) {
        if (u === v || held.has(u) || u.s - u.L > cf.b1) continue;
        const d = cf.b0 - u.s;
        if (d < -0.5) return false;
        if (u.v < 0.3 && d > 3) continue;
        if (d / Math.max(u.v, 0.5) < tClearMe + margin) return false;
      }
      const S = this.P[D.src];
      for (const u of this.occ[S.id]) {
        if (u.route[0] !== D.id || u === v) continue;
        const d = S.len - u.s + cf.b0;
        if (d > 70) continue;
        if (u.v < 0.5 && d > 3) continue;
        if (this.heldBySignal(u, S)) continue;
        if (S.ctl === 'stop' && u.stopped !== S.id && d > 2) continue;
        if (d / Math.max(u.v, 0.5) < tClearMe + margin) return false;
      }
    }
    return true;
  }
  // Zone over another lane: lane traffic has priority.
  laneZoneFree(v, cf, D, tClearMe, relaxed) {
    this.zwhy = 'yield';
    const margin = relaxed ? 0.3 : 1.2;
    const ok = (u, d) => (u.v < 0.3 && d > 3) || d / Math.max(u.v, 0.5) >= tClearMe + margin;
    for (const u of this.occ[D.id]) {
      if (u === v || u.s - u.L > cf.b1 + 0.5) continue;
      const d = cf.b0 - u.s;
      if (d < -0.5 || !ok(u, d)) return false;
    }
    for (const K of D.prev) {
      const X = this.P[K];
      for (const u of this.occ[K]) {
        if (u === v) continue;
        const d = X.len - u.s + cf.b0;
        if (d < 70 && !ok(u, d)) return false;
      }
      if (X.kind !== 'conn') continue;
      const S = this.P[X.src];
      for (const u of this.occ[S.id]) {
        if (u === v || u.route[0] !== K) continue;
        const d = S.len - u.s + X.len + cf.b0;
        if (d < 70 && !this.heldBySignal(u, S) && !ok(u, d)) return false;
      }
    }
    return true;
  }

  claim(v, C, ci, odoStart) {
    if (this.claims[C.id][ci].has(v)) return;
    this.claims[C.id][ci].add(v);
    v.held.push({ p: C.id, ci, start: odoStart + C.conflicts[ci].a0, end: odoStart + C.conflicts[ci].a1, seq: ++this.seq });
  }
  // Gap to the nearest external obstacle whose outline reaches into this vehicle's path.
  externalGap(v, look) {
    let best = Infinity;
    for (const o of this.extAll) {
      if (Math.abs(o.x - v.x) > look + 15 || Math.abs(o.y - v.y) > look + 15) continue;
      if (o.h != null && Math.abs(o.h - v.h) > 3) continue;
      // A closed level crossing does not hold vehicles that are already on it (body inside the
      // gate box, not just touching its edge after stopping there).
      if (o.gate && Math.abs((v.x - o.x) * Math.sin(o.yaw) - (v.y - o.y) * Math.cos(o.yaw)) < o.W / 2 + v.L / 2 - 0.3 && Math.abs((v.x - o.x) * Math.cos(o.yaw) + (v.y - o.y) * Math.sin(o.yaw)) < o.L / 2 + v.W) continue;
      // An oncoming tram on street track passes alongside unless the vehicle is on the track.
      if (o.rail && Math.cos(o.yaw - v.yaw) < -0.5 && Math.abs((v.x - o.x) * Math.sin(o.yaw) - (v.y - o.y) * Math.cos(o.yaw)) > 0.9) continue;
      // Sample points over the outline (every ~1.5 m along long obstacles: gates, rail cars).
      const c = Math.cos(o.yaw), s = Math.sin(o.yaw), l = o.L / 2, w = o.W / 2;
      const nA = Math.max(3, Math.ceil(o.L / 1.5) + 1), nB = Math.max(3, Math.ceil(o.W / 1.5) + 1), pts = [];
      for (let i = 0; i < nA; i++) for (let j = 0; j < nB; j++) {
        if (i > 0 && i < nA - 1 && j > 0 && j < nB - 1 && j !== (nB >> 1)) continue;
        const a = -l + (2 * l * i) / (nA - 1), b = -w + (2 * w * j) / (nB - 1);
        pts.push([o.x + a * c - b * s, o.y + a * s + b * c]);
      }
      let base = -v.s;
      for (let k = -1; k < v.route.length && base < look; k++) {
        const X = this.P[k < 0 ? v.link : v.route[k]];
        const Q = X.pts, cum = X.cum;
        for (let i = 0; i < cum.length - 1; i++) {
          const s0 = base + cum[i];
          if (s0 > look) break;
          if (base + cum[i + 1] < 0) continue;
          const ax = Q[i * 3], ay = Q[i * 3 + 1], dx = Q[i * 3 + 3] - ax, dy = Q[i * 3 + 4] - ay;
          const l2 = dx * dx + dy * dy || 1e-9;
          for (const [px, py] of pts) {
            const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
            const qx = ax + dx * t - px, qy = ay + dy * t - py;
            if (qx * qx + qy * qy > (v.W / 2 + 0.35) ** 2) continue;
            const along = s0 + t * Math.sqrt(l2);
            if (along > 0.2 && along < best) best = along;
          }
        }
        base += X.len;
      }
    }
    return best - 0.2;
  }

  // Physical safety: a zone ahead that another vehicle's body is in (whatever the claims say).
  occupied(v, look) {
    const P = this.P;
    let base = -v.s, stop = Infinity;
    const desperate = this.isDesperate(v);
    for (let k = -1; k < v.route.length && base < look; k++) {
      const C = P[k < 0 ? v.link : v.route[k]];
      if (C.conflicts.length) {
        for (const cf of C.conflicts) {
          const dz = base + cf.a0;
          if (dz < 0.3 || dz > look || dz - 1.2 > stop) continue;
          const D = P[cf.p];
          const inZone = (u, s) => s > cf.b0 - 0.5 && s - u.L < cf.b1 + 0.5;
          let hit = false;
          const blocks = u => u !== v && !(desperate && u.wait > 20);
          for (const u of this.occ[D.id]) if (blocks(u) && inZone(u, u.s)) { hit = true; break; }
          if (!hit) for (const n of D.next) for (const u of this.occ[n]) if (blocks(u) && u.s - u.L < 0 && inZone(u, D.len + u.s)) { hit = true; break; }
          if (hit) stop = Math.min(stop, dz - 1.2);
        }
      }
      base += C.len;
    }
    return stop;
  }

  // Holders of conflicting zones that claimed earlier keep precedence: a later holder that
  // would arrive before they clear stops in front of its zone. Returns the stop distance.
  holdBack(v) {
    let stop = Infinity;
    for (const h of v.held) {
      const dz = h.start - v.odo;
      if (dz < 0.5) continue;                       // already in (or at) the zone
      if (this.isDesperate(v)) continue;
      const C = this.P[h.p], cf = C.conflicts[h.ci], D = this.P[cf.p];
      if (D.kind !== 'conn') continue;
      const tMe = this.etaOf(v, dz);
      for (const u of this.claims[D.id][cf.m]) {
        if (u === v) continue;
        const hu = u.held.find(x => x.p === D.id && x.ci === cf.m);
        if (!hu || hu.seq > h.seq) continue;
        if (tMe < this.clearTime(u, D, cf.b1) + 1.0) { stop = Math.min(stop, dz - 1.2); break; }
      }
    }
    return stop;
  }
  releaseAll(v) {
    for (const h of v.held) this.claims[h.p][h.ci].delete(v);
    v.held.length = 0;
  }

  // Entry decision for connector C (front dLine before the stop line, dStart before C's start).
  tryEnter(v, C, dStart) {
    const ent = v.ent.get(C.id);
    const relaxed = v.wait > 25;
    this.desperate = this.isDesperate(v);   // gridlock breaker: standing claim holders are ignored
    // Do not block the box: room behind the last vehicle on the way out.
    if (!ent && dStart > 0 && C.junction != null && this.P[C.src].junction != null && this.exitSpace(v, C) < v.L + 3) {
      // Blocked exit for a while: try another turn at this junction.
      if (v.wait > 8 && v.route[0] === C.id && this.t - (v.rerouted ?? -99) > 15) v.reroute = C.id;
      return { ok: false, waitS: -1, why: 'box' };
    }
    const odoStart = v.odo + dStart;
    const got = [];
    for (let k = ent ? ent.k : 0; k < C.zorder.length; k++) {
      const ci = C.zorder[k], cf = C.conflicts[ci];
      if (this.zoneFree(v, C, ci, dStart + cf.a0, relaxed)) { got.push(ci); continue; }
      const waitS = cf.a0 - 1.2;
      // Already inside: take what is free and wait in front of the blocked zone.
      // Not yet inside: roll in and wait (a turn across oncoming traffic) only when the
      // blocker is approaching traffic, never another vehicle's claim.
      if (ent || (this.zwhy === 'yield' && waitS >= Math.max(4, v.L * 0.6))) {
        for (const g of got) this.claim(v, C, g, odoStart);
        v.ent.set(C.id, { k, wait: waitS });
        return { ok: false, waitS, why: this.zwhy };
      }
      return { ok: false, waitS: -1, why: this.zwhy };
    }
    for (const g of got) this.claim(v, C, g, odoStart);
    v.ent.set(C.id, { k: C.zorder.length, wait: Infinity });
    if (this.desperate && !v.forced) { v.forced = 1; this.metrics.forced++; }
    return { ok: true };
  }

  // Staggered by id so that one vehicle of a deadlocked group moves first.
  isDesperate(v) { return v.wait > 60 + (v.id % 13) * 3; }

  // Free length on the way out of connector C (exit lane and beyond, along the route).
  exitSpace(v, C) {
    const k = v.route.indexOf(C.id);
    const T = this.P[C.dst];
    let merging = 0;
    for (const D of T.prev) if (D !== C.id) for (const u of this.occ[D]) merging += u.L + 2;
    const ids = [T.id, ...(k >= 0 ? v.route.slice(k + 2) : [])];
    let space = 0;
    for (const id of ids) {
      let rear = Infinity, slow = true;
      for (const u of this.occ[id]) if (u.s - u.L < rear) { rear = u.s - u.L; slow = u.v < 3; }
      if (rear < Infinity) return slow ? space + rear - merging : Infinity;
      space += this.P[id].len;
      if (space - merging > v.L + 8) return Infinity;
    }
    return Infinity;
  }

  sigStop(v, c, g, d, key) {
    const st = this.vState(c, g);
    if (v.commit.has(key)) return false;
    if (st === 2) { if (d < Math.max(3, v.v * 0.6)) v.commit.add(key); return false; }
    if (st === 3 && d < v.v * v.v / (2 * A_DILEMMA) + 0.6) { v.commit.add(key); return false; }
    return d > -1.5;
  }

  cwBlocked(v, X, c, d, turnedIn) {
    const cw = this.T.crosswalks[c.cw];
    const lo = c.q - c.hw - PED_MARGIN, hi = c.q + c.hw + PED_MARGIN;
    for (const p of this.pedOn[c.cw]) {
      const q1 = p.q + p.dir * p.v * PED_LOOK;
      const a = Math.min(p.q, q1) - 0.3, b = Math.max(p.q, q1) + 0.3;
      if (b >= lo && a <= hi) {
        // Already past the lane and walking away: no conflict.
        if ((p.dir > 0 && p.q > hi) || (p.dir < 0 && p.q < lo)) continue;
        return true;
      }
    }
    const waiting = this.pedWait[c.cw];
    if (waiting.length) {
      let yieldTo = cw.kind === 'zebra';
      if (turnedIn && (cw.kind === 'plain_arm' || (cw.kind === 'signal' && cw.ctl && this.pState(cw.ctl.c, cw.ctl.g) === 2))) yieldTo = true;
      if (yieldTo && (v.v < 1 || (d > 0.5 && v.v * v.v / (2 * d) < 3.0))) return true;
    }
    return false;
  }

  decide(v) {
    const P = this.P, ty = v.ty;
    if (v.reroute != null) {
      const avoid = v.reroute;
      v.reroute = null; v.rerouted = this.t;
      v.route.length = 0;
      this.plan(v, avoid);
    }
    if (v.route.length < 3) this.plan(v);
    const look = Math.max(45, v.v * v.v / (2 * B_COMF) + 20);
    const decideAt = v.v * v.v / (2 * 2.2) + 10;
    let base = -v.s;
    let gap = Infinity, vl = 0;
    let stop = Infinity;
    let vAllow = P[v.link].vmax * v.f;
    let prevTurn = null, why = null;
    const k0 = v.link;
    for (let k = -1; k < v.route.length && base < look; k++) {
      const X = P[k < 0 ? k0 : v.route[k]];
      const nextId = v.route[k + 1];
      const next = nextId != null ? P[nextId] : null;
      if (k >= 0) vAllow = Math.min(vAllow, Math.sqrt((X.vmax * v.f) ** 2 + 2 * B_COMF * Math.max(0, base)));
      if (X.vc) {
        const vc = X.vc, cum = X.cum;
        for (let i = 0; i < vc.length; i++) {
          const d = base + cum[i];
          if (d > look) break;
          if (d < -v.L) continue;
          const lim = vc[i] * (0.9 + 0.2 * (v.f - 0.9) / 0.22);
          vAllow = Math.min(vAllow, d <= 0 ? lim : Math.sqrt(lim * lim + 2 * B_COMF * d));
        }
      }
      // Leaders on X, and on sibling links whose rear is still at X's end.
      for (const u of this.occ[X.id]) {
        if (u === v || (k < 0 && u.s <= v.s)) continue;
        const g = base + u.s - u.L;
        if (g < gap) { gap = g; vl = u.v; }
      }
      if (X.kind === 'lane' && X.next.length > 1) {
        const nx = next ? this.P[nextId] : null;
        for (const nid of X.next) {
          if (nid === nextId) continue;
          const div = nx?.sib?.find(x => x.id === nid)?.div ?? 0;
          for (const u of this.occ[nid]) {
            if (u.s - u.L >= div) continue;
            const g = base + X.len + u.s - u.L;
            if (g < gap && g > -u.L) { gap = g; vl = u.v; }
          }
        }
      } else if (X.kind === 'conn' && X.sib.length) {
        const myS = k < 0 ? v.s : -Infinity;
        for (const sb of X.sib) for (const u of this.occ[sb.id]) {
          if (u.s - u.L >= sb.div || u.s <= myS) continue;
          const g = base + u.s - u.L;
          if (g < gap) { gap = g; vl = u.v; }
        }
      }
      if (X.kind === 'lane') {
        X.stops.forEach((st, i) => {
          const d = base + st.s;
          if (d > -1.5 && d < look && this.sigStop(v, st.c, st.g, d, X.id * 16 + i)) { if (d < stop) why = 'signal'; stop = Math.min(stop, Math.max(d, 0)); }
        });
        for (const c of X.cws) {
          const d = base + c.s - c.w / 2 - 1.2;
          if (d > -0.8 && d < look && this.cwBlocked(v, X, c, d, k >= 0 ? prevTurn : v.turnedIn)) { if (d < stop) why = 'crosswalk'; stop = Math.min(stop, Math.max(d, 0)); }
        }
        if (next && next.kind === 'conn') {
          const d = base + X.stopS;
          const dStart = base + X.len;
          const undecided = k < 0 && !v.ent.has(next.id) && next.zorder.length > 0;
          if ((d > -1.5 || undecided) && d < look) {
            if (d > -1.5 && X.sig && this.sigStop(v, X.sig.c, X.sig.g, d, X.id * 16 + 15)) { if (d < stop) why = 'signal'; stop = Math.min(stop, Math.max(d, 0)); }
            else if ((v.ent.get(next.id)?.k ?? -1) < next.zorder.length) {
              if (X.ctl === 'stop' && v.stopped !== X.id) {
                if (d < stop) why = 'stopsign';
                stop = Math.min(stop, Math.max(d, 0));
                if (v.v < 0.3 && d < 2) v.stopped = X.id;
              } else if ((d < decideAt && (gap > d - 1 || gap > 6) && stop > d - 3) || d <= -1.5) {
                const res = this.tryEnter(v, next, dStart);
                if (!res.ok) { const ds = res.waitS < 0 ? Math.max(d, 0) : dStart + res.waitS; if (ds < stop) why = res.why; stop = Math.min(stop, ds); }
              } else if (next.conflicts.length && X.ctl) {
                if (d < stop) why = 'approach';
                stop = Math.min(stop, Math.max(d, 0));
              }
            }
          }
        }
        if (!next && X.sink === 2) { if (base + X.len - 1 < stop) why = 'park'; stop = Math.min(stop, base + X.len - 1); }
      } else if (v.ent.has(X.id) && v.ent.get(X.id).k < X.zorder.length) {
        const res = this.tryEnter(v, X, base);
        if (!res.ok) { const ds = res.waitS < 0 ? Math.max(base, 0) : base + res.waitS; if (ds < stop) why = res.why + '-in'; stop = Math.min(stop, ds); }
      }
      prevTurn = X.kind === 'conn' && X.turn !== 'S';
      base += X.len;
    }
    if (this.extAll.length) {
      const g = this.externalGap(v, look);
      if (g < gap) { gap = g; vl = 0; }
    }
    if (v.held.length) { const hb = Math.max(0, this.holdBack(v)); if (hb < stop) why = 'holdback'; stop = Math.min(stop, hb); }
    const oc = this.occupied(v, look);
    if (oc < stop) { why = 'occupied'; stop = Math.max(0, oc); }
    // Held up well before a junction (crosswalk, queue): give the claims back for now.
    if (v.held.length && v.v < 1 && Math.min(stop, gap) < Infinity) {
      const hold = Math.min(stop, gap) + 3;
      const drop = new Set();
      for (const h of v.held) if (h.p !== v.link && h.start - v.odo > hold) drop.add(h.p);
      if (drop.size) {
        for (let i = v.held.length - 1; i >= 0; i--) {
          const h = v.held[i];
          if (drop.has(h.p)) { this.claims[h.p][h.ci].delete(v); v.held.splice(i, 1); }
        }
        for (const p of drop) v.ent.delete(p);
      }
    }
    v.why = gap < stop ? 'leader' : why;
    // IDM against the leader and the nearest stop point (a standing obstacle).
    const v0 = Math.max(0.5, vAllow);
    const free = 1 - Math.pow(v.v / v0, 4);
    const sStar = (s0, dv) => s0 + Math.max(0, v.v * ty.T + (v.v * dv) / (2 * Math.sqrt(ty.a * ty.b)));
    let a = ty.a * free;
    if (gap < Infinity) {
      const g = Math.max(gap, 0.05);
      a = Math.min(a, ty.a * (free - (sStar(ty.s0, v.v - vl) / g) ** 2));
    }
    if (stop < Infinity) {
      const g = Math.max(stop + 0.6, 0.05);
      a = Math.min(a, ty.a * (free - (sStar(0.6, v.v) / g) ** 2));
    }
    v.a = Math.max(-9, Math.min(a, ty.a));
    v.gapLead = gap;
    v.brake = v.a < -0.6 || (v.v < 0.3 && stop < 6) ? 1 : 0;
  }

  move(v) {
    const P = this.P;
    let vn = v.v + v.a * DT;
    let ds = vn < 0 ? (v.v * v.v) / (2 * Math.max(-v.a, 1e-6)) : (v.v + vn) / 2 * DT;
    if (vn < 0) vn = 0;
    // Hard limit: never into the leader.
    if (ds > v.gapLead - 0.3) { ds = Math.max(0, v.gapLead - 0.3); vn = Math.min(vn, ds / DT); this.metrics.blockedOverlaps += v.gapLead < 0 ? 1 : 0; }
    const X0 = P[v.link];
    // Red-light audit: crossing a signal stop line on red without a commitment.
    if (X0.sig && v.route[0] != null && v.s < X0.stopS && v.s + ds >= X0.stopS) {
      const st = this.vState(X0.sig.c, X0.sig.g);
      if ((st === 0 || st === 1) && !v.commit.has(X0.id * 16 + 15)) this.metrics.redEntries++;
    }
    v.v = vn; v.s += ds; v.odo += ds; v.age += DT;
    v.wait = vn < 0.3 ? v.wait + DT : 0;
    while (v.s >= P[v.link].len) {
      const X = P[v.link];
      if (!v.route.length) {
        this.metrics[X.sink === 2 ? 'parked' : 'exited']++;
        this.removeVehicle(v);
        return;
      }
      const o = this.occ[v.link];
      o.splice(o.indexOf(v), 1);
      v.s -= X.len;
      v.back.unshift(v.link); if (v.back.length > 3) v.back.pop();
      for (const key of [...v.commit]) if (Math.floor(key / 16) === X.id) v.commit.delete(key);
      v.turnedIn = X.kind === 'conn' && X.turn !== 'S';
      if (X.kind === 'conn') v.ent.delete(X.id);
      if (v.stopped === X.id) v.stopped = -1;
      v.link = v.route.shift();
      this.occ[v.link].push(v);
      if (v.route.length < 3) this.plan(v);
    }
    // Parking at an interior dead end: fade out once stopped near the end of the trip.
    const lastId = v.route.length ? v.route[v.route.length - 1] : v.link;
    if (v.v < 0.3 && P[lastId].sink === 2 && !P[lastId].next.length && v.route.length <= 2 &&
        (P[v.link].len - v.s) + v.route.reduce((a, id) => a + P[id].len, 0) < 3) {
      v.out += DT;
      if (v.out > 1.2) { this.metrics.parked++; this.removeVehicle(v); return; }
    }
    // Release claims behind the rear.
    if (v.held.length) {
      const rear = v.odo - v.L;
      for (let i = v.held.length - 1; i >= 0; i--) {
        const h = v.held[i];
        if (rear > h.end + 0.3) { this.claims[h.p][h.ci].delete(v); v.held.splice(i, 1); }
      }
    }
    // Stuck behind a gridlock for a long time: give up the junction claims and vanish.
    if (v.wait > 150) { this.metrics.forced++; this.removeVehicle(v); return; }
    this.pose(v);
  }

  // Pose from the front and rear points (rear may be on previous links).
  pose(v) {
    const P = this.P, a = this._a ??= {}, b = this._b ??= {};
    const X = P[v.link];
    posAt(X.pts, X.cum, v.s, a);
    let sr = v.s - v.L, link = X, k = 0;
    while (sr < 0 && k < v.back.length) { link = P[v.back[k++]]; sr += link.len; }
    posAt(link.pts, link.cum, sr, b);
    v.px = v.x; v.py = v.y; v.ph = v.h; v.pyaw = v.yaw; v.ppitch = v.pitch;
    v.x = (a.x + b.x) / 2; v.y = (a.y + b.y) / 2; v.h = (a.h + b.h) / 2;
    const dx = a.x - b.x, dy = a.y - b.y, l = Math.hypot(dx, dy);
    v.yaw = l > 0.1 ? Math.atan2(dy, dx) : Math.atan2(a.ty, a.tx);
    v.pitch = l > 0.1 ? Math.atan2(a.h - b.h, l) : 0;
    if (v.age === 0 || Math.abs(v.yaw - v.pyaw) > 3) { v.px = v.x; v.py = v.y; v.ph = v.h; v.pyaw = v.yaw; v.ppitch = v.pitch; }
  }

  // ---------- pedestrians ----------
  seedPeds() {
    const n = this.pedTarget() - (this.peds.length - this.idle);
    for (let i = 0; i < n; i++) this.spawnPed(true);
    for (const s of this.seats) {
      if (s.occ || (this.focus && !this.inFocus(s.x, s.y))) continue;
      if (this.rng() < Math.min(0.9, (SEAT_OCC[s.kind] ?? 0.3) * this.o.pedDensity)) this.spawnIdler(s, true);
    }
  }

  // ---------- sitting and waiting ----------
  // A pedestrian at a seat or a standing spot: walks there from the nearest walking-graph node
  // (state 5), sits (3) or waits standing (4) for a while, then walks back to the node (6) and
  // carries on as an ordinary walker. Spots without a node nearby fade in and out instead.
  spawnIdler(s, initial) {
    const N = this.T.ped.nodes;
    const p = {
      id: this.nextId++, link: -1, q: 0, dir: 1, v: 1.05 + 0.3 * this.rng(), off: 0, state: s.sit ? 3 : 4, wait: 0,
      life: Infinity, age: initial ? 1 + this.rng() * 60 : 0, out: 0, jay: false, lastCw: -1, lastCwT: -99,
      gait: this.rng() * 6.28, shirt: Math.floor(this.rng() * 8), size: 0.92 + 0.16 * this.rng(),
      x: s.x, y: s.y, h: s.h, yaw: s.yaw, px: s.x, py: s.y, ph: s.h, pyaw: s.yaw, scale: 1,
      seat: s, stay: s.kind === 'stop' ? 30 + 150 * this.rng() : 60 + 300 * this.rng(),
    };
    if (initial) p.stay *= this.rng();
    if (!initial && s.node >= 0) {
      p.state = 5; p.age = 1;
      p.x = p.px = N[s.node * 3]; p.y = p.py = N[s.node * 3 + 1]; p.h = p.ph = N[s.node * 3 + 2];
      p.yaw = p.pyaw = Math.atan2(s.y - p.y, s.x - p.x);
    }
    s.occ = p; this.idle++;
    this.peds.push(p);
    if (!initial) this.metrics.seatArrivals++;
    return p;
  }
  stepIdler(p) {
    const s = p.seat, N = this.T.ped.nodes;
    p.age += DT;
    p.px = p.x; p.py = p.y; p.ph = p.h; p.pyaw = p.yaw;
    if (p.out > 0) { p.out += DT; p.scale = Math.max(0, 1 - p.out / 0.8); if (p.out > 0.8) this.removePed(p); return; }
    p.scale = Math.min(1, p.age / 0.8);
    if (p.state === 5 || p.state === 6) {
      const tx = p.state === 5 ? s.x : N[s.node * 3], ty = p.state === 5 ? s.y : N[s.node * 3 + 1], th = p.state === 5 ? s.h : N[s.node * 3 + 2];
      if (p.fear > 0) p.fear -= DT;
      const dx = tx - p.x, dy = ty - p.y, d = Math.hypot(dx, dy), step = p.v * DT * (p.fear > 0 ? RUN : 1);
      if (d <= step) {
        p.x = tx; p.y = ty; p.h = th;
        if (p.state === 5) { p.state = s.sit ? 3 : 4; p.yaw = s.yaw; } else this.idlerJoins(p);
        return;
      }
      p.x += (dx / d) * step; p.y += (dy / d) * step; p.h += (th - p.h) * Math.min(1, step / d);
      p.yaw = Math.atan2(dy, dx); p.gait += p.v * DT * 3.6;
      return;
    }
    p.stay -= DT;
    // Waiting at a stop: look up and down the road now and then.
    if (p.state === 4 && this.rng() < 0.15 * DT) p.yaw = s.yaw + (this.rng() - 0.5) * 1.4;
    if (p.stay > 0) return;
    this.metrics.seatLeaves++;
    if (s.node >= 0) { p.state = 6; p.yaw = Math.atan2(N[s.node * 3 + 1] - p.y, N[s.node * 3] - p.x); }
    else p.out = DT;
  }
  // Leave the seat at its walking-graph node and walk on as an ordinary pedestrian.
  idlerJoins(p) {
    const G = this.T.ped, node = p.seat.node;
    const alt = G.adj[node].filter(i => G.links[i].cw < 0);
    if (!alt.length) { p.out = DT; return; }
    p.seat.occ = null; p.seat = null; this.idle--;
    const li = p.fear > 0 ? this.awayLink(p, node, alt) : alt[Math.floor(this.rng() * alt.length)], l = G.links[li];
    p.link = li; p.dir = l.a === node ? 1 : -1;
    if (l.a === l.b) p.dir = 1;
    p.q = p.dir > 0 ? 0 : l.len;
    p.state = 0; p.wait = 0; p.off = (this.rng() - 0.5) * 1.0;
    p.life = p.age + 40 + 120 * this.rng();
    this.pedPose(p);
  }
  pedTarget() {
    const max = this.o.maxPeds ?? 1500, all = this.o.pedDensity * this.walkLen / 30;
    if (!this.focus) return Math.min(max, Math.round(all));
    // The same density the whole network gets under its cap.
    return Math.round((this.o.pedDensity * this.focusWalk().len / 30) * Math.min(1, max / Math.max(all, 1)));
  }
  spawnPed(initial) {
    const G = this.T.ped;
    if (!G.links.length || this.walkLen <= 0) return null;
    let li = 0, q;
    if (this.focus) {
      // Inside the disc when seeding, else in the band outside the view.
      const W = this.focusWalk(), list = initial ? W.disc : W.band, tot = initial ? W.discN : W.bandN;
      if (!tot) return null;
      let r = this.rng() * tot, k = 0;
      while (k < list.length - 1 && (r -= list[k].qs.length) > 0) k++;
      li = list[k].li;
      q = list[k].qs[Math.floor(this.rng() * list[k].qs.length)];
    } else {
      let r = this.rng() * this.walkLen;
      for (; li < G.links.length; li++) { const l = G.links[li]; if (l.cw >= 0) continue; if ((r -= l.len) <= 0) break; }
      if (li >= G.links.length) li = G.links.findIndex(l => l.cw < 0);
      if (li < 0) return null;
    }
    const l = G.links[li];
    const p = {
      id: this.nextId++, link: li, q: q ?? this.rng() * l.len, dir: this.rng() < 0.5 ? 1 : -1,
      v: 1.2 + 0.38 * this.rng(), off: (this.rng() - 0.5) * 1.0, state: 0, wait: 0,
      life: 80 + 220 * this.rng(), age: initial ? 1 + this.rng() * 60 : 0, out: 0,
      jay: this.rng() < 0.25, lastCw: -1, lastCwT: -99, gait: this.rng() * 6.28,
      shirt: Math.floor(this.rng() * 8), size: 0.92 + 0.16 * this.rng(),
      x: 0, y: 0, h: 0, yaw: 0, px: 0, py: 0, ph: 0, pyaw: 0, scale: 1,
    };
    this.peds.push(p);
    this.pedPose(p); this.pedPose(p);
    return p;
  }
  removePed(p) {
    const k = this.peds.indexOf(p);
    if (k >= 0) this.peds.splice(k, 1);
    if (p.seat) { p.seat.occ = null; p.seat = null; this.idle--; return; }
    if (p.state === 1) this.dropFrom(this.pedWait, p);
    if (p.state === 2) this.dropFrom(this.pedOn, p);
  }
  dropFrom(lists, p) {
    const cw = this.T.ped.links[p.link].cw;
    if (cw < 0) return;
    const a = lists[cw], i = a.indexOf(p);
    if (i >= 0) a.splice(i, 1);
  }

  // Fright (shots, people run over, blasts): pedestrians within r of (x, y) run away for up to
  // `secs` seconds (less the further they were): walkers heading toward the spot turn round,
  // people waiting at a crossing give up, seated and waiting people get up and go. At nodes they
  // take the way leading away and keep off crossings; on a crossing they run on across.
  // Returns how many took fright.
  scare(x, y, r = 35, secs = 10) {
    const G = this.T.ped;
    let n = 0;
    for (const p of this.peds) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d > r || p.out > 0) continue;
      p.fear = Math.max(p.fear ?? 0, secs * (1 - 0.5 * d / r));
      p.fx = x; p.fy = y; n++;
      if (p.seat) {
        if (p.state === 3 || p.state === 4 || p.state === 5) {
          if (p.seat.node >= 0) { p.state = 6; p.stay = 0; p.yaw = Math.atan2(this.T.ped.nodes[p.seat.node * 3 + 1] - p.y, this.T.ped.nodes[p.seat.node * 3] - p.x); }
          else p.out = DT;
        }
        continue;
      }
      if (p.state === 1) {
        // Waiting at a crossing: leave by the walking link that leads away.
        const l = G.links[p.link], at = p.dir > 0 ? l.a : l.b;
        this.dropFrom(this.pedWait, p);
        p.state = 0; p.wait = 0;
        const alt = G.adj[at].filter(i => G.links[i].cw < 0);
        if (alt.length) {
          const li = this.awayLink(p, at, alt), nl = G.links[li];
          p.link = li; p.dir = nl.a === at ? 1 : -1; p.q = p.dir > 0 ? 0 : nl.len;
        } else p.dir = -p.dir;
        this.pedPose(p);
        continue;
      }
      // Walking toward it: turn round (not in the middle of a crossing).
      if (p.state === 0 && Math.cos(p.yaw) * (x - p.x) + Math.sin(p.yaw) * (y - p.y) > 0) p.dir = -p.dir;
    }
    return n;
  }
  // Of the links at node, the one whose first stretch leads most directly away from the fright.
  awayLink(p, node, cand) {
    const G = this.T.ped, N = G.nodes;
    const ax = N[node * 3] - p.fx, ay = N[node * 3 + 1] - p.fy, al = Math.hypot(ax, ay) || 1;
    let best = cand[0], bs = -Infinity;
    for (const li of cand) {
      const t = this.linkDirAt(G.links[li], node, false);
      const sc = (t.x * ax + t.y * ay) / al - (G.links[li].cw >= 0 ? 3 : 0) + this.rng() * 0.2;
      if (sc > bs) { bs = sc; best = li; }
    }
    return best;
  }

  stepPeds() {
    const G = this.T.ped;
    const target = this.pedTarget();
    if (this.peds.length - this.idle < target && this.rng() < 0.5) this.spawnPed(false);
    // New arrivals at free seats and stops.
    for (const s of this.seats) {
      if (s.occ || (this.focus && !this.inFocus(s.x, s.y, true))) continue;
      if (this.rng() < (SEAT_RATE[s.kind] ?? 1 / 160) * this.o.pedDensity * DT) this.spawnIdler(s, false);
    }
    for (const p of [...this.peds]) {
      if (p.seat) { this.stepIdler(p); continue; }
      p.age += DT;
      if (p.age > p.life && p.state === 0) p.out += DT;
      if (p.out > 0.8) { this.removePed(p); continue; }
      const l = G.links[p.link];
      if (p.state === 1) {
        p.wait += DT;
        if (this.pedMayCross(p, l)) {
          this.dropFrom(this.pedWait, p);
          p.state = 2; p.wait = 0;
          this.pedOn[l.cw].push(p);
          this.metrics.pedCrossings++;
          const cw = this.T.crosswalks[l.cw];
          if (cw.ctl && this.pState(cw.ctl.c, cw.ctl.g) !== 2) this.metrics.pedRedStarts++;
        } else if (p.wait > 40) {
          // Give up: turn around.
          this.dropFrom(this.pedWait, p);
          p.state = 0; p.wait = 0;
          // Waiting at the start node of the crosswalk link: leave on a walking link.
          const at = p.dir > 0 ? l.a : l.b;
          const alt = G.adj[at].filter(i => G.links[i].cw < 0);
          if (alt.length) {
            const li = alt[Math.floor(this.rng() * alt.length)];
            const nl = G.links[li];
            p.link = li; p.dir = nl.a === at ? 1 : -1; p.q = p.dir > 0 ? 0 : nl.len;
          } else p.dir = -p.dir;
        }
        this.pedPose(p);
        continue;
      }
      if (p.fear > 0) p.fear -= DT;
      const sp = p.v * (p.state === 2 ? 1.15 : 1) * (p.fear > 0 ? RUN : 1);
      p.q += p.dir * sp * DT;
      p.gait += sp * DT * 3.6;
      if (p.q >= 0 && p.q <= l.len) { this.pedPose(p); continue; }
      // Reached a node.
      if (p.state === 2) { this.dropFrom(this.pedOn, p); p.state = 0; p.lastCw = l.cw; p.lastCwT = this.t; }
      const node = p.dir > 0 ? l.b : l.a;
      const over = p.dir > 0 ? p.q - l.len : -p.q;
      const li = p.fear > 0 ? this.awayLink(p, node, G.adj[node].length > 1 ? G.adj[node].filter(i => i !== p.link) : G.adj[node]) : this.choosePedLink(p, node, p.link);
      const nl = G.links[li];
      p.link = li;
      p.dir = nl.a === node ? 1 : -1;
      if (nl.a === nl.b) p.dir = 1;
      p.q = p.dir > 0 ? Math.min(over, nl.len) : Math.max(nl.len - over, 0);
      if (nl.cw >= 0 && p.fear > 0) {
        // Running for it: straight across, no waiting.
        p.q = p.dir > 0 ? 0 : nl.len;
        p.state = 2;
        this.pedOn[nl.cw].push(p);
      } else if (nl.cw >= 0) {
        p.q = p.dir > 0 ? 0 : nl.len;
        p.state = 1; p.wait = 0;
        this.pedWait[nl.cw].push(p);
      }
      this.pedPose(p);
    }
  }

  choosePedLink(p, node, from) {
    const G = this.T.ped;
    const cand = G.adj[node];
    if (cand.length === 1) return cand[0];
    const lf = G.links[from];
    // Arrival direction.
    const tin = this.linkDirAt(lf, node, true);
    const w = cand.map(li => {
      if (li === from) return 0.02;
      const l = G.links[li];
      const tout = this.linkDirAt(l, node, false);
      const c = tin.x * tout.x + tin.y * tout.y;
      let x = 0.15 + (1 + c) * (1 + c);
      if (l.cw >= 0) {
        const cw = this.T.crosswalks[l.cw];
        const k = cw.kind === 'jay' ? (this.o.jaywalk && p.jay ? 0.25 : 0) : cw.kind === 'signal' || cw.kind === 'zebra' ? 1.2 : 0.8;
        x = (0.35 + (1 + c) * 0.5) * k;
        if (l.cw === p.lastCw && this.t - p.lastCwT < 60) x *= 0.05;
      }
      return x;
    });
    let r = this.rng() * w.reduce((a, b) => a + b, 0), k = 0;
    while (k < w.length - 1 && (r -= w[k]) > 0) k++;
    return cand[k];
  }
  linkDirAt(l, node, arriving) {
    const n = l.pts.length / 3;
    const atA = l.a === node;
    const i0 = atA ? 0 : n - 1, i1 = atA ? Math.min(1, n - 1) : Math.max(n - 2, 0);
    let dx = l.pts[i1 * 3] - l.pts[i0 * 3], dy = l.pts[i1 * 3 + 1] - l.pts[i0 * 3 + 1];
    const d = Math.hypot(dx, dy) || 1;
    dx /= d; dy /= d;
    return arriving ? { x: -dx, y: -dy } : { x: dx, y: dy };
  }

  // Crossing rules: signal (green with time left), zebra (approaching vehicles can stop),
  // unmarked (gap acceptance), jaywalking (longer gaps). Never in front of moving cars.
  pedMayCross(p, l) {
    const cw = this.T.crosswalks[l.cw];
    if (cw.kind === 'jay' && !this.o.jaywalk) return false;
    if (cw.ctl) {
      if (this.pState(cw.ctl.c, cw.ctl.g) !== 2) return false;
      if (this.pGreenLeft(cw.ctl.c, cw.ctl.g) < 2.5) return false;
    }
    const q0 = p.dir > 0 ? 0 : l.len;
    const vp = p.v * 1.15;
    const P = this.P;
    for (const pr of cw.paths) {
      const L = P[pr.p];
      const dq = Math.abs(pr.q - q0);
      const tClear = (dq + pr.hw + 1.0) / vp;
      const b0 = pr.s - cw.w / 2 - 0.5, b1 = pr.s + cw.w / 2 + 0.5;
      const check = (u, d) => {
        if (u.v < 0.5 && d > 0.3) return true;
        if (cw.kind === 'zebra') return u.v * u.v / (2 * 3.0) + 1.5 < d;
        if (cw.ctl) return u.v < 2 || u.v * u.v / (2 * 3.5) + 2 < d;
        const gapNeed = tClear + (cw.kind === 'jay' ? 3.5 : 2.0);
        return d / Math.max(u.v, 0.1) > gapNeed && u.v * u.v / (2 * 4) + 1 < d;
      };
      for (const u of this.occ[L.id]) {
        const front = u.s, rear = u.s - u.L;
        if (front > b0 && rear < b1) return false;
        if (front <= b0 && !check(u, b0 - front)) return false;
      }
      for (const K of L.prev) {
        const X = P[K];
        for (const u of this.occ[K]) {
          const d = X.len - u.s + b0;
          if (d < 80 && !check(u, d)) return false;
        }
        if (X.kind === 'conn') {
          const S = P[X.src];
          for (const u of this.occ[S.id]) {
            if (u.route[0] !== K) continue;
            const d = S.len - u.s + X.len + b0;
            if (d < 80 && !check(u, d)) return false;
          }
        }
      }
    }
    return true;
  }

  pedPose(p) {
    const G = this.T.ped, l = G.links[p.link];
    const a = this._pa ??= {};
    posAt(l.pts, this.pedCum[p.link], Math.max(0, Math.min(l.len, p.q)), a);
    p.px = p.x; p.py = p.y; p.ph = p.h; p.pyaw = p.yaw;
    const tx = a.tx * p.dir, ty = a.ty * p.dir;
    // Keep to the walker's offset (crosswalks: spread along the road).
    const off = l.cw >= 0 ? p.off * 1.6 : p.off;
    p.x = a.x + -ty * off * 0.6; p.y = a.y + tx * off * 0.6; p.h = a.h;
    if (p.state !== 1) p.yaw = Math.atan2(ty, tx);
    else if (l.cw >= 0) p.yaw = Math.atan2(ty, tx);
    const fadeIn = Math.min(1, p.age / 0.8), fadeOut = 1 - Math.min(1, p.out / 0.8);
    p.scale = Math.min(fadeIn, fadeOut);
    if (p.age < DT * 1.5) { p.px = p.x; p.py = p.y; p.ph = p.h; p.pyaw = p.yaw; }
  }

  // ---------- output ----------
  record() {
    const t = this.t;
    for (const v of this.vehicles) this.trail.push(t, v.id, TYPE_CODE[v.type], v.x, v.y, v.h, v.yaw, v.pitch, v.v, v.L, v.W, v.H);
    for (const c of this.rail?.cars ?? []) this.trail.push(t, c.id, c.type === 'tram' ? 5 : 6, c.x, c.y, c.h, c.yaw, c.pitch, c.v, c.L, c.W, c.H);
    for (const p of this.peds) this.trail.push(t, p.id, 4, p.x, p.y, p.h, p.yaw, 0, p.state === 1 || p.state === 3 || p.state === 4 ? 0 : p.v, 0.5, 0.6, (p.state === 3 ? 1.3 : 1.75) * p.size);
  }
  trajectoriesCSV() { return this.trail.csv(); }

  stats() {
    let sv = 0, moving = 0, waiting = 0;
    for (const v of this.vehicles) { sv += v.v; if (v.v > 0.5) moving++; if (v.wait > 5) waiting++; }
    return {
      t: this.t, vehicles: this.vehicles.length, moving, waiting,
      meanSpeed: this.vehicles.length ? sv / this.vehicles.length : 0,
      peds: this.peds.length, crossing: this.peds.filter(p => p.state === 2).length, pedWaiting: this.peds.filter(p => p.state === 1).length,
      trams: this.rail?.trains.filter(T => T.cars[0].type === 'tram').length ?? 0, trains: this.rail?.trains.filter(T => T.cars[0].type !== 'tram').length ?? 0,
      railStops: this.rail?.metrics.stops ?? 0, crossingClosures: this.rail?.metrics.crossingClosures ?? 0,
      sitting: this.peds.filter(p => p.state === 3).length, atStops: this.peds.filter(p => p.seat?.kind === 'stop' && (p.state === 3 || p.state === 4)).length,
      ...this.metrics,
    };
  }
}

const TYPE_CODE = { car: 0, van: 1, bus: 2, truck: 3 };

// Arclength along A from which it is more than 2.3 m away from B (both start together).
function divergence(A, B) {
  const a = {}, b = {};
  for (let s = 0; s <= A.len; s += 0.5) {
    posAt(A.pts, A.cum, s, a);
    let best = Infinity;
    for (let t = Math.max(0, s - 6); t <= Math.min(B.len, s + 6); t += 0.5) {
      posAt(B.pts, B.cum, t, b);
      best = Math.min(best, Math.hypot(a.x - b.x, a.y - b.y));
    }
    if (best > 2.3) return s;
  }
  return A.len;
}
export const TYPE_NAMES = ['car', 'van', 'bus', 'truck', 'pedestrian', 'tram', 'train'];

// Ring buffer of agent states, exported as CSV in the local ENU frame.
class TrajectoryBuffer {
  constructor(rows) { this.cap = rows; this.d = new Float32Array(rows * 12); this.t = new Float64Array(rows); this.n = 0; this.head = 0; }
  clear() { this.n = 0; this.head = 0; }
  push(t, id, type, x, y, h, yaw, pitch, v, L, W, H) {
    const i = this.head, o = i * 12;
    this.t[i] = t;
    const d = this.d;
    d[o] = id; d[o + 1] = type; d[o + 2] = x; d[o + 3] = y; d[o + 4] = h; d[o + 5] = yaw; d[o + 6] = pitch; d[o + 7] = v; d[o + 8] = L; d[o + 9] = W; d[o + 10] = H;
    this.head = (this.head + 1) % this.cap;
    this.n = Math.min(this.n + 1, this.cap);
  }
  csv() {
    const out = ['t,id,type,x,y,z,yaw,pitch,speed,length,width,height'];
    const start = (this.head - this.n + this.cap) % this.cap;
    for (let k = 0; k < this.n; k++) {
      const i = (start + k) % this.cap, o = i * 12, d = this.d;
      out.push(`${this.t[i].toFixed(2)},${d[o]},${TYPE_NAMES[d[o + 1]]},${d[o + 2].toFixed(3)},${d[o + 3].toFixed(3)},${d[o + 4].toFixed(3)},${d[o + 5].toFixed(4)},${d[o + 6].toFixed(4)},${d[o + 7].toFixed(3)},${d[o + 8].toFixed(2)},${d[o + 9].toFixed(2)},${d[o + 10].toFixed(2)}`);
    }
    return out.join('\n') + '\n';
  }
}
