// Free roam: walk the generated world, take over vehicles from the traffic and drive them,
// with a top-down chase camera. Reuses the generator, traffic simulation and renderer.

import * as THREE from 'three';
import { Viewer } from '../viewer.js';
import { Engine } from '../engine.js';
import { DEFAULTS } from '../generator.js';
import { TrafficSim, VEHICLE_TYPES, CAR_COLOURS } from '../traffic/sim.js';
import { TrafficView } from '../traffic/view.js';
import { WorldGrid } from './world.js';
import { Player, obbPush } from './player.js';
import { geocode, parseLatLon } from '../geocode.js';
import { fetchOverpass, parseOSMText, readBytes, fileExtent } from '../osm.js';
import { createProjection, bboxAround } from '../geo.js';
import { loadTerrain, HeightGrid } from '../terrain.js';
import { readInput } from '../bundle.js';
import { PRESET_ORDER, PRESET_LABEL, dayOfYear, formatClock } from '../lighting.js';
import { districtIdAt, districtChain } from '../districts.js';
import { NavGrid } from './nav.js';
import { Effects, Blood } from './fx.js';
import { GamepadInput } from './gamepad.js';
import { Dialog } from './dialog.js';
import { Jobs } from './jobs.js';
import { Classic, maxHp } from './classic.js';
import { TouchControls } from './touch.js';

const $ = id => document.getElementById(id);
const viewer = new Viewer($('view'));
viewer.controls.enabled = false;
viewer.pickable = false;          // a click fires (or does nothing); it never selects
viewer.controls.update = () => {};
viewer.camera.fov = 42;
viewer.camera.up.set(0, 0, -1);     // north up on screen when looking straight down
const tview = new TrafficView(viewer);
// Ground ring that marks the player from above.
const ring = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.95, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffb000, transparent: true, opacity: 0.85, depthWrite: false, depthTest: false, toneMapped: false }));   // seen through roofs and passages
ring.renderOrder = 5;
ring.visible = false;
viewer.scene.add(ring);
const engine = new Engine({ onProgress: t => setStatus(t) });

const game = {
  result: null, world: null, sim: null, player: null, parked: [], leftHand: false,
  half: 300, camH: 40, zoom: 1, tilt: false, paused: false, semantic: false, running: false,
  minimap: null, mapScale: 1, last: performance.now(), time: 'day', retro: false, view: null, weatherName: 'clear',
  money: 0, jobs: null, classic: null, nav: null, fx: null, fading: [], fallen: [], knocked: 0, coasting: [], classicStart: false, shadows: true, touch: false, trafficR: 250, controls: 'standard',
};
window.__game = game;   // for automated tests
window.__viewer = viewer;

function setStatus(msg, kind = '') { const s = $('status'); s.textContent = msg; s.className = kind; }
// Status messages are not shown (no hint or control boxes); what matters in the game comes
// through the dialog box (say). Kept as a no-op so the game's many call sites stay simple.
function flash() {}
// The dialog box at the bottom (callers, tips; src/play/dialog.js).
const dialog = new Dialog($('dialog'));
game.dialog = dialog;
function say(lines, opts) { dialog.say(lines, opts); }
// Large centred message (job briefings, results, arrests).
let bannerTimer2;
function banner(title, sub = '', kind = '') {
  const b = $('banner');
  $('bannerTitle').textContent = title; $('bannerSub').textContent = sub;
  b.className = kind; b.hidden = false;
  clearTimeout(bannerTimer2);
  bannerTimer2 = setTimeout(() => (b.hidden = true), Math.max(2600, sub.length * 60));
}

// Tile size for chunked meshes (?chunk=0 draws whole meshes, for comparison).
const CHUNK = (() => { const q = new URLSearchParams(location.search).get('chunk'); return q != null && Number.isFinite(+q) ? +q : 160; })();

// Traffic is simulated within this radius of the view (0: the whole map). Kept between visits.
const TRAFFIC_R = [150, 250, 400, 600, 0];
{
  const saved = Number(localStorage.getItem('osmTrafficRadius') ?? 250);
  $('startTraffic').value = String(TRAFFIC_R.includes(saved) ? saved : 250);
  $('startTraffic').addEventListener('change', () => localStorage.setItem('osmTrafficRadius', $('startTraffic').value));
}
function setTrafficRadius(R) {
  game.trafficR = R;
  localStorage.setItem('osmTrafficRadius', String(R));
  $('startTraffic').value = String(R);
  const sim = game.sim;
  if (!sim) return;
  if (R > 0) sim.setFocus(camTarget.x, -camTarget.z, R, 0);
  else { sim.setFocus(0); sim.seedVehicles(); sim.seedPeds(); }
  flash(R > 0 ? `Traffic simulated ${R} m around you` : 'Traffic simulated on the whole map');
}

// ---------- mouse aim (standard controls) ----------
// Desktop: the character faces the crosshair and W A S D move on screen (north up), so
// aiming is pointing; a click fires and the tank's turret follows. 'turn': A / D turn and
// W / S walk, as before. Touch devices use the stick (touch.js) either way.
const aim = { x: 0, y: 0, has: false, world: null, firing: false };
const aimRay = new THREE.Raycaster(), aimPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), aimHit = new THREE.Vector3(), aimNdc = new THREE.Vector2();
const wrapA = a => Math.atan2(Math.sin(a), Math.cos(a));
{
  const saved = localStorage.getItem('osmControls');
  if (saved === 'standard' || saved === 'turn') $('startControls').value = saved;
  $('startControls').addEventListener('change', () => localStorage.setItem('osmControls', $('startControls').value));
}
function setControls(mode, quiet = false) {
  game.controls = mode;
  localStorage.setItem('osmControls', mode);
  $('startControls').value = mode;
  const std = mode === 'standard';
  if (game.classic) { game.classic.aim = null; game.classic.turret = 0; }
  updateAimUI();
  if (!quiet) flash(std ? 'Controls: mouse aim' : 'Controls: turn and walk');
}
const aimOn = () => game.running && game.controls === 'standard' && !game.touch && !pad.active;
function updateAimUI() {
  const on = aimOn(), p = game.player, c = $('crosshair');
  document.body.classList.toggle('aiming', on);
  c.hidden = !(on && aim.has);
  c.classList.toggle('armed', !!game.classic?.on && (p?.mode === 'foot' || p?.car?.type === 'tank'));
  c.classList.toggle('driving', p?.mode === 'car' && p.car.type !== 'tank');
}
$('view').addEventListener('pointermove', e => {
  if (e.pointerType !== 'mouse') return;
  aim.x = e.clientX; aim.y = e.clientY; aim.has = true;
  const c = $('crosshair');
  c.style.left = `${e.clientX}px`; c.style.top = `${e.clientY}px`;
  if (c.hidden && aimOn()) updateAimUI();
});
$('view').addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') { aim.has = false; aim.firing = false; updateAimUI(); } });
$('view').addEventListener('pointerdown', e => {
  if (e.pointerType !== 'mouse' || e.button !== 0 || !aimOn()) return;
  aim.firing = true;
  if (!game.classic?.frozen) game.classic?.fire();
});
window.addEventListener('pointerup', e => { if (e.button === 0) aim.firing = false; });
$('view').addEventListener('contextmenu', e => { if (aimOn()) e.preventDefault(); });
// The crosshair's point on a level plane at chest height.
function updateAim(p) {
  if (!aim.has) return;
  const r = viewer.renderer.domElement.getBoundingClientRect();
  aimNdc.set(((aim.x - r.left) / r.width) * 2 - 1, -((aim.y - r.top) / r.height) * 2 + 1);
  aimRay.setFromCamera(aimNdc, viewer.camera);
  aimPlane.constant = -(p.h + 1.0);
  if (aimRay.ray.intersectPlane(aimPlane, aimHit)) aim.world = { x: aimHit.x, y: -aimHit.z };
}
function aimKeys(p) {
  if (p.mode !== 'foot') return keys;          // vehicles drive as before
  const k = { up: false, down: false, left: false, right: false, run: keys.run, brake: keys.brake };
  if (aim.world && Math.hypot(aim.world.x - p.x, aim.world.y - p.y) > 0.3) { k.face = Math.atan2(aim.world.y - p.y, aim.world.x - p.x); k.snap = true; }
  const mx = (keys.right ? 1 : 0) - (keys.left ? 1 : 0), my = (keys.up ? 1 : 0) - (keys.down ? 1 : 0);
  if (mx || my) { const l = Math.hypot(mx, my); k.move = { x: mx / l, y: my / l }; }
  return k;
}

// Blood and splatter: off by default, kept between visits.
{
  const b = $('startBlood');
  b.checked = localStorage.getItem('osmBlood') === '1';
  b.addEventListener('change', () => localStorage.setItem('osmBlood', b.checked ? '1' : '0'));
}
function setBlood(on) {
  game.blood = on;
  $('startBlood').checked = on;
  localStorage.setItem('osmBlood', on ? '1' : '0');
  game.gore?.setVisible(on);
}
// A vehicle driven through a fresh pool prints red tyre marks for about 15 m, fading out.
function bloodyTyres(dt) {
  const p = game.player;
  if (p.mode !== 'car') return;
  const c = p.car;
  if (p.speed > 0.8 && game.gore.nearPool(p.x, p.y, Math.max(1.6, c.W * 0.8))) c.bloodyM = 15;
  if (!(c.bloodyM > 0) || p.speed < 0.5) return;
  c.trackAcc = (c.trackAcc ?? 0) + p.speed * dt;
  const cx = Math.cos(p.yaw), cy = Math.sin(p.yaw), back = c.L / 2 - 0.7, side = c.W / 2 - 0.25;
  while (c.trackAcc > 0.7 && c.bloodyM > 0) {
    c.trackAcc -= 0.7; c.bloodyM -= 0.7;
    for (const s of [-1, 1]) {
      const x = p.x - cx * back - cy * side * s, y = p.y - cy * back + cx * side * s;
      game.gore.track(x, y, game.gore.groundAt(x, y, p.h), p.yaw, 0.9 * Math.max(0, c.bloodyM / 15));
    }
  }
}

// ---------- knocked-down poles ----------
// A lamp post or sign post run over (or blown away): its triangles leave the static meshes and
// topple as one piece along the hit, slide a little and lie in the street for FALLEN_LIFE s;
// a lamp goes dark. The pole no longer blocks anything (see WorldGrid.knockDown).
const FALLEN_LIFE = 120, FALLEN_MAX = 80;
const _axis = new THREE.Vector3();
function knockVisual(k) {
  const lamp = k.kind === 'lamp';
  const grp = viewer.detachFeature(k.f, k.x, k.y, k.h, lamp ? 2.0 : 1.2);
  if (lamp) viewer.lampOff(k.lamp);
  game.knocked = (game.knocked ?? 0) + 1;
  game.fx.smoke(k.x, k.y, k.h + 0.4, 0.35, 1.2);
  if (lamp && viewer.night > 0.1) game.fx.flash(k.x, k.y, k.h + k.H, 0.6);
  if (!grp) return;
  const sp = Math.max(k.speed, 2), L = Math.hypot(k.vx, k.vy) || 1, dx = k.vx / L, dy = k.vy / L;
  game.fallen.push({ grp, x: k.x, y: k.y, h: k.h, H: Math.max(1.5, k.H), dx, dy,
    axis: new THREE.Vector3(-dy, 0, -dx),          // tips toward (dx, dy) about this horizontal axis
    th: 0, om: Math.min(3.2, (sp / k.H) * 0.9), slide: 0, sv: Math.min(6, sp * 0.3), t: 0, rest: false });
  while (game.fallen.length > FALLEN_MAX) dropFallen(0);
}
function dropFallen(i) {
  const f = game.fallen[i];
  viewer.scene.remove(f.grp);
  f.grp.traverse(o => o.geometry?.dispose());
  game.fallen.splice(i, 1);
}
function updateFallen(dt) {
  const LIE = Math.PI / 2 - 0.04;
  for (let i = game.fallen.length - 1; i >= 0; i--) {
    const f = game.fallen[i];
    f.t += dt;
    if (f.t > FALLEN_LIFE) { dropFallen(i); continue; }
    if (f.rest) continue;
    // A toppling rod: gravity pulls it over faster the further it leans; it bounces once on the ground.
    f.om += (14.7 / f.H) * Math.sin(Math.max(f.th, 0.05)) * dt;
    f.th += f.om * dt;
    if (f.th >= LIE) { f.th = LIE; f.om = -f.om * 0.25; if (Math.abs(f.om) < 0.35) { f.om = 0; f.rest = f.sv < 0.05; } }
    f.slide += f.sv * dt;
    f.sv *= Math.exp(-5 * dt);
    if (f.sv < 0.05 && f.th >= LIE - 1e-3 && f.om === 0) f.rest = true;
    const g = game.world.height(f.x + f.dx * f.slide, f.y + f.dy * f.slide, f.h, 0.6);
    f.grp.position.set(f.x + f.dx * f.slide, (Number.isNaN(g) ? f.h : g) + 0.09 * Math.sin(f.th), -(f.y + f.dy * f.slide));
    f.grp.quaternion.setFromAxisAngle(_axis.copy(f.axis), f.th);
  }
}

// ---------- game controllers ----------
// A controller takes over once a stick or button is used (see gamepad.js); the keyboard or
// mouse hands control back.
const pad = new GamepadInput({
  use: () => useAction(),
  jump: () => { if (game.player?.mode === 'foot' && !game.classic?.frozen) game.player.jump(); },
  fire: () => { if (!game.classic?.frozen) game.classic?.fire(); },
  turret: d => { if (game.classic) game.classic.turret = d; },
  aim: pt => { game.padAim = pt; },
  zoom: f => { game.zoom = Math.min(3, Math.max(0.35, game.zoom * f)); },
  map: () => { $('minimap').hidden = !$('minimap').hidden; },
  tilt: () => { game.tilt = !game.tilt; $('tTilt').classList.toggle('on', game.tilt); },
  skip: () => dialog.skip(),
  pause: () => { game.paused = !game.paused; flash(game.paused ? 'Traffic paused' : 'Traffic running'); },
  start: () => { if (!$('defaultMap').hidden && !$('btn-default').disabled) playDefault(); },
  activated: id => { updateAimUI(); if (game.running) flash(`Controller: ${id.replace(/\s*\(.*$/, '').slice(0, 40) || 'connected'}. Y enters a vehicle, A jumps, RT fires; the keyboard or mouse takes over again.`); },
});
game.pad = pad;
const handBack = () => { if (pad.active) { pad.active = false; updateAimUI(); } };
window.addEventListener('keydown', handBack, { capture: true });
window.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse') handBack(); }, { capture: true });
window.addEventListener('gamepadconnected', e => { if (game.running) flash(`Controller found: press any button to play with it.`); void e; });

// ---------- touch ----------
// On phones and tablets: stick and buttons (see touch.js), shadows off by default and a
// lower pixel ratio. A touch on a desktop with a touch screen turns them on too.
const touch = new TouchControls({
  use: () => useAction(),
  jump: () => { if (game.player?.mode === 'foot' && !game.classic?.frozen) game.player.jump(); },
  fire: () => game.classic?.fire(),
  turret: d => { if (game.classic) game.classic.turret = d; },
  zoom: f => { game.zoom = Math.min(3, Math.max(0.35, game.zoom * f)); },
  map: () => { $('minimap').hidden = !$('minimap').hidden; },
  tilt: () => (game.tilt = !game.tilt),            // perspective: straight down or tilted (T)
  enabled: () => { game.touch = true; },
});
const coarse = matchMedia('(pointer: coarse)').matches;
// Christmas mode (start screen toggle, on by default from December to Epiphany): 24 December,
// the weather fixed to winter (snow, frost, overcast, now and then a blizzard; never rain),
// snow that stays and lights in the street trees at night.
const XMAS_DOY = 358;
{
  const d = new Date(), x = $('startXmas'), wx = $('startWeather');
  if (d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 6)) x.checked = true;
  const sync = () => {
    if (x.checked) { if (wx.value !== 'xmas') wx.dataset.prev = wx.value; wx.value = 'xmas'; }
    else if (wx.value === 'xmas') wx.value = wx.dataset.prev || 'cycle';
    wx.disabled = x.checked;
  };
  x.addEventListener('change', sync);
  sync();
}
if (coarse) {
  touch.enable();
  $('startShadows').checked = false;
  $('startGlow').checked = false;
  viewer.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
}
window.addEventListener('pointerdown', e => { if (e.pointerType === 'touch') touch.enable(); }, { capture: true });

// ---------- loading ----------
async function buildWorld({ raw, hasBuildings, opts, terrain, traffic, view }) {
  game.time = view?.time ?? $('startTime').value;
  game.retro = view?.retro ?? $('startRetro').checked;
  game.glow = view?.glow ?? $('startGlow').checked;
  game.classicStart = view?.classic ?? $('startClassic').checked;
  game.shadows = view?.shadows ?? $('startShadows').checked;
  game.trafficR = +$('startTraffic').value;
  game.controls = $('startControls').value;
  game.view = view ?? null;
  game.xmas = view?.xmas ?? $('startXmas').checked;
  game.blood = $('startBlood').checked;
  game.weatherName = game.xmas ? 'xmas' : view ? (view.cycle ? 'cycle' : 'custom') : $('startWeather').value;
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
  // Tiles of CHUNK metres: only those near the camera and the sun's shadow box are drawn.
  viewer.setChunking(opts.half > CHUNK ? CHUNK : 0);
  viewer.setResult(result, opts.half);
  // Real light from the nearest street lamps and the player's headlights (fewer on phones).
  viewer.setDynamicLights(game.touch ? 2 : 8);
  viewer.setColorMode(game.semantic ? 'semantic' : 'realistic');
  // Sun shadows around the player (buildings, trees, vehicles); O switches them off.
  setShadows(game.shadows, true);
  tview.setColorMode(game.semantic ? 'semantic' : 'realistic');
  // The clock runs at one minute per second unless the generator page handed over its own.
  const v = game.view, d = new Date();
  const doy = game.xmas ? XMAS_DOY : v?.doy ?? dayOfYear(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 12)));
  viewer.setClock({ lat: opts.lat, doy, rate: v?.rate || 1 / 60 });
  viewer.setClock({ hour: v?.hour ?? viewer.presetHour(game.time) });
  viewer.setXmas(game.xmas);
  if (v) viewer.setWeather({ rain: v.rain ?? 0, fog: v.fog ?? 0, snow: v.snow ?? 0, puddles: v.puddles ?? 0, wet: v.wet ?? 0, snowCover: v.snowCover ?? 0 });
  if (!v || v.cycle || game.xmas) setWeatherPreset(game.weatherName, true);
  // Christmas starts white, with snow falling.
  if (game.xmas) viewer.setWeather({ rain: 0, puddles: 0, wet: 0, snowCover: Math.max(0.9, viewer.weather.snowCover), snow: Math.max(viewer.weather.snow, 0.4) });
  viewer.focus = camTarget;
  viewer.onLighting = () => tview.setNight(viewer.night);
  applyLook();
  game.districts = result.districts ?? null;
  game.district = null;
  tview.setGraph(result.traffic);
  game.world = new WorldGrid(result.meshes, opts.half, result.objects, result.features);
  const T = result.traffic;
  // Start on the sidewalk closest to the origin.
  let sx = 0, sy = 0, best = Infinity;
  const N = T?.ped.nodes ?? [];
  for (let i = 0; i < N.length; i += 3) { const d = Math.hypot(N[i], N[i + 1]); if (d < best) { best = d; sx = N[i]; sy = N[i + 1]; } }
  // Traffic around the player only (see TrafficSim.setFocus); no trajectory recording here.
  game.sim = T && T.paths.length ? new TrafficSim(T, {
    seed: +traffic.tSeed || 1, vehicleDensity: traffic.tVehDens != null ? +traffic.tVehDens : 1,
    pedDensity: traffic.tPedDens != null ? +traffic.tPedDens : 1, jaywalk: traffic.tJay ?? true, warmup: 20, record: false,
    focus: game.trafficR > 0 ? { x: sx, y: sy, r: game.trafficR } : null,
  }) : null;
  game.player = new Player(game.world, sx, sy, Math.PI / 2);
  // Parked cars from the generator become vehicles you can take over; their static meshes
  // are hidden. Cars at the curb stay out of the simulation's obstacle list (they stand in
  // parking bands, off the lanes) until the player has moved one.
  game.parked = (result.objects?.parked ?? []).map((q, i) => ({
    id: -1000 - i, type: q.type, ty: VEHICLE_TYPES[q.type], L: q.L, W: q.W, H: q.H, color: q.color,
    x: q.x, y: q.y, h: q.h, yaw: q.yaw, px: q.x, py: q.y, ph: q.h, pyaw: q.yaw, pitch: 0, ppitch: 0,
    v: 0, a: 0, out: 0, brake: 0, lightsOff: true, curb: true, loose: true,
  }));
  viewer.setGroupVisible('car', false);
  game.camH = 40;
  // Phone-booth jobs, and classic mode (heat, police, weapons, the tank).
  game.nav = new NavGrid(game.world, { paths: T?.paths ?? [], parked: game.parked });
  game.fx = new Effects(viewer.scene);
  // Blood and splatter (opt-in, start screen or U): stains on the ground near the body.
  game.gore = new Blood(viewer.scene, (x, y, h) => { const g = game.world.height(x, y, h, 1.5); return Number.isNaN(g) ? h : g; });
  game.gore.setVisible(game.blood);
  game.jobs = new Jobs({ game, scene: viewer.scene, flash, banner, deliverCar, say, districtAt: (x, y) => (game.districts ? districtIdAt(game.districts, x, y) : -1) });
  game.classic = new Classic({ game, nav: game.nav, fx: game.fx, jobs: game.jobs, flash, banner, say, lanes: () => game.jobs.lanePoints(), respawned: () => spawnCarNear(),
    placeName: (x, y) => { const D = game.districts, id = D ? districtIdAt(D, x, y) : -1; return id >= 0 ? districtChain(D, id)[0] : null; } });
  const starter = spawnCarNear();
  buildMinimap();
  $('start').hidden = true;
  for (const id of ['hud', 'minimap', 'clock', 'money', 'touch', 'btnFull']) $(id).hidden = false;
  game.running = true;
  setControls(game.controls, true);
  if (game.classicStart) setClassic(true);
  flash(`The phone at the booth next to you is ringing. Walk up and ${game.touch ? 'tap Answer' : 'press E to answer'}.${starter ? ' Your car is parked right here.' : ''}`);
}

function setShadows(on, quiet = false) {
  game.shadows = on;
  viewer.setShadowFollow(on ? 80 : 0);
  viewer.setShadows(on);
  tview.setContactShadow(on ? 0.42 : 0.7);
  if (!quiet) flash(on ? 'Shadows on' : 'Shadows off');
}

function setClassic(on) {
  if (!game.classic.setEnabled(on)) return;
  $('classicHud').hidden = !on;
}
// A delivered car is driven into the garage: the player gets out and it fades away.
function deliverCar(car) {
  const p = game.player;
  if (p.mode === 'car' && p.car === car) {
    const c = p.exit(game.leftHand);
    if (!c) { p.mode = 'foot'; p.car = null; p.vx = p.vy = 0; }
  }
  const i = game.parked.indexOf(car);
  if (i >= 0) game.parked.splice(i, 1);
  car.lightsOff = true; car.out = 0.01;
  game.fading.push(car);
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

// ---------- default map ----------
// Stuttgart: the OpenStreetMap export shipped in osm-files/ (plain or gzipped), played over its
// full <bounds> with terrain. Without the file, the same box comes live from Overpass.
// Classic mode follows the start-screen checkbox, which is on by default.
const DEFAULT_MAP = {
  name: 'Stuttgart', countryCode: 'de', files: ['osm-files/map.osm', 'osm-files/map.osm.gz'], url: null,
  bounds: { south: 48.77234, west: 9.16543, north: 48.78491, east: 9.19105 },
};

async function probeDefaultMap() {
  for (const u of DEFAULT_MAP.files) {
    try {
      const r = await fetch(u, { method: 'HEAD', cache: 'no-cache' });
      if (!r.ok) continue;
      DEFAULT_MAP.url = u;
      const n = +r.headers.get('content-length');
      $('defaultInfo').textContent = `OpenStreetMap export, full extent${n > 0 ? ` · ${(n / 1048576).toFixed(1)} MB` : ''}`;
      break;
    } catch { /* try the next name */ }
  }
  if (!DEFAULT_MAP.url) $('defaultInfo').textContent = 'Full extent, loaded live from Overpass (takes a minute)';
  $('defaultMap').hidden = false;
}

async function playDefault() {
  const btn = $('btn-default');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const label = `Loading ${DEFAULT_MAP.name}`;
    setStatus(`${label} ...`);
    let raw;
    if (DEFAULT_MAP.url) {
      const res = await fetch(DEFAULT_MAP.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = await readBytes(res, n => setStatus(`${label} ... ${(n / 1048576).toFixed(1)} MB`));
      const input = await readInput(bytes.buffer);
      if (input.kind !== 'text') throw new Error('expected an OSM file');
      raw = input.text;
    } else {
      raw = (await fetchOverpass(DEFAULT_MAP.bounds, { onStatus: m => setStatus(m), buildings: true })).raw;
    }
    const { lat, lon, half } = fileExtent(raw, DEFAULT_MAP.bounds);
    let terrain = null;
    if ($('terrain').checked) {
      try { terrain = await loadTerrain(createProjection(lat, lon), half, { onStatus: m => setStatus(m) }); }
      catch (err) { setStatus(`Terrain unavailable (${err.message}), flat ground.`); }
    }
    setStatus(`Building ${DEFAULT_MAP.name}, ${(2 * half / 1000).toFixed(1)} km across ...`);
    await buildWorld({ raw, hasBuildings: !DEFAULT_MAP.url, opts: { ...DEFAULTS, lat, lon, half, countryCode: DEFAULT_MAP.countryCode }, terrain });
  } catch (err) {
    setStatus(`Could not load ${DEFAULT_MAP.name}: ${err.message}`, 'error');
  } finally { btn.disabled = false; }
}

$('btn-default').addEventListener('click', playDefault);
if (!location.hash.includes('handoff')) {
  probeDefaultMap().then(() => {
    if (location.hash === '#play') playDefault();
    else $('btn-default').focus();
  });
}

// ---------- input ----------
const keys = { up: false, down: false, left: false, right: false, run: false, brake: false };
const MAP = { KeyW: 'up', ArrowUp: 'up', KeyS: 'down', ArrowDown: 'down', KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right', ShiftLeft: 'run', ShiftRight: 'run', Space: 'brake' };
// ---------- full screen (desktop) ----------
// Alt+Enter or the button by the clock; Esc (the browser's own) leaves it too.
function toggleFullscreen() {
  const d = document, el = d.documentElement;
  if (d.fullscreenElement || d.webkitFullscreenElement) { (d.exitFullscreen ?? d.webkitExitFullscreen)?.call(d); return; }
  const req = el.requestFullscreen ?? el.webkitRequestFullscreen;
  if (!req) { flash('Full screen is not available in this browser.'); return; }
  Promise.resolve(req.call(el, { navigationUI: 'hide' })).catch(() => flash('Full screen was refused by the browser.'));
}
const syncFull = () => { const on = !!(document.fullscreenElement || document.webkitFullscreenElement); $('btnFull').classList.toggle('on', on); $('btnFull').setAttribute('aria-pressed', String(on)); };
document.addEventListener('fullscreenchange', syncFull);
document.addEventListener('webkitfullscreenchange', syncFull);
$('btnFull').addEventListener('click', e => { toggleFullscreen(); e.currentTarget.blur(); });

window.addEventListener('keydown', e => {
  if (!game.running || e.target.closest?.('input, select')) return;
  if (e.code === 'Enter' && e.altKey) { toggleFullscreen(); e.preventDefault(); return; }
  if (e.code === 'Tab') { dialog.skip(); e.preventDefault(); return; }
  const k = MAP[e.code];
  if (e.code === 'Space' && !e.repeat && game.player?.mode === 'foot' && !game.classic?.frozen) game.player.jump();
  if (k) { keys[k] = true; e.preventDefault(); return; }
  if (e.repeat) return;
  if (e.code === 'KeyE' || e.code === 'KeyF' || e.code === 'Enter') { useAction(); e.preventDefault(); }
  else if (e.code === 'KeyQ') game.classic?.fire();
  else if (e.code === 'KeyK') setClassic(!game.classic.on);
  else if (e.code === 'KeyO') setShadows(!game.shadows);
  else if (e.code === 'KeyZ' || e.code === 'KeyX') { if (game.classic) game.classic.turret = e.code === 'KeyZ' ? 1 : -1; }
  else if (e.code === 'KeyT') { game.tilt = !game.tilt; $('tTilt').classList.toggle('on', game.tilt); }
  else if (e.code === 'KeyC') setColours(!game.semantic);
  else if (e.code === 'KeyM') $('minimap').hidden = !$('minimap').hidden;
  else if (e.code === 'KeyP') { game.paused = !game.paused; flash(game.paused ? 'Traffic paused' : 'Traffic running'); }
  else if (e.code === 'KeyL') setControls(game.controls === 'standard' ? 'turn' : 'standard');
  else if (e.code === 'KeyY') setTrafficRadius(TRAFFIC_R[(TRAFFIC_R.indexOf(game.trafficR) + 1) % TRAFFIC_R.length]);
  else if (e.code === 'KeyN') {
    // Next preset after the current clock time, reached by running the clock forward.
    const h = viewer.clock.hour, next = PRESET_ORDER.map(n => [n, ((viewer.presetHour(n) - h) % 24 + 24) % 24]).filter(x => x[1] > 0.2).sort((a, b) => a[1] - b[1])[0];
    game.time = next[0]; viewer.animateTo(viewer.presetHour(next[0])); flash(PRESET_LABEL[next[0]]);
  }
  else if (e.code === 'Comma' || e.code === 'Period') viewer.animateTo(viewer.clock.hour + (e.code === 'Comma' ? -1 : 1), { dur: 0.8, dir: 'shortest' });
  else if (e.code === 'KeyG') { const L = game.xmas ? XMAS_ORDER : WEATHER_ORDER, i = L.indexOf(game.weatherName); setWeatherPreset(L[(i + 1) % L.length]); }
  else if (e.code === 'KeyR') { game.retro = !game.retro; applyLook(); flash(game.retro ? 'Retro pixel style' : 'Standard style'); }
  else if (e.code === 'KeyU') { setBlood(!game.blood); flash(game.blood ? 'Blood and splatter on' : 'Blood and splatter off'); }
  else if (e.code === 'KeyB') { game.glow = !game.glow; applyLook(); flash(game.glow ? 'Glow on' : 'Glow off'); }
  else if (e.code === 'KeyV') { game.hideTrees = !game.hideTrees; viewer.setGroupVisible('vegetation', !game.hideTrees); flash(game.hideTrees ? 'Trees hidden' : 'Trees shown'); }
  else if (e.code === 'Equal' || e.code === 'NumpadAdd' || e.key === '+') game.zoom = Math.max(0.35, game.zoom / 1.2);
  else if (e.code === 'Minus' || e.code === 'NumpadSubtract' || e.key === '-') game.zoom = Math.min(3, game.zoom * 1.2);
});
// E / the touch Use button: answer a ringing phone next to you, else enter or leave a vehicle.
function useAction() {
  if (!game.running || game.classic?.frozen) return;
  if (game.jobs?.state === 'ringing' && game.jobs.nearBooth()) game.jobs.answer(); else toggleVehicle();
}
window.addEventListener('keyup', e => {
  const k = MAP[e.code]; if (k) keys[k] = false;
  if ((e.code === 'KeyZ' || e.code === 'KeyX') && game.classic) game.classic.turret = 0;
});
window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
$('view').addEventListener('wheel', e => { e.preventDefault(); game.zoom = Math.min(3, Math.max(0.35, game.zoom * Math.exp(e.deltaY * 0.001))); }, { passive: false });

// Render style; the clock and the weather live in the viewer.
function applyLook() {
  tview.setNight(viewer.night);
  viewer.setRetro(game.retro, 3);
  viewer.setGlow(game.glow);
}
const WEATHER_ORDER = ['clear', 'fog', 'rain', 'storm'];
const WEATHER = { clear: { rain: 0, fog: 0, snow: 0, label: 'Clear' }, fog: { rain: 0, fog: 0.75, snow: 0, label: 'Fog' }, rain: { rain: 0.45, fog: 0.1, snow: 0, label: 'Rain' }, storm: { rain: 1, fog: 0.25, snow: 0, label: 'Heavy rain' },
  snow: { rain: 0, fog: 0.15, snow: 0.5, label: 'Snow' }, blizzard: { rain: 0, fog: 0.45, snow: 1, label: 'Blizzard' }, cycle: { label: 'Changing weather' },
  xmas: { label: 'Christmas: winter weather' } };
WEATHER_ORDER.push('snow', 'blizzard', 'cycle');
const XMAS_ORDER = ['xmas', 'snow', 'blizzard', 'clear'];      // G in Christmas mode: winter only
function setWeatherPreset(name, quiet = false) {
  const w = WEATHER[name] ?? WEATHER.clear;
  game.weatherName = WEATHER[name] ? name : 'clear';
  // Changing: the viewer's weather cycle takes over (snow in winter; at Christmas winter only).
  const auto = game.weatherName === 'cycle' || game.weatherName === 'xmas';
  viewer.setWeatherCycle(auto, (Date.now() & 0xffff) + 1);
  if (!auto) viewer.setWeather({ rain: w.rain, fog: w.fog, snow: w.snow });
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
    if (v.wreck || v.burn || v.out > 0) continue;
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
    const fromTraffic = !game.parked.includes(v);
    if (!fromTraffic) game.parked.splice(game.parked.indexOf(v), 1);
    else game.sim.removeVehicle(v);
    game.coasting = game.coasting.filter(c => c.car !== v);       // still rolling: take it over moving
    v.out = 0; v.brake = 0; v.lightsOff = false; v.used = true;
    p.enter(v);
    if (v.type !== 'tank') flash(`Driving a ${v.police ? 'police car' : v.type}.`);
    game.classic?.entered(v, fromTraffic);
  } else {
    // At any speed: above BAIL_V you jump out and the car rolls on by itself (see coast()).
    const vx = p.vx, vy = p.vy, sp = p.speed;
    const car = p.exit(game.leftHand);
    if (!car) { flash('No room to get out here.'); return; }
    car.lightsOff = true;
    car.curb = false;
    car.loose = car.type !== 'tank';
    game.parked.push(car);
    if (sp > BAIL_V) {
      const drv = new Player(game.world, car.x, car.y, car.yaw);
      drv.enter(car);
      drv.h = car.h; drv.vx = vx; drv.vy = vy;
      game.coasting.push({ drv, car });
      // Hitting the road hurts in classic mode above about 30 km/h.
      if (game.classic?.on && sp > 8) game.classic.hurtPlayer((sp - 8) * 2.5);
    }
  }
}
// Cars left at speed: they roll on with no one at the wheel (engine braking and drag), hit what
// is in the way (other vehicles in classic mode, posts, people) and stop.
const BAIL_V = 4;
function coast(dt) {
  const C = game.classic, sim = game.sim;
  for (let i = game.coasting.length - 1; i >= 0; i--) {
    const { drv, car } = game.coasting[i];
    if (!game.parked.includes(car) || car.wreck) { game.coasting.splice(i, 1); continue; }
    const steps = Math.ceil(dt / 0.02);
    for (let k = 0; k < steps; k++) drv.update(dt / steps, NO_KEYS, boxesNear(car.x, car.y, 25, car));
    car.brake = 0;
    // What it hit: other vehicles take damage in classic mode; people in its way are run over.
    if (C?.on) for (const im of drv.impacts) if (im.ref && !im.ref.rail && im.speed > 4) C.damage(im.ref, Math.max(0, im.speed - 4) * 7, 'impact');
    drv.impacts.length = 0;
    if (sim && drv.speed > 4) for (const q of [...sim.peds]) {
      if (Math.abs(q.x - car.x) > 6 || Math.abs(q.y - car.y) > 6 || q.seat) continue;
      if (distToVehicle(q.x + (q.ox ?? 0), q.y + (q.oy ?? 0), car) < 0.25) C?.knockdown(q, q.x - drv.vx, q.y - drv.vy, false, drv.speed / 7);
    }
    if (drv.speed < 0.2) { car.v = 0; game.coasting.splice(i, 1); }
  }
}

// A car parked right next to the player, at the start and after every respawn, so the first
// trip needs no long walk: a level spot 3-11 m away, clear of buildings, stairs, water and
// other vehicles, off the traffic lanes where there is one, lined up with the nearest street.
// The previous one goes if it was never driven.
let carSeq = 0;
function spawnCarNear() {
  const p = game.player, w = game.world;
  if (!p || !w || p.mode !== 'foot') return null;
  game.parked = game.parked.filter(v => !(v.starter && !v.used));
  const type = Math.random() < 0.8 ? 'car' : 'van', ty = VEHICLE_TYPES[type];
  const L = (ty.L[0] + ty.L[1]) / 2, W = ty.W;
  const others = [...game.parked, ...(game.sim?.vehicles ?? []), ...(game.classic?.police ?? []).map(u => u.car)];
  const booth = game.jobs?.obstacle();
  const fits = (x, y, yaw) => {
    const h0 = w.height(x, y, p.h, 1.0);
    if (Number.isNaN(h0) || Math.abs(h0 - p.h) > 1.2) return null;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    for (let a = -L / 2; a <= L / 2 + 1e-6; a += L / 4) for (let b = -W / 2; b <= W / 2 + 1e-6; b += W / 2) {
      const px = x + a * c - b * s, py = y + a * s + b * c, h = w.height(px, py, h0, 0.6);
      if (Number.isNaN(h) || Math.abs(h - h0) > 0.35) return null;
    }
    if (w.carBlocked(x, y, yaw, L + 0.4, W + 0.4, h0)) return null;
    const me = { x, y, yaw, L: L + 0.8, W: W + 0.8 };
    for (const o of others) if (Math.abs(o.x - x) < 12 && Math.abs(o.y - y) < 12 && obbPush(me, o)) return null;
    if (booth && obbPush(me, booth)) return null;
    if (distToVehicle(p.x, p.y, { x, y, yaw, L, W }) < 1.0) return null;
    return h0;
  };
  let spot = null;
  // Not in front of the player (the first steps stay free), off the lanes; then less picky.
  search: for (const [offLane, notAhead] of [[true, true], [false, true], [false, false]]) {
    for (const r of [3, 4, 5.5, 7, 9, 11]) for (let k = 0; k < 16; k++) {
      const a = (k / 16) * 2 * Math.PI, x = p.x + Math.cos(a) * r, y = p.y + Math.sin(a) * r;
      if (notAhead && Math.abs(wrapA(a - p.yaw)) < 1.0) continue;
      const lane = game.jobs?.nearLane(x, y, 15);
      if (offLane && lane && Math.hypot(lane.x - x, lane.y - y) < 2.6) continue;
      for (const yaw of lane ? [lane.yaw, lane.yaw + Math.PI] : [p.yaw, p.yaw + Math.PI / 2]) {
        const h = fits(x, y, yaw);
        if (h != null) { spot = { x, y, h, yaw }; break search; }
      }
    }
  }
  if (!spot) return null;
  const { x, y, h, yaw } = spot;
  const car = {
    id: -2000 - carSeq++, type, ty, L, W, H: ty.H, color: CAR_COLOURS[Math.floor(Math.random() * CAR_COLOURS.length)],
    x, y, h, yaw, px: x, py: y, ph: h, pyaw: yaw, pitch: 0, ppitch: 0, v: 0, a: 0, out: 0, brake: 0,
    lightsOff: true, curb: false, loose: true, starter: true,
  };
  game.parked.push(car);
  return car;
}

// ---------- frame ----------
const asBox = v => ({ x: v.x, y: v.y, h: v.h, yaw: v.yaw, L: v.L, W: v.W, H: v.H ?? 1.6, v: v.v ?? 0, ref: v });
const NO_KEYS = {};
// Everything solid that moves or can be moved: traffic, trams and trains, parked and
// abandoned vehicles, police cars, the player's vehicle, the phone booth.
function boxesNear(x, y, r = 25, exclude = null) {
  const out = [], p = game.player, sim = game.sim;
  const add = v => { if (v !== exclude && Math.abs(v.x - x) < r && Math.abs(v.y - y) < r && !(v.out >= 1.2)) out.push(asBox(v)); };
  for (const v of sim?.vehicles ?? []) add(v);
  for (const v of sim?.rail?.cars ?? []) add(v);
  for (const v of game.parked) add(v);
  for (const u of game.classic?.police ?? []) add(u.car);
  if (p.car && p.car !== exclude) add(p.car);
  else if (!p.car && exclude) out.push({ ...p.obstacle(), ref: null });
  if (game.jobs) { const b = game.jobs.obstacle(); if (Math.abs(b.x - x) < r && Math.abs(b.y - y) < r) out.push(b); }
  return out;
}
viewer.onTick = () => {
  const now = performance.now();
  const dt = Math.min(0.1, (now - game.last) / 1000);
  game.last = now;
  const padIn = pad.input(game.player, dt, game.running);
  if (!game.running) return;
  dialog.update(dt);
  const p = game.player, sim = game.sim, C = game.classic;
  const others = boxesNear(p.x, p.y, 25, p.car);
  // Substeps keep collisions solid at low frame rates.
  const steps = Math.ceil(dt / 0.02);
  const std = aimOn();
  if (std) updateAim(p);
  const input = padIn ?? (touch.on ? touch.input(p, keys, dt) : std ? aimKeys(p) : keys);
  // The tank's turret toward the controller's right stick.
  if (padIn && p.mode === 'car' && p.car.type === 'tank' && game.padAim) {
    const err = wrapA(Math.atan2(game.padAim.y - p.car.y, game.padAim.x - p.car.x) - p.car.yaw - (p.car.turretYaw ?? 0));
    C.turret = Math.abs(err) < 0.02 ? 0 : Math.max(-1, Math.min(1, err / (1.6 * Math.max(dt, 1e-3))));
  }
  if (std) {
    C.aim = aim.has ? aim.world : null;
    if (aim.firing && !C.frozen) C.fire();                 // held: the weapon's cooldown sets the rate
    // The tank's turret turns toward the crosshair.
    if (p.mode === 'car' && p.car.type === 'tank' && aim.world) {
      const err = wrapA(Math.atan2(aim.world.y - p.car.y, aim.world.x - p.car.x) - p.car.yaw - (p.car.turretYaw ?? 0));
      C.turret = Math.abs(err) < 0.02 ? 0 : Math.max(-1, Math.min(1, err / (1.6 * Math.max(dt, 1e-3))));
    }
  }
  for (let i = 0; i < steps; i++) p.update(dt / steps, C.frozen ? NO_KEYS : input, others);
  coast(dt);
  if (sim) {
    sim.external = [p.obstacle(), ...game.parked.filter(v => !v.curb).map(asBox), ...C.police.map(u => asBox(u.car))];
    if (!game.paused) sim.step(dt);
    dodge(dt);
  }
  C.update(dt, (x, y, ex) => boxesNear(x, y, 25, ex));
  for (const k of game.world.fallen.splice(0)) knockVisual(k);
  updateFallen(dt);
  p.impacts.length = 0;
  p.landed = 0;
  game.jobs.update(dt);
  game.fx.update(dt);
  if (game.gore) { game.gore.update(dt, viewer.night); if (game.blood) bloodyTyres(dt); }
  for (let i = game.fading.length - 1; i >= 0; i--) { const v = game.fading[i]; v.out += dt; if (v.out >= 1.2) game.fading.splice(i, 1); }
  const near = v => Math.abs(v.x - p.x) < 220 && Math.abs(v.y - p.y) < 220;
  const cl = C.drawList();
  const extra = { vehicles: [...game.parked.filter(near), ...game.fading, ...cl.vehicles, ...(p.mode === 'car' ? [p.car] : [])], peds: [...(p.mode === 'foot' && !C.frozen ? [p.ped] : []), ...cl.peds] };
  tview.update(sim, sim && !game.paused ? sim.alpha : 1, extra);
  ring.visible = p.mode === 'foot' && !game.semantic;
  ring.position.set(p.x, p.h + 0.04, -p.y);
  updateCamera(dt);
  { const p = game.player, c = p.mode === 'car' && !p.car.lightsOff ? p.car : null;
    viewer.updateDynamicLights(camTarget.x, -camTarget.z, c && { x: p.x, y: p.y, h: p.h, yaw: p.yaw, L: c.L }); }
  // The shadow map covers what the camera sees (it rises with speed and zoom), in 20 m steps.
  if (game.shadows) {
    const R = Math.max(60, Math.min(220, Math.ceil((game.camH * 1.35) / 20) * 20));
    if (R !== viewer.shadowFollow?.R) viewer.setShadowFollow(R);
  }
  p.wet = viewer.weather.wet;
  updateHud();
  updateArrow();
  updateDistrict();
  drawMinimap();
};

// Pedestrians step aside when the player's vehicle comes at them; a hit stops the vehicle.
function dodge(dt) {
  const p = game.player, sim = game.sim;
  const car = p.mode === 'car' ? p.car : null;
  for (const q of [...sim.peds]) {
    if (q.seat && (q.state === 3 || q.state === 4)) continue;   // sitting or waiting at a stop
    let tx = 0, ty = 0;
    if (car && Math.abs(q.x - p.x) < 16 && Math.abs(q.y - p.y) < 16) {
      const vx = p.vx, vy = p.vy, sp = Math.hypot(vx, vy);
      const rx = q.x + (q.ox ?? 0) - p.x, ry = q.y + (q.oy ?? 0) - p.y;
      // Below ~25 km/h everyone steps aside; a faster car catches about 60 % frozen in place.
      const frozen = sp > 7 && ((Math.imul(q.id, 2654435761) >>> 0) % 100) < 60;
      if (sp > 1 && !frozen) {
        const ux = vx / sp, uy = vy / sp;
        const along = rx * ux + ry * uy, side = -rx * uy + ry * ux;
        const clear = car.W / 2 + 1.1;
        if (along > -car.L / 2 && along < sp * 1.3 + car.L && Math.abs(side) < clear) {
          const s = side >= 0 ? 1 : -1, push = clear - Math.abs(side) + 0.2;
          tx = (q.ox ?? 0) - uy * s * push; ty = (q.oy ?? 0) + ux * s * push;
        }
      }
      if (distToVehicle(q.x + (q.ox ?? 0), q.y + (q.oy ?? 0), car) < 0.25) {
        // Hit at speed the pedestrian is run over (classic mode: a crime); slower, the car stops.
        if (p.speed > 4) {
          game.classic.knockdown(q, q.x - p.vx, q.y - p.vy, false, p.speed / 7);
          if (game.classic.on) game.classic.crime('knockdown', q.x, q.y);
          p.vx *= 0.85; p.vy *= 0.85; continue;
        }
        p.vx *= 0.4; p.vy *= 0.4; p.bump = 0;
      }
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
  // Traffic and people are drawn only around the view (and a margin for their shadows).
  const hh = game.camH * Math.tan((cam.fov * Math.PI) / 360), r = Math.hypot(hh, hh * cam.aspect) * (game.tilt ? 2 : 1) + 25;
  tview.setCull({ x: tx, y: ty, r });
  if (game.trafficR > 0) game.sim?.setFocus(tx, ty, game.trafficR, r);
}

let hudAt = 0;
function updateHud() {
  const now = performance.now();
  if (now - hudAt < 100) return;
  hudAt = now;
  if (aimOn()) updateAimUI();
  const W = viewer.weather;
  $('clockTime').textContent = formatClock(viewer.clock.hour);
  $('clockWx').textContent = W.snow > 0.7 ? 'blizzard' : W.snow > 0.05 ? 'snow' : W.rain > 0.6 ? 'heavy rain' : W.rain > 0.02 ? 'rain' : W.fog > 0.3 ? 'fog'
    : W.snowCover > 0.3 ? 'snowy' : W.puddles > 0.01 ? 'wet' : viewer.cycle ? viewer.weatherLabel.toLowerCase() : '';
  const p = game.player, J = game.jobs, C = game.classic;
  if (p.mode === 'car') {
    $('mode').textContent = `Driving · ${p.car.police ? 'police car' : p.car.type}`;
    $('speed').innerHTML = `${Math.round(p.speed * 3.6)}<small>km/h</small>`;
    if (game.touch) touch.sync({ mode: 'car', action: 'Exit', ready: true, classic: C.on, tank: p.car.type === 'tank' });
  } else {
    $('mode').textContent = 'On foot';
    $('speed').innerHTML = '';
    const v = nearestVehicle(2.2), ring = J.state === 'ringing' && J.nearBooth();
    if (game.touch) touch.sync({ mode: 'foot', action: ring ? 'Answer' : 'Enter', ready: !!(ring || v), classic: C.on, tank: false });
  }
  $('moneyVal').textContent = `$${game.money.toLocaleString('en')}`;
  // Objective and clock.
  const tg = J.target(), left = J.timeLeft();
  $('objective').hidden = !tg || (tg.booth && J.nearBooth(6));
  if (tg) {
    $('objLabel').textContent = tg.label;
    $('objTime').textContent = left != null ? `${Math.floor(Math.max(0, left) / 60)}:${String(Math.floor(Math.max(0, left) % 60)).padStart(2, '0')}` : '';
    $('objTime').className = left != null && left < 15 ? 'low' : '';
  }
  if (C.on) {
    const lv = C.level;
    [...$('heatBadges').children].forEach((el, i) => el.classList.toggle('on', i < lv));
    $('heat').classList.toggle('hot', lv > 0 && C.seen < 1);
    $('healthBar').style.width = `${C.health}%`;
    $('healthBar').className = C.health < 30 ? 'low' : '';
    const car = p.mode === 'car' ? p.car : null;
    $('carHp').hidden = !car;
    if (car) { const hp = Math.max(0, C.hpOf(car)) / maxHp(car); $('carHpBar').style.width = `${Math.round(hp * 100)}%`; }
  }
}

// Arrow at the screen edge toward the current objective when it is off-screen.
const _v3 = new THREE.Vector3();
function updateArrow() {
  // A running job first, then the tank hint, then the ringing booth.
  const jt = game.jobs?.target(), tg = jt && !jt.booth ? jt : game.classic?.hintTarget() ?? jt, el = $('arrow');
  if (!tg) { el.hidden = true; return; }
  const p = game.player, d = Math.hypot(tg.x - p.x, tg.y - p.y);
  _v3.set(tg.x, (tg.h ?? p.h) + 1, -tg.y).project(viewer.camera);
  const inView = _v3.z < 1 && Math.abs(_v3.x) < 0.9 && Math.abs(_v3.y) < 0.85;
  if (inView) { el.hidden = true; return; }
  const W = innerWidth, H = innerHeight;
  let ax = _v3.x, ay = _v3.y;
  if (_v3.z > 1) { ax = -ax; ay = -ay; }
  const k = 1 / Math.max(Math.abs(ax) / 0.9, Math.abs(ay) / 0.82, 1e-6);
  const sx = (ax * k * 0.5 + 0.5) * W, sy = (-ay * k * 0.5 + 0.5) * H;
  el.hidden = false;
  el.style.left = `${sx}px`; el.style.top = `${sy}px`;
  el.style.setProperty('--rot', `${Math.atan2(-ay, ax)}rad`);
  el.style.setProperty('--col', `#${tg.color.toString(16).padStart(6, '0')}`);
  $('arrowDist').textContent = `${Math.round(d)} m`;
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
    const o = ((n - 1 - j) * n + i) * 4, b = world.block[j * n + i] > -Infinity || world.ovTop[j * n + i] > -Infinity || world.objTop[j * n + i] > -Infinity;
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
      // Filled in batches: one path with hundreds of thousands of subpaths makes Chrome's
      // path building quadratic (minutes for a 2 km city). fill() closes each subpath.
      for (let t0 = 0; t0 < I.length; t0 += 3 * 2048) {
        ctx.beginPath();
        for (let t = t0, t1 = Math.min(I.length, t0 + 3 * 2048); t < t1; t += 3) {
          const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
          ctx.moveTo(X(P[a]), Y(-P[a + 2])); ctx.lineTo(X(P[b]), Y(-P[b + 2])); ctx.lineTo(X(P[c]), Y(-P[c + 2]));
        }
        ctx.fill();
      }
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
  // Roof stairs, and the stairs and catwalks between roofs.
  ctx.strokeStyle = '#d2b04c'; ctx.lineWidth = Math.max(2, 1.6 * k);
  for (const s of [...(result.objects?.stairs ?? []), ...(result.objects?.roofLinks ?? [])]) {
    ctx.beginPath();
    s.path.forEach((q, i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, X(q.x), Y(q.y)));
    ctx.stroke();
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
  for (const v of game.parked) if (!v.curb || (Math.abs(v.x - p.x) < 140 && Math.abs(v.y - p.y) < 140)) dot(v.x, v.y, v.wreck ? '#4a4440' : v.curb ? '#8d939a' : '#ffd166', v.curb ? 1.6 : 2.6);
  for (const v of game.sim?.rail?.cars ?? []) if (Math.abs(v.x - p.x) < 140 && Math.abs(v.y - p.y) < 140) dot(v.x, v.y, '#3ad1c0', 2.6);
  const blink = Math.floor(performance.now() / 250) % 2;
  for (const u of game.classic?.police ?? []) { dot(u.car.x, u.car.y, u.leaving ? '#8d939a' : blink ? '#ff3b3b' : '#3b6bff', 3.4); if (u.officer) dot(u.officer.x, u.officer.y, '#9fb3ff', 2); }
  // Marked places: the tank, the booth, the current objective (pinned to the rim when far).
  const pin = (x, y, col, r, shape) => {
    let mx = ((x + half) * k - cx) * s, my = ((half - y) * k - cy) * s;
    const R = W / 2 - 8, L = Math.hypot(mx, my);
    if (L > R) { mx *= R / L; my *= R / L; }
    ctx.fillStyle = col; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (shape === 'square') ctx.rect(W / 2 + mx - r, W / 2 + my - r, 2 * r, 2 * r); else ctx.arc(W / 2 + mx, W / 2 + my, r, 0, 7);
    ctx.fill(); ctx.stroke();
  };
  const C = game.classic;
  if (C?.on && C.tank && !(p.mode === 'car' && p.car === C.tank) && !(C.tankHint > 0 && !blink)) pin(C.tank.x, C.tank.y, '#9bb06a', C.tankHint > 0 ? 6.5 : 5, 'square');
  const tg = game.jobs?.target();
  if (game.jobs?.boothPos) pin(game.jobs.boothPos.x, game.jobs.boothPos.y, game.jobs.state === 'ringing' && blink ? '#ffd040' : '#2f7d6d', 4.5, 'square');
  if (tg && !tg.booth) pin(tg.x, tg.y, `#${tg.color.toString(16).padStart(6, '0')}`, 6);
  // Player arrow (north up).
  ctx.save();
  ctx.translate(W / 2, W / 2);
  ctx.rotate(-p.yaw);
  ctx.fillStyle = '#ff7a1a'; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(9, 0); ctx.lineTo(-6, 6); ctx.lineTo(-3, 0); ctx.lineTo(-6, -6); ctx.closePath();
  ctx.fill(); ctx.stroke();
  ctx.restore();
}
