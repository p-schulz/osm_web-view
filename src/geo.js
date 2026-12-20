// WGS84 -> local East-North tangent plane (metres), centred on a reference point.
// The up component is dropped: at 1.5 km from the origin the earth curvature
// drop is ~0.18 m, which is ignored for a flat ground model.

const A = 6378137.0;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const DEG = Math.PI / 180;

function ecef(latDeg, lonDeg) {
  const lat = latDeg * DEG, lon = lonDeg * DEG;
  const s = Math.sin(lat), c = Math.cos(lat);
  const n = A / Math.sqrt(1 - E2 * s * s);
  return [n * c * Math.cos(lon), n * c * Math.sin(lon), n * (1 - E2) * s];
}

export function createProjection(lat0, lon0) {
  const [x0, y0, z0] = ecef(lat0, lon0);
  const sl = Math.sin(lat0 * DEG), cl = Math.cos(lat0 * DEG);
  const so = Math.sin(lon0 * DEG), co = Math.cos(lon0 * DEG);
  // Radii of curvature for the (approximate) inverse.
  const n0 = A / Math.sqrt(1 - E2 * sl * sl);
  const m0 = (A * (1 - E2)) / Math.pow(1 - E2 * sl * sl, 1.5);

  return {
    lat0, lon0,
    forward(lat, lon) {
      const [x, y, z] = ecef(lat, lon);
      const dx = x - x0, dy = y - y0, dz = z - z0;
      return {
        x: -so * dx + co * dy,
        y: -sl * co * dx - sl * so * dy + cl * dz,
      };
    },
    // Good to a few millimetres within a few kilometres; only used for display and bbox.
    inverse(x, y) {
      let lat = lat0 + (y / m0) / DEG;
      let lon = lon0 + (x / (n0 * cl)) / DEG;
      for (let i = 0; i < 3; i++) {
        const p = this.forward(lat, lon);
        lat += ((y - p.y) / m0) / DEG;
        lon += ((x - p.x) / (n0 * cl)) / DEG;
      }
      return { lat, lon };
    },
  };
}

// Bounding box (south, west, north, east) of the square [-h, h]^2 plus a margin.
export function bboxAround(proj, half, margin = 30) {
  const h = half + margin;
  const pts = [[-h, -h], [h, -h], [h, h], [-h, h]].map(([x, y]) => proj.inverse(x, y));
  return {
    south: Math.min(...pts.map(p => p.lat)),
    north: Math.max(...pts.map(p => p.lat)),
    west: Math.min(...pts.map(p => p.lon)),
    east: Math.max(...pts.map(p => p.lon)),
  };
}
