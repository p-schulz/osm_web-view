// Procedural props and ground detail for open spaces: the ground between roads and buildings
// gets things a lived-in city has, chosen by context. Nothing here comes from OSM; every prop
// is a feature with `procedural: true`, and the result is deterministic for the same data.
//
// Context of a point: plaza (pedestrian area), park (park or grass cover), industrial,
// commercial, residential, civic (land use), urban (built-up ground) or rural.
//
// Anchors:
//   - building walls away from the street: dumpsters, wheelie bins, pallets, crates,
//     barrels, trash bags, containers, bike racks;
//   - paths (not sidewalks): benches facing the path, bins beside them, picnic tables in
//     parks, food carts in busy places;
//   - the outer edge of sidewalks: food stands, vending machines, bike racks, planters, bins;
//   - plazas and open lots: planters, benches, stands, container rows, pallet stacks, cones;
//   - ground decals: oil stains, tyre marks, cracks, weeds, litter, drains on paved ground;
//     dirt, flowers and leaves on grass.
// Everything keeps clear of roads, paths, rails, buildings, water and sports grounds, trees,
// mapped furniture and other props, and avoids slopes.

import { polygonArea } from './geom.js';
import { pointInRing } from './network.js';
import { neonKey } from './neon.js';
import { NEON_COLOURS } from './surfaces.js';
import { bikeMesh, BIKE_COLOURS } from './parked.js';

let BIKES = true;   // bicycles in bike racks (option parkedVehicles)

const hash = (a, b = 0, c = 0) => {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b) ^ Math.imul(c | 0, 0xc2b2ae35)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d); h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};
// Deterministic random stream for a key.
const stream = (a, b = 0, c = 0) => { let i = 0; return () => hash(a, b * 7919 + c, i++ * 2654435761); };
const pick = (r, list) => list[Math.floor(r() * list.length) % list.length];
const weighted = (r, table) => {
  let s = 0;
  for (const [, w] of table) s += w;
  let x = r() * s;
  for (const [k, w] of table) { x -= w; if (x <= 0) return k; }
  return table[table.length - 1][0];
};

export const STAND_WORDS = ['FOOD', 'HOT DOGS', 'KEBAB', 'COFFEE', 'ICE CREAM', 'NOODLES', 'TACOS', 'CREPES', 'FRIES', 'BURGERS', 'PIZZA', 'WAFFLES'];
const STAND_COL = ['stand_white', 'stand_yellow', 'stand_teal'];
const AWNING = ['awning_red', 'awning_green', 'awning_blue'];

// Bucket index over polygons {outer, holes, area} or triangles, for point queries.
function bucketIndex(items, bbox, cell = 50) {
  const map = new Map();
  const key = (i, j) => i * 100003 + j;
  for (const it of items) {
    const [x0, y0, x1, y1] = bbox(it);
    for (let i = Math.floor(x0 / cell); i <= Math.floor(x1 / cell); i++) for (let j = Math.floor(y0 / cell); j <= Math.floor(y1 / cell); j++) {
      const k = key(i, j);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(it);
    }
  }
  return p => map.get(key(Math.floor(p.x / cell), Math.floor(p.y / cell))) ?? [];
}
const ringBox = r => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const q of r) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); } return [x0, y0, x1, y1]; };
const inPoly = (c, p) => pointInRing(p, c.outer) && !c.holes.some(h => pointInRing(p, h));

// ---------- geometry ----------
function corners(c, u, len, wid) {
  const n = { x: -u.y, y: u.x };
  return [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([a, b]) => ({ x: c.x + u.x * a * len / 2 + n.x * b * wid / 2, y: c.y + u.y * a * len / 2 + n.y * b * wid / 2 }));
}
const box = (ms, group, mat, c, u, len, wid, z0, z1, f) => ms.get(group, mat).box(corners(c, u, len, wid), z0, z1, f);
function cyl(ms, group, mat, c, r, z0, z1, f, sides = 10, r1 = r) {
  const buf = ms.get(group, mat);
  const ring = k => { const a = (k / sides) * Math.PI * 2; return [Math.cos(a), Math.sin(a)]; };
  for (let k = 0; k < sides; k++) {
    const [ax, ay] = ring(k), [bx, by] = ring(k + 1);
    buf.face([{ x: c.x + ax * r, y: c.y + ay * r, h: z0 }, { x: c.x + bx * r, y: c.y + by * r, h: z0 }, { x: c.x + bx * r1, y: c.y + by * r1, h: z1 }, { x: c.x + ax * r1, y: c.y + ay * r1, h: z1 }],
      { x: (ax + bx) / 2, y: (ay + by) / 2, h: (r - r1) / Math.max(0.01, z1 - z0) }, f);
  }
  if (r1 > 0.005) buf.face(Array.from({ length: sides }, (_, k) => { const [x, y] = ring(k); return { x: c.x + x * r1, y: c.y + y * r1, h: z1 }; }), { x: 0, y: 0, h: 1 }, f);
}
// Quad with unit UVs (u to the right seen from the side the normal points to, v up).
function uvQuad(buf, P, n, f) {
  const id = P.map((q, i) => buf.v(q.x, q.y, q.h, [0, 1, 1, 0][i], [0, 0, 1, 1][i]));
  const ux = P[1].x - P[0].x, uy = P[1].y - P[0].y, uh = P[1].h - P[0].h;
  const vx = P[2].x - P[0].x, vy = P[2].y - P[0].y, vh = P[2].h - P[0].h;
  const cx = uy * vh - uh * vy, cy = uh * vx - ux * vh, ch = ux * vy - uy * vx;
  if (cx * n.x + cy * n.y + ch * (n.h ?? 0) >= 0) { buf.t(id[0], id[1], id[2], f); buf.t(id[0], id[2], id[3], f); }
  else { buf.t(id[0], id[2], id[1], f); buf.t(id[0], id[3], id[2], f); }
}
// Front panel of width W on the face of a box: centre c of the face, facing n.
function panel(ms, group, mat, c, n, W, z0, z1, f) {
  const R = { x: -n.y, y: n.x };   // right, seen from the front
  uvQuad(ms.get(group, mat), [
    { x: c.x - R.x * W / 2, y: c.y - R.y * W / 2, h: z0 }, { x: c.x + R.x * W / 2, y: c.y + R.y * W / 2, h: z0 },
    { x: c.x + R.x * W / 2, y: c.y + R.y * W / 2, h: z1 }, { x: c.x - R.x * W / 2, y: c.y - R.y * W / 2, h: z1 },
  ], n, f);
}
const at = (c, u, s, n = null, t = 0) => ({ x: c.x + u.x * s + (n ? n.x * t : 0), y: c.y + u.y * s + (n ? n.y * t : 0) });

// ---------- items ----------
// Each item: {kind, len (along u), wid (along n), group, build(ms, c, u, n, h, f)}; n is the
// side the item faces (open side, toward the path or the street).
const ITEMS = {
  bench: () => ({ kind: 'bench', len: 1.8, wid: 0.6, group: 'furniture',
    seats: (c, u, n, h) => [-0.45, 0.45].map(s => ({ ...at(at(c, u, s), n, 0.05), h, yaw: Math.atan2(n.y, n.x), kind: 'bench', sit: true })),
    build(ms, c, u, n, h, f) {
    box(ms, 'furniture', 'bench_wood', c, u, 1.8, 0.45, h + 0.42, h + 0.48, f);
    box(ms, 'furniture', 'bench_wood', at(c, n, -0.22), u, 1.8, 0.05, h + 0.5, h + 0.9, f);
    for (const s of [-0.75, 0.75]) box(ms, 'furniture', 'pole_metal', at(c, u, s), u, 0.06, 0.45, h - 0.05, h + 0.42, f);
  } }),
  bin: () => ({ kind: 'bin', len: 0.5, wid: 0.5, group: 'furniture', build(ms, c, u, n, h, f) { cyl(ms, 'furniture', 'bin', c, 0.25, h - 0.05, h + 0.9, f, 8); } }),
  wheelies: r => {
    const k = 2 + Math.floor(r() * 3), cols = Array.from({ length: k }, () => pick(r, ['wheelie_grey', 'wheelie_grey', 'wheelie_green', 'wheelie_blue', 'wheelie_brown']));
    return { kind: 'wheelie_bins', len: k * 0.7, wid: 0.78, group: 'furniture', build(ms, c, u, n, h, f) {
      for (let i = 0; i < k; i++) {
        const p = at(c, u, (i - (k - 1) / 2) * 0.7);
        box(ms, 'furniture', cols[i], p, u, 0.58, 0.72, h - 0.03, h + 1.0, f);
        box(ms, 'furniture', cols[i], at(p, n, -0.02), u, 0.62, 0.78, h + 1.0, h + 1.05, f);
      }
    } };
  },
  dumpster: r => {
    const col = pick(r, ['dumpster_green', 'dumpster_blue', 'dumpster_grey']), bags = r() < 0.5 ? 1 + Math.floor(r() * 3) : 0, seed = Math.floor(r() * 1e6);
    return { kind: 'dumpster', len: 1.95 + (bags ? 1.1 : 0), wid: 1.2, group: 'prop', build(ms, c, u, n, h, f) {
      const d = at(c, u, bags ? -0.55 : 0);
      box(ms, 'prop', col, d, u, 1.9, 1.1, h - 0.05, h + 1.15, f);
      box(ms, 'prop', col, at(d, n, 0.03), u, 1.96, 1.18, h + 1.15, h + 1.22, f);
      const q = stream(seed);
      for (let i = 0; i < bags; i++) {
        const p = at(at(d, u, 1.35 + q() * 0.35), n, (q() - 0.5) * 0.6);
        const a = q() * Math.PI, w = { x: Math.cos(a), y: Math.sin(a) };
        box(ms, 'prop', 'trash_bag', p, w, 0.5 + q() * 0.2, 0.4 + q() * 0.15, h - 0.03, h + 0.35 + q() * 0.2, f);
      }
    } };
  },
  container: r => {
    const col = pick(r, ['container_red', 'container_blue', 'container_green', 'container_orange', 'container_grey']);
    const top = r() < 0.3 ? pick(r, ['container_red', 'container_blue', 'container_grey']) : null;
    return { kind: 'container', len: 6.1, wid: 2.5, group: 'prop', build(ms, c, u, n, h, f) {
      box(ms, 'prop', col, c, u, 6.06, 2.44, h - 0.05, h + 2.59, f);
      if (top) box(ms, 'prop', top, c, u, 6.06, 2.44, h + 2.59, h + 5.18, f);
    } };
  },
  pallets: r => {
    const stacks = 1 + Math.floor(r() * 3), hs = Array.from({ length: stacks }, () => 1 + Math.floor(r() * 8));
    return { kind: 'pallets', len: stacks * 1.3, wid: 0.9, group: 'prop', build(ms, c, u, n, h, f) {
      hs.forEach((k, i) => box(ms, 'prop', 'pallet', at(c, u, (i - (stacks - 1) / 2) * 1.3), u, 1.2, 0.8, h - 0.02, h + 0.144 * k, f));
    } };
  },
  crates: r => {
    const k = 1 + Math.floor(r() * 3), s = Array.from({ length: k }, () => 0.55 + r() * 0.35);
    return { kind: 'crates', len: s.reduce((a, b) => a + b + 0.1, 0), wid: Math.max(...s), group: 'prop', build(ms, c, u, n, h, f) {
      let off = -s.reduce((a, b) => a + b + 0.1, 0) / 2;
      s.forEach((z, i) => {
        off += z / 2;
        box(ms, 'prop', 'crate', at(c, u, off), u, z, z, h - 0.02, h + z, f);
        if (i === 0 && k > 1 && z > 0.7) box(ms, 'prop', 'crate', at(c, u, off), u, z * 0.7, z * 0.7, h + z, h + z * 1.7, f);
        off += z / 2 + 0.1;
      });
    } };
  },
  barrels: r => {
    const k = 2 + Math.floor(r() * 4), col = pick(r, ['barrel_blue', 'barrel_red', 'barrel_rust', 'barrel_black']);
    const cols = Math.ceil(k / 2);
    return { kind: 'barrels', len: cols * 0.64, wid: k > 1 ? 1.28 : 0.64, group: 'prop', build(ms, c, u, n, h, f) {
      for (let i = 0; i < k; i++) {
        const p = at(at(c, u, (Math.floor(i / 2) - (cols - 1) / 2) * 0.64), n, (i % 2 ? 0.32 : -0.32));
        cyl(ms, 'prop', i === k - 1 && k > 3 ? 'barrel_rust' : col, p, 0.29, h - 0.02, h + 0.88, f, 10);
      }
    } };
  },
  cones: r => {
    const k = 3 + Math.floor(r() * 4);
    return { kind: 'cones', len: 2.4, wid: 2.4, group: 'prop', build(ms, c, u, n, h, f) {
      for (let i = 0; i < k; i++) {
        const a = (i / k) * Math.PI * 2, p = { x: c.x + Math.cos(a) * 1.0, y: c.y + Math.sin(a) * 1.0 };
        box(ms, 'prop', 'cone', p, u, 0.36, 0.36, h - 0.02, h + 0.03, f);
        cyl(ms, 'prop', 'cone', p, 0.15, h + 0.03, h + 0.72, f, 8, 0.02);
      }
    } };
  },
  planter: r => {
    const round = r() < 0.4;
    return { kind: 'planter', len: round ? 1.2 : 1.7, wid: round ? 1.2 : 0.9, group: 'furniture', build(ms, c, u, n, h, f) {
      if (round) { cyl(ms, 'furniture', 'parapet', c, 0.6, h - 0.05, h + 0.55, f, 12); cyl(ms, 'vegetation', 'hedge', c, 0.5, h + 0.55, h + 0.95, f, 10, 0.35); }
      else { box(ms, 'furniture', 'parapet', c, u, 1.6, 0.8, h - 0.05, h + 0.55, f); box(ms, 'vegetation', 'hedge', c, u, 1.45, 0.65, h + 0.55, h + 0.85, f); }
    } };
  },
  bike_rack: r => {
    const k = 3 + Math.floor(r() * 3);
    // Bicycles through about half of the hoops, alternating direction.
    const bikes = Array.from({ length: k }, () => (BIKES && r() < 0.55 ? [Math.floor(r() * BIKE_COLOURS), r() < 0.5] : null));
    return { kind: 'bike_rack', len: k * 0.8, wid: bikes.some(Boolean) ? 1.9 : 0.8, group: 'furniture', bikes: bikes.filter(Boolean).length, build(ms, c, u, n, h, f, more) {
      for (let i = 0; i < k; i++) {
        const p = at(c, u, (i - (k - 1) / 2) * 0.8);
        for (const s of [-0.3, 0.3]) box(ms, 'furniture', 'pole_metal', at(p, n, s), u, 0.05, 0.05, h - 0.05, h + 0.8, f);
        box(ms, 'furniture', 'pole_metal', p, n, 0.65, 0.05, h + 0.75, h + 0.8, f);
        if (bikes[i]) bikeMesh(ms, at(p, u, 0.1), Math.atan2(n.y, n.x) + (bikes[i][1] ? Math.PI : 0), h, bikes[i][0], more({ kind: 'bicycle', procedural: true }));
      }
    } };
  },
  picnic: () => ({ kind: 'picnic_table', len: 1.9, wid: 1.6, group: 'furniture',
    // Seated facing the table from both sides.
    seats: (c, u, n, h) => [[-0.62, 1], [0.62, -1]].flatMap(([o, d]) => [-0.45, 0.45].map(s => ({ ...at(at(c, u, s), n, o * 0.85), h, yaw: Math.atan2(n.y * d, n.x * d), kind: 'picnic', sit: true }))),
    build(ms, c, u, n, h, f) {
    box(ms, 'furniture', 'bench_wood', c, u, 1.8, 0.75, h + 0.72, h + 0.77, f);
    for (const s of [-0.62, 0.62]) box(ms, 'furniture', 'bench_wood', at(c, n, s), u, 1.8, 0.26, h + 0.42, h + 0.46, f);
    for (const s of [-0.7, 0.7]) box(ms, 'furniture', 'bench_wood', at(c, u, s), u, 0.08, 1.5, h - 0.03, h + 0.42, f);
    for (const s of [-0.7, 0.7]) box(ms, 'furniture', 'bench_wood', at(c, u, s), u, 0.08, 0.5, h + 0.42, h + 0.72, f);
  } }),
  vending: r => {
    const k = r() < 0.4 ? 2 : 1;
    return { kind: 'vending_machine', len: k * 1.0, wid: 0.85, group: 'furniture', glow: true, build(ms, c, u, n, h, f) {
      for (let i = 0; i < k; i++) {
        const p = at(c, u, (i - (k - 1) / 2) * 1.0);
        box(ms, 'furniture', 'vending_body', p, u, 0.95, 0.8, h - 0.05, h + 1.85, f);
        panel(ms, 'furniture', 'vending_front', at(p, n, 0.405), n, 0.95, h, h + 1.85, f);
      }
    } };
  },
  stand: r => {
    const word = pick(r, STAND_WORDS), body = pick(r, STAND_COL), aw = pick(r, AWNING), colour = Math.floor(r() * NEON_COLOURS.length);
    return { kind: 'food_stand', word, colour, len: 2.9, wid: 3.1, group: 'prop', build(ms, c, u, n, h, f) {
      // Body set back so that the awning stays inside the footprint.
      const b = at(c, n, -0.55);
      box(ms, 'prop', body, b, u, 2.6, 1.9, h - 0.05, h + 2.2, f);
      panel(ms, 'prop', 'stand_front', at(b, n, 0.951), n, 2.6, h, h + 2.2, f);
      // Awning: sloped striped sheet over the serving hatch, both sides visible.
      const R = u, e0 = at(b, n, 0.95), e1 = at(b, n, 2.05);
      const P = [{ ...at(e0, R, -1.4), h: h + 2.15 }, { ...at(e0, R, 1.4), h: h + 2.15 }, { ...at(e1, R, 1.4), h: h + 1.8 }, { ...at(e1, R, -1.4), h: h + 1.8 }];
      const buf = ms.get('prop', aw);
      buf.face(P, { x: n.x * 0.3, y: n.y * 0.3, h: 1 }, f);
      buf.face(P, { x: -n.x * 0.3, y: -n.y * 0.3, h: -1 }, f);
      // Roof sign with a neon word.
      box(ms, 'signage', 'sign_back', at(b, n, 0.8), u, 2.3, 0.12, h + 2.2, h + 2.8, f);
      panel(ms, 'signage', neonKey(word, colour), at(b, n, 0.865), n, 2.2, h + 2.25, h + 2.75, f);
    } };
  },
  cart: r => {
    const body = pick(r, STAND_COL), aw = pick(r, AWNING);
    return { kind: 'food_cart', len: 2.4, wid: 2.4, group: 'prop', build(ms, c, u, n, h, f) {
      box(ms, 'prop', body, c, u, 1.7, 0.9, h + 0.35, h + 1.05, f);
      for (const s of [-0.55, 0.55]) box(ms, 'prop', 'trash_bag', at(at(c, u, s), n, -0.46), u, 0.45, 0.06, h - 0.02, h + 0.45, f);
      cyl(ms, 'prop', 'pole_metal', c, 0.03, h + 1.05, h + 2.25, f, 6);
      const buf = ms.get('prop', aw), S = 10, R0 = 1.15;
      for (let k = 0; k < S; k++) {
        const a = (k / S) * Math.PI * 2, b = ((k + 1) / S) * Math.PI * 2;
        const A = { x: c.x + Math.cos(a) * R0, y: c.y + Math.sin(a) * R0, h: h + 1.95 }, B = { x: c.x + Math.cos(b) * R0, y: c.y + Math.sin(b) * R0, h: h + 1.95 }, T = { x: c.x, y: c.y, h: h + 2.4 };
        buf.face([A, B, T], { x: Math.cos((a + b) / 2), y: Math.sin((a + b) / 2), h: 2 }, f);
        buf.face([A, B, T], { x: -Math.cos((a + b) / 2), y: -Math.sin((a + b) / 2), h: -2 }, f);
      }
    } };
  },
};

// Recipes per anchor and context: [item, weight]; the anchor's probability is separate.
const WALL = {
  industrial: [['dumpster', 3], ['pallets', 3], ['barrels', 2], ['crates', 2], ['container', 1.5]],
  commercial: [['dumpster', 4], ['wheelies', 2], ['crates', 1.5], ['pallets', 1]],
  urban: [['dumpster', 3], ['wheelies', 3], ['crates', 1], ['pallets', 1], ['barrels', 0.5]],
  residential: [['wheelies', 6], ['bike_rack', 1.5], ['bench', 1]],
  civic: [['bike_rack', 3], ['bin', 2], ['wheelies', 1]],
  plaza: [['bin', 2], ['bike_rack', 1]],
  park: [['bin', 1]], rural: [['pallets', 1], ['barrels', 1], ['wheelies', 1]],
};
const WALL_P = { industrial: 0.5, commercial: 0.4, urban: 0.35, residential: 0.3, civic: 0.25, plaza: 0.15, park: 0.04, rural: 0.06 };
const CURB = {
  commercial: [['stand', 3], ['vending', 2], ['bike_rack', 2], ['planter', 2], ['bin', 2]],
  urban: [['stand', 2], ['vending', 2], ['bin', 2], ['bike_rack', 1], ['planter', 1]],
  plaza: [['stand', 3], ['planter', 2], ['bin', 1]],
  civic: [['bike_rack', 3], ['bin', 2], ['bench', 2]],
  residential: [['bin', 2], ['bench', 1], ['planter', 1]],
};
const CURB_P = { commercial: 0.45, urban: 0.3, plaza: 0.4, civic: 0.3, residential: 0.12 };
const LOT = {
  industrial: [['container', 3], ['pallets', 3], ['barrels', 2], ['crates', 1.5], ['cones', 1]],
  urban: [['dumpster', 1], ['cones', 1], ['pallets', 1], ['crates', 0.5], ['planter', 1], ['bench', 1], ['stand', 0.3]],
  commercial: [['planter', 2], ['bench', 1], ['bin', 1], ['stand', 0.6], ['vending', 0.4]],
  plaza: [['planter', 3], ['bench', 2], ['bin', 1.5], ['stand', 0.8], ['bike_rack', 0.8], ['cart', 0.6]],
  park: [['picnic', 2], ['bench', 2], ['bin', 1]],
  residential: [['picnic', 1], ['wheelies', 1], ['bench', 1], ['planter', 1], ['bike_rack', 0.5]],
  civic: [['bench', 2], ['bike_rack', 2], ['planter', 1]],
  rural: [['pallets', 1], ['barrels', 1]],
};
const LOT_P = { industrial: 0.3, urban: 0.08, commercial: 0.08, plaza: 0.25, park: 0.08, residential: 0.04, civic: 0.08, rural: 0.004 };
const DECALS = {
  industrial: [['oil', 4], ['tyre', 3], ['crack', 2], ['weeds', 2], ['litter', 1], ['drain', 0.5]],
  urban: [['oil', 2.5], ['crack', 2.5], ['weeds', 2], ['litter', 2], ['tyre', 1], ['drain', 1]],
  commercial: [['litter', 3], ['crack', 2], ['oil', 1.5], ['drain', 1.5], ['weeds', 0.5]],
  plaza: [['litter', 3], ['crack', 1], ['drain', 1.5], ['weeds', 0.5]],
  residential: [['weeds', 3], ['crack', 2], ['dirt', 2], ['oil', 1], ['flowers', 1], ['litter', 0.5]],
  civic: [['crack', 2], ['weeds', 2], ['litter', 1], ['drain', 1]],
  park: [['dirt', 4], ['flowers', 3], ['leaves', 3]],
  rural: [['dirt', 3], ['flowers', 1], ['leaves', 1]],
};
const DECAL_P = { industrial: 0.4, urban: 0.35, commercial: 0.3, plaza: 0.3, residential: 0.25, civic: 0.22, park: 0.2, rural: 0.08 };
const DECAL_SIZE = { oil: [1.2, 3], tyre: [1, 4], crack: [1.2, 3], weeds: [0.7, 1.6], litter: [0.6, 1.3], drain: [0.6, 0.9], dirt: [1.5, 3.5], flowers: [1, 2.4], leaves: [1.5, 3] };
const GRASS_DECAL = /^(dirt|flowers|leaves)$/;

// C: { half, G, ground, nearWay(p, extra), inBuilding(p, pad), onBare(p), covers, uses, urban,
//      plazaTris, footprints, roads, paths, obstacles (x, y, r triplets), liftOf(z), coverZ, useZ }
export function emitProps(ms, C, o, feat, counts) {
  const out = { points: [], lines: [], neon: [], seats: [] };
  const dens = Math.max(0, +(o.propDensity ?? 1));
  BIKES = o.parkedVehicles !== false;
  counts.props = 0; counts.decals = 0; counts.propKinds = {};
  if (!dens) return out;
  const half = C.half;
  const maxProps = Math.round((o.maxProps ?? 6000) * Math.min(2, dens));
  const maxDecals = Math.round((o.maxDecals ?? 9000) * Math.min(2, dens));

  // ---------- context ----------
  const coverIdx = bucketIndex(C.covers, c => ringBox(c.outer));
  const useIdx = bucketIndex(C.uses, c => ringBox(c.outer));
  const urbanIdx = bucketIndex(C.urban, c => ringBox(c.outer));
  const plazaIdx = bucketIndex(C.plazaTris, t => ringBox(t), 25);
  const smallest = (cands, p) => { let best = null; for (const c of cands) if ((!best || c.area < best.area) && inPoly(c, p)) best = c; return best; };
  const coverAt = p => smallest(coverIdx(p), p)?.cls ?? null;
  const useAt = p => smallest(useIdx(p), p)?.cls ?? null;
  const inUrban = p => urbanIdx(p).some(c => inPoly(c, p));
  const plazaAt = p => {
    for (const [A, B, D] of plazaIdx(p)) {
      const den = (B.y - D.y) * (A.x - D.x) + (D.x - B.x) * (A.y - D.y);
      if (Math.abs(den) < 1e-9) continue;
      const l1 = ((B.y - D.y) * (p.x - D.x) + (D.x - B.x) * (p.y - D.y)) / den, l2 = ((D.y - A.y) * (p.x - D.x) + (A.x - D.x) * (p.y - D.y)) / den, l3 = 1 - l1 - l2;
      if (l1 >= 0 && l2 >= 0 && l3 >= 0) return A.h * l1 + B.h * l2 + D.h * l3 + 0.02;
    }
    return null;
  };
  const ctxAt = p => {
    if (plazaAt(p) != null) return 'plaza';
    const cv = coverAt(p);
    if (cv === 'park' || cv === 'grass') return 'park';
    if (cv) return null;     // woods, water, pitches, playgrounds, parking, sand, farmland
    const u = useAt(p);
    if (u === 'industrial' || u === 'railway' || u === 'military') return 'industrial';
    if (u === 'commercial' || u === 'retail') return 'commercial';
    if (u === 'residential') return 'residential';
    if (u === 'education' || u === 'civic') return 'civic';
    return inUrban(p) ? 'urban' : 'rural';
  };
  const heightAt = p => plazaAt(p) ?? C.ground(p.x, p.y);

  // ---------- occupancy ----------
  const occ = new Map();
  const ok = (i, j) => i * 100003 + j;
  const addOcc = (x, y, r) => { const k = ok(Math.floor(x / 4), Math.floor(y / 4)); if (!occ.has(k)) occ.set(k, []); occ.get(k).push({ x, y, r }); };
  const occupied = (x, y, r) => {
    const R = Math.ceil((r + 4) / 4);
    for (let i = Math.floor(x / 4) - R; i <= Math.floor(x / 4) + R; i++) for (let j = Math.floor(y / 4) - R; j <= Math.floor(y / 4) + R; j++) {
      for (const c of occ.get(ok(i, j)) ?? []) if (Math.hypot(c.x - x, c.y - y) < r + c.r) return true;
    }
    return false;
  };
  for (let k = 0; k < C.obstacles.length; k += 3) addOcc(C.obstacles[k], C.obstacles[k + 1], C.obstacles[k + 2] + 0.4);
  // Circles covering a len x wid rectangle.
  const circles = (c, u, len, wid) => {
    const m = Math.max(1, Math.ceil(len / wid)), step = len / m, r = Math.hypot(step, wid) / 2;
    return Array.from({ length: m }, (_, i) => ({ ...at(c, u, (i - (m - 1) / 2) * step), r }));
  };
  const place = (item, c, u, n, wayClear, key) => {
    if (counts.props >= maxProps) return false;
    const cs = circles(c, u, item.len, item.wid);
    for (const q of cs) {
      if (Math.abs(q.x) > half - q.r - 1 || Math.abs(q.y) > half - q.r - 1) return false;
      if (C.inBuilding(q, q.r + 0.2) || C.nearWay(q, wayClear ?? q.r + 0.4) || C.onBare(q) || occupied(q.x, q.y, q.r)) return false;
    }
    // The corners too: a circle's centre clear of the ways does not keep a wide item off them.
    for (const a of [-1, 1]) for (const b of [-1, 1]) if (C.nearWay(at(at(c, u, a * item.len / 2), n, b * item.wid / 2), wayClear ?? 0.4)) return false;
    // Flat enough, and all on the same surface kind (not half on a plaza).
    const pts = [...corners(c, u, item.len, item.wid), c];
    const hs = pts.map(heightAt);
    const lo = Math.min(...hs), hi = Math.max(...hs);
    if (hi - lo > 0.25 + 0.06 * Math.max(item.len, item.wid)) return false;
    const f = feat({ kind: 'prop', cls: item.kind, procedural: true, ...(item.word ? { word: item.word } : {}) });
    item.build(ms, c, u, n, lo, f, extra => feat(extra));
    if (item.seats) out.seats.push(...item.seats(c, u, n, lo));
    if (item.bikes) counts.parkedBikes = (counts.parkedBikes ?? 0) + item.bikes;
    for (const q of cs) addOcc(q.x, q.y, q.r);
    if (item.len > 1.25 * item.wid) {     // a capsule along the long side; round things a circle
      const a = at(c, u, -item.len / 2 + item.wid / 2), b = at(c, u, item.len / 2 - item.wid / 2);
      out.lines.push({ pts: Float32Array.of(a.x, a.y, b.x, b.y), w: item.wid });
    } else out.points.push(c.x, c.y, Math.max(item.len, item.wid) / 2);
    if (item.kind === 'food_stand') out.neon.push(c.x + n.x * 2.4, c.y + n.y * 2.4, lo, item.colour);
    counts.props++;
    counts.propKinds[item.kind] = (counts.propKinds[item.kind] ?? 0) + 1;
    return true;
  };
  const unit = a => ({ x: Math.cos(a), y: Math.sin(a) });

  // ---------- 1. building walls away from the street ----------
  for (const fp of C.footprints) {
    if (fp.part || fp.outer.length < 3) continue;
    const ring = polygonArea(fp.outer) >= 0 ? fp.outer : [...fp.outer].reverse();
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length], L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L < 4) continue;
      const r = stream(fp.osm.id, i, 11);
      const t = { x: (b.x - a.x) / L, y: (b.y - a.y) / L }, nOut = { x: t.y, y: -t.x };
      const s = L * (0.2 + 0.6 * r());
      const m = at(a, t, s);
      const probe = at(m, nOut, 1.6);
      if (C.nearWay(probe, 4)) continue;                   // street front stays clear
      const ctx = ctxAt(probe);
      if (!ctx || r() > (WALL_P[ctx] ?? 0) * dens * Math.min(1.5, L / 12)) continue;
      const item = ITEMS[weighted(r, WALL[ctx])](r);
      if (item.len > L - 0.5) continue;
      place(item, at(m, nOut, item.wid / 2 + 0.15), t, nOut);
    }
  }

  // ---------- 2. paths: benches facing the path, bins, picnic tables, carts ----------
  for (const e of C.paths) {
    if (e.prof.sidewalk || e.prof.cls === 'steps' || e.pts.length < 2) continue;
    const id = e.wayIds?.[0] ?? e.id ?? 0;
    const r = stream(id, e.pts.length, 23);
    let acc = 0, next = 6 + r() * 14, side = r() < 0.5 ? 1 : -1;
    for (let k = 0; k < e.pts.length - 1; k++) {
      const a = e.pts[k], b = e.pts[k + 1], L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L < 1e-6) continue;
      const t = { x: (b.x - a.x) / L, y: (b.y - a.y) / L };
      while (next <= acc + L) {
        const p = at(a, t, next - acc);
        side = -side;
        const n = { x: -t.y * side, y: t.x * side };        // away from the path
        const off = e.prof.width / 2 + 0.75;
        const ctx = ctxAt(at(p, n, off + 1));
        const P = { park: 0.75, plaza: 0.6, civic: 0.45, commercial: 0.45, urban: 0.4, residential: 0.35 }[ctx] ?? 0;
        if (r() < P * dens) {
          const bench = ITEMS.bench();
          const c = at(p, n, off + bench.wid / 2);
          if (place(bench, c, t, { x: -n.x, y: -n.y }, 0.3) && r() < 0.5) place(ITEMS.bin(), at(c, t, 1.4), t, n, 0.3);
          if (ctx === 'park' && r() < 0.15) place(ITEMS.picnic(), at(p, n, off + 4.5), t, n);
          if (/^(plaza|commercial|urban)$/.test(ctx) && r() < 0.08) place(ITEMS.cart(r), at(p, n, off + 1.6), t, { x: -n.x, y: -n.y }, 0.3);
        }
        next += { park: 24, plaza: 18 }[ctx] ?? 32;
      }
      acc += L;
    }
  }

  // ---------- 3. outer edge of sidewalks: stands, vending machines, racks, planters ----------
  for (const e of C.roads) {
    const id = e.wayIds?.[0] ?? e.id ?? 0;
    for (const side of [1, -1]) {
      const sw = side > 0 ? e.prof.left : e.prof.right, hw = side > 0 ? e.prof.hwL : e.prof.hwR;
      if (!sw.has || e.pts.length < 2) continue;
      const r = stream(id, side + 2, 37);
      let acc = 0, next = 10 + r() * 30;
      for (let k = 0; k < e.pts.length - 1; k++) {
        const a = e.pts[k], b = e.pts[k + 1], L = Math.hypot(b.x - a.x, b.y - a.y);
        if (L < 1e-6) continue;
        const t = { x: (b.x - a.x) / L, y: (b.y - a.y) / L }, n = { x: -t.y * side, y: t.x * side };
        while (next <= acc + L) {
          const p = at(a, t, next - acc);
          next += 40;
          const edge = hw + sw.width + 0.35;
          const ctx = ctxAt(at(p, n, edge + 2));
          if (!CURB[ctx] || r() > CURB_P[ctx] * dens) continue;
          const item = ITEMS[weighted(r, CURB[ctx])](r);
          place(item, at(p, n, edge + item.wid / 2), t, { x: -n.x, y: -n.y }, 0.2);
        }
        acc += L;
      }
    }
  }

  // ---------- 4. plazas and open lots ----------
  const lotCell = Math.max(12, half / 80);
  const wayDir = p => {
    let best = null, bd = 40;
    for (const it of C.ways.query(p, 40)) {
      const dx = it.b.x - it.a.x, dy = it.b.y - it.a.y, l2 = dx * dx + dy * dy;
      if (l2 < 1e-9) continue;
      const s = Math.max(0, Math.min(1, ((p.x - it.a.x) * dx + (p.y - it.a.y) * dy) / l2));
      const d = Math.hypot(it.a.x + dx * s - p.x, it.a.y + dy * s - p.y);
      if (d < bd) { bd = d; best = Math.atan2(dy, dx); }
    }
    return best;
  };
  for (let gx = -half; gx < half; gx += lotCell) for (let gy = -half; gy < half; gy += lotCell) {
    const r = stream(Math.round(gx * 10), Math.round(gy * 10), 41);
    const gate = r();
    if (gate > 0.32 * dens) continue;                      // cheap reject before the context
    const p = { x: gx + lotCell * (0.15 + 0.7 * r()), y: gy + lotCell * (0.15 + 0.7 * r()) };
    const ctx = ctxAt(p);
    if (!ctx || gate > (LOT_P[ctx] ?? 0) * dens) continue;
    const yaw = wayDir(p) ?? r() * Math.PI;
    const u = unit(yaw), n = { x: -u.y, y: u.x };
    const kind = weighted(r, LOT[ctx]);
    if (kind === 'container') {
      // A row of containers side by side.
      const k = 2 + Math.floor(r() * 3);
      for (let i = 0; i < k; i++) place(ITEMS.container(r), at(p, n, i * 2.7), u, n);
    } else place(ITEMS[kind](r), p, u, r() < 0.5 ? n : { x: -n.x, y: -n.y });
  }

  // ---------- 5. ground decals ----------
  const decalCell = Math.max(5, half / 110);
  for (let gx = -half; gx < half; gx += decalCell) for (let gy = -half; gy < half; gy += decalCell) {
    if (counts.decals >= maxDecals) break;
    const r = stream(Math.round(gx * 10), Math.round(gy * 10), 53);
    const gate = r();
    if (gate > 0.4 * dens) continue;
    const p = { x: gx + decalCell * r(), y: gy + decalCell * r() };
    const ctx = ctxAt(p);
    if (!ctx || gate > (DECAL_P[ctx] ?? 0) * dens) continue;
    const kind = weighted(r, DECALS[ctx]);
    const [s0, s1] = DECAL_SIZE[kind], size = s0 + (s1 - s0) * r();
    const L = kind === 'tyre' ? size * 2.4 : size, W = size;
    const R = Math.hypot(L, W) / 2;
    if (Math.abs(p.x) > half - R || Math.abs(p.y) > half - R) continue;
    if (C.inBuilding(p, R) || C.nearWay(p, R + 0.2) || C.onBare(p) || occupied(p.x, p.y, 0.1)) continue;
    const u = unit(r() * Math.PI * 2);
    const plaza = plazaAt(p);
    // Just above the topmost draped layer here (or the plaza surface).
    const z = Math.max(0.2, C.coverZ[coverAt(p)] ?? 0, C.useZ[useAt(p)] ?? 0, inUrban(p) ? 0.2 : 0) + 0.4;
    const lift = C.liftOf(z);
    const grass = GRASS_DECAL.test(kind);
    const buf = ms.get(grass ? 'landcover' : 'landuse_paved', 'decal_' + kind);
    const f = feat({ kind: 'decal', cls: kind, procedural: true });
    const cs = corners(p, u, L, W);
    const vi = cs.map((q, i) => buf.v(q.x, q.y, (plaza ?? C.ground(q.x, q.y)) + (plaza != null ? 0.012 : lift), [1, 0, 0, 1][i], [1, 1, 0, 0][i]));
    buf.tUp(vi[0], vi[1], vi[2], f); buf.tUp(vi[0], vi[2], vi[3], f);
    counts.decals++;
  }
  return out;
}
