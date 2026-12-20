// Junction corner geometry.
//
// Each incident edge end i is modelled locally as a straight strip leaving the junction
// centre J along unit direction d_i with half width hw_i. Ends are sorted CCW. Between
// neighbours i and j (j CCW-next of i) lies a corner, bounded by the left boundary of i
// and the right boundary of j. For convex corners (angle phi < 180 deg) both boundaries
// intersect at C; the curb gets a fillet of radius r, tangent to both boundaries. The
// fillet determines how far each edge has to be trimmed back from J (the "trim").
// Sidewalks wrap around convex corners as a band between the curb fillet and the
// concentric outer fillet.

const ANG_STRAIGHT = (165 * Math.PI) / 180;

function arcPoints(C, di, dj, phi, r, maxSegAngle = Math.PI / 14) {
  const half = phi / 2;
  const t = r / Math.tan(half);
  const T1 = { x: C.x + di.x * t, y: C.y + di.y * t };
  const T2 = { x: C.x + dj.x * t, y: C.y + dj.y * t };
  if (r < 0.15) return { pts: [{ x: C.x, y: C.y }], t: 0 };
  let bx = di.x + dj.x, by = di.y + dj.y;
  const bl = Math.hypot(bx, by);
  bx /= bl; by /= bl;
  const oc = r / Math.sin(half);
  const O = { x: C.x + bx * oc, y: C.y + by * oc };
  const a1 = Math.atan2(T1.y - O.y, T1.x - O.x);
  const sweep = Math.PI - phi;              // clockwise around O
  const n = Math.max(2, Math.ceil(sweep / maxSegAngle));
  const pts = [];
  for (let k = 0; k <= n; k++) {
    const a = a1 - (sweep * k) / n;
    pts.push({ x: O.x + Math.cos(a) * r, y: O.y + Math.sin(a) * r });
  }
  pts[0] = T1; pts[n] = T2;
  return { pts, t, O };
}

// Intersection parameters of left boundary of i (offset wi) and right boundary of j (offset wj).
function boundaryIntersect(wi, wj, phi) {
  const s = Math.sin(phi), c = Math.cos(phi);
  return { a: (wj + wi * c) / s, b: (wi + wj * c) / s };
}

/**
 * ends: [{dir:{x,y}, hwL, hwR, r, swL, swR, maxTrim, minTrim}]   (left/right as seen leaving J)
 * returns { order, corners, trims }
 *
 * Corner types:
 *  fillet  convex corner with curb arc
 *  direct  straight-through or reflex side; caps are joined directly
 *  median  acute corner (or one whose boundaries meet beyond the usable edge length): the two
 *          carriageways share a median line until they separate (handled by the generator)
 */
export const ACUTE = (30 * Math.PI) / 180;
const MEDIAN_TRIM = 3;

export function solveJunction(J, ends) {
  const n = ends.length;
  const ang = ends.map(e => Math.atan2(e.dir.y, e.dir.x));
  const order = ends.map((_, i) => i).sort((p, q) => ang[p] - ang[q]);
  const trims = ends.map(e => e.minTrim ?? 0);
  const corners = [];
  if (n < 2) return { order, corners, trims };

  for (let k = 0; k < n; k++) {
    const i = order[k], j = order[(k + 1) % n];
    const ei = ends[i], ej = ends[j];
    let phi = ang[j] - ang[i];
    if (k === n - 1) phi += 2 * Math.PI;
    const di = ei.dir, dj = ej.dir;
    const ni = { x: -di.y, y: di.x };
    const corner = { i, j, phi, type: 'direct', arc: [], outer: null, sidewalk: false, joint: false };
    corners.push(corner);
    // Median corners: cut both ends back a little so the caps lie where the CCW order
    // (taken from directions aimed ~3 m out) matches the actual geometry.
    const median = () => {
      corner.type = 'median';
      trims[i] = Math.max(trims[i], Math.min(MEDIAN_TRIM, ei.maxTrim));
      trims[j] = Math.max(trims[j], Math.min(MEDIAN_TRIM, ej.maxTrim));
    };
    if (phi < ACUTE) { median(); continue; }

    const wantSw = ei.swL > 0 || ej.swR > 0;
    if (phi < ANG_STRAIGHT) {
      const { a, b } = boundaryIntersect(ei.hwL, ej.hwR, phi);
      if (a >= 0 && b >= 0 && a <= ei.maxTrim && b <= ej.maxTrim) {
        const C = { x: J.x + di.x * a + ni.x * ei.hwL, y: J.y + di.y * a + ni.y * ei.hwL };
        const tan = Math.tan(phi / 2);
        const tMax = Math.min(ei.maxTrim - a, ej.maxTrim - b);
        const r = Math.min(Math.min(ei.r, ej.r), Math.max(0, tMax) * tan);
        const arc = arcPoints(C, di, dj, phi, r);
        corner.type = 'fillet';
        corner.arc = arc.pts;
        corner.r = r;
        trims[i] = Math.max(trims[i], a + arc.t);
        trims[j] = Math.max(trims[j], b + arc.t);

        if (wantSw) {
          const wa = ei.swL || ej.swR, wb = ej.swR || ei.swL;
          const o = boundaryIntersect(ei.hwL + wa, ej.hwR + wb, phi);
          const ro = Math.max(0, r - (wa + wb) / 2);
          const to = ro / tan;
          if (o.a >= 0 && o.b >= 0 && o.a + to <= ei.maxTrim && o.b + to <= ej.maxTrim) {
            const Co = { x: J.x + di.x * o.a + ni.x * (ei.hwL + wa), y: J.y + di.y * o.a + ni.y * (ei.hwL + wa) };
            corner.outer = arcPoints(Co, di, dj, phi, ro).pts;
            corner.sidewalk = true;
            corner.wa = wa; corner.wb = wb;
            trims[i] = Math.max(trims[i], o.a + to);
            trims[j] = Math.max(trims[j], o.b + to);
          }
        }
        continue;
      }
      if (a > ei.maxTrim || b > ej.maxTrim) { median(); continue; }
    }
    // Straight-through or reflex: sidewalks on both sides are joined directly.
    if (ei.swL > 0 && ej.swR > 0) { corner.joint = true; corner.wa = ei.swL; corner.wb = ej.swR; }
  }
  for (let i = 0; i < n; i++) trims[i] = Math.min(trims[i], ends[i].maxTrim);
  return { order, corners, trims };
}
