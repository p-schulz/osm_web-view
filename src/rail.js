// Railway track geometry: ballast bed, sleepers and rails on ballasted track; rail heads flush
// with the road for trams in the street and across level crossings.
//
// Rail point heights are the formation level (bottom of the ballast). The running surface is
// RAIL_TOP above it. Within RAIL_SINK metres of a level crossing the track sinks so that the
// rail heads meet the road surface.

import { RAIL_TOP } from './profile.js';
import { cumulative, frames, offsetPts, pointAt, slice, norm } from './geom.js';
import { bridgeStructure, isDeck, BRIDGE } from './bridges.js';

const BALLAST_H = 0.35, SLEEPER_TOP = 0.45, RAIL_W = 0.072, SLEEPER_STEP = 0.6;
const TRACK_SPACING = 4.0, RAIL_SINK = 20;

export function emitRails(ms, net, o, feat, surfaceH, counts, bridge) {
  const ballast = ms.get('rail', 'ballast'), sleeper = ms.get('rail', 'sleeper'), steel = ms.get('rail', 'rail_steel');
  for (const e of net.rail.edges) {
    const p = e.prof;
    const f = feat({ kind: 'rail', cls: p.cls, wayIds: e.wayIds, tags: e.way.tags, gauge: p.gauge, tracks: p.tracks, embedded: p.embedded, length: e.L });
    const pts = e.pts, cum = e.cum, L = e.L;
    if (L < 0.5) continue;
    const xA = net.roadInfo.get(e.a), xB = net.roadInfo.get(e.b);      // level crossings
    const zA = xA ? xA.hw + 0.5 : 0, zB = xB ? xB.hw + 0.5 : 0;
    const sink = s => Math.max(
      xA ? RAIL_TOP * Math.min(1, Math.max(0, 1 - (s - zA) / RAIL_SINK)) : 0,
      xB ? RAIL_TOP * Math.min(1, Math.max(0, 1 - (L - s - zB) / RAIL_SINK)) : 0);
    const offsets = Array.from({ length: p.tracks }, (_, k) => (k - (p.tracks - 1) / 2) * TRACK_SPACING);
    const zfix = (e.index % 7) * 0.002;   // overlapping beds at switches resolve deterministically
    // Running line for the rail simulation: rail top every 3 m, flush with the road on
    // embedded track and next to level crossings.
    {
      const R = resample(pts, 3), cR = cumulative(R);
      e.run = R.map((q, i) => {
        const s = cR[i], flushHere = p.embedded || (xA && s < Math.min(zA, L / 2)) || (xB && s > Math.max(L - zB, L / 2));
        return { x: q.x, y: q.y, h: flushHere ? surfaceH(q) + 0.004 : q.h + RAIL_TOP - sink(s) };
      });
      e.trackOffsets = offsets;
    }

    // Rail heads flush with a road surface (embedded track, level crossing zones).
    const flush = (s0, s1) => {
      if (s1 - s0 < 0.2) return;
      const P = resample(slice(pts, cum, s0, s1), 1.5).map(q => ({ ...q, h: surfaceH(q) + 0.004 }));
      const fr = frames(P);
      for (const off of offsets) for (const side of [-1, 1]) {
        const c = off + side * (p.gauge / 2 + RAIL_W / 2);
        const l = offsetPts(P, fr, c + RAIL_W / 2), r = offsetPts(P, fr, c - RAIL_W / 2);
        steel.strip(l, r, f, i => [0, i], i => [1, i]);
      }
      counts.railFlush += s1 - s0;
    };
    if (p.embedded) { flush(0, L); continue; }
    if (xA) flush(0, Math.min(zA, L / 2));
    if (xB) flush(Math.max(L - zB, L / 2), L);
    const s0 = xA ? zA : 0, s1 = xB ? L - zB : L;
    if (s1 - s0 < 0.5) continue;

    // Ballast bed for all tracks of the edge.
    const P = resample(slice(pts, cum, s0, s1), 4);
    const cP = cumulative(P);
    for (let i = 0; i < P.length; i++) P[i] = { ...P[i], h: P[i].h - sink(s0 + cP[i]) + zfix };
    const fr = frames(P);
    const spread = (p.tracks - 1) * TRACK_SPACING;
    const top = spread / 2 + 1.6, bot = top + 0.7;
    if (p.bed) {
      const lift = (arr, dh) => arr.map(q => ({ x: q.x, y: q.y, h: q.h + dh }));
      const BL = offsetPts(P, fr, bot), TL = lift(offsetPts(P, fr, top), BALLAST_H);
      const TR = lift(offsetPts(P, fr, -top), BALLAST_H), BR = offsetPts(P, fr, -bot);
      const uv = arr => i => [arr[i].x, arr[i].y];
      ballast.strip(BL, TL, f, uv(BL), uv(TL));
      ballast.strip(TL, TR, f, uv(TL), uv(TR));
      ballast.strip(TR, BR, f, uv(TR), uv(BR));
      const last = P.length - 1;
      const tS = { x: fr[0].tx, y: fr[0].ty }, tE = { x: fr[last].tx, y: fr[last].ty };
      ballast.face([BL[0], TL[0], TR[0], BR[0]], { x: -tS.x, y: -tS.y, h: 0 }, f);
      ballast.face([BL[last], TL[last], TR[last], BR[last]], { x: tE.x, y: tE.y, h: 0 }, f);
    }
    // Bridge decks: fascia on both bed edges, slab, parapets and piers; embankment walls on
    // lifted approaches in flat mode (terrain mode shapes the ground instead).
    if (P.some(q => isDeck(q) || q.lift > 0.3)) {
      const deckW = ms.get('bridge', 'bridge');
      const depth = P.map(q => (isDeck(q) ? BRIDGE.rail.depth : net.terrain ? 0 : q.lift));
      const BLo = offsetPts(P, fr, bot), BRo = offsetPts(P, fr, -bot);
      deckW.wall(BLo, BLo.map(q => q.h), BLo.map((q, i) => q.h - depth[i]), 1, f);
      deckW.wall(BRo, BRo.map(q => q.h), BRo.map((q, i) => q.h - depth[i]), -1, f);
      if (o.bridgeStructures) bridgeStructure(ms, P, fr, P.map(() => ({ l: bot, r: bot })), P.map(q => ({ l: q.h, r: q.h })), 'rail', f, bridge.groundAt, bridge.obstacles(), counts);
    }

    // Sleepers and rails per track.
    const base = p.bed ? BALLAST_H : 0;
    const len = cP[cP.length - 1];
    for (const off of offsets) {
      if (p.bed && o.railDetail !== false) {
        for (let s = 0.4; s < len - 0.3; s += SLEEPER_STEP) {
          const q = pointAt(P, cP, s);
          const a = P[q.seg], b = P[q.seg + 1];
          const t = norm(b.x - a.x, b.y - a.y), n = { x: -t.y, y: t.x };
          const cx = q.x + n.x * off, cy = q.y + n.y * off;
          const corner = (u, v) => ({ x: cx + t.x * u + n.x * v, y: cy + t.y * u + n.y * v });
          sleeper.box([corner(-0.125, -1.3), corner(0.125, -1.3), corner(0.125, 1.3), corner(-0.125, 1.3)], q.h + base - 0.02, q.h + SLEEPER_TOP, f);
          counts.sleepers++;
        }
      }
      for (const side of [-1, 1]) {
        const c = off + side * (p.gauge / 2 + RAIL_W / 2);
        const at = (d, dh) => offsetPts(P, fr, c + d).map(q => ({ x: q.x, y: q.y, h: q.h + dh }));
        const lt = at(RAIL_W / 2, RAIL_TOP), rt = at(-RAIL_W / 2, RAIL_TOP);
        steel.strip(lt, rt, f, i => [0, i], i => [1, i]);
        const lb = at(RAIL_W / 2, SLEEPER_TOP - 0.01), rb = at(-RAIL_W / 2, SLEEPER_TOP - 0.01);
        steel.wall(lt, lt.map(q => q.h), lb.map(q => q.h), 1, f);
        steel.wall(rt, rt.map(q => q.h), rb.map(q => q.h), -1, f);
      }
    }
    counts.railLength += len;
  }
}

// Insert points so that segments are at most `step` long (smooth sink ramps and flush heights).
function resample(P, step) {
  const out = [P[0]];
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1];
    const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step);
    for (let k = 1; k < n; k++) {
      const t = k / n;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, h: a.h + (b.h - a.h) * t, lift: (a.lift ?? 0) + ((b.lift ?? 0) - (a.lift ?? 0)) * t, bridge: (a.bridge ?? 0) + ((b.bridge ?? 0) - (a.bridge ?? 0)) * t });
    }
    out.push(b);
  }
  return out;
}
