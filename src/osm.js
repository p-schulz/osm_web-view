// OSM data access: Overpass queries and parsers for Overpass JSON and OSM XML.
// Parsers are DOM-free so they run in the browser and in Node (tests).

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

import { PLACE_RE } from './districts.js';
import { createProjection } from './geo.js';

export const RAIL_RE = '^(rail|light_rail|tram|subway|narrow_gauge|monorail|funicular|preserved)$';

export function buildOverpassQuery(b, { buildings = true, landscape = true } = {}) {
  const bb = `${b.south.toFixed(7)},${b.west.toFixed(7)},${b.north.toFixed(7)},${b.east.toFixed(7)}`;
  // Place nodes for node-based districts come from three times the extent.
  const dy = b.north - b.south, dx = b.east - b.west;
  const bb3 = `${(b.south - dy).toFixed(7)},${(b.west - dx).toFixed(7)},${(b.north + dy).toFixed(7)},${(b.east + dx).toFixed(7)}`;
  // Highway ways, area:highway outlines, highway / area:highway multipolygons, railways and,
  // with buildings on, building outlines / parts / multipolygons, all with member ways and
  // nodes (node tags such as crossings included). Without building geometry, building
  // centres only (no geometry) for the built-up test of sidewalk inference.
  const geom = buildings ? `
  way["building"](${bb});
  way["building:part"](${bb});
  rel["type"="multipolygon"]["building"](${bb});` : '';
  // Land cover, vegetation, water, barriers and street furniture.
  const land = landscape ? `
  way["landuse"](${bb});
  rel["type"="multipolygon"]["landuse"](${bb});
  way["natural"~"^(wood|scrub|heath|grassland|wetland|water|beach|sand|tree_row)$"](${bb});
  rel["type"="multipolygon"]["natural"~"^(wood|scrub|heath|grassland|wetland|water|beach|sand)$"](${bb});
  way["leisure"~"^(park|garden|dog_park|common|pitch|track|playground|swimming_pool)$"](${bb});
  rel["type"="multipolygon"]["leisure"~"^(park|garden|pitch|playground)$"](${bb});
  way["waterway"="riverbank"](${bb});
  way["natural"="coastline"](${bb});
  way["amenity"~"^(parking|fountain|school|university|college|kindergarten|hospital|townhall|courthouse|police|fire_station)$"](${bb});
  rel["type"="multipolygon"]["amenity"~"^(parking|school|university|college|hospital)$"](${bb});
  node["traffic_sign"](${bb});
  way["barrier"~"^(hedge|fence|wall|city_wall|retaining_wall|guard_rail)$"](${bb});
  node["natural"="tree"](${bb});
  node["highway"~"^(street_lamp|bus_stop)$"](${bb});
  node["amenity"~"^(bench|waste_basket|post_box|telephone|bicycle_parking)$"](${bb});
  node["leisure"="picnic_table"](${bb});
  node["barrier"="bollard"](${bb});
  node["emergency"="fire_hydrant"](${bb});
  node["man_made"="street_cabinet"](${bb});
  node["advertising"="column"](${bb});
  node["shop"](${bb});
  node["amenity"~"^(restaurant|fast_food|cafe|bar|pub|nightclub|cinema|pharmacy|bank|fuel|casino|ice_cream|theatre)$"](${bb});
  node["tourism"~"^(hotel|motel|hostel|guest_house)$"](${bb});
  node["leisure"="fitness_centre"](${bb});
  rel["boundary"="administrative"]["admin_level"~"^(7|8|9|10|11)$"](${bb});
  way["place"~"${PLACE_RE}"](${bb});
  rel["place"~"${PLACE_RE}"](${bb});
  node["place"~"^(city|town|village|hamlet|borough|suburb|quarter|neighbourhood)$"](${bb3});` : '';
  return `[out:json][timeout:180];
(
  way["highway"](${bb});
  way["area:highway"](${bb});
  rel["type"="multipolygon"]["highway"](${bb});
  rel["type"="multipolygon"]["area:highway"](${bb});
  way["railway"~"${RAIL_RE}"](${bb});${geom}${land}
);
(._;>;);
out body qt;` + (buildings ? '' : `
way["building"](${bb});
out ids center qt;`);
}

export async function fetchOverpass(bbox, { endpoints = OVERPASS_ENDPOINTS, signal, onStatus, buildings = true, landscape = true } = {}) {
  const query = buildOverpassQuery(bbox, { buildings, landscape });
  let lastErr;
  for (const url of endpoints) {
    try {
      onStatus?.(`Querying ${new URL(url).host} ...`);
      const res = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({ data: query }),
        signal,
      });
      if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
      const text = await readWithProgress(res, n => onStatus?.(`Downloading OSM data ... ${(n / 1048576).toFixed(1)} MB`));
      const json = JSON.parse(text);
      if (json.remark && /runtime error|timed out|out of memory/i.test(json.remark)) {
        throw new Error(`${new URL(url).host}: ${json.remark}`);
      }
      const data = parseOverpassJSON(json);
      data.hasBuildings = true;   // the query asks for them, so an empty list means "none here"
      data.buildingGeometry = buildings;
      data.landscape = landscape;
      return { raw: text, data, endpoint: url };
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      lastErr = e;
    }
  }
  throw lastErr ?? new Error('No Overpass endpoint configured');
}

async function readWithProgress(res, onBytes) {
  if (!res.body?.getReader) return res.text();
  return new TextDecoder().decode(await readBytes(res, onBytes));
}

// Response body as bytes, reporting the running byte count.
export async function readBytes(res, onBytes) {
  if (!res.body?.getReader) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    n += value.length;
    onBytes(n);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  return all;
}

// Unified in-memory model: nodes Map<id, {lat, lon, tags?}>, ways [{id, nodes, tags}].
export function parseOverpassJSON(json) {
  const nodes = new Map();
  const ways = [];
  const buildings = [], relations = [];
  let hasBuildings = false;
  for (const el of json.elements ?? []) {
    if (el.type === 'node') nodes.set(el.id, { lat: el.lat, lon: el.lon, tags: el.tags });
    else if (el.type === 'way' && el.center && !el.nodes) { buildings.push(el.center); hasBuildings = true; }
    else if (el.type === 'way' && el.nodes) ways.push({ id: el.id, nodes: el.nodes, tags: el.tags ?? {} });
    else if (el.type === 'relation') relations.push({ id: el.id, members: el.members ?? [], tags: el.tags ?? {} });
  }
  return { nodes, ways, relations, buildings, hasBuildings };
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s) {
  return s.indexOf('&') < 0 ? s : s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e] ?? m;
  });
}
function attrs(s) {
  const out = {};
  const re = /([\w:]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = decode(m[3] ?? m[4]);
  return out;
}

// Regex-based OSM XML reader (nodes, ways, relations).
export function parseOSMXML(text) {
  const nodes = new Map();
  const ways = [], relations = [];
  let bounds = null;
  const re = /<(node|way|relation|bounds)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g;
  const childRe = /<(tag|nd|member)\b([^>]*?)\/>/g;
  let m;
  while ((m = re.exec(text))) {
    const kind = m[1];
    const a = attrs(m[2]);
    if (kind === 'bounds') {
      bounds = { south: +a.minlat, west: +a.minlon, north: +a.maxlat, east: +a.maxlon };
      continue;
    }
    if (a.action === 'delete' || a.visible === 'false') continue;
    const body = m[4];
    let tags;
    const nds = [], members = [];
    if (body) {
      let c;
      childRe.lastIndex = 0;
      while ((c = childRe.exec(body))) {
        const ca = attrs(c[2]);
        if (c[1] === 'tag') (tags ??= {})[ca.k] = ca.v;
        else if (c[1] === 'nd') nds.push(+ca.ref);
        else members.push({ type: ca.type, ref: +ca.ref, role: ca.role ?? '' });
      }
    }
    if (kind === 'node') nodes.set(+a.id, { lat: +a.lat, lon: +a.lon, tags });
    else if (kind === 'way') ways.push({ id: +a.id, nodes: nds, tags: tags ?? {} });
    else relations.push({ id: +a.id, members, tags: tags ?? {} });
  }
  return { nodes, ways, relations, bounds };
}

export function parseOSMText(text) {
  const t = text.trimStart();
  if (t[0] === '{') return parseOverpassJSON(JSON.parse(t));
  if (t[0] === '<') return parseOSMXML(t);
  throw new Error('Unrecognised file: expected OSM XML or Overpass JSON');
}

// Centre and half extent (m) of the square that covers the file's <bounds>. Without them, the
// given fallback box, else the box of street, rail and building nodes, trimmed by 0.5 % per
// side against stray relation members.
export function fileExtent(text, fallback = null) {
  let b = null;
  const m = /<bounds\b[^>]*>/.exec(text.slice(0, 16384));
  if (m) {
    const v = k => parseFloat(new RegExp(`\\b${k}\\s*=\\s*["']([-+\\d.eE]+)`).exec(m[0])?.[1]);
    b = { south: v('minlat'), west: v('minlon'), north: v('maxlat'), east: v('maxlon') };
    if (!(b.north > b.south && b.east > b.west)) b = null;
  }
  if (!b && fallback) b = fallback;
  if (!b) {
    const data = parseOSMText(text), ids = new Set();
    for (const w of data.ways) if (w.tags.highway || w.tags.railway || w.tags.building) for (const id of w.nodes) ids.add(id);
    const lats = [], lons = [];
    for (const id of ids) { const n = data.nodes.get(id); if (n) { lats.push(n.lat); lons.push(n.lon); } }
    if (!lats.length) for (const n of data.nodes.values()) { lats.push(n.lat); lons.push(n.lon); }
    if (!lats.length) throw new Error('No nodes found');
    lats.sort((x, y) => x - y); lons.sort((x, y) => x - y);
    const lo = Math.floor(lats.length * 0.005), hi = lats.length - 1 - lo;
    b = { south: lats[lo], west: lons[lo], north: lats[hi], east: lons[hi] };
  }
  const lat = (b.south + b.north) / 2, lon = (b.west + b.east) / 2;
  const proj = createProjection(lat, lon);
  let need = 0;
  for (const [la, lo] of [[b.south, b.west], [b.south, b.east], [b.north, b.west], [b.north, b.east]]) {
    const p = proj.forward(la, lo);
    need = Math.max(need, Math.abs(p.x), Math.abs(p.y));
  }
  return { lat, lon, half: Math.max(100, Math.ceil(need / 10) * 10), bounds: b };
}
