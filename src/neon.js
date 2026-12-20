// Shop signs: a backlit neon sign above the ground floor of every shop, bar, restaurant,
// hotel, ... mapped in OSM (as a node or on the building). The text is a generic word for the
// category, never a brand or the mapped name. Signs face the street side of the building.

import { closestOnSegment, polygonArea } from './geom.js';
import { pointInRing } from './network.js';

const AMENITY = { restaurant: 'FOOD', fast_food: 'FOOD', cafe: 'CAFE', bar: 'BAR', pub: 'PUB', nightclub: 'CLUB', cinema: 'CINEMA',
  pharmacy: '+', bank: 'BANK', fuel: 'GAS', casino: 'CASINO', ice_cream: 'ICE', bureau_de_change: 'EXCHANGE', theatre: 'THEATRE' };
const CUISINE = { pizza: 'PIZZA', burger: 'BURGER', sushi: 'SUSHI', kebab: 'KEBAB', chinese: 'NOODLES', noodle: 'NOODLES', chicken: 'CHICKEN' };
const SHOP = { supermarket: 'MARKET', convenience: '24/7', bakery: 'BAKERY', butcher: 'MEAT', hairdresser: 'HAIR', beauty: 'BEAUTY',
  clothes: 'FASHION', shoes: 'SHOES', car_repair: 'GARAGE', car: 'CARS', electronics: 'ELECTRO', mobile_phone: 'PHONES', alcohol: 'LIQUOR',
  tattoo: 'TATTOO', optician: 'OPTIC', florist: 'FLOWERS', books: 'BOOKS', jewelry: 'GOLD', kiosk: 'KIOSK', laundry: 'LAUNDRY', pawnbroker: 'PAWN' };
const TOURISM = { hotel: 'HOTEL', motel: 'MOTEL', hostel: 'HOSTEL', guest_house: 'ROOMS' };

export function signWord(t) {
  if (!t) return null;
  if (t.amenity === 'restaurant' || t.amenity === 'fast_food') {
    for (const c of String(t.cuisine ?? '').split(';')) if (CUISINE[c.trim()]) return CUISINE[c.trim()];
  }
  if (AMENITY[t.amenity]) return AMENITY[t.amenity];
  if (TOURISM[t.tourism]) return TOURISM[t.tourism];
  if (t.leisure === 'fitness_centre') return 'GYM';
  if (t.shop && t.shop !== 'no' && t.shop !== 'vacant') return SHOP[t.shop] ?? 'SHOP';
  return null;
}
const colourOf = word => [...word].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 7;
// Material key of a neon sign: the word with non-alphanumerics as ~hex, then the colour index.
export const neonKey = (word, colour) => `neon_${word.replace(/[^A-Za-z0-9]/g, c => '~' + c.charCodeAt(0).toString(16).padStart(2, '0'))}_${colour}`;

export function emitNeon(ms, net, o, feat, groundAt, counts) {
  const fps = net.footprints ?? [];
  const pois = [];
  for (const [id, n] of net.osm?.nodes ?? []) {
    const w = signWord(n.tags);
    if (w) { const p = net.proj.forward(n.lat, n.lon); pois.push({ p, word: w, osm: { nodeId: id }, tags: n.tags }); }
  }
  for (const fp of fps) {
    const w = signWord(fp.tags);
    if (!w) continue;
    const c = fp.outer.reduce((a, q) => ({ x: a.x + q.x / fp.outer.length, y: a.y + q.y / fp.outer.length }), { x: 0, y: 0 });
    pois.push({ p: c, word: w, fp, osm: fp.osm.type === 'way' ? { wayIds: [fp.osm.id] } : { relationIds: [fp.osm.id] }, tags: fp.tags });
  }
  const out = [];
  if (!pois.length) return out;
  // Footprints in a coarse grid.
  const grid = new Map();
  const key = (i, j) => i * 100003 + j;
  for (const fp of fps) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of fp.outer) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    for (let i = Math.floor(x0 / 30); i <= Math.floor(x1 / 30); i++) for (let j = Math.floor(y0 / 30); j <= Math.floor(y1 / 30); j++) {
      if (!grid.has(key(i, j))) grid.set(key(i, j), []);
      grid.get(key(i, j)).push(fp);
    }
  }
  const used = new Map();
  for (const poi of pois) {
    let fp = poi.fp, edge = null;
    if (!fp) {
      let bd = 12;
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (const f of grid.get(key(Math.floor(poi.p.x / 30) + di, Math.floor(poi.p.y / 30) + dj)) ?? []) {
        const inside = pointInRing(poi.p, f.outer);
        for (let i = 0; i < f.outer.length; i++) {
          const a = f.outer[i], b = f.outer[(i + 1) % f.outer.length];
          const c = closestOnSegment(poi.p, a, b), d = inside ? 0 : Math.hypot(c.x - poi.p.x, c.y - poi.p.y);
          const de = Math.hypot(c.x - poi.p.x, c.y - poi.p.y);
          if (d < bd || (d === bd && de < (edge?.de ?? Infinity))) { bd = d; fp = f; edge = { i, de }; }
        }
      }
      if (!fp) continue;
    }
    const ring = polygonArea(fp.outer) >= 0 ? fp.outer : [...fp.outer].reverse();
    // Wall closest to the shop node, or to the street for building-mapped shops.
    const target = poi.fp ? (o._roadNear?.(poi.p) ?? poi.p) : poi.p;
    let best = null;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length], L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L < 2.2) continue;
      const c = closestOnSegment(target, a, b), d = Math.hypot(c.x - target.x, c.y - target.y);
      if (!best || d < best.d) best = { a, b, L, c, d, i };
    }
    if (!best) continue;
    const k = `${fp.osm.id}:${best.i}`, n = used.get(k) ?? 0;
    if (n >= 2) continue;
    used.set(k, n + 1);
    const { a, b, L } = best;
    const t = { x: (b.x - a.x) / L, y: (b.y - a.y) / L }, nOut = { x: t.y, y: -t.x };
    const W = Math.min(L * 0.8, 0.45 * poi.word.length + 0.9), H = 0.75;
    let s = (best.c.x - a.x) * t.x + (best.c.y - a.y) * t.y + (n ? (n % 2 ? 1 : -1) * (W + 0.4) : 0);
    s = Math.max(W / 2 + 0.2, Math.min(L - W / 2 - 0.2, s));
    const m = { x: a.x + t.x * s, y: a.y + t.y * s };
    const g0 = groundAt(m.x, m.y), z0 = g0 + 3.1;
    const off = 0.12;
    const colour = colourOf(poi.word);
    const keyMat = neonKey(poi.word, colour);
    const f = feat({ kind: 'shop_sign', word: poi.word, ...poi.osm, tags: poi.tags });
    const P = (u, z, d) => ({ x: m.x + t.x * u + nOut.x * d, y: m.y + t.y * u + nOut.y * d, h: z });
    // Front: the ring is counter-clockwise, so seen from the street t points right; u runs along t.
    const front = ms.get('signage', keyMat);
    const q = [P(W / 2, z0, off), P(-W / 2, z0, off), P(-W / 2, z0 + H, off), P(W / 2, z0 + H, off)];
    const id = q.map((p, i) => front.v(p.x, p.y, p.h, [1, 0, 0, 1][i], [0, 0, 1, 1][i]));
    const tri = (A, B, C) => {
      const Pz = front.pos;
      const ux = Pz[B * 3] - Pz[A * 3], uz = Pz[B * 3 + 2] - Pz[A * 3 + 2], uy = Pz[B * 3 + 1] - Pz[A * 3 + 1];
      const vx = Pz[C * 3] - Pz[A * 3], vz = Pz[C * 3 + 2] - Pz[A * 3 + 2], vy = Pz[C * 3 + 1] - Pz[A * 3 + 1];
      const nx = uy * vz - uz * vy, nz = ux * vy - uy * vx;
      if (nx * nOut.x - nz * nOut.y >= 0) front.t(A, B, C, f); else front.t(A, C, B, f);
    };
    tri(id[0], id[1], id[2]); tri(id[0], id[2], id[3]);
    // Box edges so the sign stands off the wall.
    const box = ms.get('signage', 'sign_back');
    box.face([P(-W / 2, z0 + H, off), P(W / 2, z0 + H, off), P(W / 2, z0 + H, 0.01), P(-W / 2, z0 + H, 0.01)], { x: 0, y: 0, h: 1 }, f);
    box.face([P(-W / 2, z0, off), P(W / 2, z0, off), P(W / 2, z0, 0.01), P(-W / 2, z0, 0.01)], { x: 0, y: 0, h: -1 }, f);
    box.face([P(W / 2, z0, off), P(W / 2, z0 + H, off), P(W / 2, z0 + H, 0.01), P(W / 2, z0, 0.01)], { x: t.x, y: t.y, h: 0 }, f);
    box.face([P(-W / 2, z0, off), P(-W / 2, z0 + H, off), P(-W / 2, z0 + H, 0.01), P(-W / 2, z0, 0.01)], { x: -t.x, y: -t.y, h: 0 }, f);
    out.push(m.x + nOut.x * 2.2, m.y + nOut.y * 2.2, g0, colour);
    counts.neonSigns++;
  }
  return out;
}
