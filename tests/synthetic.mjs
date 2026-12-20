// Synthetic OSM data set covering the junction cases the generator must handle.
// Built in local metres around (lat0, lon0) and converted to lat/lon.

import { createProjection } from '../src/geo.js';

export const ORIGIN = { lat: 48.137, lon: 11.575 };

export function syntheticOSM() {
  const proj = createProjection(ORIGIN.lat, ORIGIN.lon);
  const nodes = new Map();
  const ways = [], relations = [];
  let nid = 1, wid = 1;
  const N = (x, y, tags) => {
    const { lat, lon } = proj.inverse(x, y);
    const id = nid++;
    nodes.set(id, { lat, lon, tags });
    return id;
  };
  const W = (ids, tags) => ways.push({ id: wid++, nodes: ids, tags });

  // + junction of a secondary and a residential, sidewalks tagged.
  // Signalised + junction; west approach has 3 lanes with turn lanes, north arm parking.
  const c = N(0, 0, { highway: 'traffic_signals' });
  const e1 = N(80, 0), w1 = N(-80, 0), n1 = N(0, 80), s1 = N(0, -80, { highway: 'crossing', crossing: 'zebra' });
  const s0 = N(0, -40, { highway: 'crossing', crossing: 'zebra' });
  const wc = N(-14, 0, { highway: 'crossing', crossing: 'traffic_signals' });
  W([w1, wc, c], { highway: 'secondary', lanes: '3', 'lanes:forward': '2', 'lanes:backward': '1', 'turn:lanes:forward': 'left|through;right', sidewalk: 'both', maxspeed: '60' });
  W([c, e1], { highway: 'secondary', lanes: '2', sidewalk: 'both' });
  const ns = N(0, 30, { highway: 'stop' });
  W([n1, ns, c], { highway: 'residential', sidewalk: 'both', 'parking:both': 'lane', 'parking:left:orientation': 'diagonal', maxspeed: '30' });
  W([c, s0, s1], { highway: 'residential' });            // sidewalks inferred

  // T junction east, with a road narrowing (width change at degree-2 node).
  const e2 = N(160, 0), e3 = N(160, -70), e4 = N(160, 70);
  W([e1, e2], { highway: 'secondary', lanes: '2', sidewalk: 'both' });
  W([e3, e2, e4], { highway: 'tertiary', sidewalk: 'right' });

  // Y junction north with 120 deg spacing.
  const y0 = N(0, 160), y1 = N(-70, 200), y2 = N(70, 200);
  const yg = N(0, 150, { highway: 'give_way' });
  W([n1, yg, y0], { highway: 'residential', sidewalk: 'both' });
  W([y0, y1], { highway: 'residential', sidewalk: 'both' });
  W([y0, y2], { highway: 'residential', sidewalk: 'both', width: '8' });

  // Acute merge (link road) west.
  const m0 = N(-160, 0), m1 = N(-240, 0), m2 = N(-240, -20);
  W([w1, m0, m1], { highway: 'primary', lanes: '4', sidewalk: 'no' });
  W([m2, m0], { highway: 'primary_link', oneway: 'yes' });

  // Curved road with dead end south.
  const cv = [];
  for (let k = 0; k <= 12; k++) { const a = (k / 12) * Math.PI * 0.75; cv.push(N(-60 + Math.cos(a) * 60, -80 - Math.sin(a) * 60)); }
  W([s1, ...cv.slice(1)], { highway: 'residential' });

  // Bridge over a road, with ground-level approaches.
  const b0 = N(-120, 120), b1 = N(-120, 60), b2 = N(-120, 30), b3 = N(-120, -30), b4 = N(-120, -60), b5 = N(-120, -150);
  W([b0, b1], { highway: 'tertiary' });
  W([b1, b2], { highway: 'tertiary' });
  W([b2, b3], { highway: 'tertiary', bridge: 'yes', layer: '1' });
  W([b3, b4, b5], { highway: 'tertiary' });

  // Separately mapped sidewalk along the residential north arm (east side) + a crossing way.
  const f0 = N(6.5, 20), f1 = N(6.5, 75);
  W([f0, f1], { highway: 'footway', footway: 'sidewalk' });
  const k0 = N(-150, -5), k1 = N(-150, 5);
  // crossing way over the primary west (shares node with road)
  const kr = N(-150, 0);
  ways.find(w => w.nodes.includes(m0)).nodes.splice(1, 0, kr);
  W([k0, kr, k1], { highway: 'footway', footway: 'crossing', crossing: 'traffic_signals' });

  // Footway network: a park path with a junction and steps, connected to a road node.
  const p0 = N(60, 60), p1 = N(100, 60), p2 = N(100, 30), p3 = N(130, 60);
  W([n1, p0, p1], { highway: 'footway' });
  W([p1, p2], { highway: 'steps' });
  W([p1, p3], { highway: 'cycleway' });

  // Pedestrian area
  const a = [N(40, -40), N(70, -40), N(70, -70), N(40, -70)];
  W([...a, a[0]], { highway: 'pedestrian', area: 'yes' });

  // Roundabout at the far east
  const rc = { x: 250, y: 0 }, R = 18, ring = [];
  for (let k = 0; k < 16; k++) { const ang = (k / 16) * 2 * Math.PI; ring.push(N(rc.x + Math.cos(ang) * R, rc.y + Math.sin(ang) * R)); }
  W([...ring, ring[0]], { highway: 'tertiary', junction: 'roundabout', sidewalk: 'no' });
  W([e2, N(200, 0), ring[8]], { highway: 'tertiary', sidewalk: 'both' });
  W([ring[4], N(250, 70)], { highway: 'residential', sidewalk: 'both' });

  // Dual carriageway split: two-way primary becomes two oneways at an acute angle.
  const d0 = N(110, -200), d1 = N(180, -200), dA = N(240, -195), dA2 = N(290, -195), dB = N(240, -206), dB2 = N(290, -206);
  W([d0, d1], { highway: 'primary', lanes: '2' });
  W([d1, dA, dA2], { highway: 'primary', oneway: 'yes', lanes: '1', sidewalk: 'right' });
  W([dB2, dB, d1], { highway: 'primary', oneway: 'yes', lanes: '1', sidewalk: 'right' });

  // Pedestrian square as a multipolygon with a hole (fountain), outer ring split in two ways.
  const sq = [N(-80, 30), N(-30, 30), N(-30, 70), N(-80, 70)];
  const fo = [N(-60, 45), N(-50, 45), N(-50, 55), N(-60, 55)];
  W([sq[0], sq[1], sq[2]], {});
  W([sq[2], sq[3], sq[0]], {});
  W([...fo, fo[0]], {});
  relations.push({ id: 1, tags: { type: 'multipolygon', highway: 'pedestrian' }, members: [
    { type: 'way', ref: wid - 3, role: 'outer' }, { type: 'way', ref: wid - 2, role: 'outer' }, { type: 'way', ref: wid - 1, role: 'inner' }] });
  // Raised traffic island in the median of the secondary east arm.
  const ti = [N(25, -0.6), N(40, -0.6), N(40, 0.6), N(25, 0.6)];
  W([...ti, ti[0]], { 'area:highway': 'traffic_island' });

  // Cross-section test street: 4 lanes with a bus lane, cycle lanes (left advisory) and parking.
  W([N(-280, 200), N(-150, 200)], { highway: 'secondary', lanes: '4', 'lanes:forward': '2', 'lanes:backward': '2',
    'bus:lanes:forward': '|designated', 'cycleway:both': 'lane', 'cycleway:left:lane': 'advisory',
    'parking:right': 'lane', sidewalk: 'both' });
  // Cycle tracks between curb and sidewalk.
  W([N(-280, 160), N(-150, 160)], { highway: 'tertiary', 'cycleway:both': 'track', sidewalk: 'both' });

  // Railways: a double-track line along y = -260 (two single-track ways), a siding, a level
  // crossing, a road bridge over the line, a rail bridge over a road, and a tram in a street.
  const rx = [-290, -60, 60, 120, 185, 215, 290];
  const lc = N(60, -260, { railway: 'level_crossing' });
  const r1 = rx.map(x => (x === 60 ? lc : N(x, -260)));
  W([r1[0], r1[1], r1[2], r1[3], r1[4]], { railway: 'rail', gauge: '1435', electrified: 'contact_line' });
  W([r1[4], r1[5]], { railway: 'rail', bridge: 'yes', layer: '1' });
  W([r1[5], r1[6]], { railway: 'rail' });
  const lc2 = N(60, -264, { railway: 'level_crossing' });
  const r2 = rx.map(x => (x === 60 ? lc2 : N(x, -264)));
  W([r2[0], r2[1], r2[2], r2[3], r2[4]], { railway: 'rail' });
  W([r2[4], r2[5]], { railway: 'rail', bridge: 'yes', layer: '1' });
  W([r2[5], r2[6]], { railway: 'rail' });
  W([r1[3], N(150, -254), N(180, -252)], { railway: 'rail', service: 'siding' });
  W([N(60, -225), lc, lc2, N(60, -295)], { highway: 'tertiary' });
  const ob = [N(-60, -225), N(-60, -245), N(-60, -275), N(-60, -295)];
  W([ob[0], ob[1]], { highway: 'residential' });
  W([ob[1], ob[2]], { highway: 'residential', bridge: 'yes', layer: '1' });
  W([ob[2], ob[3]], { highway: 'residential' });
  W([N(200, -232), N(200, -292)], { highway: 'residential' });
  W([N(12, 1.6), N(75, 1.6)], { railway: 'tram' });
  W([N(75, -1.6), N(12, -1.6)], { railway: 'tram' });

  // Buildings: one per roof type, an L-shape, a courtyard multipolygon, building parts,
  // a canopy and a tagged height.
  const B = (pts, tags) => { const ids = pts.map(([x, y]) => N(x, y)); W([...ids, ids[0]], tags); return wid - 1; };
  const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  B(rect(176, 96, 186, 104), { building: 'house' });
  B(rect(192, 96, 202, 104), { building: 'house', 'roof:orientation': 'across' });
  B(rect(208, 95, 220, 104), { building: 'residential', 'building:levels': '2', 'roof:shape': 'hipped' });
  B(rect(226, 96, 234, 104), { building: 'yes', 'roof:shape': 'pyramidal' });
  B(rect(176, 116, 184, 122), { building: 'shed', 'roof:shape': 'skillion' });
  B([[196, 112], [222, 112], [222, 120], [204, 120], [204, 136], [196, 136]], { building: 'apartments', 'building:levels': '5' });
  const co = rect(226, 116, 256, 146).map(([x, y]) => N(x, y)), ci = rect(235, 125, 247, 137).map(([x, y]) => N(x, y));
  W([...co, co[0]], {}); W([...ci, ci[0]], {});
  relations.push({ id: 2, tags: { type: 'multipolygon', building: 'apartments', 'building:levels': '4' }, members: [
    { type: 'way', ref: wid - 2, role: 'outer' }, { type: 'way', ref: wid - 1, role: 'inner' }] });
  B(rect(190, 146, 210, 166), { building: 'yes', 'building:levels': '3' });
  B(rect(190, 146, 210, 156), { 'building:part': 'yes', height: '10' });
  B(rect(195, 156, 203, 164), { 'building:part': 'yes', height: '30', 'roof:shape': 'pyramidal', 'roof:height': '6' });
  B(rect(176, 140, 186, 150), { building: 'roof' });
  B(rect(176, 156, 186, 166), { building: 'office', height: '12' });

  // Land cover, vegetation, barriers and street furniture.
  const poly = (pts, tags) => { const ids = pts.map(([x, y]) => N(x, y)); W([...ids, ids[0]], tags); };
  const box2 = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  poly(box2(-280, 30, -170, 140), { leisure: 'park', name: 'Test Park' });
  poly(box2(-262, 40, -238, 62), { leisure: 'playground' });
  poly(box2(-205, 98, -180, 128), { natural: 'water' });
  poly(box2(-280, 222, -170, 290), { landuse: 'forest', leaf_type: 'mixed' });
  poly(box2(105, 220, 165, 280), { leisure: 'pitch', sport: 'soccer' });
  poly(box2(100, 92, 150, 132), { amenity: 'parking', parking: 'surface' });
  for (const [x, y] of [[-230, 120], [-250, 95], [-190, 60]]) N(x, y, { natural: 'tree', height: '11', leaf_type: 'broadleaved' });
  W([N(30, -17), N(140, -17)], { natural: 'tree_row' });
  W([N(-280, 27), N(-170, 27)], { barrier: 'hedge' });
  W([N(-280, -120), N(-160, -120)], { barrier: 'fence' });
  W([N(100, 137), N(150, 137)], { barrier: 'wall', height: '2' });
  W([N(-280, -40), N(-200, -40)], { barrier: 'guard_rail' });
  for (const x of [90, 120, 150]) N(x, 4.9, { highway: 'street_lamp' });
  N(-220, 80, { amenity: 'bench' });
  N(-216, 80, { amenity: 'waste_basket' });
  for (const x of [-79, -77, -75]) N(x, 27, { barrier: 'bollard' });
  N(50, 4.6, { emergency: 'fire_hydrant' });
  N(60, 4.8, { amenity: 'post_box' });
  N(70, -4.9, { man_made: 'street_cabinet' });
  N(-40, 75, { advertising: 'column' });
  // Bus stop mapped on the road centreline: placed at the curb, with a shelter.
  const bs = N(120, 0, { highway: 'bus_stop', shelter: 'yes' });
  ways.find(w => w.nodes[0] === e1 && w.nodes[1] === e2).nodes.splice(1, 0, bs);

  // Land use: residential centre with a school, commercial block around the buildings,
  // an industrial estate with a generic building (gets the industrial style).
  poly(box2(-150, -150, 100, 150), { landuse: 'residential' });
  poly(box2(-140, -140, -100, -100), { amenity: 'school' });
  poly(box2(168, 88, 262, 172), { landuse: 'commercial' });
  poly(box2(100, -160, 280, -90), { landuse: 'industrial' });
  B(rect(200, -140, 220, -122), { building: 'yes' });
  // Traffic signs: a stop sign on the tertiary south arm of the T junction, a mapped speed
  // limit on the same way (forward only), a standalone warning sign and a city limit.
  const st = N(160, -12, { highway: 'stop' });
  const sl = N(160, -45, { traffic_sign: 'DE:274[70]', direction: 'forward' });
  ways.find(w => w.nodes[0] === e3).nodes.splice(1, 0, sl, st);
  N(-30, -9, { traffic_sign: 'DE:101' });
  // Shops, a bar and a hotel in the commercial block (neon signs).
  N(214, 99, { amenity: 'bar', name: 'Somewhere' });
  N(181, 160, { shop: 'convenience' });
  N(200, 125, { tourism: 'hotel' });
  N(230, 100, { amenity: 'restaurant', cuisine: 'pizza' });
  N(-232, -9, { traffic_sign: 'city_limit' });

  // Districts: a municipality boundary (relation of four ways, larger than the extent), a
  // quarter mapped as a polygon (also as a node, same name) and two suburbs mapped as nodes.
  const bd = [N(-320, -320), N(320, -320), N(320, 320), N(-320, 320)];
  const bw = [];
  for (let k = 0; k < 4; k++) { bw.push(wid); W([bd[k], bd[(k + 1) % 4]], { boundary: 'administrative', admin_level: '8' }); }
  relations.push({ id: 3, tags: { type: 'boundary', boundary: 'administrative', admin_level: '8', name: 'Synthburg' }, members: bw.map(ref => ({ type: 'way', ref, role: 'outer' })) });
  poly(box2(100, 60, 290, 210), { place: 'quarter', name: 'Altstadt' });
  N(195, 135, { place: 'quarter', name: 'Altstadt' });
  N(0, 220, { place: 'suburb', name: 'Nordheim' });
  N(-100, -220, { place: 'suburb', name: 'Suedfeld' });
  N(30, 30, { place: 'town', name: 'Synthburg' });

  // Coastline across the south-west corner in two ways (land on the left, sea on the right),
  // with a small island (closed, counter-clockwise).
  const cs0 = N(-320, -200), cs1 = N(-260, -260), cs2 = N(-200, -320);
  W([cs0, cs1], { natural: 'coastline' });
  W([cs1, cs2], { natural: 'coastline' });
  const isl = [N(-290, -290), N(-280, -290), N(-280, -280), N(-290, -280)];
  W([...isl, isl[0]], { natural: 'coastline' });

  // Building centres on a block grid in the centre only: the dual carriageway in the
  // south-east lies outside the built-up area, so its inferred sidewalks must be dropped.
  const buildings = [];
  for (let x = -135; x <= 135; x += 30) for (let y = -135; y <= 135; y += 30) {
    if (Math.abs(x) < 12 || Math.abs(y) < 12) continue;
    buildings.push(proj.inverse(x + 3, y + 3));
  }
  return { nodes, ways, relations, buildings, hasBuildings: true };
}
