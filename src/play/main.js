// Free roam: walk the generated world, take over vehicles from the traffic and drive them,
// with a top-down chase camera. Reuses the generator, traffic simulation and renderer.

import * as THREE from 'three';
import { Viewer } from '../viewer.js';
import { Engine } from '../engine.js';
import { DEFAULTS } from '../generator.js';
import { TrafficSim, VEHICLE_TYPES } from '../traffic/sim.js';
import { TrafficView } from '../traffic/view.js';
import { WorldGrid } from './world.js';
import { Player, obbPush } from './player.js';
import { geocode, parseLatLon } from '../geocode.js';
import { fetchOverpass, parseOSMText } from '../osm.js';
import { createProjection, bboxAround } from '../geo.js';
import { loadTerrain, HeightGrid } from '../terrain.js';
import { readInput } from '../bundle.js';
import { PRESET_ORDER, PRESET_LABEL, dayOfYear, formatClock } from '../lighting.js';
import { districtIdAt, districtChain } from '../districts.js';

const $ = id => document.getElementById(id);
const viewer = new Viewer($('view'));
viewer.controls.enabled = false;
viewer.controls.update = () => {};
viewer.camera.fov = 42;
viewer.camera.up.set(0, 0, -1);     // north up on screen when looking straight down
const tview = new TrafficView(viewer);
// Ground ring that marks the player from above.
const ring = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.95, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffb000, transparent: true, opacity: 0.85, depthWrite: false, toneMapped: false }));
ring.renderOrder = 5;
ring.visible = false;
viewer.scene.add(ring);
const engine = new Engine({ onProgress: t => setStatus(t) });

const game = {
  result: null, world: null, sim: null, player: null, parked: [], leftHand: false,
  half: 300, camH: 40, zoom: 1, tilt: false, paused: false, semantic: false, running: false,
  minimap: null, mapScale: 1, last: performance.now(), time: 'day', retro: false, view: null, weatherName: 'clear',
};
window.__game = game;   // for automated tests
window.__viewer = viewer;

function setStatus(msg, kind = '') { const s = $('status'); s.textContent = msg; s.className = kind; }
let flashTimer;
function flash(msg) { const f = $('flash'); f.textContent = msg; f.hidden = false; clearTimeout(flashTimer); flashTimer = setTimeout(() => (f.hidden = true), 1800); }

// ---------- loading ----------
async function buildWorld({ raw, hasBuildings, opts, terrain, traffic, view }) {
  game.time = view?.time ?? $('startTime').value;
  game.retro = view?.retro ?? $('startRetro').checked;
  game.view = view ?? null;
  game.weatherName = view ? 'custom' : $('startWeather').value;
  setStatus('Building the world ...');
  await engine.setData({ raw, hasBuildings });
  const result = await engine.build(opts, terrain ?? null);
  if (!result) return;
  start(result, opts, traffic ?? {});
}

function start(result, opts, traffic) {
  game.result = result;
  game.half = opts.half;
  game.leftHand = !!result.traffic?.leftHand;
  viewer.setResult(result, opts.half);
  viewer.setColorMode(game.semantic ? 'semantic' : 'realistic');
  viewer.setShadows(false);
  tview.setColorMode(game.semantic ? 'semantic' : 'realistic');
  // The clock runs at one minute per second unless the generator page handed over its own.
  const v = game.view, d = new Date();
  const doy = v?.doy ?? dayOfYear(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 12)));
  viewer.setClock({ lat: opts.lat, doy, rate: v?.rate || 1 / 60 });
  viewer.setClock({ hour: v?.hour ?? viewer.presetHour(game.time) });
  if (v) viewer.setWeather({ rain: v.rain ?? 0, fog: v.fog ?? 0, puddles: v.puddles ?? 0, wet: v.wet ?? 0 });
  else setWeatherPreset(game.weatherName, true);
  viewer.focus = camTarget;
  viewer.onLighting = () => tview.setNight(viewer.night);
  applyLook();
  game.districts = result.districts ?? null;
  game.district = null;
  tview.setGraph(result.traffic);
  game.world = new WorldGrid(result.meshes, opts.half, result.objects);
  const T = result.traffic;
  game.sim = T && T.paths.length ? new TrafficSim(T, {
    seed: +traffic.tSeed || 1, vehicleDensity: traffic.tVehDens != null ? +traffic.tVehDens : 1,
    pedDensity: traffic.tPedDens != null ? +traffic.tPedDens : 1, jaywalk: traffic.tJay ?? true, warmup: 20,
  }) : null;
  // Start on the sidewalk closest to the origin.
  let sx = 0, sy = 0, best = Infinity;
  const N = T?.ped.nodes ?? [];
  for (let i = 0; i < N.length; i += 3) { const d = Math.hypot(N[i], N[i + 1]); if (d < best) { best = d; sx = N[i]; sy = N[i + 1]; } }
  game.player = new Player(game.world, sx, sy, Math.PI / 2);
  // Parked cars from the generator become vehicles you can take over; their static meshes
  // are hidden. Cars at the curb stay out of the simulation's obstacle list (they stand in
  // parking bands, off the lanes) until the player has moved one.
  game.parked = (result.objects?.parked ?? []).map((q, i) => ({
    id: -1000 - i, type: q.type, ty: VEHICLE_TYPES[q.type], L: q.L, W: q.W, H: q.H, color: q.color,
    x: q.x, y: q.y, h: q.h, yaw: q.yaw, px: q.x, py: q.y, ph: q.h, pyaw: q.yaw, pitch: 0, ppitch: 0,
    v: 0, a: 0, out: 0, brake: 0, lightsOff: true, curb: true,
  }));
  viewer.setGroupVisible('car', false);
  game.camH = 40;
  buildMinimap();
  $('start').hidden = true;
  for (const id of ['hud', 'minimap', 'keys', 'clock']) $(id).hidden = false;
  game.running = true;
  flash('Walk to a car and press E to take it over.');
}

// Handoff from the generator page: it posts the loaded data once we are ready.
if (location.hash.includes('handoff') && window.opener) {
  setStatus('Waiting for the generator page ...');
  window.addEventListener('message', e => {
    if (e.origin !== location.origin || e.source !== window.opener || e.data?.type !== 'osm-mesh-handoff') return;
    const d = e.data;
    const terrain = d.terrain ? new HeightGrid(d.terrain.x0, d.terrain.step, d.terrain.n, d.terrain.data, d.terrain.originElevation) : null;
    buildWorld({ raw: d.raw, hasBuildings: d.hasBuildings, opts: d.opts, terrain, traffic: d.traffic, view: d.view }).catch(err => setStatus(`Failed: ${err.message}`, 'error'));
  });
  window.opener.postMessage({ type: 'osm-mesh-play-ready' }, location.origin);
}

$('start-form').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('q').value.trim();
  try {
    let ll = parseLatLon(q), cc = null;
    if (!ll) {
      setStatus('Searching ...');
      const res = await geocode(q, { lang: navigator.language });
      if (!res.length) { setStatus('No results.', 'error'); return; }
      ll = res[0]; cc = res[0].countryCode;
      $('q').value = res[0].name;
    }
    const half = +$('half').value;
    const proj = createProjection(ll.lat, ll.lon);
    setStatus('Querying Overpass ...');
    const res = await fetchOverpass(bboxAround(proj, half), { onStatus: m => setStatus(m), buildings: true });
    let terrain = null;
    if ($('terrain').checked) {
      try { terrain = await loadTerrain(proj, half, { onStatus: m => setStatus(m) }); }
      catch (err) { setStatus(`Terrain unavailable (${err.message}), flat ground.`); }
    }
    await buildWorld({ raw: res.raw, hasBuildings: true, opts: { ...DEFAULTS, lat: ll.lat, lon: ll.lon, half, countryCode: cc }, terrain });
  } catch (err) { setStatus(`Failed: ${err.message}`, 'error'); }
});

$('file').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    setStatus(`Reading ${file.name} ...`);
    const input = await readInput(await file.arrayBuffer());
    if (input.kind === 'bundle') {
      const d = input.doc;
      const opts = { ...DEFAULTS, ...d.settings, lat: d.origin.lat, lon: d.origin.lon, half: d.half, countryCode: d.countryCode ?? null };
      delete opts.traffic;
      await buildWorld({ raw: d.osm.text, hasBuildings: !!d.hasBuildings, opts, terrain: input.terrain, traffic: d.settings?.traffic });
      return;
    }
    const data = parseOSMText(input.text);
    if (!data.nodes.size) throw new Error('No nodes found');
    const { lat, lon, need } = dataExtent(data);
    const half = Math.min(500, Math.max(150, Math.round(need)));
    await buildWorld({ raw: input.text, hasBuildings: !!data.hasBuildings, opts: { ...DEFAULTS, lat, lon, half, terrain: false } });
  } catch (err) { setStatus(`Could not load file: ${err.message}`, 'error'); }
});

function dataExtent(data) {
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

// ---------- input ----------
const keys = { up: false, down: false, left: false, right: false, run: false, brake: false };
const MAP = { KeyW: 'up', ArrowUp: 'up', KeyS: 'down', ArrowDown: 'down', KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right', ShiftLeft: 'run', ShiftRight: 'run', Space: 'brake' };
window.addEventListener('keydown', e => {
  if (!game.running || e.target.closest?.('input, select')) return;
  const k = MAP[e.code];
  if (k) { keys[k] = true; e.preventDefault(); return; }
  if (e.repeat) return;
  if (e.code === 'KeyE' || e.code === 'KeyF' || e.code === 'Enter') { toggleVehicle(); e.preventDefault(); }
  else if (e.code === 'KeyT') game.tilt = !game.tilt;
  else if (e.code === 'KeyC') setColours(!game.semantic);
  else if (e.code === 'KeyM') $('minimap').hidden = !$('minimap').hidden;
  else if (e.code === 'KeyP') { game.paused = !game.paused; flash(game.paused ? 'Traffic paused' : 'Traffic running'); }
  else if (e.code === 'KeyH') $('keys').hidden = !$('keys').hidden;
  else if (e.code === 'KeyN') {
    // Next preset after the current clock time, reached by running the clock forward.
    const h = viewer.clock.hour, next = PRESET_ORDER.map(n => [n, ((viewer.presetHour(n) - h) % 24 + 24) % 24]).filter(x => x[1] > 0.2).sort((a, b) => a[1] - b[1])[0];
    game.time = next[0]; viewer.animateTo(viewer.presetHour(next[0])); flash(PRESET_LABEL[next[0]]);
  }
  else if (e.code === 'Comma' || e.code === 'Period') viewer.animateTo(viewer.clock.hour + (e.code === 'Comma' ? -1 : 1), { dur: 0.8, dir: 'shortest' });
  else if (e.code === 'KeyG') { const i = WEATHER_ORDER.indexOf(game.weatherName); setWeatherPreset(WEATHER_ORDER[(i + 1) % WEATHER_ORDER.length]); }
  else if (e.code === 'KeyR') { game.retro = !game.retro; applyLook(); flash(game.retro ? 'Retro pixel style' : 'Standard style'); }
  else if (e.code === 'KeyV') { game.hideTrees = !game.hideTrees; viewer.setGroupVisible('vegetation', !game.hideTrees); flash(game.hideTrees ? 'Trees hidden' : 'Trees shown'); }
  else if (e.code === 'Equal' || e.code === 'NumpadAdd' || e.key === '+') game.zoom = Math.max(0.35, game.zoom / 1.2);
  else if (e.code === 'Minus' || e.code === 'NumpadSubtract' || e.key === '-') game.zoom = Math.min(3, game.zoom * 1.2);
});
window.addEventListener('keyup', e => { const k = MAP[e.code]; if (k) keys[k] = false; });
window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
$('view').addEventListener('wheel', e => { e.preventDefault(); game.zoom = Math.min(3, Math.max(0.35, game.zoom * Math.exp(e.deltaY * 0.001))); }, { passive: false });

// Render style; the clock and the weather live in the viewer.
function applyLook() {
  tview.setNight(viewer.night);
  viewer.setRetro(game.retro, 3);
}
const WEATHER_ORDER = ['clear', 'fog', 'rain', 'storm'];
const WEATHER = { clear: { rain: 0, fog: 0, label: 'Clear' }, fog: { rain: 0, fog: 0.75, label: 'Fog' }, rain: { rain: 0.45, fog: 0.1, label: 'Rain' }, storm: { rain: 1, fog: 0.25, label: 'Heavy rain' } };
function setWeatherPreset(name, quiet = false) {
  const w = WEATHER[name] ?? WEATHER.clear;
  game.weatherName = WEATHER[name] ? name : 'clear';
  viewer.setWeather({ rain: w.rain, fog: w.fog });
  if (!quiet) flash(w.label);
}

function setColours(semantic) {
  game.semantic = semantic;
  viewer.setColorMode(semantic ? 'semantic' : 'realistic');
  tview.setColorMode(semantic ? 'semantic' : 'realistic');
}

// Distance from a point to a vehicle outline.
function distToVehicle(x, y, v) {
  const c = Math.cos(v.yaw), s = Math.sin(v.yaw);
  const dx = x - v.x, dy = y - v.y;
  const a = dx * c + dy * s, b = -dx * s + dy * c;
  const ea = Math.max(0, Math.abs(a) - v.L / 2), eb = Math.max(0, Math.abs(b) - v.W / 2);
  return Math.hypot(ea, eb);
}
function nearestVehicle(maxD) {
  const p = game.player;
  let best = null, bd = maxD;
  for (const v of [...(game.sim?.vehicles ?? []), ...game.parked]) {
    if (Math.abs(v.x - p.x) > 20 || Math.abs(v.y - p.y) > 20 || Math.abs(v.h - p.h) > 2.5) continue;
    const d = distToVehicle(p.x, p.y, v);
    if (d < bd) { bd = d; best = v; }
  }
  return best;
}
function toggleVehicle() {
  const p = game.player;
  if (p.mode === 'foot') {
    const v = nearestVehicle(2.2);
    if (!v) { flash('No vehicle within reach.'); return; }
    if (game.parked.includes(v)) game.parked.splice(game.parked.indexOf(v), 1);
    else game.sim.removeVehicle(v);
    v.out = 0; v.brake = 0; v.lightsOff = false;
    p.enter(v);
    flash(`Driving a ${v.type}.`);
  } else {
    if (p.speed > 4) { flash('Slow down to get out.'); return; }
    const car = p.exit(game.leftHand);
    if (!car) { flash('No room to get out here.'); return; }
    car.lightsOff = true;
    car.curb = false;
    game.parked.push(car);
  }
}

// ---------- frame ----------
const asBox = v => ({ x: v.x, y: v.y, h: v.h, yaw: v.yaw, L: v.L, W: v.W });
viewer.onTick = () => {
  const now = performance.now();
  const dt = Math.min(0.1, (now - game.last) / 1000);
  game.last = now;
  if (!game.running) return;
  const p = game.player, sim = game.sim;
  const others = [];
  for (const v of sim?.vehicles ?? []) if (Math.abs(v.x - p.x) < 25 && Math.abs(v.y - p.y) < 25) others.push(asBox(v));
  for (const v of game.parked) if (Math.abs(v.x - p.x) < 25 && Math.abs(v.y - p.y) < 25) others.push(asBox(v));
  // Substeps keep collisions solid at low frame rates.
  const steps = Math.ceil(dt / 0.02);
  for (let i = 0; i < steps; i++) p.update(dt / steps, keys, others);
  if (sim) {
    sim.external = [p.obstacle(), ...game.parked.filter(v => !v.curb).map(asBox)];
    if (!game.paused) sim.step(dt);
    dodge(dt);
  }
  const near = v => Math.abs(v.x - p.x) < 220 && Math.abs(v.y - p.y) < 220;
  const extra = { vehicles: [...game.parked.filter(near), ...(p.mode === 'car' ? [p.car] : [])], peds: p.mode === 'foot' ? [p.ped] : [] };
  tview.update(sim, sim && !game.paused ? sim.alpha : 1, extra);
  ring.visible = p.mode === 'foot' && !game.semantic;
  ring.position.set(p.x, p.h + 0.04, -p.y);
  updateCamera(dt);
  p.wet = viewer.weather.wet;
  updateHud();
  updateDistrict();
  drawMinimap();
};

// Pedestrians step aside when the player's vehicle comes at them; a hit stops the vehicle.
function dodge(dt) {
  const p = game.player, sim = game.sim;
  const car = p.mode === 'car' ? p.car : null;
  for (const q of sim.peds) {
    if (q.seat && (q.state === 3 || q.state === 4)) continue;   // sitting or waiting at a stop
    let tx = 0, ty = 0;
    if (car && Math.abs(q.x - p.x) < 16 && Math.abs(q.y - p.y) < 16) {
      const vx = p.vx, vy = p.vy, sp = Math.hypot(vx, vy);
      const rx = q.x + (q.ox ?? 0) - p.x, ry = q.y + (q.oy ?? 0) - p.y;
      if (sp > 1) {
        const ux = vx / sp, uy = vy / sp;
        const along = rx * ux + ry * uy, side = -rx * uy + ry * ux;
        const clear = car.W / 2 + 1.1;
        if (along > -car.L / 2 && along < sp * 1.3 + car.L && Math.abs(side) < clear) {
          const s = side >= 0 ? 1 : -1, push = clear - Math.abs(side) + 0.2;
          tx = (q.ox ?? 0) - uy * s * push; ty = (q.oy ?? 0) + ux * s * push;
        }
      }
      if (distToVehicle(q.x + (q.ox ?? 0), q.y + (q.oy ?? 0), car) < 0.25) { p.vx *= 0.4; p.vy *= 0.4; p.bump = 0; }
    }
    const k = Math.min(1, dt * (tx || ty ? 6 : 1.2));
    q.ox = (q.ox ?? 0) + ((tx || ty ? tx : 0) - (q.ox ?? 0)) * k;
    q.oy = (q.oy ?? 0) + ((tx || ty ? ty : 0) - (q.oy ?? 0)) * k;
  }
}

const camTarget = new THREE.Vector3();
function updateCamera(dt) {
  const p = game.player, cam = viewer.camera;
  const sp = p.speed;
  const want = (p.mode === 'car' ? 46 + sp * 1.7 : 32) * game.zoom;
  game.camH += (want - game.camH) * Math.min(1, dt * 1.5);
  // Look ahead in the direction of travel.
  const ax = p.mode === 'car' ? Math.max(-25, Math.min(25, p.vx * 0.7)) : 0;
  const ay = p.mode === 'car' ? Math.max(-25, Math.min(25, p.vy * 0.7)) : 0;
  game.look ??= { x: 0, y: 0 };
  game.look.x += (ax - game.look.x) * Math.min(1, dt * 2);
  game.look.y += (ay - game.look.y) * Math.min(1, dt * 2);
  const tx = p.x + game.look.x, ty = p.y + game.look.y;
  camTarget.set(tx, p.h, -ty);
  if (game.tilt) {
    cam.up.set(0, 1, 0);
    cam.position.set(tx, p.h + game.camH * 0.82, -ty + game.camH * 0.55);
  } else {
    cam.up.set(0, 0, -1);
    cam.position.set(tx, p.h + game.camH, -ty + 0.01);
  }
  cam.lookAt(camTarget);
}

let hudAt = 0;
function updateHud() {
  const now = performance.now();
  if (now - hudAt < 100) return;
  hudAt = now;
  const W = viewer.weather;
  $('clockTime').textContent = formatClock(viewer.clock.hour);
  $('clockWx').textContent = W.rain > 0.6 ? 'heavy rain' : W.rain > 0.02 ? 'rain' : W.fog > 0.3 ? 'fog' : W.puddles > 0.01 ? 'wet' : '';
  const p = game.player;
  if (p.mode === 'car') {
    $('mode').textContent = `Driving · ${p.car.type}`;
    $('speed').innerHTML = `${Math.round(p.speed * 3.6)}<small>km/h</small>`;
    $('hint').textContent = p.speed > 4 ? '' : 'E to get out';
  } else {
    $('mode').textContent = 'On foot';
    $('speed').innerHTML = '';
    const v = nearestVehicle(2.2);
    $('hint').textContent = v ? `E to take over this ${v.type}` : '';
  }
}

// ---------- minimap ----------
function buildMinimap() {
  const { world, result } = game;
  const half = game.half;
  const S = Math.min(2048, Math.ceil(half * 2 * 1.6));
  const k = S / (2 * half);
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#26302a';
  ctx.fillRect(0, 0, S, S);
  // Buildings from the blocking grid.
  const n = world.n, img = ctx.createImageData(n, n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const o = ((n - 1 - j) * n + i) * 4, b = world.block[j * n + i] > -Infinity;
    img.data[o] = b ? 92 : 0; img.data[o + 1] = b ? 92 : 0; img.data[o + 2] = b ? 98 : 0; img.data[o + 3] = b ? 255 : 0;
  }
  const tmp = document.createElement('canvas');
  tmp.width = tmp.height = n;
  tmp.getContext('2d').putImageData(img, 0, 0);
  const X = x => (x + half) * k, Y = y => (half - y) * k;
  // Land use, land cover and water from the generated surfaces.
  const AREA = { lu_urban: '#42423f', lu_residential: '#4a4944', lu_military: '#46473e', lu_education: '#4b4a45', lu_civic: '#4d4b46', lu_industrial: '#4d4a46',
    lu_railway: '#4b4540', lu_commercial: '#55504a', lu_retail: '#58504b', grass: '#35532c', forest_floor: '#24401f', farmland: '#4a4330',
    sand: '#6f6648', pitch: '#2f5f2a', playground: '#5d5240', road: '#4a4d52', water: '#2c5f86', sea: '#1f4f78' };
  for (const group of ['landuse', 'landuse_paved', 'landcover', 'parking_lot', 'water']) {
    for (const m of result.meshes) {
      if (m.group !== group || !AREA[m.material]) continue;
      const P = m.positions, I = m.indices;
      ctx.fillStyle = AREA[m.material];
      ctx.beginPath();
      for (let t = 0; t < I.length; t += 3) {
        const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
        ctx.moveTo(X(P[a]), Y(-P[a + 2])); ctx.lineTo(X(P[b]), Y(-P[b + 2])); ctx.lineTo(X(P[c]), Y(-P[c + 2])); ctx.closePath();
      }
      ctx.fill();
    }
  }
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tmp, 0, 0, S, S);
  const T = result.traffic;
  if (T) {
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = '#7d858d'; ctx.lineWidth = Math.max(1, 1.4 * k);
    for (const l of T.ped.links) {
      ctx.beginPath();
      for (let i = 0; i < l.pts.length; i += 3) (i ? ctx.lineTo : ctx.moveTo).call(ctx, X(l.pts[i]), Y(l.pts[i + 1]));
      ctx.stroke();
    }
    ctx.strokeStyle = '#cfd3d6'; ctx.lineWidth = Math.max(2, 3.6 * k);
    for (const P of T.paths) {
      ctx.beginPath();
      for (let i = 0; i < P.pts.length; i += 3) (i ? ctx.lineTo : ctx.moveTo).call(ctx, X(P.pts[i]), Y(P.pts[i + 1]));
      ctx.stroke();
    }
  }
  // District borders and names.
  const D = result.districts;
  if (D) {
    ctx.setLineDash([6, 5]);
    for (const L of D.lines) {
      const coarse = D.regions[L.id].level < 9;
      ctx.strokeStyle = coarse ? 'rgba(255,210,58,0.8)' : 'rgba(255,79,216,0.7)'; ctx.lineWidth = coarse ? 3 : 2;
      ctx.beginPath();
      for (let i = 0; i < L.pts.length; i += 3) (i ? ctx.lineTo : ctx.moveTo).call(ctx, X(L.pts[i]), Y(L.pts[i + 1]));
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.font = `700 ${Math.round(18 * Math.max(1, k))}px Arial, sans-serif`; ctx.textAlign = 'center'; ctx.lineWidth = 4;
    for (const r of D.regions) {
      if (!r.cells) continue;
      ctx.strokeStyle = 'rgba(0,0,0,0.7)'; ctx.strokeText(r.name.toUpperCase(), X(r.label.x), Y(r.label.y));
      ctx.fillStyle = '#f0e6f0'; ctx.fillText(r.name.toUpperCase(), X(r.label.x), Y(r.label.y));
    }
  }
  game.minimap = cv; game.mapScale = k;
}

// District banner when the player stays in a new district for a moment.
let distAt = 0, distCand = -2, distSince = 0, bannerTimer = 0;
function updateDistrict() {
  const D = game.districts, p = game.player;
  if (!D) return;
  const now = performance.now();
  if (now - distAt < 250) return;
  distAt = now;
  const id = districtIdAt(D, p.x, p.y);
  if (id !== distCand) { distCand = id; distSince = now; }
  if (id === game.district || now - distSince < (game.district == null ? 0 : 900)) return;
  game.district = id;
  const chain = id >= 0 ? districtChain(D, id) : [];
  $('hudDistrict').textContent = chain.join(', ');
  if (!chain.length) return;
  $('districtName').textContent = chain[0];
  $('districtParent').textContent = [...chain.slice(1), D.regions[id].approximate ? 'approximate' : ''].filter(Boolean).join(' · ');
  const el = $('district');
  el.hidden = false; el.classList.remove('fade');
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => el.classList.add('fade'), 2600);
}
function drawMinimap() {
  const el = $('minimap');
  if (el.hidden || !game.minimap) return;
  const ctx = el.getContext('2d'), W = el.width, k = game.mapScale, half = game.half;
  const p = game.player;
  const view = 260 * k;            // 260 m across
  const cx = (p.x + half) * k, cy = (half - p.y) * k;
  ctx.fillStyle = '#1b211d';
  ctx.fillRect(0, 0, W, W);
  ctx.drawImage(game.minimap, cx - view / 2, cy - view / 2, view, view, 0, 0, W, W);
  const s = W / view;
  const dot = (x, y, col, r) => { ctx.fillStyle = col; ctx.beginPath(); ctx.arc(W / 2 + ((x + half) * k - cx) * s, W / 2 + ((half - y) * k - cy) * s, r, 0, 7); ctx.fill(); };
  for (const v of game.sim?.vehicles ?? []) if (Math.abs(v.x - p.x) < 140 && Math.abs(v.y - p.y) < 140) dot(v.x, v.y, '#5aa0ff', 2.2);
  for (const v of game.parked) if (!v.curb || (Math.abs(v.x - p.x) < 140 && Math.abs(v.y - p.y) < 140)) dot(v.x, v.y, v.curb ? '#8d939a' : '#ffd166', v.curb ? 1.6 : 2.6);
  // Player arrow (north up).
  ctx.save();
  ctx.translate(W / 2, W / 2);
  ctx.rotate(-p.yaw);
  ctx.fillStyle = '#ff7a1a'; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(9, 0); ctx.lineTo(-6, 6); ctx.lineTo(-3, 0); ctx.lineTo(-6, -6); ctx.closePath();
  ctx.fill(); ctx.stroke();
  ctx.restore();
}
