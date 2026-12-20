// OSM tag interpretation: way classification and cross-section profiles.
// All widths in metres. "left"/"right" are relative to the OSM way direction.

// Per-class defaults. lanes2 = default lane count if two-way, lanes1 = if oneway.
// curbR = curb (corner) radius at junctions. infer = sidewalks inferred if untagged.
export const ROAD_CLASSES = {
  motorway:       { lanes2: 4, lanes1: 2, laneW: 3.75, curbR: 12, infer: false, edgeLines: true,  dash: [6, 12], rank: 10 },
  trunk:          { lanes2: 4, lanes1: 2, laneW: 3.5,  curbR: 10, infer: false, edgeLines: true,  dash: [6, 12], rank: 9 },
  primary:        { lanes2: 2, lanes1: 2, laneW: 3.5,  curbR: 8,  infer: true,  edgeLines: true,  dash: [3, 6],  rank: 8 },
  secondary:      { lanes2: 2, lanes1: 1, laneW: 3.25, curbR: 7,  infer: true,  edgeLines: true,  dash: [3, 6],  rank: 7 },
  tertiary:       { lanes2: 2, lanes1: 1, laneW: 3.0,  curbR: 6,  infer: true,  edgeLines: false, dash: [3, 6],  rank: 6 },
  motorway_link:  { lanes2: 2, lanes1: 1, laneW: 3.75, curbR: 10, infer: false, edgeLines: true,  dash: [6, 12], rank: 5, link: true },
  trunk_link:     { lanes2: 2, lanes1: 1, laneW: 3.5,  curbR: 8,  infer: false, edgeLines: true,  dash: [3, 6],  rank: 5, link: true },
  primary_link:   { lanes2: 2, lanes1: 1, laneW: 3.5,  curbR: 7,  infer: false, edgeLines: true,  dash: [3, 6],  rank: 5, link: true },
  secondary_link: { lanes2: 2, lanes1: 1, laneW: 3.25, curbR: 6,  infer: false, edgeLines: false, dash: [3, 6],  rank: 5, link: true },
  tertiary_link:  { lanes2: 2, lanes1: 1, laneW: 3.0,  curbR: 6,  infer: false, edgeLines: false, dash: [3, 6],  rank: 5, link: true },
  unclassified:   { lanes2: 2, lanes1: 1, laneW: 2.75, curbR: 5,  infer: false, edgeLines: false, dash: [3, 6],  rank: 4, noMarkings: true },
  residential:    { lanes2: 2, lanes1: 1, laneW: 2.75, curbR: 5,  infer: true,  edgeLines: false, dash: [3, 6],  rank: 4, noMarkings: true },
  living_street:  { lanes2: 1, lanes1: 1, laneW: 4.5,  curbR: 3,  infer: false, edgeLines: false, dash: [3, 6],  rank: 3, noMarkings: true },
  road:           { lanes2: 2, lanes1: 1, laneW: 2.75, curbR: 4,  infer: false, edgeLines: false, dash: [3, 6],  rank: 3, noMarkings: true },
  busway:         { lanes2: 2, lanes1: 1, laneW: 3.25, curbR: 5,  infer: false, edgeLines: false, dash: [3, 6],  rank: 3, noMarkings: true },
  service:        { lanes2: 1, lanes1: 1, laneW: 3.5,  curbR: 3,  infer: false, edgeLines: false, dash: [3, 6],  rank: 2, noMarkings: true },
  track:          { lanes2: 1, lanes1: 1, laneW: 2.75, curbR: 2,  infer: false, edgeLines: false, dash: [3, 6],  rank: 1, noMarkings: true },
};

// Path classes: width, height above the ground (raise), material.
export const PATH_CLASSES = {
  footway:    { width: 2.0, raise: 0.03, material: 'path_paved' },
  pedestrian: { width: 5.0, raise: 0.03, material: 'path_paved' },
  path:       { width: 1.5, raise: 0.03, material: 'path_unpaved' },
  cycleway:   { width: 2.0, raise: 0.03, material: 'cycleway' },
  bridleway:  { width: 2.0, raise: 0.03, material: 'path_unpaved' },
  steps:      { width: 1.8, raise: 0.03, material: 'steps' },
};

const UNPAVED = /^(unpaved|gravel|fine_gravel|dirt|earth|ground|grass|mud|sand|compacted|pebblestone|woodchips|rock)$/;
const SETT = /^(sett|cobblestone|unhewn_cobblestone|paving_stones|bricks|grass_paver)$/;
const PAVED = /^(paved|asphalt|concrete|concrete:plates|concrete:lanes|paving_stones|sett|cobblestone|bricks|metal|wood)$/;

// Countries with left-hand traffic (ISO 3166-1 alpha-2, lower case).
export const LHT = new Set('ag ai au bb bd bm bn bs bt bw cy dm fj fk gb gd gg gy hk id ie im in je jm jp ke ki kn ky lc lk ls mo ms mt mu mv mw my mz na np nr nz pg pk pn sb sc sg sh sr sz tc th tl to tt tv tz ug vc vg vi ws za zm zw'.split(' '));
// Countries using yellow centre lines on two-way roads.
export const YELLOW_CENTER = new Set(['us', 'ca', 'mx', 'br', 'ar', 'cl', 'co', 'pe', 've', 'uy', 'py', 'bo', 'ec', 'jp', 'kr']);

export function parseLength(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(',', '.');
  let m = s.match(/^(\d+(?:\.\d+)?)\s*(m|meters?|metres?)?$/i);
  if (m) return +m[1];
  m = s.match(/^(\d+(?:\.\d+)?)\s*(ft|feet|')\s*(?:(\d+(?:\.\d+)?)\s*("|in))?$/i);
  if (m) return +m[1] * 0.3048 + (m[3] ? +m[3] * 0.0254 : 0);
  m = s.match(/^(\d+(?:\.\d+)?)\s*(cm)$/i);
  if (m) return +m[1] / 100;
  return null;
}

function parseIntTag(v) {
  if (v == null) return null;
  const n = parseInt(String(v).split(';')[0], 10);
  return Number.isFinite(n) && n > 0 && n < 20 ? n : null;
}

export function isBridge(t) { return !!t.bridge && t.bridge !== 'no'; }
export function isTunnel(t) { return !!t.tunnel && t.tunnel !== 'no' && t.tunnel !== 'building_passage'; }

export function crossingStyle(t) {
  const mk = t['crossing:markings'];
  if (mk) {
    if (mk === 'no') return 'none';
    if (/zebra|yes|ladder/.test(mk)) return 'zebra';
    if (/lines|dashes|dots/.test(mk)) return 'lines';
  }
  const c = t.crossing;
  if (t.crossing_ref === 'zebra' || c === 'zebra' || c === 'marked' || c === 'uncontrolled') return 'zebra';
  if (c === 'traffic_signals') return 'lines';
  if (c === 'unmarked' || c === 'no' || c === 'informal') return 'none';
  return 'zebra';
}

// Returns {kind: 'road'|'path'|'crossing'|'area', ...} or null to ignore.
// Surface areas: highway=* + area=yes (or multipolygon) and area:highway=* outlines.
// area:highway outlines of carriageways are skipped: the ribbons already cover them.
export function areaKind(t) {
  const ah = t['area:highway'];
  if (ah) {
    if (ah === 'traffic_island') return { kind: 'area', cls: 'traffic_island', material: 'sidewalk', island: true };
    if (/^(pedestrian|footway|path|steps|platform|living_street)$/.test(ah)) return { kind: 'area', cls: ah, material: 'path_paved' };
    if (ah === 'cycleway') return { kind: 'area', cls: ah, material: 'cycleway' };
    return null;
  }
  const hw = t.highway;
  if (hw === 'pedestrian' || hw === 'footway' || hw === 'path' || hw === 'living_street') return { kind: 'area', cls: hw, material: 'path_paved' };
  if (hw === 'service') return { kind: 'area', cls: hw, material: 'road' };
  return null;
}

export function classifyWay(way) {
  const t = way.tags;
  const hw = t.highway;
  const closed = way.nodes.length > 3 && way.nodes[0] === way.nodes[way.nodes.length - 1];
  if (t['area:highway']) return closed ? areaKind(t) : null;
  if (!hw) {
    if (RAIL_CLASSES[t.railway] && t.area !== 'yes') return { kind: 'rail', cls: t.railway };
    return null;
  }
  if (closed && t.area === 'yes') return areaKind(t);
  if (ROAD_CLASSES[hw]) return { kind: 'road', cls: hw };
  if (PATH_CLASSES[hw]) {
    const isCrossing = t.footway === 'crossing' || t.cycleway === 'crossing' || t.path === 'crossing' || (hw !== 'pedestrian' && t.crossing && t.crossing !== 'no' && !t.footway);
    if (isCrossing) return { kind: 'crossing', cls: hw, style: crossingStyle(t) };
    return { kind: 'path', cls: hw };
  }
  return null;
}

const PARK_W = { parallel: 2.0, diagonal: 4.5, perpendicular: 5.0 };

// Cycle infrastructure per side (left/right in way direction): painted lanes on the
// carriageway or raised tracks between curb and sidewalk. Values without a side assume
// right-hand traffic (with-flow lane on the right of a oneway, contraflow on the left).
export function cyclewaySides(t, oneway, reverse) {
  const kind = v => (v == null ? undefined : /^(opposite_)?lane$/.test(v) ? 'lane' : /^(opposite_)?track$/.test(v) ? 'track' : null);
  const side = { left: null, right: null };
  const base = kind(t.cycleway);
  if (base) {
    if (/^opposite/.test(t.cycleway)) side[reverse ? 'right' : 'left'] = base;
    else if (oneway) side[reverse ? 'left' : 'right'] = base;
    else side.left = side.right = base;
  }
  const both = kind(t['cycleway:both']);
  if (both !== undefined) side.left = side.right = both;
  for (const s of ['left', 'right']) { const v = kind(t[`cycleway:${s}`]); if (v !== undefined) side[s] = v; }
  const out = {};
  for (const s of ['left', 'right']) {
    const k = side[s];
    if (!k) { out[s] = null; continue; }
    const w = parseLength(t[`cycleway:${s}:width`]) ?? parseLength(t['cycleway:both:width']) ?? parseLength(t['cycleway:width']) ?? (k === 'lane' ? 1.5 : 1.6);
    const ln = t[`cycleway:${s}:lane`] ?? t['cycleway:both:lane'] ?? t['cycleway:lane'];
    out[s] = { kind: k, width: w, advisory: ln === 'advisory' || ln === 'pictogram' };
  }
  return out;
}

// Bus lanes per direction: explicit lane indices (0 = leftmost in travel direction) from
// bus:lanes / psv:lanes, and a count of outermost lanes from lanes:bus or busway=lane
// (resolved against the driving side by the generator).
export function busLanes(t, oneway, reverse, lf, lb) {
  const dir = () => ({ idx: [], outer: 0 });
  const fwd = dir(), bwd = dir();
  const designated = (v, n, d) => {
    if (!v) return;
    const parts = v.split('|');
    if (parts.length !== n) return;
    parts.forEach((x, i) => { if (/designated/.test(x)) d.idx.push(i); });
  };
  const own = k => (oneway ? t[k] : undefined);
  designated(t['bus:lanes:forward'] ?? t['psv:lanes:forward'] ?? (!reverse ? own('bus:lanes') ?? own('psv:lanes') : undefined), lf, fwd);
  designated(t['bus:lanes:backward'] ?? t['psv:lanes:backward'] ?? (reverse ? own('bus:lanes') ?? own('psv:lanes') : undefined), lb, bwd);
  const count = k => parseIntTag(t[k]) ?? 0;
  fwd.outer = Math.max(fwd.outer, count('lanes:bus:forward'), count('lanes:psv:forward'), !reverse && oneway ? Math.max(count('lanes:bus'), count('lanes:psv')) : 0);
  bwd.outer = Math.max(bwd.outer, count('lanes:bus:backward'), count('lanes:psv:backward'), reverse && oneway ? Math.max(count('lanes:bus'), count('lanes:psv')) : 0);
  const bw = v => /^(opposite_)?lane$/.test(v ?? '');
  if (bw(t.busway)) { if (!oneway) { fwd.outer ||= 1; bwd.outer ||= 1; } else (reverse ? bwd : fwd).outer ||= 1; }
  if (bw(t['busway:both'])) { fwd.outer ||= 1; bwd.outer ||= 1; }
  if (bw(t['busway:right'])) (reverse ? bwd : fwd).outer ||= 1;
  if (bw(t['busway:left'])) (reverse ? fwd : bwd).outer ||= 1;
  for (const [d, n] of [[fwd, lf], [bwd, lb]]) { d.outer = Math.min(d.outer, Math.max(0, n - 1)); if (d.idx.length >= n) d.idx = []; }
  return { fwd, bwd };
}

// Parking on one side, from the current parking:* schema or the older parking:lane:* schema.
export function parkingSide(t, side) {
  const k = (...parts) => t[['parking', side, ...parts].join(':')] ?? t[['parking', 'both', ...parts].join(':')];
  const v = k();
  if (v) {
    if (!['lane', 'street_side', 'half_on_kerb', 'shoulder'].includes(v)) return null;
    const o = k('orientation');
    const orientation = o in PARK_W ? o : 'parallel';
    let width = parseLength(k('width')) ?? PARK_W[orientation];
    if (v === 'half_on_kerb') width /= 2;
    return { width, orientation, marked: k('markings') === 'yes', onStreet: v !== 'street_side' };
  }
  const kl = (...parts) => t[['parking:lane', side, ...parts].join(':')] ?? t[['parking:lane', 'both', ...parts].join(':')];
  const o = kl();
  if (!o || !(o in PARK_W || o === 'marked')) return null;
  const orientation = o === 'marked' ? 'parallel' : o;
  const pos = kl(orientation) ?? 'on_street';
  if (pos === 'on_kerb' || pos === 'painted_area_only' || pos === 'shoulder') return null;
  let width = PARK_W[orientation];
  if (pos === 'half_on_kerb') width /= 2;
  return { width, orientation, marked: o === 'marked' || orientation !== 'parallel', onStreet: pos !== 'street_side' && pos !== 'lay_by' };
}

// 'urban' | 'rural' | null from zone / maxspeed tagging (e.g. source:maxspeed=DE:urban).
export function urbanHint(t) {
  for (const k of ['zone:traffic', 'zone:maxspeed', 'source:maxspeed', 'maxspeed:type']) {
    const v = t[k];
    if (!v) continue;
    if (/urban|living_street|zone/i.test(v)) return 'urban';
    if (/rural|motorway|trunk/i.test(v)) return 'rural';
  }
  const m = String(t.maxspeed ?? '').match(/^(\d+)\s*(mph)?$/);
  if (m) {
    const kmh = +m[1] * (m[2] ? 1.609 : 1);
    if (kmh >= 70) return 'rural';
    if (kmh <= 50) return 'urban';
  }
  return null;
}

// turn:lanes for travel along (forward = true) or against the way direction; null if absent.
export function turnLanes(t, forward, lanes) {
  const ow = t.oneway;
  let v = forward ? t['turn:lanes:forward'] : t['turn:lanes:backward'];
  if (!v && t['turn:lanes'] && (forward ? (ow === 'yes' || ow === '1' || ow === 'true' || t.junction === 'roundabout') : ow === '-1')) v = t['turn:lanes'];
  if (!v) return null;
  const parts = v.split('|').map(x => x.trim());
  return parts.length === lanes ? parts : null;
}

function sidewalkValue(v) {
  if (v == null) return null;
  if (v === 'no' || v === 'none' || v === 'false') return 'no';
  if (v === 'separate') return 'separate';
  return 'yes';
}

export function parseSidewalks(t) {
  let left = null, right = null;
  const sw = t.sidewalk ?? t.footway;  // footway=both|left|right is an old synonym
  if (sw === 'both' || sw === 'yes') left = right = 'yes';
  else if (sw === 'left') { left = 'yes'; right = 'no'; }
  else if (sw === 'right') { left = 'no'; right = 'yes'; }
  else if (sw === 'no' || sw === 'none' || sw === 'false') left = right = 'no';
  else if (sw === 'separate') left = right = 'separate';
  const both = sidewalkValue(t['sidewalk:both']);
  if (both) left = right = both;
  left = sidewalkValue(t['sidewalk:left']) ?? left;
  right = sidewalkValue(t['sidewalk:right']) ?? right;
  const wAll = parseLength(t['sidewalk:width']) ?? parseLength(t['sidewalk:both:width']);
  return {
    left, right,
    leftWidth: parseLength(t['sidewalk:left:width']) ?? wAll,
    rightWidth: parseLength(t['sidewalk:right:width']) ?? wAll,
  };
}

function surfaceMaterial(t, fallback) {
  const s = t.surface;
  if (!s) return fallback;
  if (UNPAVED.test(s)) return fallback.startsWith('road') ? 'road_unpaved' : 'path_unpaved';
  if (SETT.test(s)) return fallback.startsWith('road') ? 'road_sett' : 'path_paved';
  if (PAVED.test(s) && fallback === 'path_unpaved') return 'path_paved';
  return fallback;
}

// Road cross-section profile in way direction.
export function roadProfile(way, cls, opts) {
  const t = way.tags;
  const c = ROAD_CLASSES[cls];
  const oneway = t.oneway === 'yes' || t.oneway === 'true' || t.oneway === '1' || t.oneway === '-1' ||
    t.junction === 'roundabout' || t.junction === 'circular' || (cls === 'motorway' && t.oneway !== 'no');
  const reverse = t.oneway === '-1';
  let lanes = parseIntTag(t.lanes);
  const lanesTagged = lanes != null;
  let lf = parseIntTag(t['lanes:forward']);
  let lb = parseIntTag(t['lanes:backward']);
  if (!lanes) lanes = oneway ? c.lanes1 : (lf && lb ? lf + lb : c.lanes2);
  let width = parseLength(t.width) ?? parseLength(t['width:carriageway']) ?? parseLength(t.est_width);
  if (width != null && (width < 2 || width > 50)) width = null;
  // Parking bands on the carriageway (or in lay-bys) widen the cross-section per side.
  let parkL = opts.parking ? parkingSide(t, 'left') : null;
  let parkR = opts.parking ? parkingSide(t, 'right') : null;
  // Inferred street parking: residential streets with no parking:* tags at all get a parallel
  // band on each side (dropped again outside built-up areas, see network.js). A tagged width
  // must leave room for the travel lanes.
  if (opts.inferParking && opts.parking && cls === 'residential' && !Object.keys(t).some(k => k.startsWith('parking')) && t.area !== 'yes') {
    const w = parseLength(t.width) ?? parseLength(t['width:carriageway']);
    const ln = parseIntTag(t.lanes) ?? (oneway ? c.lanes1 : c.lanes2);
    if (w == null || w >= ln * 2.6 + 4) parkL = parkR = { width: PARK_W.parallel, orientation: 'parallel', marked: false, onStreet: true, inferred: true };
  }
  const pL = parkL?.width ?? 0, pR = parkR?.width ?? 0;
  const cyc = cyclewaySides(t, oneway, reverse);
  const lane = q => (q?.kind === 'lane' ? q.width : 0);
  const cL = lane(cyc.left), cR = lane(cyc.right);
  let travel;
  if (width != null) {
    // A tagged width is curb-to-curb and includes on-street parking (not lay-bys) and cycle lanes.
    const inside = (parkL?.onStreet ? pL : 0) + (parkR?.onStreet ? pR : 0) + cL + cR;
    travel = width - inside >= lanes * 2.4 ? width - inside : width;
  } else travel = Math.max(lanes * c.laneW, cls === 'track' ? 2.5 : 3);
  if (oneway) { lf = reverse ? 0 : lanes; lb = reverse ? lanes : 0; }
  else if (!(lf != null && lb != null && lf + lb === lanes)) {
    if (lf != null) lb = Math.max(0, lanes - lf);
    else if (lb != null) lf = Math.max(0, lanes - lb);
    else { lf = Math.ceil(lanes / 2); lb = lanes - lf; }
  }
  const sw = parseSidewalks(t);
  const swDefault = opts.sidewalkWidth;
  const side = (v, w, explicitWidth) => {
    if (v === 'yes') return { has: true, width: explicitWidth ?? swDefault, src: 'tag' };
    if (v === null && c.infer && opts.inferSidewalks && t.area !== 'yes') return { has: true, width: swDefault, src: 'inferred' };
    return { has: false, width: 0, src: v ?? 'none' };
  };
  return {
    cls,
    travel,                              // width of the driving lanes
    hwL: travel / 2 + cL + pL,           // centreline to left curb
    hwR: travel / 2 + cR + pR,           // centreline to right curb
    width: travel + cL + cR + pL + pR,   // curb to curb
    parkL, parkR,
    cycL: cyc.left, cycR: cyc.right,     // {kind: lane | track, width, advisory}
    bus: busLanes(t, oneway, reverse, lf, lb),
    urban: urbanHint(t),
    lanes, lanesTagged,
    lanesFwd: lf, lanesBwd: lb,
    oneway,
    markings: !c.noMarkings || lanesTagged,
    curbRadius: c.curbR,
    material: surfaceMaterial(t, 'road'),
    layer: parseInt(t.layer, 10) || 0,
    bridge: isBridge(t),
    left: side(sw.left, swDefault, sw.leftWidth),
    right: side(sw.right, swDefault, sw.rightWidth),
  };
}

export function pathProfile(way, cls) {
  const t = way.tags;
  const c = PATH_CLASSES[cls];
  let width = parseLength(t.width) ?? parseLength(t.est_width);
  if (width != null && (width < 0.5 || width > 30)) width = null;
  const sidewalk = t.footway === 'sidewalk' || t.path === 'sidewalk' || t.cycleway === 'sidewalk';
  let material = surfaceMaterial(t, c.material);
  if (cls === 'cycleway' && t.surface && UNPAVED.test(t.surface)) material = 'path_unpaved';
  if (cls === 'path' && (t.bicycle === 'designated') && !t.surface) material = 'cycleway';
  const w = width ?? (sidewalk ? 2.0 : c.width);
  return {
    cls,
    width: w,
    hwL: w / 2, hwR: w / 2,
    raise: sidewalk ? 'curb' : c.raise,
    sidewalk,
    group: sidewalk ? 'sidewalk' : (material === 'cycleway' ? 'cycleway' : 'path'),
    material: sidewalk && material === 'path_paved' ? 'sidewalk' : material,
    layer: parseInt(t.layer, 10) || 0,
    bridge: isBridge(t),
  };
}

// Swap a road profile so that it describes the reverse direction.
export function flipRoadProfile(p) {
  return { ...p, left: p.right, right: p.left, lanesFwd: p.lanesBwd, lanesBwd: p.lanesFwd,
    hwL: p.hwR, hwR: p.hwL, parkL: p.parkR, parkR: p.parkL, cycL: p.cycR, cycR: p.cycL,
    bus: { fwd: p.bus.bwd, bwd: p.bus.fwd } };
}

export function roadProfileKey(p) {
  const pk = q => (q ? q.width.toFixed(2) + q.orientation[0] + (q.marked ? 'm' : '') : 0);
  const ck = q => (q ? q.kind[0] + q.width.toFixed(2) + (q.advisory ? 'a' : '') : 0);
  const bk = b => `${b.idx.join(',')}/${b.outer}`;
  return [p.cls, p.travel.toFixed(2), p.hwL.toFixed(2), p.hwR.toFixed(2), pk(p.parkL), pk(p.parkR),
    ck(p.cycL), ck(p.cycR), bk(p.bus.fwd), bk(p.bus.bwd),
    p.lanesFwd, p.lanesBwd, p.material, p.layer, p.bridge,
    p.left.has ? p.left.width.toFixed(2) + p.left.src : 0, p.right.has ? p.right.width.toFixed(2) + p.right.src : 0].join('|');
}
export function pathProfileKey(p) {
  return [p.cls, p.width.toFixed(2), p.material, p.raise, p.layer, p.bridge, p.group].join('|');
}

// ---------- railways ----------
// gauge [mm], bed: ballasted track bed (false for monorail), embedded: null = decide from
// geometry (trams running in the street).
export const RAIL_CLASSES = {
  rail:         { gauge: 1435, bed: true },
  light_rail:   { gauge: 1435, bed: true },
  subway:       { gauge: 1435, bed: true },
  narrow_gauge: { gauge: 1000, bed: true },
  preserved:    { gauge: 1435, bed: true },
  funicular:    { gauge: 1000, bed: true },
  tram:         { gauge: 1435, bed: true },
  monorail:     { gauge: 700, bed: false },
};
export const RAIL_TOP = 0.6;        // running surface above the formation (bottom of ballast)

export function railProfile(way) {
  const t = way.tags, c = RAIL_CLASSES[t.railway];
  const g = parseInt(String(t.gauge ?? '').split(';')[0], 10);
  const tracks = Math.min(Math.max(parseInt(t.tracks, 10) || 1, 1), 6);
  return {
    cls: t.railway,
    gauge: (g > 300 && g < 2000 ? g : c.gauge) / 1000,
    tracks,
    bed: c.bed,
    embedded: t.embedded === 'yes' || t.embedded === 'partial' ? true : t.embedded === 'no' ? false : null,
    service: t.service ?? null,
    layer: parseInt(t.layer, 10) || 0,
    bridge: isBridge(t),
    hwL: (tracks - 1) * 2.0 + 2.3, hwR: (tracks - 1) * 2.0 + 2.3,   // bed half-width incl. slope
    width: (tracks - 1) * 4.0 + 4.6,
  };
}
export function railProfileKey(p) {
  return [p.cls, p.gauge, p.tracks, p.embedded, p.layer, p.bridge].join('|');
}
