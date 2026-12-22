// Traffic signs: mapped traffic_sign nodes, plus signs implied by the network: stop and
// give-way signs at their lines, speed limits where maxspeed changes, no-entry signs where a
// oneway street ends at a junction, and pedestrian-crossing signs at zebra crossings.
// Each sign is a post with a double-sided plate; the front carries a procedural texture
// (material key sign_<type>[_<value>], drawn in materials.js) with UVs over the plate.

import { pointAt, norm } from './geom.js';
import { parseLength } from './profile.js';

const PLATE = {
  stop: { shape: 'octagon', w: 0.75, h: 0.75 },
  give_way: { shape: 'tri_down', w: 0.9, h: 0.78 },
  speed: { shape: 'circle', w: 0.6, h: 0.6 },
  speedus: { shape: 'rect', w: 0.6, h: 0.75 },
  no_entry: { shape: 'circle', w: 0.6, h: 0.6 },
  prohibit: { shape: 'circle', w: 0.6, h: 0.6 },
  no_parking: { shape: 'circle', w: 0.6, h: 0.6 },
  mandatory: { shape: 'circle', w: 0.6, h: 0.6 },
  crossing: { shape: 'rect', w: 0.6, h: 0.6 },
  priority: { shape: 'diamond', w: 0.6, h: 0.6 },
  warning: { shape: 'tri_up', w: 0.9, h: 0.78 },
  one_way: { shape: 'rect', w: 0.8, h: 0.4 },
  city_limit: { shape: 'rect', w: 1.2, h: 0.6 },
  info: { shape: 'rect', w: 0.6, h: 0.6 },
};
export const SIGN_TYPES = Object.keys(PLATE);

// Outline of a plate in its own (a = right, b = up) coordinates, centred.
function outline(p) {
  const w = p.w / 2, h = p.h / 2;
  switch (p.shape) {
    case 'octagon': { const out = []; for (let k = 0; k < 8; k++) { const a = Math.PI / 8 + (k * Math.PI) / 4; out.push([Math.cos(a) * w / Math.cos(Math.PI / 8), Math.sin(a) * h / Math.cos(Math.PI / 8)]); } return out; }
    case 'circle': { const out = []; for (let k = 0; k < 20; k++) { const a = (k / 20) * Math.PI * 2; out.push([Math.cos(a) * w, Math.sin(a) * h]); } return out; }
    case 'tri_down': return [[-w, h], [0, -h], [w, h]].reverse();
    case 'tri_up': return [[-w, -h], [w, -h], [0, h]];
    case 'diamond': return [[0, -h], [w, 0], [0, h], [-w, 0]];
    default: return [[-w, -h], [w, -h], [w, h], [-w, h]];
  }
}

// Sign value: Vienna-convention codes (DE:…, AT:…, …), plain names and maxspeed.
export function parseSign(v, tags = {}) {
  const out = [];
  for (const raw of String(v).split(/[;,]/)) {
    const s = raw.trim();
    if (!s || s === 'none') continue;
    let m = s.match(/(?:^|:)274(?:-\d+)?\[(\d+)\]/) || s.match(/maxspeed\[?(\d+)\]?/i);
    if (m) { out.push({ type: 'speed', value: +m[1] }); continue; }
    if (/^maxspeed$|:274$/.test(s) && parseLength(tags.maxspeed)) { out.push({ type: 'speed', value: Math.round(parseFloat(tags.maxspeed)) }); continue; }
    if (/(^|:)206$|^stop$|:R1-1$/i.test(s)) { out.push({ type: 'stop' }); continue; }
    if (/(^|:)205$|^give_way$|:R1-2$/i.test(s)) { out.push({ type: 'give_way' }); continue; }
    if (/(^|:)267$|no_entry/i.test(s)) { out.push({ type: 'no_entry' }); continue; }
    if (/(^|:)35[01]$|crossing/i.test(s)) { out.push({ type: 'crossing' }); continue; }
    if (/(^|:)306$|priority_road/i.test(s)) { out.push({ type: 'priority' }); continue; }
    if (/(^|:)220|one_?way/i.test(s)) { out.push({ type: 'one_way' }); continue; }
    if (/(^|:)31[01]|city_limit/i.test(s)) { out.push({ type: 'city_limit' }); continue; }
    if (/(^|:)28[3-6]|no_(parking|stopping)/i.test(s)) { out.push({ type: 'no_parking' }); continue; }
    if (/(^|:)2(09|1[0-9]|2[0-2]|3\d|4\d)\b|roundabout/i.test(s)) { out.push({ type: 'mandatory' }); continue; }
    if (/(^|:)1\d\d\b|hazard|warning/i.test(s)) { out.push({ type: 'warning' }); continue; }
    if (/(^|:)2\d\d\b/.test(s)) { out.push({ type: 'prohibit' }); continue; }
    out.push({ type: 'info' });
  }
  return out.slice(0, 2);
}

const kmh = v => {
  const m = String(v ?? '').trim().match(/^(\d+)\s*(mph)?$/);
  return m ? { v: +m[1], mph: !!m[2] } : null;
};
const COMPASS = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
const bearing = v => {
  if (v == null) return null;
  const s = String(v).trim().toUpperCase();
  if (s in COMPASS) return COMPASS[s];
  const n = parseFloat(s);
  return Number.isFinite(n) && /^-?\d/.test(s) ? n : null;
};

// Returns the posts as collision circles (x, y, r triples) and as knockable poles (free roam
// runs them over): { x, y, h, H, kind: 'sign', f }.
export function emitSigns(ms, net, o, feat, surface, counts, style) {
  const points = [], knock = [];
  const placed = [];
  const lh = !!style.leftHand;
  const road = net.road;
  const half = net.half;

  // Post plus double-sided plate facing F (unit vector, toward the traffic that reads it).
  const sign = (type, value, x, y, F, f, slot = 0) => {
    // Off any carriageway (a roadside next to a parallel road, or mapped loosely).
    if (net.toCurb) { const q = net.toCurb({ x, y }, 0.5); if (!q) return false; ({ x, y } = q); }
    if (Math.abs(x) > half - 0.3 || Math.abs(y) > half - 0.3) return false;
    const P = PLATE[type];
    const base = surface(x, y);
    const R = { x: -F.y, y: F.x };                      // viewer's right, looking at the front
    const top = base + 2.3 + P.h / 2 - slot * (P.h + 0.08);
    const cy = top - P.h / 2;
    const key = value != null ? `sign_${type}_${value}` : `sign_${type}`;
    const front = ms.get('traffic_sign', key), back = ms.get('traffic_sign', 'sign_back');
    const ol = outline(P);
    const pt = ([a, b], off) => ({ x: x + R.x * a + F.x * off, y: y + R.y * a + F.y * off, h: cy + b });
    plate(front, ol.map(q => ({ ...pt(q, 0.05), u: 0.5 + q[0] / P.w, w: 0.5 + q[1] / P.h })), F, f);
    plate(back, ol.map(q => ({ ...pt(q, 0.03), u: 0, w: 0 })), { x: -F.x, y: -F.y }, f);
    if (slot === 0) {
      const pole = ms.get('pole', 'pole_metal');
      const ring = [];
      for (let k = 0; k < 6; k++) { const a = (k / 6) * Math.PI * 2; ring.push({ x: x + Math.cos(a) * 0.035, y: y + Math.sin(a) * 0.035 }); }
      for (let k = 0; k < 6; k++) {
        const a = ring[k], b = ring[(k + 1) % 6];
        pole.face([{ ...a, h: base - 0.1 }, { ...b, h: base - 0.1 }, { ...b, h: top - 0.02 }, { ...a, h: top - 0.02 }], { x: (a.x + b.x) / 2 - x, y: (a.y + b.y) / 2 - y, h: 0 }, f);
      }
      points.push(x, y, 0.08);
      knock.push({ x, y, h: base, H: top - base, kind: 'sign', f });
    }
    placed.push({ type, x, y });
    counts.signs++;
    return true;
  };
  const near = (type, x, y, r = 10) => placed.some(p => p.type === type && Math.hypot(p.x - x, p.y - y) < r);

  // Roadside spot for traffic travelling along edge e (toEnd: a→b) at edge arclength s.
  const roadside = (e, s, toEnd, otherSide = false) => {
    const q = pointAt(e.pts, e.cum, Math.max(0, Math.min(e.L, s)));
    const a = e.pts[q.seg], b = e.pts[Math.min(q.seg + 1, e.pts.length - 1)];
    const t = norm(b.x - a.x, b.y - a.y);
    const d = toEnd ? t : { x: -t.x, y: -t.y };
    const rightHand = lh === otherSide;                 // the side traffic keeps to
    const side = rightHand ? { x: d.y, y: -d.x } : { x: -d.y, y: d.x };
    const edgeLeft = side.x * -t.y + side.y * t.x > 0;
    const p = e.prof, hw = edgeLeft ? p.hwL : p.hwR, sw = edgeLeft ? p.left : p.right;
    const off = hw + (sw.has ? Math.min(0.5, sw.width / 2) : 0.7);
    return { x: q.x + side.x * off, y: q.y + side.y * off, F: { x: -d.x, y: -d.y }, d };
  };
  const endOf = (e, atStart) => road.junctions.get(atStart ? e.a : e.b)?.ends.find(x => x.edge === e && x.atStart === atStart);
  const nodeEdge = new Map();
  for (const e of road.edges) e.pts.forEach((q, k) => { if (q.id != null && q.id >= 0 && !nodeEdge.has(q.id)) nodeEdge.set(q.id, { e, k }); });

  // ---------- mapped signs ----------
  for (const [id, n] of net.osm?.nodes ?? []) {
    const t = n.tags;
    if (!t?.traffic_sign) continue;
    const list = parseSign(t.traffic_sign, t);
    if (!list.length) continue;
    const f = feat({ kind: 'traffic_sign', cls: list[0].type, value: list[0].value, nodeId: id, tags: t });
    const at = nodeEdge.get(id);
    if (at) {
      // On a road: per direction (forward / backward along the way, both if untagged).
      const { e, k } = at;
      const seg = e.segs[Math.min(k, e.segs.length - 1)];
      const dir = t['traffic_sign:direction'] ?? t.direction;
      const dirs = dir === 'forward' ? [seg.fwd] : dir === 'backward' ? [!seg.fwd] : [true, false];
      for (const toEnd of dirs) {
        if (!(toEnd ? e.prof.lanesFwd : e.prof.lanesBwd)) continue;
        const r = roadside(e, e.cum[k], toEnd);
        list.forEach((sg, i) => sign(sg.type, sg.value, r.x, r.y, r.F, f, i));
      }
      continue;
    }
    const p = net.proj.forward(n.lat, n.lon);
    let F = null;
    const b = bearing(t.direction);
    if (b != null) F = { x: Math.sin((b * Math.PI) / 180), y: Math.cos((b * Math.PI) / 180) };
    else {
      // Face the traffic on the nearest road that passes the sign on the driving side.
      let best = null, bd = 25;
      for (const e of road.edges) for (let i = 0; i < e.pts.length - 1; i++) {
        const a = e.pts[i], c = e.pts[i + 1];
        const dx = c.x - a.x, dy = c.y - a.y, l2 = dx * dx + dy * dy || 1;
        const u = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
        const d = Math.hypot(a.x + dx * u - p.x, a.y + dy * u - p.y);
        if (d < bd) { bd = d; best = { t: norm(dx, dy), o: { x: p.x - a.x - dx * u, y: p.y - a.y - dy * u } }; }
      }
      if (best) {
        const right = best.t.x * best.o.y - best.t.y * best.o.x < 0;
        const d = right !== lh ? best.t : { x: -best.t.x, y: -best.t.y };
        F = { x: -d.x, y: -d.y };
      } else F = { x: 0, y: -1 };
    }
    list.forEach((sg, i) => sign(sg.type, sg.value, p.x, p.y, F, f, i));
  }

  // ---------- stop and give-way signs at their lines ----------
  for (const e of road.edges) {
    for (const l of e.ctl?.lines ?? []) {
      if (l.src !== 'stop' && l.src !== 'give_way') continue;
      const type = l.src === 'stop' ? 'stop' : 'give_way';
      const r = roadside(e, l.s, l.toEnd);
      if (near(type, r.x, r.y, 12)) continue;
      sign(type, null, r.x, r.y, r.F, feat({ kind: 'traffic_sign', cls: type, derived: 'control line', wayIds: e.wayIds, nodeId: l.node }));
    }
  }

  // ---------- speed limits where maxspeed changes ----------
  const speedOf = (e, toEnd, atStart) => {
    const seg = atStart === toEnd ? e.segs[0] : e.segs[e.segs.length - 1];
    const along = seg.fwd === toEnd;
    const t = seg.way.tags;
    return kmh(t[along ? 'maxspeed:forward' : 'maxspeed:backward'] ?? t.maxspeed);
  };
  for (const e of road.edges) {
    for (const toEnd of [true, false]) {
      if (!(toEnd ? e.prof.lanesFwd : e.prof.lanesBwd)) continue;
      const v = speedOf(e, toEnd, toEnd);
      if (!v) continue;
      const end = endOf(e, toEnd);
      const J = road.junctions.get(toEnd ? e.a : e.b);
      if (!end || !J || J.ends.length < 2) continue;
      // The straightest arriving arm is the road this traffic comes from.
      let up = null, best = Math.cos((50 * Math.PI) / 180);
      for (const x of J.ends) {
        if (x === end || !x.dir || !end.dir) continue;
        const arrives = x.atStart ? x.edge.prof.lanesBwd : x.edge.prof.lanesFwd;
        if (!arrives) continue;
        const c = -(x.dir.x * end.dir.x + x.dir.y * end.dir.y);
        if (c > best) { best = c; up = x; }
      }
      const vUp = up ? speedOf(up.edge, !up.atStart, up.atStart) : null;
      const urban = v.mph ? 25 : 50;
      if (vUp ? vUp.v === v.v : v.v === urban) continue;
      const trim = end.trim ?? 0;
      const sTravel = trim + 10;
      if (e.L - trim - (endOf(e, !toEnd)?.trim ?? 0) < 18) continue;
      const r = roadside(e, toEnd ? sTravel : e.L - sTravel, toEnd);
      const type = v.mph || style.us ? 'speedus' : 'speed';
      if (near(type, r.x, r.y, 15)) continue;
      sign(type, v.v, r.x, r.y, r.F, feat({ kind: 'traffic_sign', cls: type, value: v.v, derived: 'maxspeed change', wayIds: e.wayIds }));
    }
  }

  // Changes inside an edge, where one way ends and the next begins.
  for (const e of road.edges) {
    for (let k = 1; k < e.segs.length; k++) {
      const A = e.segs[k - 1], B = e.segs[k];
      if (A.way === B.way) continue;
      for (const toEnd of [true, false]) {
        if (!(toEnd ? e.prof.lanesFwd : e.prof.lanesBwd)) continue;
        const from = toEnd ? A : B, to = toEnd ? B : A;
        const sp = (seg) => kmh(seg.way.tags[(seg.fwd === toEnd) ? 'maxspeed:forward' : 'maxspeed:backward'] ?? seg.way.tags.maxspeed);
        const v = sp(to), vUp = sp(from);
        if (!v || (vUp && vUp.v === v.v) || (!vUp && v.v === (v.mph ? 25 : 50))) continue;
        const s = e.cum[k] + (toEnd ? 6 : -6);
        if (s < 3 || s > e.L - 3) continue;
        const r = roadside(e, s, toEnd);
        const type = v.mph || style.us ? 'speedus' : 'speed';
        if (near(type, r.x, r.y, 15)) continue;
        sign(type, v.v, r.x, r.y, r.F, feat({ kind: 'traffic_sign', cls: type, value: v.v, derived: 'maxspeed change', wayIds: [to.way.id] }));
      }
    }
  }

  // ---------- no entry where a oneway street ends at a junction ----------
  for (const e of road.edges) {
    const p = e.prof;
    if (!p.oneway || /roundabout|circular/.test(e.way.tags.junction ?? '') || /motorway|trunk/.test(p.cls)) continue;
    const toEnd = p.lanesFwd > 0;
    const end = endOf(e, !toEnd);           // where the traffic leaves the edge
    const K = road.junctions.get(toEnd ? e.b : e.a);
    if (!end || !K || K.ends.length < 3) continue;
    const trim = end.trim ?? 0;
    if (e.L - trim < 8) continue;
    const s = toEnd ? e.L - trim - 1.5 : trim + 1.5;
    const f = feat({ kind: 'traffic_sign', cls: 'no_entry', derived: 'oneway exit', wayIds: e.wayIds });
    // Wrong-way drivers would come out of the junction: the signs face them, on both sides.
    for (const other of [false, true]) {
      const r = roadside(e, s, !toEnd, other);
      if (!near('no_entry', r.x, r.y, 4)) sign('no_entry', null, r.x, r.y, r.F, f);
    }
  }

  // ---------- pedestrian crossing signs at zebras ----------
  const zebraNodes = [];
  for (const c of net.crossings) if (c.style === 'zebra' && !/traffic_signals/.test(c.way.tags.crossing ?? '')) for (const q of c.pts) if (net.roadInfo.has(q.id)) zebraNodes.push(q.id);
  for (const cn of net.crossingNodes ?? []) if (cn.style === 'zebra' && !/traffic_signals/.test(cn.tags?.crossing ?? '')) zebraNodes.push(cn.id);
  for (const id of zebraNodes) {
    const at = nodeEdge.get(id);
    if (!at) continue;
    const { e, k } = at;
    const f = feat({ kind: 'traffic_sign', cls: 'crossing', derived: 'zebra crossing', nodeId: id, wayIds: e.wayIds });
    for (const toEnd of [true, false]) {
      if (!(toEnd ? e.prof.lanesFwd : e.prof.lanesBwd)) continue;
      const s = e.cum[k] + (toEnd ? -2.2 : 2.2);
      const r = roadside(e, s, toEnd);
      if (!near('crossing', r.x, r.y, 6)) sign('crossing', null, r.x, r.y, r.F, f);
    }
  }
  return { points, knock };
}

// Convex plate polygon with UVs, wound so that it faces along F.
function plate(buf, pts, F, f) {
  const ids = pts.map(q => buf.v(q.x, q.y, q.h, q.u, q.w));
  const P = buf.pos;
  for (let i = 1; i < ids.length - 1; i++) {
    const a = ids[0], b = ids[i], c = ids[i + 1];
    const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
    const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
    const nx = uy * vz - uz * vy, nz = ux * vy - uy * vx;
    // three.js: x = east, z = -north.
    if (nx * F.x - nz * F.y >= 0) buf.t(a, b, c, f); else buf.t(a, c, b, f);
  }
}
