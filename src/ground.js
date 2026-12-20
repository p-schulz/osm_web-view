// Ground surface: a flat quad, or a terrain grid conformed to the road network.
// Returns its shape ({flat, h} or the grid) so land cover can be draped exactly onto it.
//
// Conforming: every grid vertex finds the nearest road/path corridor (carriageway plus
// sidewalks). Inside the corridor, plus 1.5 grid cells so that no ground triangle can poke
// through a road, the ground sits just below the road surface. Further out it blends back
// to the DEM over `falloff` metres, which forms embankments and cuttings. Pedestrian areas
// are flattened onto their triangles. Bridge decks are excluded, so the ground under a bridge
// keeps the DEM (or the road below).


export const GROUND_DROP = 0.08;   // ground below road surfaces
export const WALL_FOOT = 0.12;     // walls extend this far below road level on terrain

export function addGround(ms, net, o, fG, areaTris) {
  const half = net.half;
  const buf = ms.get('ground', 'ground');
  const T = net.terrain;
  if (!T) {
    // Flat ground on a 25 m grid: huge triangles lose depth precision once they are clipped
    // at the near plane, and the thin layers draped onto the ground would flicker.
    const n = Math.max(1, Math.ceil((2 * half) / 25)), step = (2 * half) / n, N = n + 1, h = -0.02;
    if (fG >= 0) {
      const id = [];
      for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { const x = -half + i * step, y = -half + j * step; id.push(buf.v(x, y, h, x, y)); }
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const a = id[j * N + i], b = id[j * N + i + 1], c = id[(j + 1) * N + i], d = id[(j + 1) * N + i + 1];
        buf.tUp(a, b, d, fG); buf.tUp(a, d, c, fG);
      }
    }
    return { flat: true, h, half, n, N, step, H: new Float32Array(N * N).fill(h) };
  }
  const n = Math.ceil((2 * half) / Math.max(2, (2 * half) / (o.groundCells ?? 300)));
  const step = (2 * half) / n, N = n + 1;
  const X = i => -half + i * step;
  const dem = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) dem[j * N + i] = T.sample(X(i), X(j));
  const falloff = o.groundFalloff ?? 12, margin = 1.5 * step + 0.3;
  // Per corridor family: distance to the nearest corridor edge, its height, and the lowest
  // surface among all corridors covering a vertex (overlapping carriageways can differ by
  // centimetres; the ground must stay below all of them).
  const field = () => ({ d: new Float32Array(N * N).fill(Infinity), h: new Float32Array(N * N), low: new Float32Array(N * N).fill(Infinity) });
  const ways = field(), rails = field();
  const corridor = (F, a, b, C) => {
    const R = C + margin + falloff;
    const i0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - R + half) / step)), i1 = Math.min(n, Math.ceil((Math.max(a.x, b.x) + R + half) / step));
    const j0 = Math.max(0, Math.floor((Math.min(a.y, b.y) - R + half) / step)), j1 = Math.min(n, Math.ceil((Math.max(a.y, b.y) + R + half) / step));
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const px = X(i), py = X(j);
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2)) : 0;
      const d = Math.hypot(px - a.x - dx * t, py - a.y - dy * t) - C;
      const k = j * N + i, h = a.h + (b.h - a.h) * t;
      if (d < F.d[k]) { F.d[k] = d; F.h[k] = h; }
      if (d <= margin && h < F.low[k]) F.low[k] = h;
    }
  };
  // Bridge decks (segments between bridge points) do not shape the ground; they are a
  // ceiling instead, so abutment embankments cannot rise into the span.
  const deck = (a, b) => a.bridge >= 0.999 && b.bridge >= 0.999;
  const ceil = new Float32Array(N * N).fill(Infinity);
  const under = (a, b, C, depth) => {
    const i0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - C + half) / step) - 1), i1 = Math.min(n, Math.ceil((Math.max(a.x, b.x) + C + half) / step) + 1);
    const j0 = Math.max(0, Math.floor((Math.min(a.y, b.y) - C + half) / step) - 1), j1 = Math.min(n, Math.ceil((Math.max(a.y, b.y) + C + half) / step) + 1);
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const px = X(i), py = X(j);
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2)) : 0;
      if (Math.hypot(px - a.x - dx * t, py - a.y - dy * t) > C + step) continue;
      const k = j * N + i;
      ceil[k] = Math.min(ceil[k], a.h + (b.h - a.h) * t - depth);
    }
  };
  const each = (edges, F, C, depth) => {
    for (const e of edges) {
      const c = C(e);
      for (let k = 0; k < e.pts.length - 1; k++) {
        const a = e.pts[k], b = e.pts[k + 1];
        if (deck(a, b)) under(a, b, c, depth);
        else if (F) corridor(F, a, b, c);
      }
    }
  };
  each(net.road.edges, ways, e => Math.max(e.prof.hwL + (e.prof.left.has ? e.prof.left.width : 0), e.prof.hwR + (e.prof.right.has ? e.prof.right.width : 0)) + 0.3, 1.2);
  each(net.path.edges, ways, e => e.prof.width / 2 + 0.2, 1.2);
  // Track beds sit on the formation level; streets win where both meet (level crossings).
  each((net.rail?.edges ?? []).filter(e => !e.prof.embedded), rails, e => e.prof.width / 2 + 0.3, 1.2);
  const H = new Float32Array(N * N);
  for (let k = 0; k < N * N; k++) {
    let h;
    if (ways.d[k] <= margin) h = ways.low[k] - GROUND_DROP;
    else if (rails.d[k] <= margin) h = rails.low[k] - GROUND_DROP;
    else {
      const F = rails.d[k] < ways.d[k] ? rails : ways, d = F.d[k];
      if (d < margin + falloff) {
        const u = (d - margin) / falloff, w = u * u * (3 - 2 * u);
        h = (F.h[k] - GROUND_DROP) * (1 - w) + dem[k] * w;
      } else h = dem[k];
    }
    H[k] = Math.min(h, ceil[k]);
  }
  // Pedestrian areas: ground follows the area triangles (barycentric) just below them.
  for (const [A, B, Cc] of areaTris) {
    {
      const den = (B.y - Cc.y) * (A.x - Cc.x) + (Cc.x - B.x) * (A.y - Cc.y);
      if (Math.abs(den) < 1e-9) continue;
      const i0 = Math.max(0, Math.floor((Math.min(A.x, B.x, Cc.x) + half) / step) - 1), i1 = Math.min(n, Math.ceil((Math.max(A.x, B.x, Cc.x) + half) / step) + 1);
      const j0 = Math.max(0, Math.floor((Math.min(A.y, B.y, Cc.y) + half) / step) - 1), j1 = Math.min(n, Math.ceil((Math.max(A.y, B.y, Cc.y) + half) / step) + 1);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const px = X(i), py = X(j);
        const l1 = ((B.y - Cc.y) * (px - Cc.x) + (Cc.x - B.x) * (py - Cc.y)) / den;
        const l2 = ((Cc.y - A.y) * (px - Cc.x) + (A.x - Cc.x) * (py - Cc.y)) / den;
        const l3 = 1 - l1 - l2;
        // Include a one-cell rim so no ground triangle crosses the area edge from above.
        const tol = (1.5 * step) / Math.sqrt(Math.abs(den));
        if (l1 < -tol || l2 < -tol || l3 < -tol) continue;
        const h = A.h * l1 + B.h * l2 + Cc.h * l3 - GROUND_DROP;
        const k = j * N + i;
        H[k] = Math.min(H[k], h);
      }
    }
  }
  // Sea: the ground under it lies at least 0.8 m below sea level outside road and rail
  // corridors, so the flat sea surface always shows (the DEM is coarse at the shore).
  const sea = o.landcover !== false ? (net.areasParsed?.covers ?? []).filter(c => c.sea) : [];
  if (sea.length) {
    const seaH = -T.originElevation - 0.8;
    for (const c of sea) {
      let y0 = Infinity, y1 = -Infinity;
      for (const q of c.outer) { y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); }
      for (let j = Math.max(0, Math.ceil((y0 + half) / step)); j <= Math.min(n, Math.floor((y1 + half) / step)); j++) {
        const y = X(j), xs = [];
        for (const r of [c.outer, ...c.holes]) for (let k = 0; k < r.length; k++) {
          const a = r[k], b = r[(k + 1) % r.length];
          if ((a.y > y) !== (b.y > y)) xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
        }
        xs.sort((p, q) => p - q);
        for (let m = 0; m + 1 < xs.length; m += 2) {
          for (let i = Math.max(0, Math.ceil((xs[m] + half) / step)); i <= Math.min(n, Math.floor((xs[m + 1] + half) / step)); i++) {
            const k = j * N + i;
            if (ways.d[k] > margin && rails.d[k] > margin) H[k] = Math.min(H[k], seaH);
          }
        }
      }
    }
  }
  if (fG >= 0) {
    const base = buf.vertexCount;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) buf.v(X(i), X(j), H[j * N + i], X(i), X(j));
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = base + j * N + i, b = a + 1, c = a + N, d = c + 1;
      buf.tUp(a, b, d, fG); buf.tUp(a, d, c, fG);
    }
  }
  return { flat: false, half, n, N, step, H };
}

// Height of the ground surface (same triangle split as the mesh: a-b-d and a-d-c).
export function groundSampler(G) {
  if (G.flat) return () => G.h;
  const { half, n, N, step, H } = G;
  return (x, y) => {
    const fx = (x + half) / step, fy = (y + half) / step;
    const i = Math.min(n - 1, Math.max(0, Math.floor(fx))), j = Math.min(n - 1, Math.max(0, Math.floor(fy)));
    const u = Math.min(1, Math.max(0, fx - i)), v = Math.min(1, Math.max(0, fy - j));
    const a = H[j * N + i], b = H[j * N + i + 1], c = H[(j + 1) * N + i], d = H[(j + 1) * N + i + 1];
    return v <= u ? a + u * (b - a) + v * (d - b) : a + u * (d - c) + v * (c - a);
  };
}
