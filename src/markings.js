// Road markings: lane lines, stop / give-way lines, turn arrows, parking bays, crossings.

import { ROAD_CLASSES } from './profile.js';
import { cumulative, slice, frames, offsetPts, dashes, pointAt, norm } from './geom.js';

export const MARK_DH = 0.012;    // markings above the road surface

export function ribbon(buf, P, width, dh, f) {
  if (P.length < 2) return;
  const fr = frames(P);
  const L = offsetPts(P, fr, width / 2).map(q => ({ ...q, h: q.h + dh }));
  const R = offsetPts(P, fr, -width / 2).map(q => ({ ...q, h: q.h + dh }));
  const cum = cumulative(P);
  buf.strip(L, R, f, i => [width / 2, cum[i]], i => [-width / 2, cum[i]]);
}

// Line along P: dashed (dash/gap) except inside solid zones given as fractions [f0, f1] of its length.
export function line(buf, P, width, dash, gap, dh, f, margin = 0, solidZones = []) {
  const cum = cumulative(P);
  const L = cum[cum.length - 1];
  if (L < 2 * margin + 0.3) return;
  let iv;
  if (gap <= 0) iv = [[margin, L - margin]];
  else {
    const zones = solidZones.map(([a, b]) => [Math.max(margin, a * L), Math.min(L - margin, b * L)]).filter(([a, b]) => b - a > 0.5);
    iv = dashes(L, dash, gap, margin).filter(([a, b]) => !zones.some(([z0, z1]) => b > z0 && a < z1));
    iv.push(...zones);
  }
  for (const [s0, s1] of iv) ribbon(buf, slice(P, cum, s0, s1), width, dh, f);
}

// Straight segment from lateral u0 to u1 across the road at arclength s of P.
function across(P, cum, s, u0, u1) {
  const p = pointAt(P, cum, s);
  const a = P[p.seg], b = P[p.seg + 1];
  const t = norm(b.x - a.x, b.y - a.y);
  return [{ x: p.x - t.y * u0, y: p.y + t.x * u0, h: p.h }, { x: p.x - t.y * u1, y: p.y + t.x * u1, h: p.h }];
}

// Lane interval [lo, hi] (edge lateral coordinates) of the lanes travelling toward the edge
// end (towardEnd) or toward its start.
export function laneInterval(p, towardEnd, leftHand) {
  const tw = p.travel, n = p.lanes, lw = tw / n;
  const k = towardEnd ? p.lanesFwd : p.lanesBwd;
  if (!k) return null;
  const onRight = towardEnd !== leftHand;     // RHT: forward lanes right of the centreline
  return onRight ? [-tw / 2, -tw / 2 + k * lw] : [tw / 2 - k * lw, tw / 2];
}

// Lateral intervals of bus lanes ([lo, hi] in edge coordinates).
export function busIntervals(p, leftHand) {
  const out = [];
  const lw = p.travel / p.lanes;
  for (const [toEnd, d, n] of [[true, p.bus?.fwd, p.lanesFwd], [false, p.bus?.bwd, p.lanesBwd]]) {
    if (!d || !n) continue;
    const iv = laneInterval(p, toEnd, leftHand);
    const idx = new Set(d.idx);
    for (let k = 0; k < d.outer; k++) idx.add(leftHand ? k : n - 1 - k);   // outermost lanes
    for (const i of idx) {
      // Lane i counted from the left in travel direction.
      out.push(toEnd ? [iv[1] - (i + 1) * lw, iv[1] - i * lw] : [iv[0] + i * lw, iv[0] + (i + 1) * lw]);
    }
  }
  return out;
}

export function laneMarkings(ms, P, fr, p, f, style, zones) {
  const c = ROAD_CLASSES[p.cls];
  const tw = p.travel, n = p.lanes;
  const white = ms.get('marking', 'marking_white');
  const center = style.us ? ms.get('marking', 'marking_yellow') : white;
  const margin = 1.0;
  const [dash, gap] = style.us ? [3, 9] : c.dash;
  const lw = tw / n;
  const fwd = laneInterval(p, true, style.leftHand), bwd = laneInterval(p, false, style.leftHand);
  // Bus lanes: coloured (or asphalt) overlay plus broad solid lines along their edges.
  const bus = busIntervals(p, style.leftHand);
  const busEdge = lat => bus.some(([lo, hi]) => Math.abs(lat - lo) < 0.05 || Math.abs(lat - hi) < 0.05);
  for (const [lo, hi] of bus) {
    const mid = offsetPts(P, fr, (lo + hi) / 2);
    ribbon(ms.get('bus_lane', style.redBus ? 'bus_lane' : p.material), mid, hi - lo, MARK_DH * 0.5, f);
  }
  if (n >= 2 && lw >= 2.2) {
    for (let k = 1; k < n; k++) {
      const lat = -tw / 2 + k * lw;
      if (busEdge(lat)) { line(white, offsetPts(P, fr, lat), 0.25, 0, 0, MARK_DH, f, margin); continue; }
      const inF = fwd && lat > fwd[0] + 0.1 && lat < fwd[1] - 0.1;
      const inB = bwd && lat > bwd[0] + 0.1 && lat < bwd[1] - 0.1;
      if (!inF && !inB) {
        if (p.oneway || !fwd || !bwd) continue;
        // Separator between the two directions.
        if (style.us) {
          line(center, offsetPts(P, fr, lat + 0.1), 0.12, 0, 0, MARK_DH, f, margin);
          line(center, offsetPts(P, fr, lat - 0.1), 0.12, 0, 0, MARK_DH, f, margin);
        } else if (n >= 4) line(center, offsetPts(P, fr, lat), 0.15, 0, 0, MARK_DH, f, margin);
        else line(center, offsetPts(P, fr, lat), 0.12, dash, gap, MARK_DH, f, margin, [...(zones.fwd ?? []), ...(zones.bwd ?? [])]);
      } else {
        line(white, offsetPts(P, fr, lat), 0.12, dash, gap, MARK_DH, f, margin, (inF ? zones.fwd : zones.bwd) ?? []);
      }
    }
  }
  for (const [side, s, cyc] of [['parkL', 1, p.cycL], ['parkR', -1, p.cycR]]) {
    const pk = p[side];
    if (cyc?.kind === 'lane') {
      // Cycle lane: broad solid line (exclusive) or dashed (advisory) at the travel edge.
      const l = offsetPts(P, fr, s * (tw / 2 + 0.125));
      if (cyc.advisory) line(white, l, 0.15, 1, 1, MARK_DH, f, margin * 0.5);
      else line(white, l, 0.25, 0, 0, MARK_DH, f, margin * 0.5);
      if (pk?.marked) line(white, offsetPts(P, fr, s * (tw / 2 + cyc.width)), 0.12, 0, 0, MARK_DH, f, margin * 0.5);
      continue;
    }
    if (!pk) {
      if (c.edgeLines && tw >= 5.5 && !busEdge(s * tw / 2)) line(white, offsetPts(P, fr, s * (tw / 2 - 0.3)), 0.15, 0, 0, MARK_DH, f, margin * 0.5);
      continue;
    }
    if (pk.marked) line(white, offsetPts(P, fr, s * tw / 2), 0.12, 0, 0, MARK_DH, f, margin * 0.5);
  }
}

// Bay lines of parking bands. Only drawn where the band exists at full width (bound arrays).
export function parkingMarks(ms, P, cumP, p, f, bounds) {
  const buf = ms.get('marking', 'marking_white');
  const L = cumP[cumP.length - 1];
  for (const [side, s, b, cyc] of [['parkL', 1, bounds.L, p.cycL], ['parkR', -1, bounds.R, p.cycR]]) {
    const pk = p[side];
    if (!pk || !(pk.marked || pk.orientation !== 'parallel')) continue;
    const inner = p.travel / 2 + (cyc?.kind === 'lane' ? cyc.width : 0), outer = inner + pk.width;
    const step = pk.orientation === 'parallel' ? 5.75 : 2.5;
    const skew = pk.orientation === 'diagonal' ? pk.width * 0.577 : 0;
    for (let sl = 2; sl + skew < L - 2; sl += step) {
      const i = Math.min(cumP.findIndex(c => c >= sl), P.length - 1);
      if (b[i] < outer - 1e-3) continue;
      if (pk.orientation === 'parallel') {
        ribbon(buf, across(P, cumP, sl, s * inner, s * (inner + 0.6)), 0.12, MARK_DH, f);
      } else {
        const a = across(P, cumP, sl, s * inner, s * inner)[0], o = across(P, cumP, sl + skew, s * outer, s * outer)[0];
        ribbon(buf, [a, o], 0.12, MARK_DH, f);
      }
    }
  }
}

// Stop line (solid) or give-way line (dashed) across [lo, hi] at arclength s.
export function controlLine(ms, P, cum, s, lo, hi, kind, f) {
  const buf = ms.get('marking', 'marking_white');
  const seg = across(P, cum, s, lo + 0.15, hi - 0.15);
  if (kind === 'stop') ribbon(buf, seg, 0.5, MARK_DH, f);
  else line(buf, seg, 0.4, 0.5, 0.25, MARK_DH, f, 0);
}

const ARROW_BRANCH = {
  through: [[0, 2.2], [0, 3.6]],
  left: [[0, 2.2], [-0.75, 3.25]],
  right: [[0, 2.2], [0.75, 3.25]],
};

export function turnKinds(v) {
  const out = new Set();
  for (const k of v.split(';')) {
    if (/^(sharp_|slight_)?left$/.test(k)) out.add('left');
    else if (/^(sharp_|slight_)?right$/.test(k)) out.add('right');
    else if (k === 'through') out.add('through');
  }
  return [...out];
}

// Arrow with tail at arclength s0 (P direction) or travelling against P (sign = -1).
export function turnArrow(ms, P, cum, s0, sign, u, kinds, f) {
  if (!kinds.length) return;
  const buf = ms.get('marking', 'marking_white');
  const p0 = pointAt(P, cum, s0);
  const a = P[p0.seg], b = P[p0.seg + 1];
  const t0 = norm(b.x - a.x, b.y - a.y);
  const t = { x: t0.x * sign, y: t0.y * sign };
  const r = { x: t.y, y: -t.x };            // driver's right
  const base = { x: p0.x - t0.y * u, y: p0.y + t0.x * u };
  const W = (du, dv) => ({ x: base.x + r.x * du + t.x * dv, y: base.y + r.y * du + t.y * dv, h: p0.h + MARK_DH });
  ribbon(buf, [W(0, 0), W(0, 2.25)].map(q => ({ ...q, h: q.h - MARK_DH })), 0.18, MARK_DH, f);
  for (const k of kinds) {
    const [[x0, y0], [x1, y1]] = ARROW_BRANCH[k];
    ribbon(buf, [W(x0, y0), W(x1, y1)].map(q => ({ ...q, h: q.h - MARK_DH })), 0.18, MARK_DH, f);
    const d = norm(x1 - x0, y1 - y0);
    const tip = W(x1 + d.x * 1.2, y1 + d.y * 1.2);
    const bl = W(x1 - d.y * 0.38, y1 + d.x * 0.38), br = W(x1 + d.y * 0.38, y1 - d.x * 0.38);
    buf.polygon([bl, br, tip], f);
  }
}

export function crossingMarks(ms, P, style, width, f, us) {
  const buf = ms.get('crossing', 'marking_white');
  if (style === 'zebra') {
    line(buf, P, width, 0.5, 0.5, MARK_DH + 0.002, f, 0.1);
  } else if (style === 'lines') {
    const fr = frames(P);
    for (const s of [1, -1]) {
      const l = offsetPts(P, fr, s * (width / 2 - 0.1));
      if (us) line(buf, l, 0.3, 0, 0, MARK_DH + 0.002, f, 0.1);
      else line(buf, l, 0.2, 0.5, 0.3, MARK_DH + 0.002, f, 0.1);
    }
  }
}
