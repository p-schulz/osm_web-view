// three.js viewer: scene setup, layer handling, colour modes, picking.

import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { realisticMaterial, semanticMaterial, windowGlow, glowTexture } from './materials.js';
import { lightingAt, sunPosition, SkyTexture, RetroPass, presetHour } from './lighting.js';
import { StylePass } from './post.js';
import { Weather, WeatherCycle, CYCLE_STATES } from './weather.js';
import { NEON_COLOURS } from './surfaces.js';

// Groups that stand up from the ground and cast shadows (flat layers only receive them).
// What a knocked-down pole is made of (see detachFeature).
const KNOCK_GROUPS = new Set(['pole', 'street_light', 'traffic_sign']);
const CASTERS = new Set(['building', 'stairs', 'bridge', 'vegetation', 'wall', 'fence', 'guard_rail', 'pole', 'street_light',
  'traffic_sign', 'furniture', 'signage', 'car', 'bicycle', 'prop']);

export class Viewer {
  constructor(container) {
    this.container = container;
    const r = this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, logarithmicDepthBuffer: true });
    r.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.05;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(r.domElement);

    this.scene = new THREE.Scene();
    this.sky = new THREE.Color('#b9c8d6');
    this.scene.background = this.sky;
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 20000);
    this.camera.position.set(0, 250, 250);

    this.controls = new MapControls(this.camera, r.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.screenSpacePanning = false;

    this.hemi = new THREE.HemisphereLight('#dfe9f3', '#5b5348', 1.4);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight('#fff4e0', 2.2);
    this.sun.position.set(-0.45, 1, 0.35).multiplyScalar(500);
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.05;
    this.scene.add(this.sun, this.sun.target);

    this.root = new THREE.Group();
    this.root.name = 'osm_mesh';
    this.scene.add(this.root);
    this.groups = new Map();
    this.meshes = [];
    this.chunk = 0;          // tile size in metres for chunked meshes (free roam); 0: whole meshes
    this.tiles = [];         // chunked: [{ box, members: [THREE.Group], vis }]
    this.features = [];
    this.colorMode = 'realistic';
    this.wireframe = false;
    this.highlightMesh = null;
    this.matCache = new Map();

    // Clock: local solar time in hours, day of year, latitude; rate in clock hours per second.
    this.clock = { hour: 13, doy: 172, lat: 48, rate: 0 };
    this.tween = null;
    this.night = 0;
    this.light = null;
    this.lightKey = '';
    this.fogColor = new THREE.Color('#b9c8d6');
    this.fogBase = { near: 750, far: 2100 };
    this.skyTex = new SkyTexture();
    this.skyBg = this.skyTex.texture;
    this.weather = new Weather();
    this.scene.add(this.weather.rainFx.mesh, this.weather.snowFx.mesh);
    this.focus = null;        // rain centre; defaults to the orbit target
    this._wetShown = -1;
    this.retro = null;
    this.lampPools = null;
    this.raycaster = new THREE.Raycaster();
    this.onPick = null;
    this.onHover = null;
    this.pickable = true;     // click to select a surface or an agent (off in free roam)
    let down = null;
    r.domElement.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; });
    r.domElement.addEventListener('pointerup', e => {
      if (this.pickable && down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5 && e.button === 0) this.pick(e);
      down = null;
    });
    r.domElement.addEventListener('pointermove', e => this.onHover?.(this.groundPoint(e)));

    this.applyLighting(true);
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    r.setAnimationLoop(() => {
      this.controls.update();
      const now = performance.now(), dt = Math.min(0.1, (now - (this._last ?? now)) / 1000);
      this._last = now;
      // Rooftop exhaust fans spin (all fans share one texture).
      const fan = this.matCache.get('R:roof_fan');
      if (fan?.map) fan.map.rotation -= dt * 7;
      this.onTick?.();
      this.step(dt);
      this.cullTiles();
      if (this.retro) this.retro.render(r, this.scene, this.camera);
      else if (this.post) this.post.render(this.scene, this.camera, this.night ?? 0);
      else r.render(this.scene, this.camera);
      this.onFrame?.();
    });
  }

  resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  material(group, key) {
    const k = this.colorMode === 'semantic' ? 'S:' + group : 'R:' + key;
    let m = this.matCache.get(k);
    if (!m) {
      m = this.colorMode === 'semantic' ? semanticMaterial(group) : realisticMaterial(key);
      if (this.colorMode !== 'semantic') { m.userData.key = key; this.styleNight(m); this.weather.patch(m, key); }
      this.matCache.set(k, m);
    }
    m.wireframe = this.wireframe;
    return m;
  }

  clear() {
    for (const m of this.meshes) m.geometry.dispose();
    this.root.clear();
    this.groups.clear();
    this.meshes = [];
    this.tiles = [];
    this.clearHighlight();
  }

  // Chunked meshes (free roam): every mesh is split into square tiles of `size` metres by
  // triangle centre. The pieces share the mesh's vertex buffers (one index buffer each), and
  // each frame whole tiles are switched off when they are outside both the camera's view and
  // the sun's shadow box, so only what is near gets drawn. Takes effect on the next setResult.
  setChunking(size) { this.chunk = Math.max(0, size || 0); }

  cullTiles() {
    if (!this.tiles.length) return;
    const cam = this.camera, f = this._cf ??= new THREE.Frustum(), m4 = this._cm ??= new THREE.Matrix4();
    cam.updateMatrixWorld();
    f.setFromProjectionMatrix(m4.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    // Shadow casters: tiles over the shadow square around the focus, stretched toward the sun
    // as far as the tallest caster's shadow reaches (capped at 400 m for a low sun).
    let sb = null;
    const d = this.light?.dir;
    if (this.renderer.shadowMap.enabled && this.sun.castShadow && this.shadowFollow && d) {
      const R = this.shadowFollow.R, c = this.focus ?? this.controls.target;
      const hl = Math.hypot(d.x, d.z) || 1, tanE = Math.max(0.02, d.y / hl);
      const L = Math.min(400, this.casterHeight / tanE), sx = (d.x / hl) * L, sz = (d.z / hl) * L;
      sb = this._sb ??= {};
      sb.x0 = c.x - R + Math.min(0, sx); sb.x1 = c.x + R + Math.max(0, sx);
      sb.z0 = c.z - R + Math.min(0, sz); sb.z1 = c.z + R + Math.max(0, sz);
    } else if (this.renderer.shadowMap.enabled && this.sun.castShadow) sb = 'all';
    let n = 0;
    for (const t of this.tiles) {
      const B = t.box;
      const v = f.intersectsBox(B) || (sb === 'all' || (!!sb && B.min.x <= sb.x1 && B.max.x >= sb.x0 && B.min.z <= sb.z1 && B.max.z >= sb.z0));
      if (v) n++;
      if (v === t.vis) continue;
      t.vis = v;
      for (const g of t.members) g.visible = v;
    }
    this.tilesDrawn = n;
  }

  groupFor(name) {
    let grp = this.groups.get(name);
    if (!grp) {
      grp = new THREE.Group();
      grp.name = name;
      this.groups.set(name, grp);
      this.root.add(grp);
    }
    return grp;
  }

  addChunked(m, geo, mat, half) {
    const S = this.chunk, nT = Math.max(1, Math.ceil((2 * half) / S));
    const P = m.positions, I = m.indices, nTri = I.length / 3;
    const tileOf = new Int32Array(nTri), count = new Int32Array(nT * nT);
    for (let t = 0; t < nTri; t++) {
      const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
      const cx = (P[a] + P[b] + P[c]) / 3, cz = (P[a + 2] + P[b + 2] + P[c + 2]) / 3;
      const tx = Math.min(nT - 1, Math.max(0, Math.floor((cx + half) / S)));
      const tz = Math.min(nT - 1, Math.max(0, Math.floor((cz + half) / S)));
      const k = tz * nT + tx;
      tileOf[t] = k; count[k]++;
    }
    const attrs = geo.attributes, grp = this.groupFor(m.group), tf = m.triFeature;
    const idx = new Map(), fill = new Int32Array(nT * nT);
    for (let k = 0; k < count.length; k++) if (count[k]) idx.set(k, { I: new I.constructor(count[k] * 3), tf: tf ? new tf.constructor(count[k]) : null });
    for (let t = 0; t < nTri; t++) {
      const k = tileOf[t], o = idx.get(k), j = fill[k]++;
      o.I[j * 3] = I[t * 3]; o.I[j * 3 + 1] = I[t * 3 + 1]; o.I[j * 3 + 2] = I[t * 3 + 2];
      if (o.tf) o.tf[j] = tf[t];
    }
    for (const [k, o] of idx) {
      const g = new THREE.BufferGeometry();
      for (const name of ['position', 'normal', 'uv']) g.setAttribute(name, attrs[name]);
      g.setIndex(new THREE.BufferAttribute(o.I, 1));
      const box = g.boundingBox = new THREE.Box3();
      for (let j = 0; j < o.I.length; j++) { const v = o.I[j] * 3; box.expandByPoint(this._v.set(P[v], P[v + 1], P[v + 2])); }
      g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(g, mat);
      mesh.name = `${m.group}__${m.material}__t${k}`;
      mesh.userData = { group: m.group, material: m.material, triFeature: o.tf, tile: k };
      mesh.receiveShadow = true;
      mesh.castShadow = CASTERS.has(m.group);
      mesh.matrixAutoUpdate = false;
      let T = this.tiles[k];
      if (!T) T = this.tiles[k] = { box: new THREE.Box3(), members: [], vis: true, byGroup: new Map(), top: -Infinity };
      T.box.union(box);
      if (CASTERS.has(m.group)) T.top = Math.max(T.top, box.max.y);
      let tg = T.byGroup.get(m.group);
      if (!tg) {
        tg = new THREE.Group();
        tg.name = `${m.group}__t${k}`;
        tg.matrixAutoUpdate = false;
        T.byGroup.set(m.group, tg);
        T.members.push(tg);
        grp.add(tg);
      }
      tg.add(mesh);
      this.meshes.push(mesh);
    }
  }

  setResult(result, half) {
    this.half = half;
    this.clear();
    this.features = result.features;
    this.half = half;
    this._v ??= new THREE.Vector3();
    for (const m of result.meshes) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
      g.setAttribute('uv', new THREE.BufferAttribute(m.uvs, 2));
      g.setIndex(new THREE.BufferAttribute(m.indices, 1));
      g.computeVertexNormals();
      const mat = this.material(m.group, m.material);
      if (this.chunk > 0) { this.addChunked(m, g, mat, half); continue; }
      g.computeBoundingSphere();
      const mesh = new THREE.Mesh(g, mat);
      mesh.name = `${m.group}__${m.material}`;
      mesh.userData = { group: m.group, material: m.material, triFeature: m.triFeature };
      mesh.receiveShadow = true;
      mesh.castShadow = CASTERS.has(m.group);
      this.groupFor(m.group).add(mesh);
      this.meshes.push(mesh);
    }
    this.tiles = this.tiles.filter(Boolean);
    // Tallest caster above its tile's lowest point (for the shadow reach), 15..120 m.
    this.casterHeight = 15;
    for (const t of this.tiles) { this.casterHeight = Math.max(this.casterHeight, Math.min(120, t.top - t.box.min.y)); delete t.byGroup; }
    this.setShadowFollow(this.shadowFollow?.R ?? 0);
    this.camera.far = Math.max(5000, half * 10);
    this.camera.updateProjectionMatrix();
    this.fogBase = { near: half * 2.5, far: half * 7 };
    this.scene.fog = new THREE.Fog(this.fogColor, this.fogBase.near, this.fogBase.far);
    this.applyBackground();
    this.setLamps(result.objects?.lamps ?? null);
    this.buildTracks(result.traffic, half);
    this.setTreeLights(result.objects?.trees ?? null);
    this.setNeon(result.objects?.neon ?? null);
  }

  // Coloured glow on the pavement in front of shop signs at night.
  setNeon(list) {
    if (this.neonPools) { this.scene.remove(this.neonPools); this.neonPools.geometry.dispose(); this.neonPools = null; }
    if (!list?.length) return;
    const n = list.length / 4;
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ map: glowTexture('spot'), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    const mesh = new THREE.InstancedMesh(geo, mat, n);
    const m4 = new THREE.Matrix4(), col = new THREE.Color();
    for (let i = 0; i < n; i++) {
      m4.compose(new THREE.Vector3(list[i * 4], list[i * 4 + 2] + 0.25, -list[i * 4 + 1]), new THREE.Quaternion(), new THREE.Vector3(7, 1, 7));
      mesh.setMatrixAt(i, m4);
      mesh.setColorAt(i, col.set(NEON_COLOURS[list[i * 4 + 3] % NEON_COLOURS.length]));
    }
    mesh.name = 'neon_pools';
    mesh.renderOrder = 3;
    mesh.frustumCulled = false;
    this.neonPools = mesh;
    this.scene.add(mesh);
    this.updateLampPools();
  }

  // ---------- clock, lighting and weather ----------
  // Partial update: {hour, doy, lat, rate}. Applies at once (no transition).
  setClock(c) {
    this.tween = null;
    Object.assign(this.clock, c);
    this.clock.hour = ((this.clock.hour % 24) + 24) % 24;
    this.applyLighting(true);
  }
  // Smooth transition to a clock time: 'forward' runs the clock ahead (through the night if
  // needed), 'shortest' takes the shorter way round.
  animateTo(hour, { dur = 2.5, dir = 'forward' } = {}) {
    const from = this.clock.hour;
    let d = ((hour - from) % 24 + 24) % 24;
    if (dir === 'shortest' && d > 12) d -= 24;
    if (Math.abs(d) < 1 / 120) return;
    this.tween = { from, d, t: 0, dur };
  }
  // Preset times (dawn, day, dusk, night) for the current date and latitude.
  presetHour(name) { return presetHour(name, this.clock.lat, this.clock.doy); }
  // Partial update: {rain, fog, snow} in 0..1; {puddles, wet, snowCover} to set the current
  // state directly.
  setWeather(w) {
    const W = this.weather;
    for (const k of ['rain', 'fog', 'snow', 'puddles', 'wet', 'snowCover']) if (w[k] != null) W[k] = Math.max(0, Math.min(k === 'puddles' ? 0.4 : 1, +w[k]));
    if (w.puddles != null && W.puddles > 0) W.wet = Math.max(W.wet, 0.3);
    W.sync();
    this.applyLighting(true);
  }
  // Back-compatible preset switch.
  setTimeOfDay(name, animate = false) {
    const h = this.presetHour(name);
    if (animate) this.animateTo(h); else this.setClock({ hour: h });
  }
  // The weather changing by itself (see WeatherCycle); off: it stays as it is.
  setWeatherCycle(on, seed = 1) {
    this.cycle = on ? new WeatherCycle({ seed, xmas: this.xmas }) : null;
  }
  get weatherLabel() { return this.cycle ? CYCLE_STATES[this.cycle.state].label : null; }
  // Christmas: snow that stays, a snowy weather cycle and lights in the street trees at night.
  setXmas(on) {
    this.xmas = !!on;
    this.weather.xmas = this.xmas;
    if (this.cycle) this.cycle.xmas = this.xmas;
    this.updateTreeLights();
  }

  step(dt) {
    const c = this.clock;
    if (this.cycle) this.cycle.step(dt, this.weather, c.doy);
    if (this.tween) {
      const T = this.tween;
      T.t = Math.min(1, T.t + dt / T.dur);
      const e = T.t * T.t * (3 - 2 * T.t);
      c.hour = (((T.from + T.d * e) % 24) + 24) % 24;
      if (T.t >= 1) this.tween = null;
    } else if (c.rate) c.hour = (((c.hour + c.rate * dt) % 24) + 24) % 24;
    const sunK = this.light ? Math.max(0, Math.min(1, this.light.sunI / 2)) : 0.5;
    this.weather.update(dt, sunK);
    this.applyLighting(false);
    if (this.shadowFollow) this.placeSun();
    if (Math.abs(this.weather.wet - this._wetShown) > 0.02) { this._wetShown = this.weather.wet; this.updateLampPools(); }
    const center = this.focus ?? this.controls.target;
    // Rain streaks take the sky light, but stay visible at night (city light).
    const tint = this.light ? this.light.hemiSky.clone().multiplyScalar(Math.min(1.2, this.light.hemiI * 0.62)).addScalar(0.06 + 0.22 * this.night) : null;
    this.weather.rainFx.mesh.visible = this.colorMode !== 'semantic';
    this.weather.snowFx.mesh.visible = this.colorMode !== 'semantic';
    if (this.colorMode !== 'semantic') {
      const dist = this.camera.position.distanceTo(center);
      this.weather.rainFx.update(dt, this.weather.rain, center, dist, tint);
      const px = this.renderer.domElement.height / (2 * Math.tan((this.camera.fov * Math.PI) / 360));
      const flake = this.light ? this.light.hemiSky.clone().multiplyScalar(Math.min(1.3, 0.35 + this.light.hemiI * 0.6)).addScalar(0.25 + 0.15 * this.night) : null;
      this.weather.snowFx.update(dt, this.weather.snow, center, dist, flake, px);
    }
    if (this.treeLights?.visible) this.treeLights.material.opacity = 0.8 + 0.2 * Math.sin(performance.now() / 380);
  }
  // Recompute sun, sky, fog and night styling when the clock or the weather changed.
  applyLighting(force) {
    const c = this.clock, W = this.weather;
    const key = `${Math.round(c.hour * 240)}|${c.doy}|${c.lat.toFixed(2)}|${W.rain.toFixed(3)}|${W.fog.toFixed(3)}|${W.snow.toFixed(3)}|${W.snowCover.toFixed(2)}`;
    if (!force && key === this.lightKey) return;
    this.lightKey = key;
    const sun = sunPosition(c.lat, c.hour, c.doy);
    const L = this.light = lightingAt(sun, W);
    this.sunPos = sun;
    this.placeSun();
    this.sun.color.copy(L.lightColor); this.sun.intensity = L.sunI;
    this.hemi.color.copy(L.hemiSky); this.hemi.groundColor.copy(L.hemiGround); this.hemi.intensity = L.hemiI;
    this.renderer.toneMappingExposure = L.exposure;
    this.fogColor.copy(L.fog);
    this.skyTex.set(L.sky);
    W.setSky(L.sky, L.dark);
    this.applyBackground();
    if (force || Math.abs(L.dark - this.night) > 0.004) {
      this.night = L.dark;
      for (const m of this.matCache.values()) if (m.userData.key) this.styleNight(m);
      this.updateLampPools();
    }
    this.onLighting?.(L);
  }
  applyBackground() {
    const sem = this.colorMode === 'semantic';
    this.scene.background = sem ? new THREE.Color('#000000') : this.skyBg;
    const f = this.scene.fog;
    if (!f) return;
    f.color.set(sem ? '#000000' : this.fogColor);
    // Fog thickens the air from the full extent down to about 45 m; rain adds a little haze.
    const amt = sem ? 0 : Math.min(1, Math.max(this.weather.fog, this.weather.rain * 0.3, this.weather.snow * 0.45));
    const far = Math.exp(Math.log(this.fogBase.far) + (Math.log(45) - Math.log(this.fogBase.far)) * Math.pow(amt, 0.7));
    f.far = far;
    f.near = amt > 0 ? Math.min(this.fogBase.near, far * (0.35 - 0.3 * amt)) : this.fogBase.near;
  }
  // Lit windows and glowing lamp heads, scaled by how dark it is.
  styleNight(m) {
    const key = m.userData.key, f = this.night;
    if (key.startsWith('facade_')) {
      const glow = windowGlow(key);
      if (!glow) return;
      if (m.emissiveMap !== glow) { m.emissiveMap = glow; m.needsUpdate = true; }
      m.emissive.set('#ffd9a6');
      m.emissiveIntensity = f * 1.05;
    } else if (key === 'lamp') {
      m.emissive.set('#ffdf9e');
      m.emissiveIntensity = 0.15 + f * 4;
    } else if (key.startsWith('neon_')) {
      m.emissiveIntensity = 0.5 + f * 3.6;
    } else if (key === 'vending_front') {
      m.emissiveIntensity = 0.3 + f * 1.4;
    } else if (key === 'skylight') {
      m.emissive.set('#bcd2ff');
      m.emissiveIntensity = f * 0.9;
    } else if (key === 'shelter_glass') {
      m.emissive.set('#cfe6ff');
      m.emissiveIntensity = f * 0.6;
    }
  }
  // Where traffic drives: lanes and junction connectors drawn into a top-down texture, so
  // snow stays slush in the wheel tracks (weather.js). One band per lane, a lighter ridge
  // between the wheels where the resolution allows.
  buildTracks(T, half) {
    if (this.trackTex) { this.trackTex.dispose(); this.trackTex = null; }
    if (!T?.paths?.length || typeof document === 'undefined') { this.weather.setTracks(null, half); return; }
    const S = 2048, k = S / (2 * half);
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, S, S);
    g.lineCap = 'round'; g.lineJoin = 'round';     // soft edges come from texture filtering
    const draw = (list, style, w) => {
      g.strokeStyle = style; g.lineWidth = w;
      for (const q of list) {
        g.beginPath();
        for (let i = 0; i < q.length; i += 3) { const x = (q[i] + half) * k, y = (half - q[i + 1]) * k; if (i) g.lineTo(x, y); else g.moveTo(x, y); }
        g.stroke();
      }
    };
    const lanes = T.paths.filter(P => P.kind === 'lane' || P.kind === 'conn').map(P => P.pts);
    const walks = (T.ped?.links ?? []).filter(l => l.cw < 0).map(l => l.pts);
    // Red: lanes (wheel tracks); green: trodden footways.
    g.globalCompositeOperation = 'lighter';
    draw(lanes, 'rgba(255,0,0,0.95)', Math.max(1.5, 2.5 * k));
    draw(walks, 'rgba(0,255,0,0.8)', Math.max(1.2, 1.3 * k));
    g.globalCompositeOperation = 'source-over';
    if (k > 1.5) draw(lanes, 'rgba(0,0,0,0.4)', 0.6 * k);
    const t = this.trackTex = new THREE.CanvasTexture(c);
    t.flipY = false;
    t.anisotropy = 4;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.colorSpace = THREE.NoColorSpace;
    this.weather.setTracks(t, half);
  }

  // Christmas lights in street trees: coloured bulbs on a spiral round each crown, glowing at
  // night in Christmas mode. trees: [x, y, h0, H, R, conifer, lit] per tree.
  setTreeLights(trees) {
    if (this.treeLights) { this.scene.remove(this.treeLights); this.treeLights.geometry.dispose(); this.treeLights = null; }
    if (!trees?.length) return;
    const pos = [], col = [], C = [[2.6, 0.35, 0.25], [2.4, 1.7, 0.5], [0.4, 2.2, 0.6], [0.5, 0.9, 2.6], [2.3, 2.0, 1.6]];
    let n = 0;
    for (let i = 0; i < trees.length; i += 7) {
      if (!trees[i + 6]) continue;
      const x = trees[i], y = trees[i + 1], h0 = trees[i + 2], H = trees[i + 3], R = trees[i + 4], con = trees[i + 5];
      const N = 16, turns = 3.2, ph = (x * 0.37 + y * 0.71) % 6.283;
      for (let k = 0; k < N; k++) {
        const t = (k + 0.5) / N, a = ph + t * turns * 6.283;
        const h = h0 + H * (con ? 0.25 + 0.7 * t : 0.42 + 0.5 * t);
        const r = R * 1.04 * (con ? 1 - 0.85 * t : Math.sin(Math.PI * (0.18 + 0.75 * t)));
        pos.push(x + Math.cos(a) * r, h, -(y + Math.sin(a) * r));
        col.push(...C[(k + n) % C.length]);
      }
      n++;
    }
    if (!pos.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    const m = new THREE.PointsMaterial({ size: 0.85, sizeAttenuation: true, map: glowTexture('spot'), vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    this.treeLights = new THREE.Points(g, m);
    this.treeLights.name = 'tree_lights';
    this.treeLights.renderOrder = 6;
    this.treeLights.frustumCulled = false;
    this.scene.add(this.treeLights);
    this.updateTreeLights();
  }
  updateTreeLights() {
    if (this.treeLights) this.treeLights.visible = !!this.xmas && (this.night ?? 0) > 0.12 && this.colorMode !== 'semantic';
  }

  // Pools of light under street lamps (additive ground decals).
  setLamps(lamps) {
    if (this.lampPools) { this.scene.remove(this.lampPools); this.lampPools.geometry.dispose(); this.lampPools = null; }
    if (this.lampHalos) { this.scene.remove(this.lampHalos); this.lampHalos.geometry.dispose(); this.lampHalos = null; }
    this.lampList = lamps ?? null;
    this.lampDead = null;
    if (!lamps?.length) return;
    const n = lamps.length / 4;
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ map: glowTexture('spot'), color: new THREE.Color(0.62, 0.42, 0.21), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    const mesh = new THREE.InstancedMesh(geo, mat, n);
    const m4 = new THREE.Matrix4();
    for (let i = 0; i < n; i++) {
      const x = lamps[i * 4], y = lamps[i * 4 + 1], h = lamps[i * 4 + 2], H = lamps[i * 4 + 3];
      const r = 2.9 * H;
      m4.compose(new THREE.Vector3(x, h + 0.06, -y), new THREE.Quaternion(), new THREE.Vector3(r, 1, r));
      mesh.setMatrixAt(i, m4);
    }
    mesh.name = 'street_light_pools';
    mesh.renderOrder = 3;
    mesh.frustumCulled = false;
    this.lampPools = mesh;
    this.scene.add(mesh);
    // A bright halo around each lamp head (it blooms with the glow on).
    const halo = new THREE.InstancedMesh(geo.clone(), new THREE.MeshBasicMaterial({ map: glowTexture('spot'), color: new THREE.Color(1.9, 1.45, 0.9), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }), n);
    for (let i = 0; i < n; i++) {
      const x = lamps[i * 4], y = lamps[i * 4 + 1], h = lamps[i * 4 + 2], H = lamps[i * 4 + 3];
      m4.compose(new THREE.Vector3(x, h + H + 0.1, -y), new THREE.Quaternion(), new THREE.Vector3(1.7, 1, 1.7));
      halo.setMatrixAt(i, m4);
    }
    halo.name = 'street_light_halos';
    halo.renderOrder = 6;
    halo.frustumCulled = false;
    this.lampHalos = halo;
    this.scene.add(halo);
    this.updateLampPools();
  }
  updateLampPools() {
    this.updateTreeLights();
    // Wet ground reflects more of the light.
    const wet = 1 + 0.7 * this.weather.wet;
    if (this.neonPools) {
      this.neonPools.visible = this.night > 0.15 && this.colorMode !== 'semantic';
      this.neonPools.material.opacity = Math.min(1, this.night * 0.6 * wet);
    }
    if (!this.lampPools) return;
    this.lampPools.visible = this.night > 0.15 && this.colorMode !== 'semantic';
    this.lampPools.material.opacity = Math.min(1, this.night * 0.95 * wet);
    if (this.lampHalos) { this.lampHalos.visible = this.lampPools.visible; this.lampHalos.material.opacity = Math.min(1, this.night); }
  }

  // ---------- districts ----------
  // Border ribbons (municipalities wide and yellow, districts narrow and magenta, approximate
  // node-based cells dimmer) and name labels that keep their screen size.
  setDistricts(D) {
    if (this.districtGroup) {
      this.scene.remove(this.districtGroup);
      this.districtGroup.traverse(o => { o.geometry?.dispose(); o.material?.map?.dispose(); o.material?.dispose(); });
      this.districtGroup = null;
    }
    if (!D?.regions?.length) return;
    const G = new THREE.Group();
    G.name = 'districts';
    G.visible = !!this.showDistrictsOn;
    const pos = [], col = [], idx = [];
    const c = new THREE.Color();
    for (const L of D.lines) {
      const r = D.regions[L.id], coarse = r.level < 9;
      const w = coarse ? 3.2 : 1.6;
      c.set(coarse ? '#ffd23a' : '#ff4fd8').multiplyScalar(r.approximate ? 0.6 : 1);
      const P = L.pts, n = P.length / 3;
      for (let i = 0; i < n; i++) {
        const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
        let tx = P[b * 3] - P[a * 3], ty = P[b * 3 + 1] - P[a * 3 + 1];
        const l = Math.hypot(tx, ty) || 1; tx /= l; ty /= l;
        const x = P[i * 3], y = P[i * 3 + 1], h = P[i * 3 + 2] + 0.35;
        const base = pos.length / 3;
        pos.push(x - ty * w / 2, h, -(y + tx * w / 2), x + ty * w / 2, h, -(y - tx * w / 2));
        col.push(c.r, c.g, c.b, c.r, c.g, c.b);
        if (i < n - 1) idx.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
      }
    }
    if (pos.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, fog: false }));
      m.renderOrder = 6;
      m.frustumCulled = false;
      G.add(m);
    }
    for (const r of D.regions) {
      if (!r.cells && r.level >= 9) continue;
      if (!r.cells && D.regions.some(q => q.parent === r.id && q.cells)) continue;   // parent only
      const parent = r.parent >= 0 ? D.regions[r.parent].name : '';
      const sub = [parent, r.approximate ? 'approximate' : ''].filter(Boolean).join(' · ');
      const cv = document.createElement('canvas'), g2 = cv.getContext('2d');
      const big = r.level < 9 ? 54 : 44;
      g2.font = `800 ${big}px Arial, Helvetica, sans-serif`;
      const W = Math.ceil(Math.max(g2.measureText(r.name.toUpperCase()).width, sub.length * 16) + 40);
      cv.width = W; cv.height = 110;
      g2.font = `800 ${big}px Arial, Helvetica, sans-serif`; g2.textAlign = 'center'; g2.textBaseline = 'middle';
      g2.lineWidth = 8; g2.strokeStyle = 'rgba(0,0,0,0.75)'; g2.strokeText(r.name.toUpperCase(), W / 2, 42);
      g2.fillStyle = r.level < 9 ? '#ffd23a' : '#ffffff'; g2.fillText(r.name.toUpperCase(), W / 2, 42);
      if (sub) { g2.font = '600 26px Arial, Helvetica, sans-serif'; g2.lineWidth = 6; g2.strokeText(sub, W / 2, 90); g2.fillStyle = '#ffb0ee'; g2.fillText(sub, W / 2, 90); }
      const t = new THREE.CanvasTexture(cv);
      t.colorSpace = THREE.SRGBColorSpace;
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, depthTest: false, depthWrite: false, sizeAttenuation: false, toneMapped: false, fog: false }));
      const k = 0.075;
      sp.scale.set((k * W) / 110, k, 1);
      sp.position.set(r.label.x, r.label.h + 25, -r.label.y);
      sp.renderOrder = 7;
      sp.userData.region = r.id;
      G.add(sp);
    }
    this.districtGroup = G;
    this.scene.add(G);
  }
  showDistricts(v) { this.showDistrictsOn = v; if (this.districtGroup) this.districtGroup.visible = v; }

  // ---------- retro pixel style ----------
  // Glow and colour grade (src/post.js); the retro style replaces it while on.
  setGlow(on) {
    if (on && !this.post) this.post = new StylePass(this.renderer);
    else if (!on && this.post) { this.post.dispose(); this.post = null; }
  }

  // ---------- knocked-down poles (free roam) ----------
  // Hides the triangles of feature f within r of (x, y) in the pole groups and returns them as
  // a group of meshes whose origin is the pole's foot (x, h, y), for the caller to topple. The
  // lamp head goes dark. null when nothing was found.
  detachFeature(f, x, y, h, r) {
    const byMat = new Map();
    for (const m of this.meshes) {
      const tf = m.userData.triFeature;
      if (!tf || !KNOCK_GROUPS.has(m.userData.group)) continue;
      const g = m.geometry, bb = g.boundingBox ?? (g.computeBoundingBox(), g.boundingBox);
      if (x < bb.min.x - r || x > bb.max.x + r || -y < bb.min.z - r || -y > bb.max.z + r) continue;
      const I = g.index.array, P = g.attributes.position.array, N = g.attributes.normal?.array, U = g.attributes.uv?.array;
      let changed = false;
      for (let j = 0; j < tf.length; j++) {
        if (tf[j] !== f) continue;
        const a = I[j * 3], b = I[j * 3 + 1], c = I[j * 3 + 2];
        if (a === b && b === c) continue;                       // hidden before
        const cx = (P[a * 3] + P[b * 3] + P[c * 3]) / 3, cz = (P[a * 3 + 2] + P[b * 3 + 2] + P[c * 3 + 2]) / 3;
        if (Math.hypot(cx - x, cz + y) > r) continue;
        let o = byMat.get(m.material);
        if (!o) byMat.set(m.material, o = { pos: [], nor: [], uv: [], group: m.userData.group });
        for (const v of [a, b, c]) {
          o.pos.push(P[v * 3] - x, P[v * 3 + 1] - h, P[v * 3 + 2] + y);
          if (N) o.nor.push(N[v * 3], N[v * 3 + 1], N[v * 3 + 2]);
          if (U) o.uv.push(U[v * 2], U[v * 2 + 1]);
        }
        I[j * 3 + 1] = a; I[j * 3 + 2] = a;                       // degenerate: not drawn
        changed = true;
      }
      if (changed) g.index.needsUpdate = true;
    }
    if (!byMat.size) return null;
    const grp = new THREE.Group();
    grp.name = 'knocked_pole';
    for (const [mat, o] of byMat) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(o.pos, 3));
      if (o.uv.length) g.setAttribute('uv', new THREE.Float32BufferAttribute(o.uv, 2));
      if (o.nor.length) g.setAttribute('normal', new THREE.Float32BufferAttribute(o.nor, 3)); else g.computeVertexNormals();
      this.deadLamp ??= new THREE.MeshLambertMaterial({ color: 0x3b3a36 });
      const mesh = new THREE.Mesh(g, o.group === 'street_light' ? this.deadLamp : mat);
      mesh.castShadow = true; mesh.receiveShadow = true;
      grp.add(mesh);
    }
    grp.position.set(x, h, -y);
    this.scene.add(grp);
    return grp;
  }
  // Street lamp i (index into the lamp list) is out: no pool, no halo, no real light.
  lampOff(i) {
    if (!this.lampList || i < 0 || i >= this.lampList.length / 4) return;
    (this.lampDead ??= new Uint8Array(this.lampList.length / 4))[i] = 1;
    const z = new THREE.Matrix4().makeScale(0, 0, 0);
    for (const m of [this.lampPools, this.lampHalos]) if (m) { m.setMatrixAt(i, z); m.instanceMatrix.needsUpdate = true; }
  }

  // Real lights around the focus (free roam): the n street lamps nearest to it and the
  // headlights of the player's vehicle. Created once with zero intensity, so turning them on
  // and off never recompiles the materials.
  setDynamicLights(n) {
    if (this.dyn) return;
    this.dyn = { lamps: [], head: null };
    for (let i = 0; i < n; i++) {
      const L = new THREE.PointLight('#ffc879', 0, 28, 1.6);
      L.name = 'lamp_light';
      this.dyn.lamps.push(L);
      this.scene.add(L);
    }
    const H = new THREE.SpotLight('#fff1d6', 0, 55, 0.6, 0.6, 1.3);
    H.name = 'headlight';
    this.scene.add(H, H.target);
    this.dyn.head = H;
  }
  // car: { x, y, h, yaw, L } of the player's vehicle with its lights on, or null.
  updateDynamicLights(fx, fy, car) {
    const D = this.dyn;
    if (!D) return;
    const k = this.colorMode === 'semantic' ? 0 : this.night ?? 0;
    const lamps = this.lampList;
    if (D.lamps.length && lamps?.length) {
      // Nearest lamps to the focus (partial selection over a small candidate list).
      const best = [];
      const dead = this.lampDead;
      for (let i = 0; i < lamps.length; i += 4) {
        if (dead?.[i / 4]) continue;
        const d = (lamps[i] - fx) ** 2 + (lamps[i + 1] - fy) ** 2;
        if (d > 180 * 180) continue;
        if (best.length < D.lamps.length) { best.push([d, i]); best.sort((a, b) => a[0] - b[0]); }
        else if (d < best[best.length - 1][0]) { best[best.length - 1] = [d, i]; best.sort((a, b) => a[0] - b[0]); }
      }
      D.lamps.forEach((L, j) => {
        const b = best[j];
        if (!b || k < 0.05) { L.intensity = 0; return; }
        const i = b[1];
        L.position.set(lamps[i], lamps[i + 2] + lamps[i + 3] - 0.4, -lamps[i + 1]);
        L.intensity = 22 * k;
      });
    }
    const H = D.head;
    if (car && k > 0.05) {
      const c = Math.cos(car.yaw), s = Math.sin(car.yaw), f = car.L / 2;
      H.position.set(car.x + c * f, car.h + 0.9, -(car.y + s * f));
      H.target.position.set(car.x + c * (f + 20), car.h - 0.5, -(car.y + s * (f + 20)));
      H.target.updateMatrixWorld();
      H.intensity = 20 * k;   // with the beam decal: light on walls and other cars
    } else H.intensity = 0;
  }

  setRetro(on, scale = 3) {
    if (on && !this.retro) this.retro = new RetroPass(scale);
    else if (!on && this.retro) { this.retro.dispose(); this.retro = null; }
    if (this.retro) this.retro.scale = scale;
  }

  frame(half) {
    this.controls.target.set(0, 0, 0);
    this.camera.position.set(half * 0.15, half * 0.9, half * 0.95);
    this.controls.update();
  }

  setGroupVisible(group, v) {
    const g = this.groups.get(group);
    if (g) g.visible = v;
  }

  setColorMode(mode) {
    this.colorMode = mode;
    this.applyBackground();
    this.updateLampPools();
    for (const m of this.meshes) m.material = this.material(m.userData.group, m.userData.material);
  }

  setWireframe(v) {
    this.wireframe = v;
    for (const m of this.meshes) m.material.wireframe = v;
  }

  setShadows(v) {
    this.renderer.shadowMap.enabled = v;
    this.sun.castShadow = v;
    for (const m of this.meshes) m.material.needsUpdate = true;
    this.scene.traverse(o => { if (o.isMesh && o.material && !this.meshes.includes(o)) [].concat(o.material).forEach(m => (m.needsUpdate = true)); });
  }

  // Shadow map coverage: the whole area (R = 0), or a square of +-R metres in the sun's view
  // that follows the focus point (free roam): sharper, and only what is near gets drawn.
  setShadowFollow(R) {
    const s = this.sun.shadow, cam = s.camera, half = this.half ?? 300;
    this.shadowFollow = R ? { R } : null;
    const E = R || half, size = R ? 2048 : 4096;
    cam.left = cam.bottom = -E; cam.right = cam.top = E;
    cam.near = 1; cam.far = R ? 1400 : 3000;
    cam.updateProjectionMatrix();
    // Depth bias in shadow-map units: about 10-12 cm either way.
    s.bias = R ? -0.00008 : -0.0004;
    s.normalBias = R ? 0.04 : 0.05;
    if (s.mapSize.x !== size) { s.mapSize.set(size, size); s.map?.dispose(); s.map = null; }
    // Crisp edges close up (free roam), soft ones over the whole area.
    const type = R ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
    if (this.renderer.shadowMap.type !== type) { this.renderer.shadowMap.type = type; this.renderer.shadowMap.needsUpdate = true; for (const m of this.meshes) m.material.needsUpdate = true; }
    this.placeSun();
  }
  // Light position: along the sun (or moon) direction from the shadow focus, snapped to whole
  // shadow texels in the light's own axes so edges do not crawl while the focus moves.
  placeSun() {
    const d = this.light?.dir;
    if (!d) return;
    if (!this.shadowFollow) { this.sun.target.position.set(0, 0, 0); this.sun.position.copy(d).multiplyScalar(500); this.sun.target.updateMatrixWorld(); return; }
    const c = this.focus ?? this.controls.target, R = this.shadowFollow.R, texel = (2 * R) / this.sun.shadow.mapSize.x;
    const z = this._sz ??= new THREE.Vector3(), x = this._sx ??= new THREE.Vector3(), y = this._sy ??= new THREE.Vector3();
    z.copy(d).normalize();
    x.set(0, 1, 0).cross(z);
    if (x.lengthSq() < 1e-6) x.set(1, 0, 0); else x.normalize();
    y.copy(z).cross(x);
    const a = Math.round(c.dot(x) / texel) * texel, b = Math.round(c.dot(y) / texel) * texel, w = c.dot(z);
    const p = this.sun.target.position.set(0, 0, 0).addScaledVector(x, a).addScaledVector(y, b).addScaledVector(z, w);
    this.sun.target.updateMatrixWorld();
    this.sun.position.copy(p).addScaledVector(z, 700);
  }

  ndc(e) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  }

  groundPoint(e) {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const p = new THREE.Vector3();
    return this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), p) ? p : null;
  }

  pick(e) {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const targets = this.meshes.filter(m => m.parent.visible && m.userData.group !== 'ground');
    const hit = this.raycaster.intersectObjects(targets, false)[0];
    // Dynamic objects (traffic) win when they are in front.
    const extra = this.extraPick?.(this.raycaster);
    if (extra && (!hit || extra.distance < hit.distance)) { this.clearHighlight(); this.onPickAgent?.(extra.agent); return; }
    this.onPickAgent?.(null);
    if (!hit) { this.clearHighlight(); this.onPick?.(null); return; }
    const fi = hit.object.userData.triFeature[hit.faceIndex];
    this.highlight(fi);
    this.onPick?.({ feature: this.features[fi], index: fi, point: hit.point, group: hit.object.userData.group });
  }

  clearHighlight() {
    if (this.highlightMesh) {
      this.highlightMesh.geometry.dispose();
      this.scene.remove(this.highlightMesh);
      this.highlightMesh = null;
    }
  }

  highlight(fi) {
    this.clearHighlight();
    const pos = [];
    for (const m of this.meshes) {
      const tf = m.userData.triFeature;
      const P = m.geometry.attributes.position.array, I = m.geometry.index.array;
      for (let t = 0; t < tf.length; t++) {
        if (tf[t] !== fi) continue;
        for (let k = 0; k < 3; k++) { const v = I[t * 3 + k] * 3; pos.push(P[v], P[v + 1] + 0.03, P[v + 2]); }
      }
    }
    if (!pos.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    this.highlightMesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
      color: '#ffb000', transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, toneMapped: false,
    }));
    this.scene.add(this.highlightMesh);
  }

  azimuth() { return this.controls.getAzimuthalAngle(); }

  screenshot() { return this.renderer.domElement.toDataURL('image/png'); }
}
