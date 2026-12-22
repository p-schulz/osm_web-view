// Headless pipeline test: parse -> network -> mesh, with geometric sanity checks.
// Usage: node tests/run-node.mjs

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseOSMText, fileExtent } from '../src/osm.js';
import { createProjection } from '../src/geo.js';
import { buildNetwork } from '../src/network.js';
import { generate, DEFAULTS, networkJSON } from '../src/generator.js';
import { loadTerrain, HeightGrid } from '../src/terrain.js';
import { makeBundle, readInput } from '../src/bundle.js';
import { syntheticOSM, ORIGIN } from './synthetic.mjs';
import { TrafficSim, DT } from '../src/traffic/sim.js';
import { WorldGrid } from '../src/play/world.js';
import { Player } from '../src/play/player.js';
import { pointInRing } from '../src/network.js';
import { districtIdAt, districtChain } from '../src/districts.js';
import { sunPosition, sunTimes, dayOfYear, presetHour } from '../src/sun.js';
import { WeatherCycle, CYCLE_STATES } from '../src/weathercycle.js';

const here = dirname(fileURLToPath(import.meta.url));
const fx = f => join(here, 'fixtures', f);
const fixtureTiles = async url => {
  const [z, x, y] = url.match(/(\d+)\/(\d+)\/(\d+)\.png$/).slice(1);
  return readFileSync(fx(`terrain/${z}/${x}/${y}.png`));
};
// Analytic terrain for the synthetic set: a 4 % slope to the north-east plus a 12 m hill.
const synthTerrain = half => {
  const step = 2, x0 = -half - 20, n = Math.ceil((2 * (half + 20)) / step) + 1;
  const d = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = x0 + i * step, y = x0 + j * step;
    d[j * n + i] = 0.03 * x + 0.025 * y + 12 * Math.exp(-((x - 100) ** 2 + (y - 100) ** 2) / (2 * 50 ** 2));
  }
  return new HeightGrid(x0, step, n, d, 520);
};
const monaco = () => parseOSMText(gunzipSync(readFileSync(fx('monaco.osm.gz'))).toString('utf8'));

const cases = [
  { name: 'synthetic', osm: () => syntheticOSM(), lat: ORIGIN.lat, lon: ORIGIN.lon, half: 300, traffic: { seconds: 300, density: 3, maxOverlaps: 0 } },
  { name: 'synthetic+terrain', osm: () => syntheticOSM(), lat: ORIGIN.lat, lon: ORIGIN.lon, half: 300, terrain: () => synthTerrain(300), traffic: { seconds: 120, density: 3, maxOverlaps: 0 } },
  { name: 'monaco', osm: monaco, lat: 43.7384, lon: 7.4246, half: 600, traffic: { seconds: 300, density: 1, maxOverlaps: 30 } },
  { name: 'monaco+terrain', osm: monaco, lat: 43.7384, lon: 7.4246, half: 600, bundle: true,
    terrain: () => loadTerrain(createProjection(43.7384, 7.4246), 600, { fetchTile: fixtureTiles }) },
  { name: 'west-oakland', osm: () => parseOSMText(readFileSync(fx('West-Oakland.osm'), 'utf8')), lat: 37.8076, lon: -122.3004, half: 250 },
];

let failed = 0;
const check = (cond, msg) => { if (!cond) { failed++; console.log('  FAIL', msg); } };

// Height of the conformed ground grid (two triangles per cell, split a-d) at (x, y).
function groundSampler(m, half) {
  const P = m.positions, N = Math.round(Math.sqrt(P.length / 3)), n = N - 1, step = (2 * half) / n;
  const H = (i, j) => P[(j * N + i) * 3 + 1];
  return (x, y) => {
    const fx = (x + half) / step, fy = (y + half) / step;
    const i = Math.min(n - 1, Math.max(0, Math.floor(fx))), j = Math.min(n - 1, Math.max(0, Math.floor(fy)));
    const u = fx - i, v = fy - j;
    const a = H(i, j), b = H(i + 1, j), c = H(i, j + 1), d = H(i + 1, j + 1);
    return v <= u ? a + u * (b - a) + v * (d - b) : a + u * (d - c) + v * (c - a);
  };
}

for (const c of cases) {
  const t0 = performance.now();
  const osm = c.osm();
  const terrain = c.terrain ? await c.terrain() : null;
  const tParse = performance.now() - t0;
  const opts = { ...DEFAULTS, lat: c.lat, lon: c.lon, half: c.half };
  const net = buildNetwork(osm, opts, terrain);
  const out = generate(net, opts);
  const json = networkJSON(net, { lat: c.lat, lon: c.lon });
  console.log(`\n[${c.name}] load ${tParse.toFixed(0)} ms, network+mesh ${(performance.now() - t0 - tParse).toFixed(0)} ms`);
  const { trianglesByGroup, ...brief } = out.stats;
  console.log('  stats', JSON.stringify(brief));

  let verts = 0, tris = 0, degenerate = 0, downFacing = 0;
  for (const m of out.meshes) {
    const P = m.positions, I = m.indices;
    verts += P.length / 3; tris += I.length / 3;
    check(P.every(Number.isFinite), `${m.group}/${m.material}: non-finite position`);
    check(m.uvs.every(Number.isFinite), `${m.group}/${m.material}: non-finite uv`);
    check(m.triFeature.length === I.length / 3, `${m.group}: triFeature length`);
    let maxI = 0;
    for (let i = 0; i < I.length; i += 3) {
      const a = I[i] * 3, b = I[i + 1] * 3, cc = I[i + 2] * 3;
      maxI = Math.max(maxI, I[i], I[i + 1], I[i + 2]);
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
      const vx = P[cc] - P[a], vy = P[cc + 1] - P[a + 1], vz = P[cc + 2] - P[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (Math.hypot(nx, ny, nz) / 2 < 1e-8) degenerate++;
      const horizontal = ['road', 'junction', 'parking', 'marking', 'crossing', 'ground', 'pedestrian_area', 'island', 'bus_lane'].includes(m.group);
      // Horizontal surfaces must face up; on terrain only near-vertical walls may face sideways.
      if (horizontal && ny < 0 && Math.abs(ny) > 0.2 * Math.hypot(nx, nz)) downFacing++;
    }
    check(maxI < P.length / 3, `${m.group}: index out of range`);
  }
  console.log(`  meshes ${out.meshes.length}, vertices ${verts}, triangles ${tris}, degenerate ${degenerate}, down-facing ${downFacing}`);
  console.log('  groups', out.meshes.map(m => `${m.group}/${m.material}:${m.indices.length / 3}`).join(' '));
  console.log(`  network json: ${json.edges.length} edges, ${json.junctions.length} junctions`);
  check(tris > 0, 'no triangles');
  check(downFacing === 0, 'down-facing horizontal triangles');
  if (out.objects?.stairs) stairChecks(c, out);
  check(degenerate / Math.max(tris, 1) < 0.02, 'too many degenerate triangles');

  if (c.name === 'synthetic') {
    // Semantic checks on the synthetic set.
    const edge = id => net.road.edges.find(e => e.wayIds.includes(id));
    check(edge(4)?.prof.left.src === 'inferred' && edge(4)?.prof.right.src === 'inferred', 'inferred sidewalks kept in the built-up centre');
    const dual = net.road.edges.find(e => e.prof.cls === 'primary' && !e.prof.oneway && e.pts[0].y < -150);
    check(dual?.prof.left.src === 'not-built-up', `rural primary sidewalks dropped (got ${dual?.prof.left.src})`);
    check(out.stats.stopLines >= 3 && out.stats.giveWayLines >= 1 && out.stats.turnArrows >= 4, 'stop / give-way lines and turn arrows');
    check(out.meshes.some(m => m.group === 'parking'), 'parking band mesh');
    check(out.stats.medianCorners >= 1 && out.stats.polygonFallbacks === 0, 'median corners without fallbacks');
    check(out.stats.liftedBridges === 4, `bridges lifted over road / rail (got ${out.stats.liftedBridges})`);
    check(out.meshes.some(m => m.group === 'rail' && m.material === 'ballast') && out.stats.sleepers > 500, `rail bed and sleepers (${out.stats.sleepers})`);
    const trams = net.rail.edges.filter(e => e.prof.cls === 'tram');
    check(trams.length === 2 && trams.every(e => e.prof.embedded), 'trams detected as embedded');
    // Buildings: 12 footprints, the outline with parts is replaced by its 2 parts.
    check(out.stats.buildings === 12 && out.stats.buildingOutlinesReplaced === 1, `buildings ${out.stats.buildings}, replaced ${out.stats.buildingOutlinesReplaced}`);
    const bmax = (x0, y0, x1, y1) => {
      let h = -Infinity;
      for (const m of out.meshes) if (m.group === 'building' && m.material.startsWith('roof_') && m.material !== 'roof_hvac' && m.material !== 'roof_fan') for (let i = 0; i < m.positions.length; i += 3) {
        const x = m.positions[i], y = -m.positions[i + 2];
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) h = Math.max(h, m.positions[i + 1]);
      }
      return h;
    };
    // House: 2 levels (6.5 m) + gabled roof 0.7 x half depth (4 m) = 9.3 m.
    check(Math.abs(bmax(176, 96, 186, 104) - 9.3) < 0.05, `house ridge ${bmax(176, 96, 186, 104).toFixed(2)} m`);
    check(Math.abs(bmax(176, 156, 186, 166) - 12) < 0.05, `office height ${bmax(176, 156, 186, 166).toFixed(2)} m`);
    check(Math.abs(bmax(195, 156, 203, 164) - 30) < 0.05, `tower part height ${bmax(195, 156, 203, 164).toFixed(2)} m`);
    check(out.stats.railFlush > 120, `flush rails at level crossing and tram (${out.stats.railFlush.toFixed(0)} m)`);
    // Areas: closed way (30 x 30 m) + multipolygon 50 x 40 m with a 10 x 10 m hole.
    const triArea = g => out.meshes.filter(m => m.group === g).reduce((acc, m) => {
      const P = m.positions, I = m.indices;
      for (let t = 0; t < I.length; t += 3) {
        const [a, b, d] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
        acc += Math.abs((P[b] - P[a]) * (P[d + 2] - P[a + 2]) - (P[b + 2] - P[a + 2]) * (P[d] - P[a])) / 2;
      }
      return acc;
    }, 0);
    const pa = triArea('pedestrian_area');
    check(Math.abs(pa - 2800) < 5, `pedestrian area ${pa.toFixed(1)} m² (expected 2800 with hole)`);
    check(out.meshes.some(m => m.group === 'island'), 'traffic island mesh');
    const street = edge(net.road.edges.find(e => e.pts[0].y > 190 && e.pts[0].y < 210)?.wayIds[0]);
    check(street && Math.abs(street.prof.width - (13 + 3 + 2)) < 0.01, `street width ${street?.prof.width} (13 travel + 2 x 1.5 cycle + 2 parking)`);
    check(out.meshes.some(m => m.group === 'bus_lane'), 'bus lane overlay');
    check(out.meshes.filter(m => m.group === 'cycleway').length >= 2, 'cycle lane and track bands');
  }

  if (terrain) {
    // Grades along road edges and road vertices buried under the conformed ground.
    let maxGrade = 0, buried = 0, checked = 0;
    for (const e of net.road.edges) for (let k = 0; k < e.pts.length - 1; k++) {
      const a = e.pts[k], b = e.pts[k + 1], L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L > 2) maxGrade = Math.max(maxGrade, Math.abs(b.h - a.h) / L);
    }
    const gm = out.meshes.find(m => m.group === 'ground');
    const g = groundSampler(gm, c.half);
    for (const m of out.meshes) {
      if (m.group !== 'road' && m.group !== 'junction' && m.group !== 'parking') continue;
      const P = m.positions, I = m.indices;
      const seen = new Set();
      for (let t = 0; t < I.length; t += 3) {
        // Driving surface only (skirt walls reach below the ground on purpose).
        const [a, b, d] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
        const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
        const vx = P[d] - P[a], vy = P[d + 1] - P[a + 1], vz = P[d + 2] - P[a + 2];
        const ny = uz * vx - ux * vz, nl = Math.hypot(uy * vz - uz * vy, ny, ux * vy - uy * vx);
        if (!(nl > 0) || ny < 0.7 * nl) continue;
        for (const v of [a, b, d]) {
          if (seen.has(v)) continue;
          seen.add(v);
          const x = P[v], h = P[v + 1], y = -P[v + 2];
          if (Math.abs(x) > c.half - 5 || Math.abs(y) > c.half - 5) continue;
          checked++;
          if (g(x, y) > h + 0.005) buried++;     // ground pokes through the driving surface
        }
      }
    }
    console.log(`  terrain: origin ${terrain.originElevation.toFixed(1)} m, max road grade ${(maxGrade * 100).toFixed(1)} %, road vertices below ground ${buried}/${checked}`);
    check(buried / Math.max(checked, 1) < 0.005, 'road surface buried by ground');
  }

  if (c.traffic) trafficChecks(c, out);
  if (c.name.startsWith('synthetic')) landscapeChecks(c, out, net);
  if (c.name.startsWith('monaco')) seaChecks(c, out, net);

  if (c.bundle) {
    // Bundle round trip: same OSM text and terrain grid must give the identical mesh.
    const raw = gunzipSync(readFileSync(fx('monaco.osm.gz'))).toString('utf8');
    const blob = await makeBundle({ raw, rawType: 'osm', origin: { lat: c.lat, lon: c.lon }, half: c.half, settings: {}, terrain });
    const back = await readInput(await blob.arrayBuffer());
    check(back.kind === 'bundle' && back.terrain.n === terrain.n, 'bundle kind / grid size');
    const net2 = buildNetwork(parseOSMText(back.doc.osm.text), opts, back.terrain);
    const out2 = generate(net2, opts);
    const sum = o => o.meshes.reduce((a, m) => a + m.positions.reduce((x, v) => x + v, 0), 0);
    check(out2.stats.triangles === out.stats.triangles && Math.abs(sum(out2) - sum(out)) < 1e-3, 'bundle rebuild differs');
    console.log(`  bundle: ${(blob.size / 1048576).toFixed(2)} MB, rebuild identical: ${out2.stats.triangles === out.stats.triangles}`);
  }
}

// Land cover, trees, barriers and furniture on the synthetic set, and free-roam collisions.
function landscapeChecks(c, out, net) {
  const s = out.stats;
  console.log(`  landscape: ${s.landcover} areas, ${s.trees} trees, ${s.shrubs} shrubs, ${s.barriers} barriers, ${s.furniture} furniture`);
  check(s.landcover === 7 && s.barriers === 4 && s.furniture === 13, 'landscape counts');   // 6 areas + the sea
  check(s.trees > 100 && s.trees < 400, `tree count ${s.trees}`);
  const area = g => out.meshes.filter(m => m.group === g && m.material !== 'sea').reduce((acc, m) => {
    const P = m.positions, I = m.indices;
    for (let t = 0; t < I.length; t += 3) {
      const [a, b, d] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
      acc += Math.abs((P[b] - P[a]) * (P[d + 2] - P[a + 2]) - (P[b + 2] - P[a + 2]) * (P[d] - P[a])) / 2;
    }
    return acc;
  }, 0);
  check(Math.abs(area('water') - 750) < 5, `pond area ${area('water').toFixed(1)} m² (750)`);
  check(Math.abs(area('parking_lot') - 2000) < 10, `parking lot area ${area('parking_lot').toFixed(1)} m² (2000)`);
  // Scattered trees keep out of water, the playground and buildings.
  const pts = out.objects.points;
  let bad = 0;
  for (let i = 0; i < pts.length; i += 3) {
    const x = pts[i], y = pts[i + 1];
    if ((x > -205 && x < -180 && y > 98 && y < 128) || (x > -262 && x < -238 && y > 40 && y < 62)) bad++;
    if (net.footprints.some(f => pointInRing({ x, y }, f.outer))) bad++;
  }
  check(bad === 0, `${bad} objects in water, playground or buildings`);
  // On terrain, land cover lies on the ground (a few centimetres above it).
  if (net.terrain) {
    const g = out.meshes.find(m => m.group === 'ground');
    const ground = groundSampler(g, c.half);
    let n = 0, off = 0;
    // The sea is a flat surface at sea level, not draped (checked on Monaco).
    for (const m of out.meshes) if (m.group === 'landcover' || (m.group === 'water' && m.material !== 'sea')) for (let i = 0; i < m.positions.length; i += 3) {
      const dh = m.positions[i + 1] - ground(m.positions[i], -m.positions[i + 2]);
      n++; if (dh < 0.005 || dh > 0.08) off++;
    }
    check(off / n < 0.01, `land cover off the ground: ${off}/${n}`);
  }
  // Land use: four areas; generic buildings take the land use style.
  check(s.landuse === 4, `land use areas ${s.landuse}`);
  const bl = out.features.filter(f => f.kind === 'building' && (f.landuse === 'industrial' || (f.landuse === 'commercial' && !f.tags['building:part'])));
  check(bl.some(f => f.cls === 'industrial' && f.tags.building === 'yes'), 'generic building in industrial land use');
  check(bl.some(f => f.cls === 'commercial' && f.tags.building === 'yes') && bl.some(f => f.cls === 'house'), 'land use style only for generic buildings');
  // Traffic signs: every source, and plates facing the traffic they are for.
  const signs = {};
  for (const f of out.features) if (f.kind === 'traffic_sign') signs[f.cls] = (signs[f.cls] ?? 0) + 1;
  console.log(`  signs: ${s.signs} plates ${JSON.stringify(signs)}`);
  for (const k of ['stop', 'give_way', 'speed', 'no_entry', 'crossing', 'warning', 'city_limit']) check(signs[k] > 0, `sign type ${k}`);
  const plates = key => {
    const tris = [];
    for (const m of out.meshes) {
      if (m.material !== key) continue;
      const P = m.positions, I = m.indices;
      for (let t = 0; t < I.length; t += 3) {
        const [a, b, d] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
        const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[d] - P[a], vy = P[d + 1] - P[a + 1], vz = P[d + 2] - P[a + 2];
        tris.push({ x: (P[a] + P[b] + P[d]) / 3, y: -(P[a + 2] + P[b + 2] + P[d + 2]) / 3, h: (P[a + 1] + P[b + 1] + P[d + 1]) / 3, nx: uy * vz - uz * vy, ny: -(ux * vy - uy * vx), nh: uz * vx - ux * vz });
      }
    }
    const groups = [];
    for (const t of tris) {
      const g = groups.find(q => Math.hypot(q.x - t.x, q.y - t.y) < 1.5);
      if (g) { g.nx += t.nx; g.ny += t.ny; g.nh += t.nh; } else groups.push({ ...t });
    }
    return groups;
  };
  // Stop sign for northbound traffic on the tertiary at x = 160: right-hand side, facing south.
  const stop = plates('sign_stop');
  check(stop.length === 1 && stop[0].x > 162 && stop[0].ny < 0 && Math.abs(stop[0].nh) < 1e-6, `stop sign ${JSON.stringify(stop)}`);
  // Mapped forward-only 70 on the same way, also on the east side facing south.
  const s70 = plates('sign_speed_70');
  check(s70.length === 1 && s70[0].x > 162 && s70[0].ny < 0, `speed 70 sign ${JSON.stringify(s70)}`);
  // 30 on the residential arm north of the signalised junction: both directions, each on its right.
  const s30 = plates('sign_speed_30');
  check(s30.length === 2 && s30.every(q => (q.x > 0) === (q.ny < 0)), `speed 30 signs ${JSON.stringify(s30)}`);
  const gm = out.meshes.find(m => m.group === 'ground');
  const g0 = net.terrain ? groundSampler(gm, c.half) : () => 0;
  check(stop.every(q => q.h - g0(q.x, q.y) > 1.8 && q.h - g0(q.x, q.y) < 3.2), `plate height ${stop.map(q => (q.h - g0(q.x, q.y)).toFixed(2))}`);

  // Gritty detail: road text, manholes, potholes, chevrons, rooftop equipment, shop signs.
  console.log(`  detail: ${s.stencils} stencils, ${s.manholes} manholes, ${s.potholes} potholes, ${s.expansionJoints} joints, ${s.islandChevrons} chevrons, ${s.rooftopUnits} rooftop items, ${s.doors} doors, ${s.neonSigns} shop signs`);
  check(s.stencils >= 3 && s.manholes > 10 && s.islandChevrons === 2 && s.expansionJoints >= 2 && s.rooftopUnits > 5 && s.doors >= 1, 'road and rooftop detail');
  const words = out.features.filter(f => f.kind === 'shop_sign').map(f => f.word).sort();
  check(JSON.stringify(words) === JSON.stringify(['24/7', 'BAR', 'HOTEL', 'PIZZA']), `shop signs ${words}`);
  check(out.meshes.some(m => m.material === 'road_residential') && out.meshes.some(m => m.material === 'sidewalk_residential'), 'district materials');
  check(out.meshes.some(m => m.group === 'curb_shadow'), 'curb shadows');

  // Districts: municipality relation, a quarter polygon (with a node of the same name) and
  // two suburb nodes as Voronoi cells inside the municipality.
  const D = out.districts;
  const chainAt = (x, y) => districtChain(D, districtIdAt(D, x, y)).join(' > ');
  console.log(`  districts: ${D.mode}, ${D.regions.map(r => `${r.name} (${r.kind})`).join(', ')}`);
  check(D.mode === 'mixed' && D.regions.filter(r => r.name === 'Altstadt').length === 1, 'district regions');
  check(chainAt(200, 130) === 'Altstadt > Synthburg' && chainAt(0, 200) === 'Nordheim > Synthburg' && chainAt(-100, -200) === 'Suedfeld > Synthburg',
    `district lookup ${chainAt(200, 130)} | ${chainAt(0, 200)} | ${chainAt(-100, -200)}`);
  check(D.lines.length >= 3 && D.regions.every(r => r.label && Number.isFinite(r.label.h)), 'district borders and labels');
  // Paved built-up ground around the dense quarter, none in the forest corner.
  const urban = out.meshes.filter(m => m.material === 'lu_urban');
  const inMesh = (ms, x, y) => ms.some(m => {
    const P = m.positions, I = m.indices;
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t] * 3, b = I[t + 1] * 3, d = I[t + 2] * 3;
      const ax = P[a], ay = -P[a + 2], bx = P[b], by = -P[b + 2], cx = P[d], cy = -P[d + 2];
      const s1 = (bx - ax) * (y - ay) - (by - ay) * (x - ax), s2 = (cx - bx) * (y - by) - (cy - by) * (x - bx), s3 = (ax - cx) * (y - cy) - (ay - cy) * (x - cx);
      if ((s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0)) return true;
    }
    return false;
  });
  console.log(`  urban ground: ${s.urbanAreas} areas, ${s.urbanArea} m²`);
  check(s.urbanArea > 5000 && inMesh(urban, 200, 120) && !inMesh(urban, -250, 260), 'paved built-up ground');
  check(out.meshes.filter(m => m.material.startsWith('lu_')).every(m => m.group === 'landuse_paved'), 'land use is paved');

  // Sea in the south-west corner: triangle of 80 x 80 m minus a 10 x 10 m island.
  const seaM = out.meshes.filter(m => m.material === 'sea');
  const seaF = out.features.filter(f => f.kind === 'landcover' && f.cls === 'sea');
  console.log(`  sea: ${seaF.map(f => f.area).join(', ')} m²`);
  check(seaF.length === 1 && Math.abs(seaF[0].area - 3100) < 60, `sea area ${seaF.map(f => f.area)}`);
  check(inMesh(seaM, -285, -251) && !inMesh(seaM, -284, -287) && !inMesh(seaM, -236, -243), 'sea / island / land');

  // Procedural props: present, varied, clear of carriageways, sidewalks and buildings, and
  // deterministic (a second run gives the same props); switched off they are gone.
  const propF = new Set(out.features.map((f, i) => (f.kind === 'prop' ? i : -1)).filter(i => i >= 0));
  const propPts = [];
  for (const m of out.meshes) for (let t = 0; t < m.triFeature.length; t++) if (propF.has(m.triFeature[t])) {
    const v = m.indices[t * 3] * 3; propPts.push({ x: m.positions[v], y: -m.positions[v + 2] });
  }
  let onRoad = 0, inBld = 0;
  for (const q of propPts) {
    for (const e of net.road.edges) for (let k = 0; k < e.pts.length - 1; k++) {
      const a = e.pts[k], b = e.pts[k + 1], dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / l2)) : 0;
      const d = Math.hypot(a.x + dx * t - q.x, a.y + dy * t - q.y);
      const left = dx * (q.y - a.y) - dy * (q.x - a.x) > 0, sw = left ? e.prof.left : e.prof.right;
      if (d < (left ? e.prof.hwL : e.prof.hwR) + (sw.has ? sw.width : 0) - 0.05) { onRoad++; break; }
    }
    if (net.footprints.some(fp => !fp.part && pointInRing(q, fp.outer))) inBld++;
  }
  console.log(`  props: ${s.props} props (${Object.keys(s.propKinds).length} kinds), ${s.decals} decals; ${onRoad} vertices on roads, ${inBld} in buildings`);
  check(s.props > 20 && Object.keys(s.propKinds).length >= 8 && s.decals > 500, `prop counts ${s.props} / ${JSON.stringify(s.propKinds)} / ${s.decals}`);
  check(onRoad === 0 && inBld === 0, `props clear of roads and buildings (${onRoad} / ${inBld})`);
  check([...propF].every(i => out.features[i].procedural), 'props marked procedural');
  if (!net.terrain) {
    const o2 = { ...DEFAULTS, lat: c.lat, lon: c.lon, half: c.half };
    const again = generate(buildNetwork(c.osm(), o2, null), o2);
    check(JSON.stringify(again.stats.propKinds) === JSON.stringify(s.propKinds) && again.stats.decals === s.decals && JSON.stringify(again.objects.parked) === JSON.stringify(out.objects.parked), 'props and parked cars deterministic');
    const off = generate(buildNetwork(c.osm(), { ...o2, props: false }, null), { ...o2, props: false });
    check(!off.features.some(f => f.kind === 'prop' || f.kind === 'decal') && !off.meshes.some(m => m.material.startsWith('decal_')), 'props off');
  }

  // Parked cars: in parking bands (off the travel lanes and cycle lanes), in lot stalls,
  // never in a building; the list for free roam matches the meshes; bicycles exist.
  const parked = out.objects.parked ?? [];
  const carF = out.features.filter(f => f.kind === 'parked_vehicle');
  let inLane = 0, inB = 0;
  for (const q of parked) {
    if (net.footprints.some(fp => !fp.part && pointInRing(q, fp.outer))) inB++;
    for (const e of net.road.edges) for (let k = 0; k < e.pts.length - 1; k++) {
      const a = e.pts[k], b = e.pts[k + 1], dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
      const t = l2 ? ((q.x - a.x) * dx + (q.y - a.y) * dy) / l2 : 0;
      if (t < 0 || t > 1) continue;
      const left = dx * (q.y - a.y) - dy * (q.x - a.x) > 0, cyc = left ? e.prof.cycL : e.prof.cycR;
      const d = Math.hypot(a.x + dx * t - q.x, a.y + dy * t - q.y);
      if (d < e.prof.travel / 2 + (cyc?.kind === 'lane' ? cyc.width : 0) + 0.6) { inLane++; break; }
    }
  }
  const diag = carF.filter(f => f.orientation === 'diagonal').length, inferredCars = carF.filter(f => f.inferred).length, lotCars = carF.filter(f => f.lot).length;
  console.log(`  parked: ${parked.length} cars (${diag} diagonal, ${inferredCars} on inferred street parking, ${lotCars} in the lot, ${s.lotStalls} stalls), ${s.parkedBikes} bicycles; ${inLane} in lanes, ${inB} in buildings`);
  check(parked.length === carF.length && diag >= 5 && inferredCars >= 20 && lotCars >= 20 && s.lotStalls >= 60, 'parked car counts');
  check(inLane === 0 && inB === 0, `parked cars off the lanes and out of buildings (${inLane} / ${inB})`);
  check(s.parkedBikes >= 1 && out.meshes.some(m => m.group === 'bicycle'), 'parked bicycles');
  if (!net.terrain) {
    const o3 = { ...DEFAULTS, lat: c.lat, lon: c.lon, half: c.half, parkedVehicles: false, inferParking: false };
    const off = generate(buildNetwork(c.osm(), o3, null), o3);
    check(!off.meshes.some(m => m.group === 'car' || m.group === 'bicycle') && !(off.objects.parked?.length) && !off.features.some(f => f.kind === 'parked_vehicle'), 'parked vehicles off');
  }

  // Free-roam collision grid: pond and tree trunks block, roads and the playground do not.
  const W = new WorldGrid(out.meshes, c.half, out.objects, out.features);
  const at = (x, y) => W.height(x, y, 0, 50);
  check(W.blocked(-192.5, 113, at(-192.5, 113)), 'pond not blocked');
  if (!net.terrain) check(W.blocked(-292, -260, at(-292, -260)), 'sea not blocked');
  check(W.blocked(pts[0], pts[1], at(pts[0], pts[1])), 'tree trunk not blocked');
  check(!W.blocked(0, -60, at(0, -60)) && !W.blocked(-250, 51, at(-250, 51)), 'road or playground blocked');
}

// Roof stairs and moving on foot in free roam: a walker follows every stair (all of them
// in each case) from its foot to the roof with the free-roam physics and grid; a jump lands where
// it started; walking off a roof falls to the ground and reports the drop.
function stairChecks(c, out) {
  const S = out.objects.stairs;
  const W = new WorldGrid(out.meshes, c.half, out.objects, out.features);
  let climbed = 0, fallOk = null, steps = 0;
  const list = S;
  const walkTo = (p, tgt, maxT) => {
    for (let t = 0; t < maxT; t += 0.02) {
      p.yaw = Math.atan2(tgt.y - p.y, tgt.x - p.x);
      p.update(0.02, { up: true }, []);
      if (Math.hypot(tgt.x - p.x, tgt.y - p.y) < 0.35) return true;
    }
    return false;
  };
  for (const s of list) {
    const P = s.path, p = new Player(W, P[0].x, P[0].y, 0);
    p.h = W.height(P[0].x, P[0].y, P[0].h, 0.5);
    let ok = true;
    for (let k = 1; k < P.length && ok; k++) ok = walkTo(p, P[k], 30);
    const end = P[P.length - 1];
    ok = ok && walkTo(p, { x: end.x + s.into.x * 3, y: end.y + s.into.y * 3 }, 10) && p.h > s.roof - 0.3 && p.h < s.roof + 0.8;
    if (ok) climbed++;
    else if (process.env.STAIR_DEBUG) console.log('   stuck', JSON.stringify({ b: s.building, at: [+p.x.toFixed(1), +p.y.toFixed(1), +p.h.toFixed(2)], air: p.air, roof: s.roof, path: P.map(q => [+q.x.toFixed(1), +q.y.toFixed(1), +q.h.toFixed(1)]), blk: W.block[W.idx(p.x + Math.cos(p.yaw) * 0.1, p.y + Math.sin(p.yaw) * 0.1)], ground: +W.height(P[0].x, P[0].y, P[0].h, 0.5).toFixed(2) }));
    for (let i = 0; i < P.length - 1; i++) steps = Math.max(steps, (P[i + 1].h - P[i].h) / Math.max(0.1, Math.hypot(P[i + 1].x - P[i].x, P[i + 1].y - P[i].y)));
    // Off the open side of the top landing: a fall to the ground, reported as the drop.
    if (ok && fallOk === null) {
      const L = P[P.length - 1], q = new Player(W, L.x, L.y, Math.atan2(-s.into.y, -s.into.x));
      q.h = L.h; q.landed = 0;
      for (let t = 0; t < 6 && !(q.landed > 0); t += 0.02) q.update(0.02, { up: true, run: true }, []);
      const ground = W.height(q.x, q.y, 0, 50);
      fallOk = q.landed > 2 && !q.air && q.h < L.h - 2 ? q.landed : false;   // onto the ground or a lower roof
      void ground;
    }
  }
  // Links between roofs: from the lower roof (or one end of a catwalk) to the other roof, and a
  // step beyond the end.
  const links = out.objects.roofLinks ?? [];
  let crossed = 0, bridges = 0;
  for (const s of links) {
    const P = s.path, p = new Player(W, P[0].x, P[0].y, 0);
    p.h = W.height(P[0].x, P[0].y, P[0].h, 0.5);
    let ok = Math.abs(p.h - P[0].h) < 0.8;
    for (let k = 1; k < P.length && ok; k++) ok = walkTo(p, P[k], 30);
    const end = P[P.length - 1], floor = s.roof ?? end.h - 1.2;
    ok = ok && walkTo(p, { x: end.x + s.into.x * 1.5, y: end.y + s.into.y * 1.5 }, 10) && p.h > floor - 0.3 && p.h < end.h + 0.8;
    if (ok) crossed++;
    if (s.kind === 'bridge') bridges++;
  }
  console.log(`  roof links: ${links.length - bridges} stairs between roofs, ${bridges} catwalks; ${crossed}/${links.length} crossed`);
  check(crossed >= links.length * 0.97, `roof links walkable (${crossed}/${links.length})`);
  // Jumping about on the roofs (from the top of each stair, random turns and jumps for 8 s):
  // nobody falls through a roof to the ground inside the building; and walking on a lower roof
  // beside a flight up to the next roof keeps you on that roof.
  let jumpers = 0, through = 0, beside = 0, fell = 0, seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (const s of S.slice(0, 80)) {
    const end = s.path[s.path.length - 1], x0 = end.x + s.into.x * 3, y0 = end.y + s.into.y * 3;
    const p = new Player(W, x0, y0, Math.atan2(s.into.y, s.into.x));
    p.h = W.height(x0, y0, s.roof + 0.5, 1.0);
    if (Math.abs(p.h - s.roof) > 0.5) continue;
    jumpers++;
    for (let t = 0; t < 8; t += 0.02) {
      if (!p.air && rnd() < 0.08) p.jump();
      if (rnd() < 0.02) p.yaw += (rnd() - 0.5) * 3;
      p.update(0.02, { up: rnd() < 0.7, run: rnd() < 0.5 }, []);
      const inside = [[0, 0], [1.2, 0], [-1.2, 0], [0, 1.2], [0, -1.2], [1, 1], [-1, -1], [1, -1], [-1, 1]].every(([dx, dy]) => W.block[W.idx(p.x + dx, p.y + dy)] > p.h + 2);
      if (!p.air && p.h < s.roof - 2 && inside) { through++; break; }
    }
  }
  for (const l of links.filter(l => l.kind === 'steps')) {
    const a = l.path[0], b = l.path[1], L = Math.hypot(b.x - a.x, b.y - a.y), ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
    const sx = a.x - l.into.x * 1.6 - ux * 0.5, sy = a.y - l.into.y * 1.6 - uy * 0.5;
    const p = new Player(W, sx, sy, Math.atan2(uy, ux));
    p.h = W.height(sx, sy, a.h + 0.3, 0.6);
    if (Math.abs(p.h - a.h) > 0.4) continue;
    beside++;
    for (let t = 0; t < 2.5; t += 0.02) p.update(0.02, { up: true }, []);
    if (p.h < a.h - 2) fell++;
  }
  console.log(`  roofs: ${jumpers} walkers jumping about, ${through} fell through a roof; ${beside} beside flights between roofs, ${fell} fell`);
  check(through === 0, `falling through roofs (${through} of ${jumpers})`);
  check(fell <= Math.ceil(beside * 0.05), `walking beside a flight between roofs (${fell} of ${beside} fell)`);
  // A jump on flat ground.
  const g = c.name.startsWith('synthetic') ? { x: 0, y: -60 } : { x: list[0]?.path[0].x ?? 0, y: list[0]?.path[0].y ?? 0 };
  const j = new Player(W, g.x, g.y, 0), h0 = j.h;
  j.jump();
  let apex = h0, tAir = 0;
  for (let t = 0; t < 2 && j.air; t += 0.02) { j.update(0.02, {}, []); apex = Math.max(apex, j.h); tAir = t + 0.02; }
  const tris = out.stats.roofStairTris;
  console.log(`  roof stairs: ${S.length} (${tris} triangles), ${climbed}/${list.length} climbed to the roof, steepest ${(Math.atan(steps) * 180 / Math.PI).toFixed(0)} deg; ` +
    `fall off a roof ${fallOk === null ? '-' : fallOk ? fallOk.toFixed(1) + ' m' : 'failed'}; jump ${(apex - h0).toFixed(2)} m high, ${tAir.toFixed(2)} s in the air`);
  check(climbed === list.length, `roof stairs climbable (${climbed}/${list.length})`);
  check(steps < 0.85, 'roof stairs too steep');
  check(fallOk !== false, 'falling off a roof');
  check(Math.abs(apex - h0 - 2.42) < 0.1 && !j.air && Math.abs(j.h - h0) < 0.05 && tAir > 1.0 && tAir < 1.25, 'jump height and landing');
  if (c.name === 'synthetic') check(S.length >= 1, 'synthetic set has roof stairs');
  if (c.name === 'monaco') check(S.length > 60 && tris / S.length < 400, `Monaco roof stairs (${S.length}, ${tris} triangles)`);
}

// Sea from the coastline (Monaco): south-east corner water, north-west land; on terrain the
// surface lies at sea level and the seabed below it.
function seaChecks(c, out, net) {
  const sea = out.meshes.filter(m => m.material === 'sea');
  const tris = (x, y) => sea.some(m => {
    const P = m.positions, I = m.indices;
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t] * 3, b = I[t + 1] * 3, d = I[t + 2] * 3;
      const s1 = (P[b] - P[a]) * (-y - P[a + 2]) - (P[b + 2] - P[a + 2]) * (x - P[a]);
      const s2 = (P[d] - P[b]) * (-y - P[b + 2]) - (P[d + 2] - P[b + 2]) * (x - P[b]);
      const s3 = (P[a] - P[d]) * (-y - P[d + 2]) - (P[a + 2] - P[d + 2]) * (x - P[d]);
      if ((s1 > 0 && s2 > 0 && s3 > 0) || (s1 < 0 && s2 < 0 && s3 < 0)) return true;
    }
    return false;
  });
  const area = out.features.filter(f => f.cls === 'sea').reduce((a, f) => a + f.area, 0);
  const frac = area / (4 * c.half * c.half);
  let msg = `  sea: ${(area / 1e6).toFixed(3)} km² (${(frac * 100).toFixed(0)} % of the extent)`;
  // Test points off grid lines and cell diagonals (the test excludes triangle edges).
  const sx = c.half * 0.9 + 1.37, sy = -c.half * 0.86 - 0.71;
  check(frac > 0.15 && frac < 0.5 && tris(sx, sy) && !tris(-sx, -sy), `sea extent ${frac.toFixed(2)} ${tris(sx, sy)} ${tris(-sx, -sy)}`);
  if (net.terrain) {
    const lvl = -net.terrain.originElevation;
    let off = 0, n = 0;
    for (const m of sea) for (let i = 1; i < m.positions.length; i += 3) { n++; if (Math.abs(m.positions[i] - lvl) > 0.01) off++; }
    const gm = out.meshes.find(m => m.group === 'ground'), g = groundSampler(gm, c.half);
    const x = c.half * 0.9, y = -c.half * 0.9;
    msg += `, surface at ${lvl.toFixed(1)} m, seabed ${(g(x, y) - lvl).toFixed(1)} m below it`;
    check(off === 0 && g(x, y) < lvl - 0.5, `sea level ${off}/${n} off, seabed ${g(x, y).toFixed(1)}`);
  }
  console.log(msg);
}

// Traffic: graph sanity, then a simulation run with physical and rule checks.
function trafficChecks(c, out) {
  const T = out.traffic;
  const kinds = {};
  for (const cw of T.crosswalks) kinds[cw.kind] = (kinds[cw.kind] ?? 0) + 1;
  console.log(`  traffic graph: ${JSON.stringify(T.stats)} crosswalks ${JSON.stringify(kinds)}`);
  check(T.stats.lanes > 0 && T.stats.connectors > 0 && T.ped.links.length > 0, 'traffic graph empty');
  for (const P of T.paths) {
    if (P.kind === 'conn') check(T.paths[P.src]?.kind === 'lane' && T.paths[P.dst]?.kind === 'lane', `connector ${P.id} endpoints`);
    for (const cf of P.conflicts) check(T.paths[cf.p].conflicts.some(x => x.p === P.id), `conflict ${P.id}-${cf.p} not mirrored`);
    check(P.pts.every(Number.isFinite) && P.len > 0, `path ${P.id} geometry`);
  }
  for (const cw of T.crosswalks) for (const e of cw.paths) check(T.paths[e.p], `crosswalk ${cw.id} path ref`);
  if (c.name === 'synthetic') {
    check(T.ctrls.some(x => x.kind === 'junction') && T.ctrls.some(x => x.kind === 'mid'), 'junction and mid-block signal controllers');
    for (const k of ['signal', 'zebra', 'plain_arm', 'jay']) check(kinds[k] > 0, `crosswalk kind ${k}`);
  }
  const t0 = performance.now();
  const sim = new TrafficSim(structuredClone(T), { seed: 2, vehicleDensity: c.traffic.density, pedDensity: 1 });
  const obb = v => ({ x: v.x, y: v.y, h: v.h, c: Math.cos(v.yaw), s: Math.sin(v.yaw), hl: v.L / 2 - 0.15, hw: v.W / 2 - 0.1 });
  const separated = (a, b) => {
    if (Math.abs(a.h - b.h) > 2.5) return true;
    for (const [ax, ay] of [[a.c, a.s], [-a.s, a.c], [b.c, b.s], [-b.s, b.c]]) {
      const ra = a.hl * Math.abs(a.c * ax + a.s * ay) + a.hw * Math.abs(-a.s * ax + a.c * ay);
      const rb = b.hl * Math.abs(b.c * ax + b.s * ay) + b.hw * Math.abs(-b.s * ax + b.c * ay);
      if (Math.abs((b.x - a.x) * ax + (b.y - a.y) * ay) > ra + rb) return true;
    }
    return false;
  };
  const pairs = new Set(), railPairs = { rail: new Set(), tram: new Set(), trains: new Set() };
  let maxVeh = 0, movingSum = 0, samples = 0, railMoving = 0, railSamples = 0;
  for (let i = 0; i < c.traffic.seconds / DT; i++) {
    sim.tick();
    if (i % 3) continue;
    const grid = new Map();
    for (const v of sim.vehicles) {
      const k = Math.floor(v.x / 15) * 100003 + Math.floor(v.y / 15);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(v);
    }
    for (const v of sim.vehicles) {
      const a = obb(v), gx = Math.floor(v.x / 15), gy = Math.floor(v.y / 15);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const u of grid.get((gx + dx) * 100003 + gy + dy) ?? []) {
        if (u.id <= v.id || Math.hypot(u.x - v.x, u.y - v.y) > 14) continue;
        if (!separated(a, obb(u))) pairs.add(`${v.id}:${u.id}`);
      }
    }
    // Trams and trains: no overlap with road vehicles (level crossings close in time; street
    // track only shared with traffic in the same direction) or with other trains.
    if (sim.rail) {
      for (const rc of sim.rail.cars) {
        if (rc.out > 0.2) continue;
        const a = obb(rc);
        for (const v of sim.vehicles) if (Math.hypot(v.x - rc.x, v.y - rc.y) < rc.L / 2 + 6 && !separated(a, obb(v))) (rc.type === 'tram' ? railPairs.tram : railPairs.rail).add(`${rc.train}:${v.id}`);
        for (const o of sim.rail.cars) if (o.train > rc.train && o.out < 0.2 && Math.hypot(o.x - rc.x, o.y - rc.y) < 30 && !separated(a, obb(o))) railPairs.trains.add(`${rc.train}:${o.train}`);
      }
      railMoving += sim.rail.trains.filter(T => T.v > 0.5).length; railSamples += sim.rail.trains.length;
    }
    maxVeh = Math.max(maxVeh, sim.vehicles.length);
    movingSum += sim.vehicles.filter(v => v.v > 0.5).length / Math.max(1, sim.vehicles.length);
    samples++;
  }
  const s = sim.stats();
  console.log(`  traffic sim ${c.traffic.seconds} s in ${(performance.now() - t0).toFixed(0)} ms: max ${maxVeh} vehicles, ${s.peds} pedestrians, ` +
    `exited ${s.exited}, parked ${s.parked}, mean moving share ${(movingSum / samples * 100).toFixed(0)} %, overlapping pairs ${pairs.size}, ` +
    `red-light entries ${s.redEntries}, pedestrian crossings ${s.pedCrossings} (on red ${s.pedRedStarts}), gridlock breaks ${s.forced}`);
  check(s.redEntries === 0, 'vehicles entered on red');
  check(s.pedRedStarts === 0, 'pedestrians started crossing on red');
  check(pairs.size <= c.traffic.maxOverlaps, `vehicle overlaps ${pairs.size} > ${c.traffic.maxOverlaps}`);
  check(s.exited + s.parked > 20 && s.pedCrossings > 20, 'traffic throughput');
  check(movingSum / samples > 0.5, 'too many vehicles standing (gridlock)');
  if (c.name === 'monaco') {
    // Focus mode (free roam): only a 200 m disc around a point moving at 8 m/s is simulated;
    // a teleport reseeds the disc at the new place.
    const R = 200, F = { x: -300, y: 0 };
    const tf = performance.now();
    const fsim = new TrafficSim(structuredClone(T), { seed: 3, record: false, focus: { ...F, r: R } });
    const inDisc = (sim, a) => Math.hypot(a.x - F.x, a.y - F.y) <= R;
    let far = 0, minV = Infinity, minP = Infinity, sumV = 0, n = 0;
    const ov = new Set();
    for (let i = 0; i < 90 / DT; i++) {
      F.x += 8 * DT;
      fsim.setFocus(F.x, F.y, R, 60);
      fsim.tick();
      if (i % 10) continue;
      for (const a of [...fsim.vehicles, ...fsim.peds]) far = Math.max(far, Math.hypot(a.x - F.x, a.y - F.y));
      const nv = fsim.vehicles.filter(v => inDisc(fsim, v)).length, np = fsim.peds.filter(q => inDisc(fsim, q)).length;
      minV = Math.min(minV, nv); minP = Math.min(minP, np); sumV += nv; n++;
      for (const v of fsim.vehicles) for (const u of fsim.vehicles) if (u.id > v.id && Math.hypot(u.x - v.x, u.y - v.y) < 14 && !separated(obb(v), obb(u))) ov.add(`${v.id}:${u.id}`);
    }
    F.x = 250; F.y = -150;
    fsim.setFocus(F.x, F.y, R, 60);
    fsim.tick();
    const after = { v: fsim.vehicles.filter(v => inDisc(fsim, v)).length, p: fsim.peds.filter(q => inDisc(fsim, q)).length, outside: [...fsim.vehicles, ...fsim.peds].filter(a => !inDisc(fsim, a)).length };
    const fst = fsim.stats();
    console.log(`  focus 200 m moving 8 m/s for 90 s in ${(performance.now() - tf).toFixed(0)} ms: ${(sumV / n).toFixed(0)} vehicles in the disc on average (min ${minV}), min ${minP} pedestrians, ` +
      `farthest agent ${far.toFixed(0)} m, overlaps ${ov.size}, red-light entries ${fst.redEntries}; after a teleport ${after.v} vehicles, ${after.p} pedestrians, ${after.outside} outside`);
    check(far <= R + 40, `focus: agent ${far.toFixed(0)} m from the focus`);
    check(minV > 0 && minP > 0, `focus: disc emptied (${minV} vehicles, ${minP} pedestrians)`);
    check(ov.size <= 3 && fst.redEntries === 0, `focus: ${ov.size} overlapping pairs, ${fst.redEntries} red-light entries`);
    check(after.v > 0 && after.p > 0 && after.outside === 0, `focus: teleport reseeds ${JSON.stringify(after)}`);
  }
  check(sim.vehicles.every(v => v.wait < 150), 'vehicle stuck for more than 150 s');
  if (sim.rail) {
    const m = sim.rail.metrics, kinds = {};
    for (const l of T.rail.links) kinds[l.cls] = (kinds[l.cls] ?? 0) + l.len;
    console.log(`  rail: ${T.rail.links.length} links (${Object.entries(kinds).map(([k, v]) => `${k} ${v.toFixed(0)} m`).join(', ')}), ${T.rail.crossings.length} level crossings; ` +
      `trains spawned ${m.spawned}, left the area ${m.exited}, stops served ${m.stops}, crossing closures ${m.crossingClosures}, moving share ${(railMoving / Math.max(1, railSamples) * 100).toFixed(0)} %; ` +
      `overlaps with road vehicles: rail ${railPairs.rail.size}, tram ${railPairs.tram.size}; between trains ${railPairs.trains.size}`);
    check(railPairs.rail.size === 0 && railPairs.trains.size === 0, 'trains overlap road vehicles or each other');
    check(railPairs.tram.size <= 2, `trams overlap road vehicles (${railPairs.tram.size})`);
    if (c.name === 'synthetic') check(m.spawned >= 4 && m.exited >= 2 && m.crossingClosures > 0 && railMoving / railSamples > 0.4, 'trains run, leave the area and close level crossings');
  }
  // Sitting on benches and waiting at bus stops: people at their spots, arriving and leaving
  // over the run, and the ones who left walking on the graph.
  if (T.seats?.length) {
    const seated = sim.peds.filter(p => p.seat && (p.state === 3 || p.state === 4));
    const off = seated.filter(p => Math.hypot(p.x - p.seat.x, p.y - p.seat.y) > 0.05 || Math.abs(p.h - p.seat.h) > 0.05).length;
    const twice = new Set(sim.seats.filter(q => q.occ).map(q => q.occ)).size !== sim.seats.filter(q => q.occ).length;
    console.log(`  seats: ${T.seats.length} spots, ${s.sitting} sitting, ${s.atStops} at bus stops; ${s.seatArrivals} arrived and ${s.seatLeaves} left during the run`);
    check(s.sitting > 0 && (c.name !== 'synthetic' || s.atStops > 0) && off === 0 && !twice, `sitting / waiting pedestrians (${s.sitting}, ${s.atStops}, ${off} off their spot)`);
    check(s.seatArrivals > 0 && s.seatLeaves > 0, 'pedestrians arrive at and leave seats');
  }
  // Deterministic for a seed.
  // Fright: people near a shot run away from it (several times their walking speed), and come
  // back to a walk once it has passed.
  {
    const fs = new TrafficSim(structuredClone(T), { seed: 4, warmup: 20, vehicles: false });
    const walker = fs.peds.find(p => p.state === 0 && !p.seat && p.age > 2);
    if (walker) {
      const x = walker.x + Math.cos(walker.yaw) * 6, y = walker.y + Math.sin(walker.yaw) * 6;
      const near = fs.peds.filter(p => Math.hypot(p.x - x, p.y - y) < 30);
      const d0 = near.map(p => Math.hypot(p.x - x, p.y - y));
      const n = fs.scare(x, y, 30, 10);
      for (let i = 0; i < 40; i++) fs.tick();
      const alive = near.map((p, i) => [p, d0[i]]).filter(([p]) => fs.peds.includes(p) && !p.seat);
      const gained = alive.map(([p, d]) => Math.hypot(p.x - x, p.y - y) - d);
      const away = gained.filter(g => g > 4).length;
      const wd = Math.hypot(walker.x - x, walker.y - y);
      for (let i = 0; i < 120; i++) fs.tick();
      const calm = fs.peds.every(p => !(p.fear > 0));
      check(n >= 1 && wd > 9 && away >= Math.ceil(alive.length * 0.6) && calm, `fright: ${JSON.stringify({ n, walkerFrom6: +wd.toFixed(1), away, of: alive.length, calm })}`);
      console.log(`  fright: ${n} people within 30 m of a shot; the walker 6 m from it is ${wd.toFixed(1)} m away after 4 s; ${away}/${alive.length} gained more than 4 m; calm again after 16 s ${calm}`);
    }
  }
  const runA = new TrafficSim(structuredClone(T), { seed: 5, warmup: 5 }), runB = new TrafficSim(structuredClone(T), { seed: 5, warmup: 5 });
  for (let i = 0; i < 200; i++) { runA.tick(); runB.tick(); }
  check(JSON.stringify(runA.stats()) === JSON.stringify(runB.stats()) && runA.vehicles.every((v, i) => v.x === runB.vehicles[i]?.x), 'simulation not deterministic');
  const csv = runA.trajectoriesCSV().trim().split('\n');
  check(csv[0] === 't,id,type,x,y,z,yaw,pitch,speed,length,width,height' && csv.length > 100, 'trajectory CSV');
}

// Sun: Munich at the June solstice (noon elevation 65.3 deg, due south, sunrise near 04:00
// solar time), the southern hemisphere (noon sun due north) and polar day.
{
  const d = dayOfYear('2026-06-21'), m = sunPosition(48.14, 12, d), am = sunPosition(48.14, 6, d), s = sunPosition(-33.9, 12, d), t = sunTimes(48.14, d);
  console.log(`\n[sun] Munich noon ${m.elevation.toFixed(1)} deg az ${m.azimuth.toFixed(0)}, 06:00 az ${am.azimuth.toFixed(0)}, sunrise ${t.rise.toFixed(2)} h`);
  check(Math.abs(m.elevation - 65.3) < 0.3 && Math.abs(m.azimuth - 180) < 0.5 && am.azimuth > 60 && am.azimuth < 90, 'sun position');
  check(Math.abs(s.azimuth % 360) < 0.5 && Math.abs(t.rise - 3.97) < 0.1 && sunTimes(78, d) === null, 'sun south / polar');
  check(presetHour('dusk', 48.14, d) > 19 && presetHour('dawn', 48.14, d) < 5, 'preset hours');
}
// Overhead buildings in the free-roam grid: a raised part (underside 4 m, roof 8 m) blocks
// what reaches into 4..8 m only; a building over a passage way leaves ~3 m clearance.
{
  const sq = (h, x0, y0, s) => ({ positions: new Float32Array([x0, h, -y0, x0 + s, h, -y0, x0 + s, h, -(y0 + s), x0, h, -(y0 + s)]), indices: new Uint32Array([0, 1, 2, 0, 2, 3]) });
  const ground = { group: 'ground', ...sq(0, -40, -40, 80), triFeature: new Int32Array([0, 0]) };
  const raised = { group: 'building', ...sq(8, -5, -5, 10), triFeature: new Int32Array([1, 1]) };
  const solid = { group: 'building', ...sq(10, 15, -5, 10), triFeature: new Int32Array([2, 2]) };
  const road = { group: 'road', ...sq(0, -30, 15, 60), triFeature: new Int32Array([3, 3]) };
  const over = { group: 'building', ...sq(12, -10, 10, 10), triFeature: new Int32Array([4, 4]) };
  const feats = [{ kind: 'ground' }, { kind: 'building', under: 4 }, { kind: 'building' }, { kind: 'road', tags: { highway: 'service', tunnel: 'building_passage' } }, { kind: 'building' }];
  const W = new WorldGrid([ground, road, raised, solid, over], 50, null, feats);
  const r = {
    under: !W.blocked(0, 0, 0), inside: W.blocked(0, 0, 5), onTop: !W.blocked(0, 0, 8), tall: W.blockedCar(0, 0, 0, 3.9), car: !W.blockedCar(0, 0, 0, 1.5),
    solid: W.blocked(20, 0, 0), passage: !W.blocked(-5, 20, 0) && !W.blockedCar(-5, 20, 0, 1.6), passBus: W.blockedCar(-5, 20, 0, 3.2),
    old: new WorldGrid([ground, road, raised, solid, over], 50, null).blocked(0, 0, 0),
  };
  check(Object.values(r).every(Boolean), `overhead buildings in the walk grid ${JSON.stringify(r)}`);
  console.log(`overhead: walk and drive under a raised part and through a passage, blocked inside them ${JSON.stringify(r)}`);
}

// Jumping: a 1.4 m fence and a parked car stop a running walker, a running jump clears both;
// a 4 m city wall stays in the way.
{
  const sq = (h, x0, y0, s) => ({ positions: new Float32Array([x0, h, -y0, x0 + s, h, -y0, x0 + s, h, -(y0 + s), x0, h, -(y0 + s)]), indices: new Uint32Array([0, 1, 2, 0, 2, 3]) });
  const ground = { group: 'ground', ...sq(0, -40, -40, 80) };
  const fence = { pts: Float32Array.of(5, -20, 5, 20), w: 0.3, h: 1.4 }, wall = { pts: Float32Array.of(5, -20, 5, 20), w: 1.2, h: 4 };
  const car = { x: 10, y: 0, h: 0, yaw: Math.PI / 2, L: 4.4, W: 1.8, H: 1.5 };
  const run = (line, others, jumps) => {
    const W = new WorldGrid([ground], 40, { points: new Float32Array(0), lines: line ? [line] : [] });
    const pl = new Player(W, 0, 0, 0), left = [...jumps];
    for (let t = 0; t < 4; t += 0.02) {
      if (left.length && pl.x >= left[0] && !pl.air) { pl.jump(); left.shift(); }
      pl.update(0.02, { up: true, run: true }, others);
    }
    return +pl.x.toFixed(2);
  };
  const r = { fenceWalk: run(fence, [], []), fenceJump: run(fence, [], [3.3]), carWalk: run(null, [car], []), carJump: run(null, [car], [7.8]), both: run(fence, [car], [3.3, 7.8]), wallJump: run(wall, [], [3.3]) };
  check(r.fenceWalk < 4.8 && r.fenceJump > 12 && r.carWalk < 9.2 && r.carJump > 12 && r.both > 12 && r.wallJump < 4.6, `jumping over a fence and a car ${JSON.stringify(r)}`);
  console.log(`jump: a running walker ends at x = ${JSON.stringify(r)} (fence at 5, car across x 9.1..10.9, city wall at 5)`);
}

// Driving past objects: a car keeps its speed past posts 0.3 m beside its body, stops at a
// post in its path, glances along a wall it meets at 10° instead of stopping, rolls over a
// kerb-high barrier and is stopped by a fence.
{
  const sq = (h, x0, y0, s) => ({ positions: new Float32Array([x0, h, -y0, x0 + s, h, -y0, x0 + s, h, -(y0 + s), x0, h, -(y0 + s)]), indices: new Uint32Array([0, 1, 2, 0, 2, 3]) });
  const ground = { group: 'ground', ...sq(0, -80, -80, 160) };
  const drive = (points, lines, yaw = 0, secs = 4) => {
    const W = new WorldGrid([ground], 80, { points: Float32Array.from(points), lines });
    const pl = new Player(W, -30, 0, yaw);
    pl.enter({ type: 'car', x: -30, y: 0, h: 0, yaw, L: 4.4, W: 1.8, H: 1.5, v: 14 });
    let v = 0;
    for (let t = 0; t < secs; t += 1 / 60) { pl.update(1 / 60, { up: true }, []); v = pl.speed; }
    return { x: +pl.x.toFixed(1), y: +pl.y.toFixed(1), v: +v.toFixed(1) };
  };
  const posts = []; for (let x = -20; x <= 40; x += 6) posts.push(x, 1.2 + 0.08, 0.08, x, -1.2 - 0.08, 0.08);   // 0.3 m clear each side
  const r = {
    lane: drive(posts, []),
    post: drive([0, 0, 0.2], []),
    wall: drive([], [{ pts: Float32Array.of(-20, 4, 60, 4), w: 0.4 }], 10 * Math.PI / 180),
    kerb: drive([], [{ pts: Float32Array.of(0, -20, 0, 20), w: 0.3, h: 0.15 }]),
    fence: drive([], [{ pts: Float32Array.of(0, -20, 0, 20), w: 0.3, h: 1.4 }]),
  };
  check(r.lane.x > 40 && Math.abs(r.lane.y) < 0.2 && r.lane.v > 15 && r.post.x < -2 && r.wall.x > 10 && r.wall.y < 3.2 && r.wall.v > 8
    && r.kerb.x > 40 && r.fence.x < -2, `driving past objects ${JSON.stringify(r)}`);
  console.log(`car vs objects: between posts ${r.lane.v} m/s at x ${r.lane.x}; post ahead stops at x ${r.post.x}; along a wall at 10° x ${r.wall.x} at ${r.wall.v} m/s; kerb x ${r.kerb.x}; fence x ${r.fence.x}`);
}

// Running over poles: at speed a lamp post and a sign post go down (they stop blocking, the
// game is told, the car loses some speed); a car creeping into a lamp post is stopped by it.
{
  const sq = (h, x0, y0, s) => ({ positions: new Float32Array([x0, h, -y0, x0 + s, h, -y0, x0 + s, h, -(y0 + s), x0, h, -(y0 + s)]), indices: new Uint32Array([0, 1, 2, 0, 2, 3]) });
  const ground = { group: 'ground', ...sq(0, -80, -80, 160) };
  const objects = () => ({ points: Float32Array.of(0, 0, 0.2, 20, 0.3, 0.08), lines: [],
    knock: [{ x: 0, y: 0, h: 0, H: 6, kind: 'lamp', f: 7, lamp: 0 }, { x: 20, y: 0.3, h: 0, H: 2.6, kind: 'sign', f: 8 }] });
  const run = (x0, v0, secs) => {
    const W = new WorldGrid([ground], 80, objects());
    const pl = new Player(W, x0, 0, 0);
    pl.enter({ type: 'car', x: x0, y: 0, h: 0, yaw: 0, L: 4.4, W: 1.8, H: 1.5, v: v0 });
    let vBefore = null, vAfterLamp = null, prev = v0;
    for (let t = 0; t < secs; t += 1 / 60) {
      pl.update(1 / 60, { up: true }, []);
      if (W.fallen.length && vAfterLamp == null) { vAfterLamp = pl.speed; vBefore = prev; }
      prev = pl.speed;
    }
    return { x: +pl.x.toFixed(1), fallen: W.fallen.map(k => k.kind), blocked: W.blocked(0, 0, 0), vBefore: vBefore && +vBefore.toFixed(1), vAfterLamp: vAfterLamp && +vAfterLamp.toFixed(1), crash: pl.impacts.filter(i => i.pole).length };
  };
  const fast = run(-30, 14, 4), slow = run(-2.7, 0, 3);
  check(fast.x > 30 && fast.fallen.join() === 'lamp,sign' && !fast.blocked && fast.vAfterLamp < 0.85 * fast.vBefore && slow.x < -2.3 && slow.fallen.length === 0 && slow.blocked,
    `running over poles ${JSON.stringify({ fast, slow })}`);
  console.log(`poles: at 50 km/h down ${fast.fallen.join(' and ')}, ${fast.vBefore} -> ${fast.vAfterLamp} m/s at the lamp; creeping in stops at x ${slow.x}`);
}

// Weather cycle: states change every 1-3 minutes and the weather eases toward each; snow in
// winter, none in summer, and at Christmas winter weather only (never rain).
{
  const run = (doy, xmas, seconds = 6 * 3600) => {
    const C = new WeatherCycle({ seed: 7, xmas }), W = { rain: 0, fog: 0, snow: 0 }, seen = {};
    let changes = 0, prev = null, maxRain = 0, maxSnow = 0, smooth = true, last = { ...W };
    for (let t = 0; t < seconds; t += 0.5) {
      const st = C.step(0.5, W, doy);
      seen[st] = (seen[st] ?? 0) + 0.5;
      if (st !== prev) { changes++; prev = st; }
      maxRain = Math.max(maxRain, W.rain); maxSnow = Math.max(maxSnow, W.snow);
      if (Math.abs(W.rain - last.rain) > 0.07 || Math.abs(W.snow - last.snow) > 0.07) smooth = false;
      last = { ...W };
    }
    return { changes, seen, maxRain, maxSnow, smooth };
  };
  const winter = run(355, false), summer = run(190, false), xmas = run(190, true);
  const avg = 6 * 3600 / winter.changes;
  check(avg > 55 && avg < 190 && winter.smooth && summer.smooth, `weather cycle: a change every ${avg.toFixed(0)} s, smooth ${winter.smooth}`);
  check(winter.seen.snow > 0 && winter.maxSnow > 0.9 && summer.maxSnow === 0 && summer.maxRain > 0.9, `weather cycle seasons ${JSON.stringify({ winterSnow: winter.seen.snow, summerSnow: summer.maxSnow, summerRain: summer.maxRain })}`);
  check(xmas.maxRain === 0 && xmas.seen.snow > xmas.seen.clear && Object.keys(xmas.seen).every(k => CYCLE_STATES[k] && !/rain|storm/.test(k)), `Christmas cycle: winter only ${JSON.stringify(xmas.seen)}`);
  console.log(`weather cycle: a change every ${avg.toFixed(0)} s; winter ${Object.entries(winter.seen).map(([k, v]) => `${k} ${(100 * v / 21600).toFixed(0)} %`).join(', ')}; Christmas never rains`);
}

// Default start map: the square that covers a file's full <bounds> (or all nodes without bounds).
{
  const wo = fileExtent(readFileSync(fx('West-Oakland.osm'), 'utf8'));
  const proj = createProjection(wo.lat, wo.lon);
  const ne = proj.forward(37.80914, -122.29825), sw = proj.forward(37.80615, -122.30258);
  check(Math.abs(wo.lat - 37.807645) < 1e-6 && Math.abs(wo.lon + 122.300415) < 1e-6, `file extent centre ${wo.lat}, ${wo.lon}`);
  check(wo.half >= Math.max(ne.x, ne.y, -sw.x, -sw.y) && wo.half < Math.max(ne.x, ne.y) + 10, `file extent covers the bounds: half ${wo.half}, corner ${ne.x.toFixed(1)}, ${ne.y.toFixed(1)}`);
  const mo = fileExtent(gunzipSync(readFileSync(fx('monaco.osm.gz'))).toString('utf8'));
  const P = createProjection(mo.lat, mo.lon);
  const M = monaco(), streets = M.ways.filter(w => w.tags.highway).flatMap(w => w.nodes).map(id => M.nodes.get(id)).filter(Boolean);
  const inside = streets.filter(n => { const q = P.forward(n.lat, n.lon); return Math.max(Math.abs(q.x), Math.abs(q.y)) <= mo.half; }).length;
  check(mo.half > 500 && mo.half < 3000 && inside / streets.length > 0.98, `file extent without bounds: half ${mo.half}, ${(100 * inside / streets.length).toFixed(1)} % of street nodes inside`);
  console.log(`file extent: West Oakland ${2 * wo.half} m square, Monaco (no bounds) ${2 * mo.half} m square`);
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
