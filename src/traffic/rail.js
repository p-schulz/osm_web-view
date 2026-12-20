// Trams and trains on the railway network. DOM-free and deterministic for a seed.
//
// Graph (built in the generator): one link per rail edge, along its running line (rail top,
// flush with the road on street track and at level crossings), with mapped stops, dead ends
// (those at the extent border are entries and exits) and level crossings.
//
// Simulation: consists of cars (tram sections, locomotive and coaches or wagons) follow the
// head along a trail, so every car stays on the track through curves. At switches a train
// takes the straightest continuation. It keeps its distance to the train ahead, dwells at
// mapped stops, and stops for anything standing on the track ahead (road vehicles, the free-roam
// player). Block working: a train reserves the track sections ahead in its direction, and a train
// facing an opposing reservation waits at the section boundary (single track, mapped as one
// way per track). A train still nose to nose with another after 25 s fades out. Trains enter and leave at the extent border; at buffer stops inside the extent they
// fade out after a dwell and new ones fade in. On double track a train keeps right.
//
// For road traffic the rail cars are obstacles, and a level crossing closes (a gate box across
// the road) while a train is within about 10 s of it or on it. Vehicles already on the crossing
// ignore the gate and clear it.

const KIND = {
  tram:         { cars: [10, 10, 10], W: 2.4, H: 3.4, vmax: 12, a: 1.0, b: 1.3, dwell: 15, per: 350, types: ['tram'], colours: [0xe8e2d0, 0xc8202a, 0x2f6fb2, 0xf0c419] },
  light_rail:   { cars: [14, 14], W: 2.65, H: 3.6, vmax: 17, a: 0.9, b: 1.2, dwell: 18, per: 500, types: ['tram'], colours: [0xd9dde2, 0x2f6fb2, 0x2f6b3a] },
  rail:         { cars: [19, 24, 24, 24, 24], W: 2.9, H: 4.0, vmax: 25, a: 0.6, b: 0.9, dwell: 25, per: 1200, types: ['loco', 'coach'], colours: [0xc0392b, 0x1f4f8a, 0x2f6b3a, 0xb9bec4] },
  subway:       { cars: [18, 18, 18, 18], W: 2.8, H: 3.5, vmax: 18, a: 1.0, b: 1.2, dwell: 20, per: 900, types: ['coach'], colours: [0xb9bec4, 0xf0c419] },
  narrow_gauge: { cars: [10, 12, 12], W: 2.4, H: 3.2, vmax: 10, a: 0.5, b: 0.8, dwell: 25, per: 900, types: ['loco', 'coach'], colours: [0x6b2a20, 0x2f6b3a] },
  preserved:    { cars: [12, 16, 16], W: 2.8, H: 3.8, vmax: 10, a: 0.4, b: 0.7, dwell: 30, per: 1500, types: ['loco', 'coach'], colours: [0x1d1f22, 0x6b2a20] },
};
KIND.funicular = KIND.monorail = KIND.light_rail;
const GAP = 0.8;          // coupling gap between cars [m]
const isStop = (t, cls) => {
  if (!t) return false;
  if (cls === 'tram') return t.railway === 'tram_stop' || (t.public_transport === 'stop_position' && t.tram === 'yes');
  return /^(stop|halt|station|tram_stop)$/.test(t.railway ?? '') || (t.public_transport === 'stop_position' && (t.train === 'yes' || t.light_rail === 'yes' || t.subway === 'yes'));
};

// ---------- graph (generator side) ----------
export function buildRailGraph(net, leftHand = false) {
  const half = net.half, links = [], nodes = new Map(), osm = net.osm;
  const nodeIdx = id => { if (!nodes.has(id)) nodes.set(id, nodes.size); return nodes.get(id); };
  for (const e of net.rail?.edges ?? []) {
    const cls = e.prof.cls;
    if (!KIND[cls] || !e.run || e.run.length < 2) continue;
    const pts = [], cum = [0];
    for (let i = 0; i < e.run.length; i++) {
      const q = e.run[i];
      pts.push(q.x, q.y, q.h);
      if (i) cum.push(cum[i - 1] + Math.hypot(q.x - e.run[i - 1].x, q.y - e.run[i - 1].y));
    }
    const len = cum[cum.length - 1];
    if (len < 1) continue;
    // Mapped stops on the edge, as distances along the running line.
    const stops = [];
    for (const q of e.pts) {
      if (!isStop(osm?.nodes.get(q.id)?.tags, cls)) continue;
      let best = 0, bd = Infinity;
      for (let i = 0; i < e.run.length; i++) { const d = Math.hypot(e.run[i].x - q.x, e.run[i].y - q.y); if (d < bd) { bd = d; best = cum[i]; } }
      if (bd < 6) stops.push(best);
    }
    const pd = e.way?.tags?.['railway:preferred_direction'];
    links.push({ pts, cum, len, a: nodeIdx(e.a), b: nodeIdx(e.b), cls, embedded: !!e.prof.embedded,
      offsets: e.trackOffsets ?? [0], stops, crossA: net.roadInfo.has(e.a) && !e.prof.embedded, crossB: net.roadInfo.has(e.b) && !e.prof.embedded, way: e.wayIds?.[0] ?? 0,
      pref: pd === 'forward' || pd === 'backward' ? ((pd === 'forward') === (e.segs?.[0]?.fwd !== false) ? 1 : -1) : pd === 'both' ? 0 : null });
  }
  // Street track with one running line: run with the road lane it lies in.
  for (const l of links) if (l.pref == null) l.pref = l.embedded && l.offsets.length === 1 ? lanePref(l, net.road?.edges ?? [], leftHand) : 0;
  const adj = Array.from({ length: nodes.size }, () => []);
  links.forEach((l, i) => { adj[l.a].push(i); if (l.b !== l.a) adj[l.b].push(i); });
  // Dead ends: entries at the border, buffer stops inside.
  const ends = [];
  links.forEach((l, i) => {
    for (const atA of [true, false]) {
      const node = atA ? l.a : l.b;
      if (adj[node].length !== 1) continue;
      const k = atA ? 0 : l.pts.length - 3;
      const x = l.pts[k], y = l.pts[k + 1];
      ends.push({ link: i, atA, border: Math.max(Math.abs(x), Math.abs(y)) > half - 12 });
    }
  });
  const crossings = [];
  links.forEach((l, i) => {
    for (const atA of [true, false]) {
      if (!(atA ? l.crossA : l.crossB)) continue;
      const k = atA ? 0 : l.pts.length - 3, k2 = atA ? 3 : l.pts.length - 6;
      crossings.push({ x: l.pts[k], y: l.pts[k + 1], h: l.pts[k + 2], yaw: Math.atan2(l.pts[k2 + 1] - l.pts[k + 1], l.pts[k2] - l.pts[k]), node: atA ? l.a : l.b });
    }
  });
  // Close duplicates (both edges meeting at a crossing node).
  const seen = new Set();
  const uniq = crossings.filter(c => { if (seen.has(c.node)) return false; seen.add(c.node); return true; });
  return { links, adj, ends, crossings: uniq, half };
}

// Direction of the road lanes a street track lies in: +1 (with the link), -1, or 0 (centre
// of the road or no clear majority).
function lanePref(l, roads, leftHand) {
  let vote = 0, n = 0;
  for (let s = 2; s < l.len - 1; s += 5) {
    const p = at(l, s);
    let best = null, bd = 8;
    for (const e of roads) {
      const P = e.pts;
      for (let i = 0; i < P.length - 1; i++) {
        const a = P[i], b = P[i + 1];
        if (Math.min(a.x, b.x) > p.x + bd || Math.max(a.x, b.x) < p.x - bd || Math.min(a.y, b.y) > p.y + bd || Math.max(a.y, b.y) < p.y - bd) continue;
        const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy || 1e-9;
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
        const qx = a.x + dx * t, qy = a.y + dy * t, d = Math.hypot(p.x - qx, p.y - qy);
        if (d < bd) { bd = d; const L = Math.sqrt(l2); best = { e, ux: dx / L, uy: dy / L, lat: (dx * (p.y - qy) - dy * (p.x - qx)) / L }; }
      }
    }
    if (!best) continue;
    n++;
    const pr = best.e.prof, tw = pr.travel ?? 6, lw = tw / Math.max(1, pr.lanes ?? 2);
    // Lanes toward the edge end lie right of the centreline in right-hand traffic.
    const fwdRight = !leftHand;
    const fwdIv = pr.lanesFwd ? (fwdRight ? [-tw / 2, -tw / 2 + pr.lanesFwd * lw] : [tw / 2 - pr.lanesFwd * lw, tw / 2]) : null;
    const bwdIv = pr.lanesBwd ? (fwdRight ? [tw / 2 - pr.lanesBwd * lw, tw / 2] : [-tw / 2, -tw / 2 + pr.lanesBwd * lw]) : null;
    const inIv = iv => iv && best.lat > iv[0] + 0.4 && best.lat < iv[1] - 0.4;
    const along = Math.sign(best.ux * p.tx + best.uy * p.ty);
    if (inIv(fwdIv) && !inIv(bwdIv)) vote += along;
    else if (inIv(bwdIv) && !inIv(fwdIv)) vote -= along;
  }
  return n && Math.abs(vote) >= 0.6 * n ? Math.sign(vote) : 0;
}

// ---------- simulation ----------
function mulberry(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
// Point and tangent at distance s along a link (pts flat x, y, h; cum).
function at(l, s, o = {}) {
  const cum = l.cum;
  s = Math.max(0, Math.min(l.len, s));
  let i = 1;
  while (i < cum.length - 1 && cum[i] < s) i++;
  const t = (s - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1), p = l.pts, k = (i - 1) * 3;
  const dx = p[k + 3] - p[k], dy = p[k + 4] - p[k + 1], d = Math.hypot(dx, dy) || 1;
  o.x = p[k] + dx * t; o.y = p[k + 1] + dy * t; o.h = p[k + 2] + (p[k + 5] - p[k + 2]) * t; o.tx = dx / d; o.ty = dy / d;
  return o;
}

export class RailSim {
  constructor(R, o = {}) {
    this.R = R;
    this.o = o;
    this.rng = mulberry((o.seed ?? 1) * 7919 + 101);
    this.trains = [];
    this.cars = [];             // flat list for rendering and collisions
    this.obstacles = [];        // for road traffic: rail cars and closed crossing gates
    this.nextId = 1;
    this.t = 0;
    this.metrics = { spawned: 0, exited: 0, stops: 0, crossingClosures: 0 };
    this.closed = new Set();
    // Target number of trains: by track length per class.
    const lenBy = {};
    for (const l of R.links) lenBy[l.cls] = (lenBy[l.cls] ?? 0) + l.len;
    this.target = {};
    const dens = o.railDensity ?? o.vehicleDensity ?? 1;
    this.locks = new Map();
    for (const [cls, L] of Object.entries(lenBy)) if (L > (cls === 'tram' ? 60 : 150)) this.target[cls] = Math.max(1, Math.round((L / KIND[cls].per) * dens));
    for (const [cls, n] of Object.entries(this.target)) for (let i = 0; i < n; i++) this.seed(cls);
    this.updateCars();
  }

  count(cls) { return this.trains.filter(t => t.cls === cls).length; }
  makeTrain(cls) {
    const K = KIND[cls], r = this.rng;
    const freight = cls === 'rail' && r() < 0.35;
    const lens = freight ? [19, 14, 14, 14, 14, 14] : K.cars;
    const colour = K.colours[Math.floor(r() * K.colours.length)];
    const cars = lens.map((L, i) => ({
      id: 100000 + this.nextId * 10 + i, rail: true, cls, train: this.nextId, idx: i, n: lens.length, last: i === lens.length - 1, freight,
      type: freight ? (i === 0 ? 'loco' : 'wagon') : K.types.length > 1 ? (i === 0 ? K.types[0] : K.types[1]) : K.types[0],
      L, W: K.W, H: K.H, color: freight && i ? [0x6b4a2d, 0x5b6168, 0x3a4a5a][Math.floor(r() * 3)] : i === 0 && K.types.length > 1 ? K.colours[0] : colour,
      x: 0, y: 0, h: 0, yaw: 0, pitch: 0, px: 0, py: 0, ph: 0, pyaw: 0, ppitch: 0, out: 1.2, brake: 0, v: 0, lightsOff: i !== 0,
    }));
    const total = lens.reduce((a, b) => a + b + GAP, -GAP);
    return { id: this.nextId++, cls, K, cars, total, link: -1, dir: 1, s: 0, v: 0, d: 0, trail: [], route: [], served: new Set(), dwell: 0, fade: 0, exitAt: null, alive: true, hist: [], stuck: 0 };
  }
  // A train somewhere on the network (start of a run).
  seed(cls) {
    const ls = this.R.links.map((l, i) => i).filter(i => this.R.links[i].cls === cls && this.R.links[i].len > 30);
    if (!ls.length) return;
    const T = this.makeTrain(cls);
    const li = ls[Math.floor(this.rng() * ls.length)], l = this.R.links[li];
    T.link = li; T.dir = l.pref || (this.rng() < 0.5 ? 1 : -1);
    T.s = T.dir > 0 ? Math.min(l.len, T.total + this.rng() * Math.max(0, l.len - T.total)) : Math.max(0, l.len - T.total - this.rng() * Math.max(0, l.len - T.total));
    if (this.blocked(T, 80) || this.against(li, T.dir)) return;
    T.hist.push({ link: li, dir: T.dir, d0: -Infinity });
    this.locks.set(li, T.dir);
    // Trail behind the head along the link (what does not fit stays hidden until revealed).
    const back = Math.min(T.total + 2, T.dir > 0 ? T.s : l.len - T.s);
    for (let b = back; b >= 0; b -= 1.5) this.trailPush(T, this.posOn(li, T.dir, T.s - T.dir * b), true);
    T.fade = 1;
    this.trains.push(T);
    this.metrics.spawned++;
  }
  // A train entering at a dead end (border entry, or fading in at a buffer stop).
  spawn(cls, road = []) {
    const ends = this.R.ends.filter(e => this.R.links[e.link].cls === cls);
    if (!ends.length) return false;
    const E = ends[Math.floor(this.rng() * ends.length)];
    const T = this.makeTrain(cls), l = this.R.links[E.link];
    T.link = E.link; T.dir = E.atA ? 1 : -1; T.s = E.atA ? 0 : l.len;
    if (l.pref && l.pref !== T.dir) return false;
    if (this.blocked(T, T.total + 40) || this.against(T.link, T.dir)) return false;
    T.hist.push({ link: T.link, dir: T.dir, d0: -Infinity });
    this.locks.set(T.link, T.dir);
    if (E.border) {
      // Approach from outside: the trail starts beyond the border.
      const p = this.posOn(T.link, T.dir, T.s);
      for (let b = T.total + 2; b > 0; b -= 1.5) this.trailPush(T, { x: p.x - p.tx * b, y: p.y - p.ty * b, h: p.h }, true);
      this.trailPush(T, p, true);
      T.fade = 1;
    } else {
      // Buffer stop: the whole train fades in on the track.
      T.s = T.dir > 0 ? Math.min(l.len, T.total + 1) : Math.max(0, l.len - T.total - 1);
      for (let b = T.total + 1; b >= 0; b -= 1.5) this.trailPush(T, this.posOn(T.link, T.dir, T.s - T.dir * b), true);
      T.fade = 0.01;
    }
    // Not into road vehicles standing on the track (a level crossing next to the buffer stop).
    const K = T.K;
    if (T.trail.some(q => road.some(o => Math.abs(o.x - q.x) < 8 && Math.abs(o.y - q.y) < 8 && Math.hypot(o.x - q.x, o.y - q.y) < (o.L ?? 4) / 2 + K.W / 2 + 0.5))) return false;
    this.trains.push(T);
    this.metrics.spawned++;
    return true;
  }
  // Head position on a link for a direction, shifted onto the right-hand track.
  posOn(li, dir, s) {
    const l = this.R.links[li], p = at(l, s);
    const off = l.offsets.length > 1 ? (dir > 0 ? Math.min(...l.offsets) : Math.max(...l.offsets)) : 0;
    const tx = p.tx * dir, ty = p.ty * dir;
    return { x: p.x - p.ty * off, y: p.y + p.tx * off, h: p.h, tx, ty };
  }
  trailPush(T, p, force) {
    const last = T.trail[T.trail.length - 1];
    const step = last ? Math.hypot(p.x - last.x, p.y - last.y) : 0;
    if (!last) { T.trail.push({ x: p.x, y: p.y, h: p.h, d: T.d }); return; }
    if (force) T.d += step;
    if (force || step >= 1) T.trail.push({ x: p.x, y: p.y, h: p.h, d: force ? T.d : last.d + step });
    else { last.x = p.x; last.y = p.y; last.h = p.h; }
  }
  blocked(T, r) {
    const p = this.posOn(T.link, T.dir, T.s);
    return this.trains.some(o => o.trail.some(q => Math.hypot(q.x - p.x, q.y - p.y) < r));
  }

  // Next link at the far end of the current one: the straightest continuation (switch angle
  // up to 50 degrees), chosen once and remembered.
  nextOf(li, dir) {
    const l = this.R.links[li], node = dir > 0 ? l.b : l.a;
    const end = at(l, dir > 0 ? l.len : 0), tin = { x: end.tx * dir, y: end.ty * dir };
    const cand = [];
    for (const j of this.R.adj[node]) {
      if (j === li) continue;
      const m = this.R.links[j], d2 = m.a === node ? 1 : -1, st = at(m, d2 > 0 ? 0 : m.len);
      const c = tin.x * st.tx * d2 + tin.y * st.ty * d2;
      if (c > Math.cos(50 * Math.PI / 180) && !(m.pref && m.pref !== d2)) cand.push({ link: j, dir: d2, c });
    }
    if (!cand.length) return null;
    cand.sort((a, b) => b.c - a.c);
    return cand.length > 1 && this.rng() < 0.3 ? cand[1] : cand[0];
  }
  // Is the link reserved or occupied in the other direction?
  against(li, dir) { const d = this.locks.get(li); return d != null && d !== dir; }
  // Look-ahead polyline from the head (up to `dist` metres) and the stops on it. With
  // reserve, sections ahead are reserved in this direction, and the line ends before a
  // section held against it.
  ahead(T, dist, reserve = false) {
    const out = [], stops = [];
    let li = T.link, dir = T.dir, s = T.s, acc = 0, k = 0;
    const route = T.route;
    while (acc < dist && li >= 0) {
      const l = this.R.links[li], remain = dir > 0 ? l.len - s : s;
      for (const st of l.stops) {
        const ds = (st - s) * dir;
        const key = `${li}:${st.toFixed(1)}`;
        if (ds > -T.total && !T.served.has(key)) stops.push({ at: acc + ds + T.total / 2, key });
      }
      for (let q = 0; q <= remain && acc + q <= dist; q += 3) out.push({ ...this.posOn(li, dir, s + dir * q), d: acc + q });
      acc += remain;
      if (k >= route.length) { const n = this.nextOf(li, dir); if (!n) { out.end = acc; break; } route.push(n); }
      if (this.against(route[k].link, route[k].dir)) { out.end = acc; out.held = true; break; }
      if (reserve) this.locks.set(route[k].link, route[k].dir);
      li = route[k].link; dir = route[k].dir; s = dir > 0 ? 0 : this.R.links[li].len; k++;
    }
    return { line: out, stops };
  }
  // Distance along the look-ahead line to the first obstacle with any part (corners, edge
  // midpoints, centre) within `w` of it. Oncoming road vehicles (heading against the line)
  // count only with their centre within `wOn` of the track axis: on street track they pass
  // alongside in their own lane. Something already at the very front blocks at once.
  firstHit(line, obs, w, wOn = null) {
    let best = Infinity;
    if (line.length < 2) return best;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const q of line) { x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); }
    const pts = [];
    for (const o of obs) {
      const R = Math.max(o.L ?? 4, o.W ?? 2) / 2 + w + 1;
      if (o.x < x0 - R || o.x > x1 + R || o.y < y0 - R || o.y > y1 + R) continue;
      const c = Math.cos(o.yaw ?? 0), s = Math.sin(o.yaw ?? 0), l = (o.L ?? 4) / 2, ww = (o.W ?? 2) / 2;
      pts.length = 0;
      for (const [a, b] of [[0, 0], [l, ww], [l, -ww], [-l, ww], [-l, -ww], [l, 0], [-l, 0], [0, ww], [0, -ww]]) pts.push(o.x + a * c - b * s, o.y + a * s + b * c);
      for (let i = 0; i < line.length - 1; i++) {
        const a = line[i], b = line[i + 1];
        if (Math.abs(o.x - a.x) > R + 3 || Math.abs(o.y - a.y) > R + 3) continue;
        const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy || 1e-9, L = Math.sqrt(l2);
        const on = wOn != null && o.yaw != null && c * dx + s * dy < -0.5 * L;
        const n = on ? 2 : pts.length, thr = on ? wOn : w;
        let hit = Infinity;
        for (let k = 0; k < n; k += 2) {
          const t = Math.max(0, Math.min(1, ((pts[k] - a.x) * dx + (pts[k + 1] - a.y) * dy) / l2));
          if (i === 0 && t === 0) continue;
          const qx = a.x + dx * t - pts[k], qy = a.y + dy * t - pts[k + 1];
          if (qx * qx + qy * qy < thr * thr) hit = Math.min(hit, a.d + t * L);
        }
        if (hit < Infinity) { best = Math.min(best, Math.max(0, hit)); break; }
      }
    }
    return best;
  }

  // One step. sim: the road traffic simulation (vehicles and external obstacles).
  step(dt, sim) {
    this.t += dt;
    const road = sim ? [...sim.vehicles, ...sim.external] : [];
    for (const [cls, n] of Object.entries(this.target)) if (this.count(cls) < n && this.rng() < dt / 20) this.spawn(cls, road);
    // Occupied sections first (where any car of a train still is), then reservations ahead.
    this.locks = new Map();
    for (const T of this.trains) {
      T.hist = T.hist.filter(h => h.link === T.link || h.d0 > T.d - T.total - 3);
      for (const h of T.hist) if (!this.locks.has(h.link)) this.locks.set(h.link, h.dir);
    }
    for (const T of [...this.trains]) {
      const K = T.K;
      if (T.fade < 1 && !T.dying) T.fade = Math.min(1, T.fade + dt);
      if (T.dying) { T.fade -= dt; if (T.fade <= 0) { this.remove(T); continue; } }
      const look = Math.max(80, (T.v * T.v) / (2 * K.b) + 40);
      const { line, stops } = this.ahead(T, look, true);
      // Constraints: stops, trains ahead, anything on the track ahead, the end of the line.
      let dist = Infinity;
      const others = [];
      for (const o of this.trains) if (o !== T) for (const c of o.cars) if (c.out < 1.2) others.push(c);
      const hitTrain = this.firstHit(line, others, K.W / 2 + 0.3), hitRoad = this.firstHit(line, road, K.W / 2 + 0.25, 0.9);
      const stop = stops.sort((a, b) => a.at - b.at)[0];
      const endAt = line.end != null && (line.held || !this.borderAhead(T)) ? line.end - 0.5 : Infinity;
      const why = [[hitTrain - 6, 'train ahead'], [hitRoad - 3, 'road traffic on the track'], [stop ? stop.at : Infinity, 'stop'], [endAt, line.held ? 'single track occupied' : 'end of the line']]
        .reduce((m, c) => (c[0] < m[0] ? c : m), [Infinity, 'free']);
      dist = why[0];
      T.why = why[1];
      // Speed: the most that still stops in time.
      const vT = Math.min(K.vmax, Math.sqrt(2 * K.b * Math.max(0, dist)));
      T.v = vT > T.v ? Math.min(vT, T.v + K.a * dt) : Math.max(vT, T.v - K.b * 2 * dt);
      if (T.v < 0.05 && stop && stop.at < 1.5) {
        T.dwell += dt;
        if (T.dwell > K.dwell) { T.served.add(stop.key); T.dwell = 0; this.metrics.stops++; }
      }
      // Buffer stop inside the extent: wait, then fade out.
      if (T.v < 0.05 && line.end != null && line.end < 2 && !this.borderAhead(T)) { T.dwell += dt; if (T.dwell > K.dwell) T.dying = true; }
      // Nose to nose with another train (head-on on single track): give up after 25 s.
      T.stuck = T.v < 0.05 && hitTrain < 12 ? T.stuck + dt : 0;
      if (T.stuck > 25) T.dying = true;
      this.advance(T, T.v * dt);
      if (T.exitAt != null && T.d - T.total > T.exitAt + 2) { this.remove(T); this.metrics.exited++; continue; }
    }
    this.updateCars();
    this.updateGates();
  }
  borderAhead(T) {
    let li = T.link, dir = T.dir;
    for (let k = 0; k <= T.route.length; k++) {
      const l = this.R.links[li], node = dir > 0 ? l.b : l.a;
      if (this.R.adj[node].length === 1) return this.R.ends.some(e => e.link === li && e.atA === (dir < 0) && e.border);
      if (k === T.route.length) return false;
      li = T.route[k].link; dir = T.route[k].dir;
    }
    return false;
  }
  advance(T, ds) {
    if (ds <= 0) return;
    if (T.exitAt != null) {
      // Leaving past the border: straight on beyond the end of the track.
      const last = T.trail[T.trail.length - 1], prev = T.trail[T.trail.length - 2] ?? last;
      const dx = last.x - prev.x, dy = last.y - prev.y, d = Math.hypot(dx, dy) || 1;
      T.d += ds;
      T.trail.push({ x: last.x + (dx / d) * ds, y: last.y + (dy / d) * ds, h: last.h, d: T.d });
      this.prune(T);
      return;
    }
    let l = this.R.links[T.link];
    let s = T.s + T.dir * ds;
    while (s < 0 || s > l.len) {
      const over = s < 0 ? -s : s - l.len;
      const n = T.route.length ? T.route.shift() : this.nextOf(T.link, T.dir);
      if (!n) {
        s = Math.max(0, Math.min(l.len, s));
        if (this.borderAhead(T) || this.R.ends.some(e => e.link === T.link && e.atA === (T.dir < 0) && e.border)) { T.exitAt = T.d + over; }
        break;
      }
      T.link = n.link; T.dir = n.dir; l = this.R.links[T.link];
      T.hist.push({ link: T.link, dir: T.dir, d0: T.d });
      s = T.dir > 0 ? over : l.len - over;
    }
    T.s = s;
    const p = this.posOn(T.link, T.dir, T.s);
    const last = T.trail[T.trail.length - 1];
    T.d += last ? Math.hypot(p.x - last.x, p.y - last.y) : 0;
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= 1) T.trail.push({ x: p.x, y: p.y, h: p.h, d: T.d });
    else { last.x = p.x; last.y = p.y; last.h = p.h; last.d = T.d; }
    this.prune(T);
  }
  prune(T) { while (T.trail.length > 2 && T.trail[1].d < T.d - T.total - 6) T.trail.shift(); }
  remove(T) { const i = this.trains.indexOf(T); if (i >= 0) this.trains.splice(i, 1); }
  // Point on the trail at distance d (null before the trail starts).
  trailAt(T, d) {
    const tr = T.trail;
    if (!tr.length || d < tr[0].d - 0.01) return null;
    let i = 1;
    while (i < tr.length - 1 && tr[i].d < d) i++;
    const a = tr[i - 1], b = tr[i] ?? a, t = (d - a.d) / ((b.d - a.d) || 1);
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, h: a.h + (b.h - a.h) * t };
  }
  updateCars() {
    this.cars = [];
    for (const T of this.trains) {
      let off = 0;
      for (const c of T.cars) {
        const mid = T.d - off - c.L / 2, f = this.trailAt(T, mid + c.L * 0.35), r = this.trailAt(T, mid - c.L * 0.35);
        c.px = c.x; c.py = c.y; c.ph = c.h; c.pyaw = c.yaw; c.ppitch = c.pitch;
        const inside = f && r && Math.abs(f.x + r.x) / 2 < this.R.half && Math.abs(f.y + r.y) / 2 < this.R.half;
        if (inside) {
          c.x = (f.x + r.x) / 2; c.y = (f.y + r.y) / 2; c.h = (f.h + r.h) / 2;
          c.yaw = Math.atan2(f.y - r.y, f.x - r.x);
          c.pitch = Math.atan2(f.h - r.h, Math.hypot(f.x - r.x, f.y - r.y) || 1);
          const show = (1 - T.fade) * 1.2;
          if (c.out >= 1.2 && show < 1.2) { c.px = c.x; c.py = c.y; c.ph = c.h; c.pyaw = c.yaw; c.ppitch = c.pitch; }
          c.out = show;
        } else c.out = 1.2;
        c.v = T.v; c.brake = T.v < 0.3 ? 1 : 0;
        off += c.L + GAP;
        if (c.out < 1.2) this.cars.push(c);
      }
    }
  }
  // Level crossings: closed while a train is within ~10 s (at least 60 m) or on it.
  updateGates() {
    this.obstacles = this.cars.map(c => ({ x: c.x, y: c.y, h: c.h - 0.6, yaw: c.yaw, L: c.L, W: c.W, rail: true }));
    for (const X of this.R.crossings) {
      let closed = false;
      for (const T of this.trains) {
        if (T.cars.some(c => c.out < 1.2 && Math.hypot(c.x - X.x, c.y - X.y) < c.L / 2 + 8)) { closed = true; break; }
        const reach = Math.max(60, T.v * 10);
        const { line } = this.ahead(T, reach);
        if (line.some(q => Math.hypot(q.x - X.x, q.y - X.y) < 4)) { closed = true; break; }
      }
      if (closed && !this.closed.has(X.node)) this.metrics.crossingClosures++;
      if (closed) { this.closed.add(X.node); this.obstacles.push({ x: X.x, y: X.y, h: X.h - 0.6, yaw: X.yaw, L: 10, W: 4.5, gate: true }); }
      else this.closed.delete(X.node);
    }
  }
}
