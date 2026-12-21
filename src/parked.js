// Parked cars and bicycles.
//
// Cars stand in the parking bands of roads (mapped parking:* lanes, and street parking
// inferred on residential streets in built-up areas) at the band's orientation: parallel
// every 5.9 m, diagonal (60 degrees) or perpendicular every 2.6 m. They also fill the stalls
// of surface parking lots, which get painted stall lines. Placement is procedural (which
// slots are taken, type and colour) and deterministic. Cars keep clear of crossings, bus stops,
// junction mouths and buildings.
//
// The generator emits them as static meshes (class car, exported) and as a list
// (objects.parked) so the free-roam page can turn every parked car into a vehicle you can
// take over. Bicycles are static meshes (class bicycle) at bike racks, mapped bicycle parking
// and leaning against facades at the back of sidewalks.

import { VEHICLE_TYPES, CAR_COLOURS } from './traffic/sim.js';
import { vehicleShape, partFaces, atlasUV, CELL } from './traffic/shapes.js';
import { pointInRing } from './network.js';

const hash = (a, b = 0, c = 0) => {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b) ^ Math.imul(c | 0, 0xc2b2ae35)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d); h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};
const stream = (a, b = 0, c = 0) => { let i = 0; return () => hash(a, b * 7919 + c, i++ * 2654435761); };

export const BIKE_COLOURS = 6;

// ---------- meshes ----------
// Box in a local frame: centre c, forward u (length along it), lateral (width), z range.
function lbox(ms, group, mat, c, u, len, wid, z0, z1, f) {
  const n = { x: -u.y, y: u.x };
  const P = [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([a, b]) => ({ x: c.x + u.x * a * len / 2 + n.x * b * wid / 2, y: c.y + u.y * a * len / 2 + n.y * b * wid / 2 }));
  ms.get(group, mat).box(P, z0, z1, f);
}
// Square beam between two 3D points (generator axes x, y, h); side is horizontal.
function beam(ms, group, mat, A, B, w, f) {
  const d = { x: B.x - A.x, y: B.y - A.y, h: B.h - A.h };
  let sx = -d.y, sy = d.x;
  const sl = Math.hypot(sx, sy);
  if (sl < 1e-6) { sx = 1; sy = 0; } else { sx /= sl; sy /= sl; }
  // up = d x side
  let ux = d.y * 0 - d.h * sy, uy = d.h * sx - d.x * 0, uh = d.x * sy - d.y * sx;
  const ul = Math.hypot(ux, uy, uh) || 1; ux /= ul; uy /= ul; uh /= ul;
  const r = w / 2, corner = (P, a, b) => ({ x: P.x + sx * a * r + ux * b * r, y: P.y + sy * a * r + uy * b * r, h: P.h + uh * b * r });
  const buf = ms.get(group, mat);
  const k = [[1, 1], [-1, 1], [-1, -1], [1, -1]];
  for (let i = 0; i < 4; i++) {
    const [a0, b0] = k[i], [a1, b1] = k[(i + 1) % 4];
    const nrm = { x: sx * (a0 + a1) + ux * (b0 + b1), y: sy * (a0 + a1) + uy * (b0 + b1), h: uh * (b0 + b1) };
    buf.face([corner(A, a0, b0), corner(B, a0, b0), corner(B, a1, b1), corner(A, a1, b1)], nrm, f);
  }
}

// Parked car or van: the shapes of the simulated vehicles (src/traffic/shapes.js) with UVs
// into the vehicle texture atlas, so the viewer paints them the same way. Paint takes the
// car's colour material; glass and trim have their own. Mirrors are left out.
const STATIC_CELL = { paint: CELL.plain, glass: CELL.car_win_side, dark: CELL.plain_dark };
export function carMesh(ms, c, yaw, h, type, L, colour, f) {
  const ty = VEHICLE_TYPES[type], W = ty.W, H = ty.H;
  const u = { x: Math.cos(yaw), y: Math.sin(yaw) };
  const paint = 'car_paint_' + colour;
  const at = (cx, cz) => ({ x: c.x + u.x * cx + u.y * cz, y: c.y + u.y * cx - u.x * cz });
  const B = (mat, cx, cy, cz, sx, sy, sz) => lbox(ms, 'car', mat, at(cx, cz), u, sx, sz, h + cy - sy / 2, h + cy + sy / 2, f);
  const id = Math.round(c.x * 7 + c.y * 13) >>> 0;
  for (const p of vehicleShape({ type, L, W, H, id })) {
    if (!(p.mat in STATIC_CELL) || (p.mat === 'dark' && p.sx < 0.15 && p.sz < 0.2)) continue;
    const mat = p.mat === 'paint' ? paint : p.mat === 'glass' ? 'car_glass' : 'car_trim';
    const buf = ms.get('car', mat);
    for (const F of partFaces(p)) {
      const cell = p.cells[F.face] >= 0 ? p.cells[F.face] : STATIC_CELL[p.mat];
      const pts = F.pts.map(([x, y, z]) => ({ ...at(x, z), h: h + y }));
      const [nx, ny, nz] = F.normal;
      buf.face(pts, { x: u.x * nx + u.y * nz, y: u.y * nx - u.x * nz, h: ny }, f, F.pts.map(q => atlasUV(cell, q[3], q[4])));
    }
  }
  // Light strips as flat panels on the rear and front faces (2 triangles each).
  const ly = type === 'car' ? 0.68 : 0.9;
  const strip = (mat, x, y0, y1, w, dir) => {
    const c0 = at(x, 0), n = { x: -u.y, y: u.x };
    ms.get('car', mat).face([{ x: c0.x - n.x * w / 2, y: c0.y - n.y * w / 2, h: h + y0 }, { x: c0.x + n.x * w / 2, y: c0.y + n.y * w / 2, h: h + y0 },
      { x: c0.x + n.x * w / 2, y: c0.y + n.y * w / 2, h: h + y1 }, { x: c0.x - n.x * w / 2, y: c0.y - n.y * w / 2, h: h + y1 }], { x: u.x * dir, y: u.y * dir, h: 0 }, f);
  };
  strip('car_tail', -L / 2 - 0.01, ly - 0.06, ly + 0.06, W - 0.2, -1);
  strip('car_head', L / 2 + 0.01, ly - 0.13, ly - 0.03, W - 0.25, 1);
  // Wheels: one dark block per axle, a little narrower than the body.
  const r = type === 'car' ? 0.31 : 0.35, ax = type === 'car' ? L / 2 - 0.8 : L / 2 - 0.9, bx = -(L / 2 - 0.85);
  for (const x of [ax, bx]) B('tyre', x, r, 0, 2 * r, 2 * r, W - 0.06);
}

// Bicycle standing upright, heading yaw.
export function bikeMesh(ms, c, yaw, h, colour, f) {
  const u = { x: Math.cos(yaw), y: Math.sin(yaw) };
  const P = (a, z, lat = 0) => ({ x: c.x + u.x * a - u.y * lat, y: c.y + u.y * a + u.x * lat, h: h + z });
  const mat = 'bike_' + colour;
  // Wheels: octagons in the bike's plane, both sides.
  const buf = ms.get('bicycle', 'tyre');
  for (const ax of [-0.52, 0.52]) {
    const ring = Array.from({ length: 8 }, (_, k) => { const a = (k / 8) * Math.PI * 2; return P(ax + Math.cos(a) * 0.34, 0.34 + Math.sin(a) * 0.34); });
    const nrm = { x: -u.y, y: u.x, h: 0 };
    buf.face(ring, nrm, f);
    buf.face(ring, { x: -nrm.x, y: -nrm.y, h: 0 }, f);
  }
  const BB = P(0, 0.3), head = P(0.42, 0.8), seat = P(-0.13, 0.86), rear = P(-0.52, 0.34), front = P(0.52, 0.34);
  for (const [A, B] of [[BB, head], [BB, seat], [seat, head], [BB, rear], [seat, rear], [head, front]]) beam(ms, 'bicycle', mat, A, B, 0.045, f);
  beam(ms, 'bicycle', mat, head, P(0.38, 1.0), 0.04, f);
  beam(ms, 'bicycle', 'tyre', P(0.38, 1.0, -0.28), P(0.38, 1.0, 0.28), 0.035, f);
  lbox(ms, 'bicycle', 'tyre', P(-0.15, 0), u, 0.26, 0.12, h + 0.9, h + 0.96, f);
}

// ---------- placement ----------
// C: { half, ground, liftOf(z), inBuilding(p, pad), nearWay(p, extra), lots: parking covers,
//      avoid: [{x, y, r}] (crossings, bus stops), leftHand, curbHeight }
export function emitParked(ms, net, C, o, feat, counts) {
  const out = { parked: [] };
  counts.parkedCars = 0; counts.lotStalls = 0; counts.parkedBikes = counts.parkedBikes ?? 0;
  const maxCars = o.maxParked ?? 4000;
  const avoidGrid = new Map(), ak = (i, j) => i * 100003 + j;
  for (const a of C.avoid) { const k = ak(Math.floor(a.x / 20), Math.floor(a.y / 20)); if (!avoidGrid.has(k)) avoidGrid.set(k, []); avoidGrid.get(k).push(a); }
  const avoided = p => {
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const a of avoidGrid.get(ak(Math.floor(p.x / 20) + i, Math.floor(p.y / 20) + j)) ?? []) if (Math.hypot(a.x - p.x, a.y - p.y) < a.r) return true;
    return false;
  };
  const pickType = r => (r() < 0.12 ? 'van' : 'car');
  const lengthOf = (type, r) => { const T = VEHICLE_TYPES[type]; return T.L[0] + (T.L[1] - T.L[0]) * r(); };
  const add = (c, yaw, h, type, L, colour, f) => {
    carMesh(ms, c, yaw, h, type, L, colour, f);
    const T = VEHICLE_TYPES[type];
    out.parked.push({ x: c.x, y: c.y, h, yaw, type, L, W: T.W, H: T.H, color: CAR_COLOURS[colour] });
    counts.parkedCars++;
  };

  // ---------- parking bands along roads ----------
  for (const e of net.road.edges) {
    const p = e.prof, T = e.tp;
    if (!T || (!p.parkL && !p.parkR) || counts.parkedCars >= maxCars) continue;
    const { P, cumP, bL, bR } = T;
    const Ltot = cumP[cumP.length - 1];
    if (!bL || Ltot < 6) continue;
    const id = e.wayIds?.[0] ?? 0;
    const pointAt = (s, lat) => {
      let i = 1;
      while (i < P.length - 1 && cumP[i] < s) i++;
      const a = P[i - 1], b = P[i], seg = cumP[i] - cumP[i - 1] || 1, t = Math.max(0, Math.min(1, (s - cumP[i - 1]) / seg));
      const tx = (b.x - a.x) / seg, ty = (b.y - a.y) / seg;
      return { x: a.x + (b.x - a.x) * t - ty * lat, y: a.y + (b.y - a.y) * t + tx * lat, h: a.h + (b.h - a.h) * t, dir: Math.atan2(ty, tx), i };
    };
    for (const [key, s, b, cyc] of [['parkL', 1, bL, p.cycL], ['parkR', -1, bR, p.cycR]]) {
      const pk = p[key];
      if (!pk) continue;
      const inner = p.travel / 2 + (cyc?.kind === 'lane' ? cyc.width : 0), outer = inner + pk.width, mid = (inner + outer) / 2;
      const ori = pk.orientation, step = ori === 'parallel' ? 5.9 : 2.6;
      const occ = pk.inferred ? 0.7 : 0.8;
      // Cars face the traffic on their side: forward on the right in right-hand traffic.
      const forward = p.oneway || (s < 0) !== C.leftHand;
      const r = stream(id, s + 3, Math.round(Ltot * 10));
      for (let sl = 2.5; sl + step < Ltot - 2.5; sl += step) {
        if (counts.parkedCars >= maxCars) break;
        const roll = r(), type = pickType(r), Lc = lengthOf(type, r), colour = Math.floor(r() * CAR_COLOURS.length);
        if (roll > occ) continue;
        const A = pointAt(sl, 0), B = pointAt(sl + step, 0);
        if (b[A.i] < outer - 0.05 || b[B.i] < outer - 0.05 || b[Math.max(0, A.i - 1)] < outer - 0.05) continue;
        const c = pointAt(sl + step / 2, s * mid);
        if (avoided(c) || C.inBuilding(c, 0.6)) continue;
        let yaw = c.dir + (forward ? 0 : Math.PI);
        // Diagonal stalls: turned 60 degrees toward the curb, nose first.
        if (ori === 'diagonal') yaw = c.dir + (forward ? 0 : Math.PI) + (forward ? s : -s) * (Math.PI / 3);
        else if (ori === 'perpendicular') yaw = c.dir + s * (Math.PI / 2) * (r() < 0.5 ? 1 : -1);
        if (ori !== 'parallel' && type === 'van') continue;   // vans do not fit angled stalls
        add(c, yaw, c.h, type, ori === 'parallel' ? Lc : Math.min(Lc, 4.6), colour,
          feat({ kind: 'parked_vehicle', cls: type, procedural: true, wayIds: e.wayIds, orientation: ori, inferred: !!pk.inferred }));
      }
    }
  }

  // ---------- surface parking lots: stalls in double rows, painted lines ----------
  for (const lot of C.lots) {
    if (lot.area < 150 || counts.parkedCars >= maxCars) continue;
    const ring = lot.outer;
    // Axis along the longest edge.
    let best = 0, ax = { x: 1, y: 0 };
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length], L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L > best) { best = L; ax = { x: (b.x - a.x) / L, y: (b.y - a.y) / L }; }
    }
    const nx = { x: -ax.y, y: ax.x };
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const q of ring) { const u = q.x * ax.x + q.y * ax.y, v = q.x * nx.x + q.y * nx.y; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    const inside = q => pointInRing(q, ring) && !lot.holes.some(hh => pointInRing(q, hh));
    const W = (u, v) => ({ x: ax.x * u + nx.x * v, y: ax.y * u + nx.y * v });
    const r = stream(lot.osm?.id ?? 0, Math.round(lot.area), 71);
    const lines = ms.get('marking', 'marking_white');
    const f = feat({ kind: 'parking_stalls', cls: 'lot', procedural: true, ...(lot.osm ? { [lot.osm.type === 'way' ? 'wayIds' : 'relationIds']: [lot.osm.id] } : {}) });
    // Rows: stall (5 m), stall (5 m), aisle (6 m); the first row faces the first aisle.
    const rows = [];
    for (let v = v0 + 0.6; v + 5 <= v1 - 0.4; v += 16) { rows.push([v + 2.5, 1]); if (v + 10 <= v1 - 0.4) rows.push([v + 7.5, -1]); }
    for (const [vc, face] of rows) {
      let prevOk = false;
      for (let u = u0 + 0.8; u + 2.5 <= u1 - 0.5; u += 2.5) {
        const c = W(u + 1.25, vc);
        const corners = [W(u + 0.05, vc - 2.4), W(u + 2.45, vc - 2.4), W(u + 2.45, vc + 2.4), W(u + 0.05, vc + 2.4)];
        const ok = corners.every(inside) && !C.inBuilding(c, 1.2) && !C.nearWay(c, 0.4);
        if (!ok) { prevOk = false; continue; }
        counts.lotStalls++;
        const h = C.ground(c.x, c.y) + C.liftOf(6) + 0.002;
        // Stall lines on both sides (the shared one once); off with the lane markings.
        for (const du of o.markings === false ? [] : prevOk ? [2.5] : [0, 2.5]) {
          const a = W(u + du, vc - 2.4), b = W(u + du, vc + 2.4);
          const q = [{ x: a.x - ax.x * 0.06, y: a.y - ax.y * 0.06 }, { x: a.x + ax.x * 0.06, y: a.y + ax.y * 0.06 }, { x: b.x + ax.x * 0.06, y: b.y + ax.y * 0.06 }, { x: b.x - ax.x * 0.06, y: b.y - ax.y * 0.06 }];
          const vi = q.map(p0 => lines.v(p0.x, p0.y, C.ground(p0.x, p0.y) + C.liftOf(6) + 0.004, p0.x, p0.y));
          lines.tUp(vi[0], vi[1], vi[2], f); lines.tUp(vi[0], vi[2], vi[3], f);
        }
        prevOk = true;
        if (counts.parkedCars >= maxCars || r() > 0.65) continue;
        const type = pickType(r), Lc = Math.min(lengthOf(type, r), 4.7), colour = Math.floor(r() * CAR_COLOURS.length);
        if (type === 'van') continue;
        // Nose in toward the stall end away from the aisle, sometimes backed in.
        const toAisle = Math.atan2(nx.y * face, nx.x * face);
        add(c, r() < 0.8 ? toAisle + Math.PI : toAisle, h, type, Lc, colour, feat({ kind: 'parked_vehicle', cls: type, procedural: true, lot: true }));
      }
    }
  }

  // ---------- bicycles leaning against facades at the back of sidewalks ----------
  {
    for (const e of net.road.edges) {
      const p = e.prof, T = e.tp;
      if (!T) continue;
      const { P, cumP } = T;
      const Ltot = cumP[cumP.length - 1], id = e.wayIds?.[0] ?? 0;
      for (const [s, sw, hw] of [[1, p.left, p.hwL], [-1, p.right, p.hwR]]) {
        if (!sw?.has || sw.width < 1.6) continue;
        const r = stream(id, s + 5, 83);
        for (let sl = 8 + r() * 10; sl < Ltot - 4; sl += 14 + r() * 14) {
          if (r() > 0.22) continue;
          let i = 1;
          while (i < P.length - 1 && cumP[i] < sl) i++;
          const a = P[i - 1], b = P[i], seg = cumP[i] - cumP[i - 1] || 1, t = (sl - cumP[i - 1]) / seg;
          const tx = (b.x - a.x) / seg, ty = (b.y - a.y) / seg, nx = -ty * s, ny = tx * s;
          const off = hw + sw.width - 0.35;
          const q = { x: a.x + (b.x - a.x) * t + nx * off, y: a.y + (b.y - a.y) * t + ny * off };
          // A facade right behind the sidewalk, and none of the bike inside a building.
          if (!C.inBuilding({ x: q.x + nx * 1.1, y: q.y + ny * 1.1 }, 0) || C.inBuilding(q, 0.25) || avoided(q)) continue;
          const k = 1 + Math.floor(r() * 3), h = a.h + (b.h - a.h) * t + C.curbHeight;
          for (let j = 0; j < k; j++) {
            const c = { x: q.x + tx * j * 0.75, y: q.y + ty * j * 0.75 };
            if (C.inBuilding(c, 0.25)) break;
            bikeMesh(ms, c, Math.atan2(ty, tx) + (r() < 0.5 ? 0 : Math.PI), h, Math.floor(r() * BIKE_COLOURS), feat({ kind: 'bicycle', procedural: true, wayIds: e.wayIds }));
            counts.parkedBikes++;
          }
        }
      }
    }
  }
  return out;
}
