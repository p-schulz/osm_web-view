// UI wiring: search -> fetch -> network -> mesh -> viewer.

import { Viewer } from './viewer.js';
import { geocode, parseLatLon } from './geocode.js';
import { fetchOverpass, parseOSMText, OVERPASS_ENDPOINTS } from './osm.js';
import { createProjection, bboxAround } from './geo.js';
import { DEFAULTS } from './generator.js';
import { Engine } from './engine.js';
import { exportGLB, exportOBJ, exportJSON, download } from './exporters.js';
import { SEMANTIC, GROUP_LABELS } from './materials.js';
import { loadTerrain, TERRAIN_ATTRIBUTION } from './terrain.js';
import { makeBundle, readInput } from './bundle.js';
import { TrafficSim } from './traffic/sim.js';
import { TrafficView } from './traffic/view.js';
import { dayOfYear, formatClock } from './lighting.js';
import { districtIdAt, districtChain } from './districts.js';

const $ = id => document.getElementById(id);
const viewer = new Viewer($('view'));
const engine = new Engine({ onProgress: t => setStatus(t, 'busy') });
const trafficView = new TrafficView(viewer);
window.__viewer = viewer;  // for debugging and automated tests

const state = {
  data: null,          // parsed OSM {nodes, ways}
  raw: null,           // raw text for "Save OSM data"
  dataCenter: null,    // {lat, lon} the data was fetched for
  dataHalf: 0,         // extent the data covers
  source: null,
  countryCode: null,
  net: null,
  result: null,
  abort: null,
  framedFor: null,
  terrain: null,       // HeightGrid for terrainKey
  terrainKey: null,
};

const OPT_IDS = ['inferSidewalks', 'builtUpOnly', 'sidewalkWidth', 'curbHeight', 'markings', 'parking', 'inferParking', 'controls', 'crossings',
  'includePaths', 'includeAreas', 'railways', 'railDetail', 'buildings', 'roofStairs', 'landuse', 'landcover', 'trees', 'furniture', 'signs', 'decals', 'shopSigns', 'urbanGround', 'parkedVehicles', 'props', 'propDensity', 'districts', 'elevateBridges', 'bridgeStructures', 'includeTunnels',
  'terrain', 'ground', 'markingStyle', 'drivingSide'];

function readOpts() {
  const o = { ...DEFAULTS };
  for (const id of OPT_IDS) {
    const el = $(id);
    o[id] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? parseFloat(el.value) : el.value;
  }
  if (!(o.sidewalkWidth > 0)) o.sidewalkWidth = DEFAULTS.sidewalkWidth;
  if (!(o.curbHeight >= 0)) o.curbHeight = DEFAULTS.curbHeight;
  o.lat = parseFloat($('lat').value);
  o.lon = parseFloat($('lon').value);
  o.half = parseFloat($('half').value);
  o.countryCode = state.countryCode;
  return o;
}

function setStatus(msg, kind = '') {
  const s = $('status');
  s.textContent = msg;
  s.className = kind;
}
const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

// ---------- search ----------
$('search-form').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (!q) return;
  const ll = parseLatLon(q);
  if (ll) { setCenter(ll.lat, ll.lon, null); run(); return; }
  const list = $('results');
  setStatus('Searching ...', 'busy');
  try {
    const res = await geocode(q, { lang: navigator.language });
    list.replaceChildren(...res.map(r => {
      const li = document.createElement('li');
      li.tabIndex = 0;
      const name = r.name.split(',');
      li.append(name.slice(0, 2).join(','));
      const small = document.createElement('small');
      small.textContent = `${name.slice(2).join(',').trim()} · ${r.type}`;
      li.append(small);
      const choose = () => { list.hidden = true; $('q').value = r.name; setCenter(r.lat, r.lon, r.countryCode); run(); };
      li.addEventListener('click', choose);
      li.addEventListener('keydown', ev => { if (ev.key === 'Enter') choose(); });
      return li;
    }));
    list.hidden = !res.length;
    setStatus(res.length ? `${res.length} result(s). Pick one.` : 'No results.', res.length ? '' : 'error');
    if (res.length === 1) list.firstChild.click();
  } catch (err) {
    setStatus(`Search failed: ${err.message}`, 'error');
  }
});

function setCenter(lat, lon, cc) {
  $('lat').value = lat.toFixed(7);
  $('lon').value = lon.toFixed(7);
  state.countryCode = cc;
}

// ---------- pipeline ----------
function dataCovers(o) {
  if (!state.data || !state.dataCenter) return false;
  if (state.source === 'file' || state.source === 'bundle') return true;
  if (o.buildings && state.data.buildingGeometry === false) return false;   // only centres were fetched
  if ((o.landcover || o.trees || o.furniture || o.landuse || o.signs || o.shopSigns || o.districts) && state.data.landscape === false) return false;
  const p = createProjection(state.dataCenter.lat, state.dataCenter.lon).forward(o.lat, o.lon);
  return Math.max(Math.abs(p.x), Math.abs(p.y)) + o.half <= state.dataHalf + 1;
}

async function run({ forceFetch = false } = {}) {
  const o = readOpts();
  if (!Number.isFinite(o.lat) || !Number.isFinite(o.lon)) { setStatus('Enter a valid latitude and longitude.', 'error'); return; }
  state.abort?.abort();
  const ctrl = state.abort = new AbortController();
  try {
    if (forceFetch || !dataCovers(o)) {
      setStatus('Querying Overpass ...', 'busy');
      const proj = createProjection(o.lat, o.lon);
      const bbox = bboxAround(proj, o.half);
      const custom = $('endpoint').value.trim();
      const endpoints = custom ? [custom, ...OVERPASS_ENDPOINTS.filter(u => u !== custom)] : OVERPASS_ENDPOINTS;
      const res = await fetchOverpass(bbox, { endpoints, signal: ctrl.signal, onStatus: m => setStatus(m, 'busy'), buildings: o.buildings,
        landscape: o.landcover || o.trees || o.furniture || o.landuse || o.signs || o.shopSigns || o.districts });
      if (ctrl.signal.aborted) return;
      await setSource({ data: res.data, raw: res.raw, rawType: 'json', dataCenter: { lat: o.lat, lon: o.lon }, dataHalf: o.half, source: 'overpass' });
    }
    await build(o);
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error(err);
    setStatus(`Failed: ${err.message}`, 'error');
  }
}

// Terrain grid for the current origin; reused while it covers the extent (tiles are cached too).
const centerKey = o => `${o.lat.toFixed(7)},${o.lon.toFixed(7)}`;
async function ensureTerrain(o) {
  const g = state.terrain;
  if (g && state.terrainKey === centerKey(o) && -g.x0 >= o.half + 19.9) return g;
  const proj = createProjection(o.lat, o.lon);
  state.terrain = await loadTerrain(proj, o.half, { signal: state.abort?.signal, onStatus: m => setStatus(m, 'busy') });
  state.terrainKey = centerKey(o);
  return state.terrain;
}

// New OSM input: kept on the main thread for extents and bundles, parsed again by the engine.
async function setSource(fields) {
  Object.assign(state, fields);
  $('btn-save-osm').disabled = false;
  setStatus('Parsing OSM data ...', 'busy');
  await engine.setData({ raw: state.raw, hasBuildings: !!state.data?.hasBuildings });
}

async function build(o = readOpts()) {
  if (!state.raw) return;
  let terrain = null, terrainNote = '';
  if (o.terrain) {
    try { terrain = await ensureTerrain(o); }
    catch (err) {
      if (err.name === 'AbortError') throw err;
      terrainNote = ` Terrain unavailable (${err.message}); flat ground used.`;
    }
  }
  setStatus('Building road network ...', 'busy');
  await frame();
  const t0 = performance.now();
  const result = await engine.build(o, terrain);
  if (!result) return;                       // superseded by a newer request
  state.result = result;
  state.opts = o;
  state.proj = createProjection(o.lat, o.lon);
  state.terrainUsed = terrain;
  viewer.setResult(result, o.half);
  viewer.setClock({ lat: o.lat });
  setDistricts(result);
  const key = `${o.lat},${o.lon},${o.half}`;
  if (state.framedFor !== key) { viewer.frame(o.half); state.framedFor = key; }
  applyView();
  buildLayerList(result);
  startTraffic();
  showStats(result, performance.now() - t0, terrain);
  $('empty').hidden = true;
  $('inspector').hidden = true;
  for (const id of ['btn-glb', 'btn-glb-sem', 'btn-glb-inst', 'btn-obj', 'btn-json', 'btn-png']) $(id).disabled = false;
  const s = result.stats;
  setStatus(`${s.roadEdges} road edges, ${s.roadJunctions} junctions, ${s.triangles.toLocaleString()} triangles.` +
    (terrain ? ` Terrain ${terrain.originElevation.toFixed(0)} m at origin.` : '') + terrainNote, terrainNote ? 'error' : '');
  history.replaceState(null, '', `#lat=${o.lat.toFixed(6)}&lon=${o.lon.toFixed(6)}&half=${o.half}`);
}

// ---------- view ----------
const hidden = new Set();
function buildLayerList(result) {
  const groups = [...new Set(result.meshes.map(m => m.group))];
  const order = Object.keys(GROUP_LABELS);
  groups.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  $('layers').replaceChildren(...groups.map(g => {
    const l = document.createElement('label');
    l.className = 'check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !hidden.has(g);
    cb.addEventListener('change', () => { cb.checked ? hidden.delete(g) : hidden.add(g); viewer.setGroupVisible(g, cb.checked); });
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = `rgb(${(SEMANTIC[g] ?? [128, 128, 128]).join(',')})`;
    l.append(cb, sw, GROUP_LABELS[g] ?? g);
    viewer.setGroupVisible(g, cb.checked);
    return l;
  }));
}

function applyView() {
  viewer.setColorMode($('colorMode').value);
  trafficView.setColorMode($('colorMode').value);
  viewer.setWireframe($('wireframe').checked);
  viewer.setShadows($('shadows').checked);
  trafficView.setNight(viewer.night);
  viewer.setRetro($('retro').checked);
  viewer.setGlow($('glow').checked);
}
if (matchMedia('(pointer: coarse)').matches) $('glow').checked = false;   // phones and tablets: plain render
for (const id of ['colorMode', 'wireframe', 'shadows', 'retro', 'glow']) $(id).addEventListener('change', applyView);

// ---------- districts ----------
function setDistricts(result) { viewer.setDistricts(result.districts); viewer.showDistricts($('showDistricts').checked); }
$('showDistricts').addEventListener('change', () => viewer.showDistricts($('showDistricts').checked));

// ---------- clock and weather ----------
const pct = v => (v > 0 ? `${Math.round(v * 100)} %` : 'off');
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
$('date').value = todayISO();
viewer.setClock({ doy: dayOfYear($('date').value), hour: +$('hour').value });
const dragging = new Set();
for (const id of ['hour', 'puddles', 'rain', 'fog', 'snow', 'snowCover']) {
  $(id).addEventListener('pointerdown', () => dragging.add(id));
  window.addEventListener('pointerup', () => dragging.delete(id));
}
$('hour').addEventListener('input', () => { viewer.setClock({ hour: +$('hour').value }); syncClockUI(true); });
$('date').addEventListener('change', () => viewer.setClock({ doy: dayOfYear($('date').value) }));
$('timeRate').addEventListener('change', () => { viewer.clock.rate = +$('timeRate').value; });
$('presets').addEventListener('click', e => {
  const name = e.target.closest('button')?.dataset.preset;
  if (name) viewer.animateTo(viewer.presetHour(name));
});
$('rain').addEventListener('input', () => { viewer.setWeather({ rain: +$('rain').value }); $('rainOut').textContent = pct(+$('rain').value); });
$('fog').addEventListener('input', () => { viewer.setWeather({ fog: +$('fog').value }); $('fogOut').textContent = pct(+$('fog').value); });
$('puddles').addEventListener('input', () => { viewer.setWeather({ puddles: +$('puddles').value }); syncClockUI(true); });
$('snow').addEventListener('input', () => { viewer.setWeather({ snow: +$('snow').value }); $('snowOut').textContent = pct(+$('snow').value); });
$('snowCover').addEventListener('input', () => { viewer.setWeather({ snowCover: +$('snowCover').value }); syncClockUI(true); });
$('wxCycle').addEventListener('change', () => viewer.setWeatherCycle($('wxCycle').checked, Date.now() & 0xffff));
$('xmas').addEventListener('change', () => {
  viewer.setXmas($('xmas').checked);
  // Christmas starts white unless there is snow already.
  if ($('xmas').checked && viewer.weather.snowCover < 0.5) { viewer.setWeather({ snowCover: 0.85, snow: Math.max(viewer.weather.snow, 0.3) }); }
  syncClockUI(true);
});
viewer.onLighting = () => trafficView.setNight(viewer.night);
let clockUiAt = 0;
function syncClockUI(force = false) {
  const now = performance.now();
  if (!force && now - clockUiAt < 150) return;
  clockUiAt = now;
  const c = viewer.clock, W = viewer.weather;
  if (!dragging.has('hour')) $('hour').value = c.hour.toFixed(2);
  $('clockOut').textContent = formatClock(c.hour);
  if (!dragging.has('puddles')) $('puddles').value = W.puddles.toFixed(3);
  if (!dragging.has('snowCover')) $('snowCover').value = W.snowCover.toFixed(2);
  $('coverOut').textContent = W.snowCover > 0.01 ? pct(W.snowCover) : 'none';
  // The weather cycle (or Christmas) moves the sliders.
  for (const k of ['rain', 'fog', 'snow']) if (!dragging.has(k) && Math.abs(+$(k).value - W[k]) > 0.005) { $(k).value = W[k].toFixed(2); $(k + 'Out').textContent = pct(W[k]); }
  $('puddleOut').textContent = W.puddles > 0.002 ? `${Math.round(W.puddles * 100)} % of paving` : W.wet > 0.02 ? 'wet' : 'none';
}


function showStats(r, ms, terrain) {
  const s = r.stats;
  const sup = s.sidewalksSuppressed ?? {};
  const rows = [
    ['OSM ways used', s.ways], ['Road edges', s.roadEdges], ['Junctions (3+ arms)', s.roadJunctions],
    ['Path edges', s.pathEdges], ['Crossing ways', s.crossings], ['Pedestrian areas', s.areas],
    ['Buildings (built-up test)', s.buildings], ['Inferred sidewalks dropped', `${sup.rural ?? 0} rural · ${sup.separate ?? 0} separate · ${sup.parallelRoad ?? 0} median`],
    ['Stop / give-way lines', `${s.stopLines} / ${s.giveWayLines}`], ['Turn arrows', s.turnArrows],
    ['Acute (median) corners', s.medianCorners], ['Lifted bridges', s.liftedBridges],
    ['Bridge spans / piers', `${s.bridgeSpans} / ${s.piers}`],
    ['Railway track', `${(s.railLength / 1000).toFixed(2)} km, ${s.sleepers.toLocaleString()} sleepers`],
    ['Buildings (height estimated)', `${s.buildings} (${s.buildingsEstimated})`],
    ['Land use / land cover areas', `${s.landuse} / ${s.landcover}`], ['Traffic signs', s.signs],
    ['Road stencils / manholes / potholes', `${s.stencils} / ${s.manholes} / ${s.potholes}`], ['Expansion joints / island chevrons', `${s.expansionJoints} / ${s.islandChevrons}`],
    ['Rooftop units / roller doors / neon signs', `${s.rooftopUnits} / ${s.doors} / ${s.neonSigns}`],
    ['Paved built-up ground', `${s.urbanAreas} areas, ${(s.urbanArea / 1e6).toFixed(2)} km²`],
    ['Props / ground decals (procedural)', `${s.props ?? 0} / ${s.decals ?? 0}`],
    ['Parked cars / lot stalls / bicycles (procedural)', `${s.parkedCars ?? 0} / ${s.lotStalls ?? 0} / ${s.parkedBikes ?? 0}`], ['Districts', `${s.districts}${state.result?.districts ? ' (' + state.result.districts.mode + ')' : ''}`], ['Trees / shrubs', `${s.trees} / ${s.shrubs}`], ['Barriers / furniture', `${s.barriers} / ${s.furniture}`],
    ...(terrain ? [['Origin elevation', `${terrain.originElevation.toFixed(1)} m`], ['Terrain range', terrain.range().map(v => (v + terrain.originElevation).toFixed(0)).join(' … ') + ' m']] : []),
    ['Tunnels skipped', s.skippedTunnels], ['Triangles', s.triangles.toLocaleString()],
    ...Object.entries(s.trianglesByGroup).map(([g, n]) => [`· ${GROUP_LABELS[g] ?? g}`, n.toLocaleString()]),
    ['Build time', `${Math.round(ms)} ms (${engine.mode})`],
  ];
  $('stats').replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    return [dt, dd];
  }));
}

// Settings that change the mesh trigger a rebuild from cached data.
let rebuildTimer;
for (const id of OPT_IDS) {
  $(id).addEventListener('change', () => {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => state.raw && run(), 150);
  });
}
$('half').addEventListener('change', () => state.raw && run());
$('btn-generate').addEventListener('click', () => run({ forceFetch: state.source === 'file' }));

// ---------- inspector ----------
viewer.onPick = hit => {
  const box = $('inspector');
  if (!hit) { box.hidden = true; return; }
  const f = hit.feature;
  const title = {
    road: `Road · ${f.cls}`, junction: `Junction · ${f.degree} arms`, sidewalk: f.corner ? 'Sidewalk corner' : `Sidewalk · ${f.inferred ? 'inferred' : 'tagged'}`,
    path: f.junction ? 'Path junction' : `Path · ${f.cls}${f.sidewalk ? ' (sidewalk)' : ''}`, crossing: `Crossing · ${f.style}`,
    area: f.island ? 'Traffic island' : `Area · ${f.cls}`, ground: 'Ground',
    rail: `Railway · ${f.cls}${f.embedded ? ' (in the street)' : ''}`,
    building: `Building · ${f.cls}${f.part ? ' (part)' : ''}`,
    landcover: `Land cover · ${f.cls}`, landuse: `Land use · ${f.cls}`,
    traffic_sign: `Traffic sign · ${f.cls?.replace('_', ' ')}${f.value ? ' ' + f.value : ''}${f.derived ? ' (from ' + f.derived + ')' : ''}`, tree: 'Tree', tree_row: 'Tree row', trees: `Trees · scattered in ${f.cls}`,
    shop_sign: `Shop sign · ${f.word}`, prop: `Prop · ${f.cls?.replace(/_/g, ' ')}${f.word ? ' (' + f.word + ')' : ''} · procedural`, decal: `Ground detail · ${f.cls} · procedural`,
    parked_vehicle: `Parked ${f.cls}${f.lot ? ' (parking lot)' : f.orientation ? ' (' + f.orientation + (f.inferred ? ', inferred street parking' : '') + ')' : ''} · procedural`,
    bicycle: 'Bicycle · procedural', parking_stalls: 'Parking stalls · procedural', marking: `Marking · ${f.cls?.replace('_', ' ') ?? 'road'}`,
    shrubs: `Shrubs · ${f.cls}`, barrier: `Barrier · ${f.cls?.replace('_', ' ')}`, furniture: `Street furniture · ${f.cls?.replace('_', ' ')}`,
  }[f.kind] ?? f.kind;
  const rows = [];
  if (f.width) rows.push(['width', `${f.width.toFixed(2)} m`]);
  if (f.kind === 'building') rows.push(['height', `${f.height} m${f.estimated ? ' (estimated)' : ''}`], ['roof', f.roof]);
  if (f.kind === 'tree' || f.kind === 'barrier') rows.push(['height', `${f.height} m`]);
  if (f.kind === 'landcover' || f.kind === 'landuse') rows.push(['area', `${f.area.toLocaleString()} m²`]);
  if (f.kind === 'building' && f.landuse) rows.push(['land use', f.landuse]);
  if (f.kind === 'landuse' && f.derived) rows.push(['derived from', f.derived]);
  if (f.kind === 'rail') rows.push(['gauge', `${(f.gauge * 1000).toFixed(0)} mm`], ['tracks', f.tracks]);
  if (f.lanes) rows.push(['lanes', `${f.lanes}${f.oneway ? ' (oneway)' : ''}`]);
  if (f.length) rows.push(['edge length', `${f.length.toFixed(1)} m`]);
  if (f.side) rows.push(['side of way', f.side]);
  if (f.nodeId > 0) rows.push(['node', link('node', f.nodeId)]);
  for (const w of f.wayIds ?? []) rows.push(['way', link('way', w)]);
  for (const r of f.relationIds ?? []) rows.push(['relation', link('relation', r)]);
  const ll = state.proj.inverse(hit.point.x, -hit.point.z);
  rows.push(['position', `x ${hit.point.x.toFixed(2)}  y ${(-hit.point.z).toFixed(2)}  h ${hit.point.y.toFixed(2)} m`]);
  rows.push(['lat, lon', `${ll.lat.toFixed(7)}, ${ll.lon.toFixed(7)}`]);
  const D = state.result?.districts, did = districtIdAt(D, hit.point.x, -hit.point.z);
  if (did >= 0) rows.push(['district', districtChain(D, did).join(', ') + (D.regions[did].approximate ? ' (approximate)' : '')]);
  for (const [k, v] of Object.entries(f.tags ?? {})) rows.push([k, v]);

  const h2 = document.createElement('h2'); h2.textContent = title;
  const close = document.createElement('button'); close.className = 'close'; close.textContent = '×'; close.ariaLabel = 'Close';
  close.onclick = () => { box.hidden = true; viewer.clearHighlight(); };
  const table = document.createElement('table');
  for (const [k, v] of rows) {
    const tr = table.insertRow();
    tr.insertCell().textContent = k;
    const td = tr.insertCell();
    v instanceof Node ? td.append(v) : (td.textContent = v);
  }
  box.replaceChildren(close, h2, table);
  box.hidden = false;
};
function link(type, id) {
  const a = document.createElement('a');
  a.href = `https://www.openstreetmap.org/${type}/${id}`;
  a.target = '_blank'; a.rel = 'noopener';
  a.textContent = `${type}/${id}`;
  return a;
}

// ---------- traffic ----------
const TRAFFIC_IDS = ['tVehicles', 'tPeds', 'tJay', 'tVehDens', 'tPedDens', 'tSeed'];
const trafficSettings = () => Object.fromEntries(TRAFFIC_IDS.map(id => [id, $(id).type === 'checkbox' ? $(id).checked : $(id).value]));
const simOpts = () => ({
  vehicles: $('tVehicles').checked, peds: $('tPeds').checked, jaywalk: $('tJay').checked,
  vehicleDensity: +$('tVehDens').value, pedDensity: +$('tPedDens').value, seed: Math.max(1, parseInt($('tSeed').value, 10) || 1),
});
let sim = null, lastTick = performance.now(), statsAt = 0, agentAt = 0, selected = null;
window.__traffic = () => sim;
function startTraffic() {
  const T = state.result?.traffic ?? null;
  selected = null;
  trafficView.select(null);
  trafficView.setGraph(T);
  trafficView.setStaticShadows(state.result?.objects?.parked ?? []);
  sim = T && T.paths.length ? new TrafficSim(T, simOpts()) : null;
  $('tRestart').disabled = $('tCsv').disabled = !sim;
  $('btn-play').disabled = !state.result;
  updateTrafficStats(true);
}
function updateTrafficStats(force) {
  const now = performance.now();
  if (!force && now - statsAt < 500) return;
  statsAt = now;
  if (!sim) { $('tStats').textContent = state.result ? 'No drivable lanes in this extent.' : ''; return; }
  const s = sim.stats();
  $('tStats').textContent = `t = ${s.t.toFixed(0)} s · ${s.vehicles} vehicles (${s.moving} moving, mean ${(s.meanSpeed * 3.6).toFixed(0)} km/h) · ` +
    `${s.peds} pedestrians (${s.crossing} crossing, ${s.sitting} sitting, ${s.atStops} at bus stops) · ${state.result.traffic.stats.signals} signal controllers` +
    (sim.rail ? ` · ${s.trams} trams, ${s.trains} trains (${s.crossingClosures} crossing closures)` : '');
}
viewer.onTick = () => {
  const now = performance.now();
  const dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  if (!sim) { trafficView.update(null, 1); return; }
  const speed = +$('tSpeed').value;
  if (speed > 0) sim.step(dt * speed);
  trafficView.update(sim, speed > 0 ? sim.alpha : 1);
  updateTrafficStats(false);
  if (selected && now - agentAt > 250) { agentAt = now; showAgent(selected); }
};
for (const id of ['tVehicles', 'tPeds', 'tJay', 'tVehDens', 'tPedDens']) $(id).addEventListener('change', () => sim?.setOptions(simOpts()));
$('tSeed').addEventListener('change', () => startTraffic());
$('tRestart').addEventListener('click', () => startTraffic());
$('tCsv').addEventListener('click', () => sim && download(sim.trajectoriesCSV(), baseName() + '_trajectories.csv', 'text/csv'));
viewer.extraPick = rc => trafficView.pick(rc);

// Free roam opens in a new tab and receives the loaded data (no second download).
$('btn-play').addEventListener('click', () => {
  if (!state.result) return;
  const w = window.open('play.html#handoff', '_blank');
  if (!w) { setStatus('The browser blocked the new tab. Allow pop-ups for this page.', 'error'); return; }
  const onMsg = e => {
    if (e.source !== w || e.origin !== location.origin || e.data?.type !== 'osm-mesh-play-ready') return;
    window.removeEventListener('message', onMsg);
    const g = state.terrainUsed;
    w.postMessage({
      type: 'osm-mesh-handoff', raw: state.raw, hasBuildings: !!state.data?.hasBuildings, opts: state.opts,
      terrain: g ? { x0: g.x0, step: g.step, n: g.n, originElevation: g.originElevation, data: new Float32Array(g.data) } : null,
      traffic: trafficSettings(),
      view: { hour: viewer.clock.hour, doy: viewer.clock.doy, rate: viewer.clock.rate, rain: viewer.weather.rain, fog: viewer.weather.fog,
        puddles: viewer.weather.puddles, wet: viewer.weather.wet, snow: viewer.weather.snow, snowCover: viewer.weather.snowCover, cycle: !!viewer.cycle, xmas: !!viewer.xmas, retro: $('retro').checked, glow: $('glow').checked, classic: $('playClassic').checked, shadows: true },
    }, location.origin);
  };
  window.addEventListener('message', onMsg);
});
viewer.onPickAgent = agent => {
  selected = agent;
  trafficView.select(agent);
  if (agent) showAgent(agent);
};
function showAgent(a) {
  const box = $('inspector');
  const alive = sim && (a.rail ? !!sim.rail?.cars.includes(a) : a.ty ? sim.vehicles.includes(a) : sim.peds.includes(a));
  if (!alive) { selected = null; trafficView.select(null); box.hidden = true; return; }
  const rows = [];
  let title;
  if (a.rail) {
    const T = sim.rail.trains.find(t => t.id === a.train);
    const what = { tram: 'Tram', loco: 'Locomotive', coach: a.cls === 'subway' ? 'Metro car' : 'Coach', wagon: 'Freight wagon' }[a.type];
    title = `${what} · train #${a.train}`;
    rows.push(['line', `${a.cls.replace('_', ' ')}${a.freight ? ' (freight)' : ''} · car ${a.idx + 1} of ${a.n}`],
      ['speed', `${(a.v * 3.6).toFixed(1)} km/h`], ['size', `${a.L.toFixed(1)} × ${a.W.toFixed(2)} × ${a.H.toFixed(2)} m`],
      ['state', !T ? '–' : T.dying ? 'leaving service' : T.v < 0.3 ? `waiting: ${T.why}${T.dwell > 0.5 ? ` (${T.dwell.toFixed(0)} s)` : ''}` : T.why === 'free' ? 'running' : `slowing: ${T.why}`]);
  } else if (a.ty) {
    const X = sim.P[a.link];
    title = `${a.type[0].toUpperCase() + a.type.slice(1)} · #${a.id}`;
    rows.push(['speed', `${(a.v * 3.6).toFixed(1)} km/h`], ['acceleration', `${a.a.toFixed(2)} m/s²`],
      ['size', `${a.L.toFixed(2)} × ${a.W.toFixed(2)} × ${a.H.toFixed(2)} m`],
      ['on', X.kind === 'lane' ? `lane ${X.idx + 1}/${X.n} · ${X.cls}` : `junction connector (${{ S: 'straight', L: 'left', R: 'right', U: 'u-turn' }[X.turn]})`],
      ['limit', `${(X.vmax * 3.6).toFixed(0)} km/h`],
      ['state', a.v < 0.3 ? `waiting: ${a.why ?? 'free'}` : a.brake ? 'braking' : 'driving'],
      ['waiting for', a.wait > 0.5 ? `${a.wait.toFixed(0)} s` : '–']);
  } else {
    title = `Pedestrian · #${a.id}`;
    const l = a.link >= 0 ? sim.T.ped.links[a.link] : null;
    const cw = l?.cw >= 0 ? sim.T.crosswalks[l.cw] : null;
    const place = a.seat ? { bench: 'on a bench', picnic: 'at a picnic table', stop: 'at a bus stop' }[a.seat.kind] : '';
    const still = a.state === 1 || a.state === 3 || a.state === 4;
    rows.push(['speed', `${(still ? 0 : a.v * (a.state === 2 ? 1.15 : 1) * 3.6).toFixed(1)} km/h`],
      ['state', a.state === 1 ? `waiting to cross (${cw.kind.replace('_arm', ' at junction').replace('jay', 'jaywalking').replace('plain', 'unmarked')})` : a.state === 2 ? `crossing (${cw.kind.replace('_arm', '').replace('jay', 'jaywalking').replace('plain', 'unmarked')})`
        : a.state === 3 ? `sitting ${place}` : a.state === 4 ? `waiting ${place}` : a.state === 5 ? `walking to a seat ${place}` : a.state === 6 ? 'getting up, walking on' : 'walking'],
      ...(a.seat && (a.state === 3 || a.state === 4) ? [['stays for', `${Math.max(0, a.stay).toFixed(0)} s more`]] : []),
      ['height', `${((a.state === 3 ? 1.3 : 1.75) * a.size).toFixed(2)} m`]);
  }
  const ll = state.proj.inverse(a.x, a.y);
  rows.push(['position', `x ${a.x.toFixed(2)}  y ${a.y.toFixed(2)}  h ${a.h.toFixed(2)} m`], ['heading', `${(((90 - a.yaw * 180 / Math.PI) % 360 + 360) % 360).toFixed(0)}° from north`],
    ['lat, lon', `${ll.lat.toFixed(7)}, ${ll.lon.toFixed(7)}`]);
  const h2 = document.createElement('h2'); h2.textContent = title;
  const close = document.createElement('button'); close.className = 'close'; close.textContent = '×'; close.ariaLabel = 'Close';
  close.onclick = () => { box.hidden = true; selected = null; trafficView.select(null); };
  const table = document.createElement('table');
  for (const [k, v] of rows) { const tr = table.insertRow(); tr.insertCell().textContent = k; tr.insertCell().textContent = v; }
  box.replaceChildren(close, h2, table);
  box.hidden = false;
}

viewer.onHover = p => {
  if (!p || !state.proj) { $('cursor').textContent = ''; return; }
  const D = state.result?.districts, did = districtIdAt(D, p.x, -p.z);
  const dname = did >= 0 ? ' · ' + districtChain(D, did).join(', ') : '';
  const ll = state.proj.inverse(p.x, -p.z);
  $('cursor').textContent = `x ${p.x.toFixed(1)}  y ${(-p.z).toFixed(1)} m · ${ll.lat.toFixed(6)}, ${ll.lon.toFixed(6)}${dname}`;
};
viewer.onFrame = () => { $('compass').style.transform = `rotate(${viewer.azimuth()}rad)`; syncClockUI(); };

// ---------- files ----------
$('file').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    setStatus(`Reading ${file.name} ...`, 'busy');
    const input = await readInput(await file.arrayBuffer());
    if (input.kind === 'bundle') { await restoreBundle(input); return; }
    const text = input.text;
    const data = parseOSMText(text);
    if (!data.nodes.size) throw new Error('No nodes found');
    const { lat, lon, need } = dataExtent(data);
    const sel = $('half');
    const opt = [...sel.options].find(x => +x.value >= need) ?? sel.options[sel.options.length - 1];
    sel.value = opt.value;
    setCenter(lat, lon, null);
    await setSource({ data, raw: text, rawType: text.trimStart()[0] === '{' ? 'json' : 'osm', dataCenter: { lat, lon }, dataHalf: need, source: 'file' });
    await build();
  } catch (err) {
    setStatus(`Could not load file: ${err.message}`, 'error');
  }
});
// Centre and extent of a loaded file: its <bounds> if sensible, otherwise a robust
// estimate from highway nodes (median centre, 95th percentile extent).
function dataExtent(data) {
  const b = data.bounds;
  if (b) {
    const lat = (b.south + b.north) / 2, lon = (b.west + b.east) / 2;
    const p = createProjection(lat, lon).forward(b.north, b.east);
    const need = Math.max(Math.abs(p.x), Math.abs(p.y));
    if (need < 2500) return { lat, lon, need };
  }
  const ids = new Set();
  for (const w of data.ways) if (w.tags.highway) for (const id of w.nodes) ids.add(id);
  const lats = [], lons = [];
  for (const id of ids) { const n = data.nodes.get(id); if (n) { lats.push(n.lat); lons.push(n.lon); } }
  if (!lats.length) for (const n of data.nodes.values()) { lats.push(n.lat); lons.push(n.lon); }
  const med = a => [...a].sort((x, y) => x - y)[a.length >> 1];
  const lat = med(lats), lon = med(lons);
  const proj = createProjection(lat, lon);
  const d = lats.map((la, i) => { const p = proj.forward(la, lons[i]); return Math.max(Math.abs(p.x), Math.abs(p.y)); }).sort((x, y) => x - y);
  return { lat, lon, need: d[Math.floor(d.length * 0.95)] ?? 300 };
}

for (const id of ['lat', 'lon']) $(id).addEventListener('change', () => { if (state.source === 'file' || state.source === 'bundle') build(); });

// Bundle: OSM data, terrain grid, origin, extent and settings; restores the exact mesh offline.
async function restoreBundle({ doc, terrain }) {
  const data = parseOSMText(doc.osm.text);
  for (const id of OPT_IDS) {
    if (!(id in (doc.settings ?? {}))) continue;
    const el = $(id), v = doc.settings[id];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
  for (const [id, v] of Object.entries(doc.settings?.traffic ?? {})) {
    const el = TRAFFIC_IDS.includes(id) && $(id);
    if (el) { if (el.type === 'checkbox') el.checked = !!v; else el.value = v; }
  }
  $('half').value = String(doc.half);
  setCenter(doc.origin.lat, doc.origin.lon, doc.countryCode ?? null);
  if (doc.hasBuildings) data.hasBuildings = true;
  await setSource({
    data, raw: doc.osm.text, rawType: doc.osm.type === 'overpass-json' ? 'json' : 'osm',
    dataCenter: doc.dataCenter ?? doc.origin, dataHalf: doc.dataHalf ?? doc.half, source: 'bundle',
  });
  if (terrain) { state.terrain = terrain; state.terrainKey = centerKey(readOpts()); }
  await build();
}

$('btn-save-osm').addEventListener('click', async () => {
  if (!state.raw) return;
  const o = state.opts ?? readOpts();
  try {
    setStatus('Packing bundle ...', 'busy');
    const blob = await makeBundle({
      raw: state.raw, rawType: state.rawType, origin: { lat: o.lat, lon: o.lon }, half: o.half,
      dataCenter: state.dataCenter, dataHalf: state.dataHalf, countryCode: state.countryCode,
      settings: { ...Object.fromEntries(OPT_IDS.map(k => [k, o[k]])), traffic: trafficSettings() },
      terrain: state.terrainUsed ?? null,
      hasBuildings: !!state.data?.hasBuildings,
      attribution: meta().attribution,
    });
    download(blob, `osm_bundle_${o.lat.toFixed(5)}_${o.lon.toFixed(5)}_${o.half}m.osmmesh.json.gz`, 'application/gzip');
    setStatus(`Bundle saved (${(blob.size / 1048576).toFixed(1)} MB${state.terrainUsed ? ', with terrain' : ''}).`);
  } catch (err) { setStatus(`Could not save bundle: ${err.message}`, 'error'); }
});

// ---------- export ----------
function meta() {
  const o = state.opts;
  return {
    generator: 'osm-mesh-generator 0.1',
    origin: { lat: o.lat, lon: o.lon },
    projection: 'Local tangent plane (ENU) at origin, WGS84',
    units: 'metres',
    axes: 'X = east, Y = up, Z = south (glTF Y-up, right-handed)',
    extentHalf: o.half,
    originElevation: state.terrainUsed ? +state.terrainUsed.originElevation.toFixed(2) : null,
    heights: state.terrainUsed ? 'Y is relative to originElevation (metres above sea level, Terrain Tiles)' : 'flat ground at Y = 0',
    attribution: 'Map data © OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright)' +
      (state.terrainUsed ? `; elevation: ${TERRAIN_ATTRIBUTION}` : ''),
    settings: Object.fromEntries(OPT_IDS.map(k => [k, o[k]])),
    districts: districtMeta(state.result?.districts),
    created: new Date().toString(),
  };
}
// District outlines for the GLB root extras: local x / y (north) in metres, 0.1 m precision.
function districtMeta(D) {
  if (!D?.regions?.length) return undefined;
  const arr = a => Array.from(a, v => Math.round(v * 10) / 10);
  return {
    note: 'outer / holes are flat [x0, y0, x1, y1, ...] lists in local metres (x east, y north), clipped to the extent',
    regions: D.regions.map(r => ({ id: r.id, name: r.name, kind: r.kind, level: r.level, place: r.place, adminLevel: r.adminLevel, parent: r.parent,
      approximate: r.approximate, osm: r.osm, rings: r.rings.map(g => ({ outer: arr(g.outer), holes: g.holes.map(arr) })) })),
  };
}
const baseName = () => `osm_roads_${state.opts.lat.toFixed(5)}_${state.opts.lon.toFixed(5)}_${state.opts.half}m`;
$('btn-glb').addEventListener('click', () => exportGLB(viewer, meta(), baseName() + '.glb').catch(e => setStatus(e.message, 'error')));
$('btn-glb-sem').addEventListener('click', () => exportGLB(viewer, meta(), baseName() + '_semantic.glb', { semantic: true }).catch(e => setStatus(e.message, 'error')));
$('btn-glb-inst').addEventListener('click', () => exportGLB(viewer, meta(), baseName() + '_instances.glb', { perFeature: true }).catch(e => setStatus(e.message, 'error')));
$('btn-obj').addEventListener('click', () => exportOBJ(viewer, meta(), baseName() + '.obj'));
$('btn-json').addEventListener('click', async () => exportJSON(await engine.network(meta().origin), baseName() + '_network.json'));
$('btn-png').addEventListener('click', () => {
  fetch(viewer.screenshot()).then(r => r.blob()).then(b => download(b, baseName() + '.png', 'image/png'));
});

// ---------- start ----------
const hp = new URLSearchParams(location.hash.slice(1));
if (hp.has('lat') && hp.has('lon')) {
  setCenter(+hp.get('lat'), +hp.get('lon'), null);
  if (hp.has('half')) $('half').value = hp.get('half');
  run();
}
