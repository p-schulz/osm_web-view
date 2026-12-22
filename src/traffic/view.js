// three.js rendering of the traffic simulation: instanced vehicles and pedestrians,
// signal poles with live lamp states, picking and a selection marker.
// Coordinates: generator (x east, y north, h up) -> three (x, h, -y).

import * as THREE from 'three';
import { glowTexture } from '../materials.js';
import { vehicleShape, partFaces } from './shapes.js';
import { skinMaterial, partGeometry, vehicleShadowTexture } from './skins.js';
import { pedBoxGeometry, pedMaterial, PED_VARIANTS } from './peds.js';

const SEM = {
  car: 0x00008e, van: 0x00008e, truck: 0x000046, bus: 0x003c64,
  tram: 0x005064, loco: 0x005064, coach: 0x005064, wagon: 0x005064, tank: 0x000046,
  person: 0xdc143c, light: 0xfaaa1e, pole: 0x999999,
};
const SHIRTS = [0x2f4f6f, 0x8b2f2f, 0xd9d4c7, 0x3d5c3a, 0x6a4c93, 0xc28a2c, 0x1f1f1f, 0x4f7fa8];
const TROUSERS = [0x22252b, 0x34405a, 0x4a3d30, 0x2b2b2b];
const SKIN = [0xe0b48f, 0xc68a62, 0x8d5a3b, 0xf1c7a5];
const LAMP_OFF = new THREE.Color(0x1d1d1d);
const SHADOW_SHIFT = 0.28;   // m, vehicle shadows offset east and south
const LAMP = { r: new THREE.Color(0xff2a1a), a: new THREE.Color(0xffb000), g: new THREE.Color(0x2bff6a) };

// Parts of a vehicle (src/traffic/shapes.js) as instance transforms per pool. Pools:
// paint (skinned boxes), cabin (skinned sloped car cabin, glass), dark (skinned boxes),
// glass, wheel, tail, head.
const _q0 = new THREE.Quaternion();
function vehicleParts(v) {
  return vehicleShape(v).map(p => ({
    pool: p.mat === 'glass' && p.shape === 'cabin' ? 'cabin' : p.mat,
    mat: p.mat, c: p.c, cells: p.cells, turret: !!p.turret,
    local: new THREE.Matrix4().compose(new THREE.Vector3(p.x, p.y, p.z), _q0, new THREE.Vector3(p.sx, p.sy, p.sz)),
  }));
}
// How dirty and rusty a vehicle is (stable per id): x dirt 0..1 (2 = burnt wreck), y rust.
function wearOf(v) {
  const h = k => ((((v.id ?? 0) + 7) * 2654435761 + k * 40503) >>> 0) / 4294967296;
  if (v.police) return [0.25 + 0.2 * h(1), 0];
  if (v.type === 'tank') return [0.9, 0.25];
  const heavy = v.type === 'truck' || v.type === 'wagon' || v.type === 'loco';
  const dirt = Math.min(1, (heavy ? 0.55 : 0.15) + 0.6 * h(2));
  const rust = h(3) < (heavy ? 0.6 : 0.3) ? 0.2 + 0.6 * h(4) : 0.05 * h(5);
  return [dirt, rust];
}

class Pool {
  // Growable instanced mesh with an owner per instance (for picking).
  // skinned: per-instance atlas cells and wear (aCells, aWear) for the skinned materials.
  // vars: a per-instance texture row (aVar) for the pedestrian materials.
  constructor(group, geometry, material, name, cast = true, skinned = false, vars = false) {
    this.group = group; this.geometry = geometry; this.material = material; this.name = name; this.cast = cast; this.skinned = skinned; this.vars = vars;
    this.cap = 0; this.mesh = null; this.n = 0; this.owner = [];
    this.ensure(256);
  }
  ensure(n) {
    if (n <= this.cap) return;
    const cap = Math.max(n, this.cap * 2);
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, cap);
    mesh.name = this.name;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.castShadow = this.cast;
    mesh.receiveShadow = this.cast;   // vehicles and people darken in the shade of buildings
    mesh.frustumCulled = false;
    mesh.count = 0;
    if (this.skinned) {
      const cells = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4).fill(-1), 4), wear = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2);
      if (this.cells) { cells.array.set(this.cells.array); wear.array.set(this.wear.array); }
      cells.setUsage(THREE.DynamicDrawUsage); wear.setUsage(THREE.DynamicDrawUsage);
      this.geometry.setAttribute('aCells', cells); this.geometry.setAttribute('aWear', wear);
      this.cells = cells; this.wear = wear;
    }
    if (this.vars) {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
      if (this.aVar) a.array.set(this.aVar.array);
      a.setUsage(THREE.DynamicDrawUsage);
      this.geometry.setAttribute('aVar', a);
      this.aVar = a;
    }
    if (this.mesh) { mesh.renderOrder = this.mesh.renderOrder; mesh.visible = this.mesh.visible; this.group.remove(this.mesh); this.mesh.dispose(); }
    this.group.add(mesh);
    this.mesh = mesh; this.cap = cap;
  }
  begin() { this.n = 0; }
  push(matrix, color, owner, cells = null, wear = null, variant = 0) {
    if (this.n >= this.cap) this.ensure(this.n + 1);
    this.mesh.setMatrixAt(this.n, matrix);
    this.mesh.instanceColor.setXYZ(this.n, color.r, color.g, color.b);
    if (this.vars) this.aVar.setX(this.n, variant);
    if (this.skinned) {
      if (cells) this.cells.setXYZW(this.n, cells[0], cells[1], cells[2], cells[3]); else this.cells.setXYZW(this.n, -1, -1, -1, -1);
      this.wear.setXY(this.n, wear ? wear[0] : 0.5, wear ? wear[1] : 0);
    }
    this.owner[this.n] = owner;
    this.n++;
  }
  end() {
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.instanceColor.needsUpdate = true;
    if (this.skinned) { this.cells.needsUpdate = true; this.wear.needsUpdate = true; }
    if (this.vars) this.aVar.needsUpdate = true;
  }
  setMaterial(m) { this.material = m; this.mesh.material = m; }
  dispose() { this.group.remove(this.mesh); this.mesh.dispose(); }
}

export class TrafficView {
  constructor(viewer) {
    this.viewer = viewer;
    this.group = new THREE.Group();
    this.group.name = 'traffic';
    viewer.scene.add(this.group);
    this.semantic = false;
    const box = new THREE.BoxGeometry(1, 1, 1);
    const wheel = new THREE.CylinderGeometry(0.5, 0.5, 1, 14).rotateX(Math.PI / 2);
    const head = new THREE.SphereGeometry(0.5, 8, 6);     // a few pixels from above; 80 triangles
    this.geo = { box, wheel, head };
    this.mats = {
      paint: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.42, metalness: 0.35 }),
      glass: new THREE.MeshStandardMaterial({ color: 0x1b2530, roughness: 0.12, metalness: 0.7 }),
      dark: new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.8 }),
      wheel: new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.9 }),
      lamp: new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
      cloth: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 }),
      skin: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7 }),
      pole: new THREE.MeshStandardMaterial({ color: 0x5b6066, roughness: 0.6, metalness: 0.5 }),
      housing: new THREE.MeshStandardMaterial({ color: 0x23272b, roughness: 0.6 }),
      sem: new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
    };
    const g = this.group;
    // Vehicle bodies, cabins and trim wear the painted atlas (src/traffic/skins.js).
    // Little metalness: without an environment map metallic paint only goes dark.
    const sk = (m, o) => skinMaterial(Object.assign(m.clone(), o), { instanced: true });
    this.skinMats = { paint: sk(this.mats.paint, { metalness: 0.12, roughness: 0.5 }), glass: sk(this.mats.glass, { metalness: 0.25, roughness: 0.18 }), dark: sk(this.mats.dark, {}) };
    // Rain and snow on the vehicles too: wet paint, snow on roofs and bonnets.
    for (const [m, key] of [[this.skinMats.paint, 'car_paint'], [this.skinMats.glass, 'car_glass'], [this.skinMats.dark, 'car_trim']]) viewer.weather?.patch(m, key);
    // People: textured clothing, shoes, hair and faces (src/traffic/peds.js), one style per
    // instance; hands are small skin-coloured spheres.
    this.pedMats = { torso: pedMaterial(this.mats.cloth, 'torso'), leg: pedMaterial(this.mats.cloth, 'leg'), arm: pedMaterial(this.mats.cloth, 'arm'), head: pedMaterial(this.mats.skin, 'head') };
    const unit = { x: 0, y: 0, z: 0, sx: 1, sy: 1, sz: 1 };
    const boxGeo = () => partGeometry(partFaces({ ...unit, shape: 'box' }));
    this.pools = {
      paint: new Pool(g, boxGeo(), this.skinMats.paint, 'vehicle_body', true, true),
      cabin: new Pool(g, partGeometry(partFaces({ ...unit, shape: 'cabin' })), this.skinMats.glass, 'vehicle_cabin', true, true),
      glass: new Pool(g, box, this.mats.glass, 'vehicle_glass'),
      dark: new Pool(g, boxGeo(), this.skinMats.dark, 'vehicle_chassis', true, true),
      wheel: new Pool(g, wheel, this.mats.wheel, 'vehicle_wheels'),
      tail: new Pool(g, box, this.mats.lamp, 'vehicle_taillights', false),
      head: new Pool(g, box, this.mats.lamp, 'vehicle_headlights', false),
      torso: new Pool(g, pedBoxGeometry('torso'), this.pedMats.torso, 'pedestrian_torso', true, false, true),
      leg: new Pool(g, pedBoxGeometry('leg'), this.pedMats.leg, 'pedestrian_legs', true, false, true),
      arm: new Pool(g, pedBoxGeometry('arm'), this.pedMats.arm, 'pedestrian_arms', true, false, true),
      skin: new Pool(g, new THREE.SphereGeometry(0.5, 12, 8), this.pedMats.head, 'pedestrian_head', true, false, true),
      hand: new Pool(g, new THREE.SphereGeometry(0.5, 6, 4), this.mats.skin, 'pedestrian_hands'),
      lamp: new Pool(g, head, this.mats.lamp, 'signal_lamps', false),
    };
    // Headlight beams on the road at night (additive decals).
    this.night = 0;
    // Twin cones, warm white and brighter than white (they bloom with the glow on).
    this.mats.beam = new THREE.MeshBasicMaterial({ map: glowTexture('beam2'), color: new THREE.Color(1.0, 0.88, 0.62), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    this.pools.beam = new Pool(g, new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), this.mats.beam, 'headlight_beams', false);
    this.pools.beam.mesh.renderOrder = 4;
    this.beamLocal = new THREE.Matrix4();
    // Glare at the lamps (head and tail) and coloured light on the ground (tail lights, sirens).
    const flat = () => new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.mats.glare = new THREE.MeshBasicMaterial({ map: glowTexture('spot'), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    this.pools.glare = new Pool(g, flat(), this.mats.glare, 'lamp_glare', false);
    this.pools.glare.mesh.renderOrder = 6;
    this.mats.glow = new THREE.MeshBasicMaterial({ map: glowTexture('spot'), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    this.pools.glow = new Pool(g, flat(), this.mats.glow, 'ground_glow', false);
    this.pools.glow.mesh.renderOrder = 4;
    this._lm = new THREE.Matrix4(); this._lc = new THREE.Color();
    // Soft shadows on the ground under every vehicle (and under the generator's parked cars,
    // see setStaticShadows).
    this.mats.shadow = new THREE.MeshBasicMaterial({ color: 0x000000, alphaMap: vehicleShadowTexture(), transparent: true, opacity: 0.7, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
    this.pools.shadow = new Pool(g, new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), this.mats.shadow, 'vehicle_shadows', false);
    this.pools.shadow.mesh.renderOrder = 3;
    this.shadowLocal = new THREE.Matrix4();
    this.staticShadows = [];
    this.viewer = viewer;
    this.static = new THREE.Group();
    this.static.name = 'signals';
    g.add(this.static);
    this.heads = [];
    this.selected = null;
    const edges = new THREE.EdgesGeometry(box);
    this.marker = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0xffb000, toneMapped: false, depthTest: false }));
    this.marker.renderOrder = 10;
    this.marker.visible = false;
    viewer.scene.add(this.marker);
    this._m = new THREE.Matrix4(); this._b = new THREE.Matrix4(); this._q = new THREE.Quaternion(); this._e = new THREE.Euler(0, 0, 0, 'YZX');
    this._tm = new THREE.Matrix4(); this._tr = new THREE.Matrix4(); this._tt = new THREE.Matrix4();
    this._p = new THREE.Vector3(); this._s = new THREE.Vector3(); this._c = new THREE.Color(); this._c2 = new THREE.Color();
  }

  // Static signal hardware from the traffic graph.
  setGraph(T) {
    for (const o of [...this.static.children]) { this.static.remove(o); o.geometry?.dispose(); }
    this.heads = T ? T.heads : [];
    if (!T) return;
    const poles = [], housings = [];
    for (const h of this.heads) {
      const top = h.ped ? 2.55 : 3.4;
      poles.push([h.x, h.y, h.h, top + 0.2]);
      housings.push(h);
    }
    const poleGeo = new THREE.CylinderGeometry(0.06, 0.07, 1, 10).translate(0, 0.5, 0);
    const pm = new THREE.InstancedMesh(poleGeo, this.mats.pole, Math.max(1, poles.length));
    const hm = new THREE.InstancedMesh(this.geo.box, this.mats.housing, Math.max(1, housings.length));
    pm.name = 'signal_poles'; hm.name = 'signal_heads';
    pm.castShadow = hm.castShadow = true;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
    poles.forEach(([x, y, h, len], i) => pm.setMatrixAt(i, m.compose(new THREE.Vector3(x, h, -y), q.identity(), new THREE.Vector3(1, len, 1))));
    housings.forEach((h, i) => {
      q.setFromAxisAngle(up, h.yaw);
      const cy = h.h + (h.ped ? 2.45 : 3.1);
      hm.setMatrixAt(i, m.compose(new THREE.Vector3(h.x, cy, -h.y), q, h.ped ? new THREE.Vector3(0.24, 0.62, 0.32) : new THREE.Vector3(0.28, 0.9, 0.34)));
    });
    pm.count = poles.length; hm.count = housings.length;
    this.static.add(pm, hm);
    this.poleMesh = pm; this.housingMesh = hm;
    // Lamp positions: front face of the housing.
    this.lampPos = [];
    for (const h of this.heads) {
      const fx = Math.cos(h.yaw) * 0.16, fy = Math.sin(h.yaw) * 0.16;
      const cy = h.h + (h.ped ? 2.45 : 3.1);
      const offs = h.ped ? [0.15, -0.15] : [0.28, 0, -0.28];
      this.lampPos.push(offs.map(o => [h.x + fx, cy + o, -(h.y + fy)]));
    }
    this.applyStaticColours();
  }

  setColorMode(mode) {
    this.semantic = mode === 'semantic';
    const P = this.pools, M = this.mats;
    for (const [k, pool] of Object.entries(P)) {
      if (k === 'beam' || k === 'shadow' || k === 'glare' || k === 'glow') { pool.mesh.visible = !this.semantic; continue; }
      const S = this.skinMats;
      const D = this.pedMats;
      const real = { paint: S.paint, cabin: S.glass, glass: M.glass, dark: S.dark, wheel: M.wheel, tail: M.lamp, head: M.lamp, torso: D.torso, leg: D.leg, arm: D.arm, skin: D.head, hand: M.skin, lamp: M.lamp }[k];
      pool.setMaterial(this.semantic ? M.sem : real);
    }
    this.applyStaticColours();
  }
  applyStaticColours() {
    if (!this.poleMesh) return;
    this.poleMesh.material = this.semantic ? this.mats.sem : this.mats.pole;
    this.housingMesh.material = this.semantic ? this.mats.sem : this.mats.housing;
    const c = new THREE.Color();
    const set = (mesh, hex) => {
      if (!mesh.instanceColor) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(mesh.count * 3 || 3), 3);
      for (let i = 0; i < mesh.count; i++) mesh.setColorAt(i, c.set(this.semantic ? hex : 0xffffff));
      mesh.instanceColor.needsUpdate = true;
    };
    set(this.poleMesh, SEM.pole);
    set(this.housingMesh, SEM.light);
  }

  setVisible(v) { this.group.visible = v; if (!v) this.marker.visible = false; }

  // 0 = day, 1 = night: headlight beams and brighter rear lights.
  setNight(f) {
    this.night = f;
    this.mats.beam.opacity = Math.min(1, f * 1.1);
    this.mats.glare.opacity = Math.min(1, f * 1.2);
    this.mats.glow.opacity = Math.min(1, f * 1.1);
  }

  // Free roam: draw only agents within r metres of (x, y) (map frame); null draws all.
  setCull(c) { this.cull = c ? { x: c.x, y: c.y, r2: c.r * c.r } : null; }
  near(x, y, pad = 0) {
    const C = this.cull;
    if (!C) return true;
    const dx = x - C.x, dy = y - C.y, r = Math.sqrt(C.r2) + pad;
    return dx * dx + dy * dy <= r * r;
  }

  // extra: {vehicles, peds} drawn like simulated agents (player, parked cars).
  update(sim, alpha, extra = null) {
    const P = this.pools;
    for (const p of Object.values(P)) p.begin();
    if (sim) {
      const rail = sim.rail?.cars ?? [];
      this.drawVehicles([...sim.vehicles, ...rail, ...(extra?.vehicles ?? [])], alpha);
      this.drawPeds(extra?.peds ? [...sim.peds, ...extra.peds] : sim.peds, alpha);
      this.drawLamps(sim);
    }
    this.drawStaticShadows();
    for (const p of Object.values(P)) p.end();
    this.updateMarker(sim, alpha);
  }

  basis(a, alpha, yaw0, yaw1, pitch, scale) {
    let dy = yaw1 - yaw0;
    if (dy > Math.PI) dy -= 2 * Math.PI; else if (dy < -Math.PI) dy += 2 * Math.PI;
    const x = a.px + (a.x - a.px) * alpha + (a.ox ?? 0), y = a.py + (a.y - a.py) * alpha + (a.oy ?? 0), h = a.ph + (a.h - a.ph) * alpha;
    this._e.set(0, yaw0 + dy * alpha, pitch, 'YZX');
    this._q.setFromEuler(this._e);
    return this._b.compose(this._p.set(x, h, -y), this._q, this._s.set(scale, scale, scale));
  }

  // Strength of the soft shadow under vehicles (lighter while real shadows are drawn).
  setContactShadow(k) { this.mats.shadow.opacity = k; }
  // Shadows under parked cars that are static meshes (generator view), while that layer shows.
  setStaticShadows(list) { this.staticShadows = list ?? []; }
  drawStaticShadows() {
    if (this.semantic || !this.staticShadows.length || this.viewer.groups?.get('car')?.visible === false) return;
    const m = this._m, q = this._q, up = this._p2 ??= new THREE.Vector3(0, 1, 0), black = this._c;
    for (const v of this.staticShadows) {
      q.setFromAxisAngle(up, v.yaw);
      m.compose(this._p.set(v.x + SHADOW_SHIFT, v.h + 0.08, -v.y + SHADOW_SHIFT), q, this._s.set(v.L + 1.1, 1, v.W + 1.1));
      this.pools.shadow.push(m, black, null);
    }
  }

  drawVehicles(list, alpha) {
    const P = this.pools, c = this._c, white = this._c2.set(0xffffff);
    const flick = performance.now() / 1000 * 3.5;
    for (const v of list) {
      if (this.cull && !this.near(v.x, v.y, v.L)) continue;
      v._parts ??= vehicleParts(v);
      const wear = v.wreck ? [2, 1] : (v._wear ??= wearOf(v));
      const pitch = v.ppitch + (v.pitch - v.ppitch) * alpha;
      const scale = 1 - Math.min(1, v.out / 1.2);
      const base = this.basis(v, alpha, v.pyaw, v.yaw, pitch, scale);
      const sem = this.semantic ? c.set(SEM[v.type]) : null;
      if (v.turretYaw) this._tm.makeTranslation(-0.4, 0, 0).multiply(this._tr.makeRotationY(v.turretYaw)).multiply(this._tt.makeTranslation(0.4, 0, 0));
      for (const part of v._parts) {
        const m = part.turret && v.turretYaw ? this._m.multiplyMatrices(base, this._tm).multiply(part.local) : this._m.multiplyMatrices(base, part.local);
        let col;
        if (sem) col = sem;
        else if (v.wreck && part.mat !== 'wheel' && !P[part.pool].skinned) col = c.set(0x141414);
        else if (part.mat === 'paint') col = c.set(part.c === 'cargo' ? (v.cargo ??= v.type === 'truck' ? v.color : v.rail ? 0xa9aeb3 : 0xe8e8e8) : v.type === 'truck' ? 0xd0d0d0 : v.color);
        else if (part.c === 'sirenL' || part.c === 'sirenR') {
          const on = v.siren && (Math.floor(flick + (v.id & 3) * 0.25) % 2 === 0) === (part.c === 'sirenL');
          col = c.set(on ? (part.c === 'sirenL' ? 0x3060ff : 0xff3030) : part.c === 'sirenL' ? 0x10183a : 0x3a1010);
        }
        else if (part.mat === 'tail') col = c.set(v.brake ? (this.night > 0.3 ? 0xff5040 : 0xff1a10) : this.night > 0.3 && !v.lightsOff ? 0xc8140c : 0x5a0f0c);
        else if (part.mat === 'head') col = c.set(0xfff4d6);
        else col = white;
        P[part.pool].push(m, col, v, part.cells, wear);
      }
      if (!this.semantic) {
        this.shadowLocal.makeScale(v.L + 1.1, 1, v.W + 1.1).setPosition(0, 0.08, 0);
        const sm = this._m.multiplyMatrices(base, this.shadowLocal);
        sm.elements[12] += SHADOW_SHIFT; sm.elements[14] += SHADOW_SHIFT;   // cast a little to the south-east
        P.shadow.push(sm, c.set(0), v);
      }
      if (this.night > 0.15 && !v.lightsOff && !v.wreck && !this.semantic) {
        const len = v.rail ? 36 : v.type === 'bus' || v.type === 'truck' ? 30 : v.type === 'tank' ? 22 : 26;
        this.beamLocal.makeScale(len, 1, Math.max(7, v.W * 4.4)).setPosition(v.L / 2 + len / 2 - 0.4, 0.07, 0);
        P.beam.push(this._m.multiplyMatrices(base, this.beamLocal), white, v);
        const lm = this._lm, lc = this._lc, hw = v.W / 2 - 0.3;
        // Headlamp glare in front of the bumper, tail lamps and their red light on the road.
        for (const sd of [-1, 1]) {
          lm.makeScale(1.5, 1, 1.5).setPosition(v.L / 2 + 0.25, 0.75, sd * hw);
          P.glare.push(this._m.multiplyMatrices(base, lm), lc.setRGB(2.2, 2.0, 1.6), v);
          lm.makeScale(0.8, 1, 0.8).setPosition(-v.L / 2 - 0.1, 0.85, sd * hw);
          P.glare.push(this._m.multiplyMatrices(base, lm), v.brake ? lc.setRGB(2.6, 0.18, 0.08) : lc.setRGB(1.2, 0.08, 0.04), v);
        }
        lm.makeScale(3.4, 1, v.W * 1.6).setPosition(-v.L / 2 - 1.1, 0.06, 0);
        P.glow.push(this._m.multiplyMatrices(base, lm), v.brake ? lc.setRGB(0.9, 0.06, 0.03) : lc.setRGB(0.36, 0.025, 0.015), v);
      }
      // Police lights: red and blue light thrown around the car while the siren is on.
      if (v.siren && !v.wreck && !this.semantic) {
        const on = Math.floor(flick + (v.id & 3) * 0.25) % 2 === 0, lm = this._lm, lc = this._lc;
        const k = 0.35 + 0.65 * this.night;
        lm.makeScale(13, 1, 13).setPosition(0, 0.06, on ? -1.2 : 1.2);
        P.glow.push(this._m.multiplyMatrices(base, lm), on ? lc.setRGB(0.25 * k, 0.4 * k, 1.6 * k) : lc.setRGB(1.6 * k, 0.12 * k, 0.12 * k), v);
        lm.makeScale(2.2, 1, 2.2).setPosition(0, v.H + 0.15, on ? -0.35 : 0.35);
        P.glare.push(this._m.multiplyMatrices(base, lm), on ? lc.setRGB(0.6, 0.9, 3) : lc.setRGB(3, 0.3, 0.3), v);
      }
    }
  }

  drawPeds(list, alpha) {
    const P = this.pools, c = this._c;
    const m = this._m, q = this._q, e = new THREE.Euler(), pos = this._p, sc = this._s;
    const local = new THREE.Matrix4();
    for (const p of list) {
      if (this.cull && !this.near(p.x, p.y)) continue;
      const k = p.size;
      // A knocked-down pedestrian (fall 0..1) tips over forward and lies flat.
      const base = this.basis(p, alpha, p.pyaw, p.yaw, p.fall ? -p.fall * Math.PI / 2 : 0, p.scale * k).clone();
      // States: 0 walking, 1 waiting to cross, 2 crossing, 3 sitting, 4 waiting at a stop,
      // 5 / 6 walking to / from a seat.
      const walking = !p.fall && (p.state === 0 || p.state === 2 || p.state === 5 || p.state === 6);
      const sw = walking ? Math.sin(p.gait) * 0.5 : 0;
      const at = (list, i) => list[((i % list.length) + list.length) % list.length];   // the player's id is -1
      const shirt = this.semantic ? SEM.person : (p.shirtHex ?? at(SHIRTS, p.shirt ?? 0));
      const trousers = this.semantic ? SEM.person : at(TROUSERS, p.id);
      const skin = this.semantic ? SEM.person : at(SKIN, p.id);
      // Styles (texture rows): top, trousers and shoes, hair; fixed per person.
      const hsh = Math.imul((p.id | 0) + 7, 2654435761) >>> 0;
      const vTop = hsh % PED_VARIANTS, vLeg = (hsh >>> 8) % PED_VARIANTS, vHead = (hsh >>> 16) % PED_VARIANTS;
      if (p.state === 3) {
        // Seated: hips on the seat (0.47 m), thighs forward, shins down, hands in the lap.
        const part = (pool, col, x, y, z, sx, sy, sz, rz = 0, vr = 0) => {
          e.set(0, 0, rz); q.setFromEuler(e);
          local.compose(pos.set(x, y, z), q, sc.set(sx, sy, sz));
          P[pool].push(m.multiplyMatrices(base, local), c.set(col), p, null, null, vr);
        };
        part('torso', shirt, -0.1, 0.77, 0, 0.24, 0.6, 0.42, 0.06, vTop);
        part('skin', skin, -0.07, 1.21, 0, 0.21, 0.24, 0.2, 0, vHead);
        for (const side of [-1, 1]) {
          part('leg', trousers, 0.13, 0.47, side * 0.1, 0.46, 0.16, 0.15, 0, vLeg);
          part('leg', trousers, 0.35, 0.24, side * 0.1, 0.15, 0.46, 0.14, 0, vLeg);
          part('arm', shirt, 0.02, 0.86, side * 0.24, 0.09, 0.46, 0.09, 0.55, vTop);
          part('hand', skin, 0.2, 0.66, side * 0.18, 0.085, 0.085, 0.085);
        }
        continue;
      }
      // Torso and head.
      local.compose(pos.set(0, 1.18, 0), q.identity(), sc.set(0.24, 0.6, 0.42));
      P.torso.push(m.multiplyMatrices(base, local), c.set(shirt), p, null, null, vTop);
      local.compose(pos.set(0.02, 1.62, 0), q.identity(), sc.set(0.21, 0.24, 0.2));
      P.skin.push(m.multiplyMatrices(base, local), c.set(skin), p, null, null, vHead);
      // Legs and arms swing about the lateral (z) axis at hip and shoulder.
      for (const [side, phase] of [[-1, 1], [1, -1]]) {
        e.set(0, 0, sw * phase);
        q.setFromEuler(e);
        local.compose(pos.set(0, 0.88, side * 0.1), q, sc.set(1, 1, 1));
        local.multiply(this._legT ??= new THREE.Matrix4().compose(new THREE.Vector3(0, -0.44, 0), new THREE.Quaternion(), new THREE.Vector3(0.16, 0.88, 0.15)));
        P.leg.push(m.multiplyMatrices(base, local), c.set(trousers), p, null, null, vLeg);
        e.set(0, 0, -sw * phase * 0.8);
        q.setFromEuler(e);
        local.compose(pos.set(0, 1.45, side * 0.27), q, sc.set(1, 1, 1));
        const shoulder = this._sh ??= new THREE.Matrix4();
        shoulder.copy(local);
        local.multiply(this._armT ??= new THREE.Matrix4().compose(new THREE.Vector3(0, -0.29, 0), new THREE.Quaternion(), new THREE.Vector3(0.09, 0.58, 0.09)));
        P.arm.push(m.multiplyMatrices(base, local), c.set(shirt), p, null, null, vTop);
        // The hand at the end of the arm.
        shoulder.multiply(this._handT ??= new THREE.Matrix4().compose(new THREE.Vector3(0, -0.62, 0), new THREE.Quaternion(), new THREE.Vector3(0.085, 0.085, 0.085)));
        P.hand.push(m.multiplyMatrices(base, shoulder), c.set(skin), p);
      }
    }
  }

  drawLamps(sim) {
    const P = this.pools, c = this._c, m = this._m, q = this._q.identity(), pos = this._p, sc = this._s;
    this.heads.forEach((h, i) => {
      if (this.cull && this.lampPos[i].length && !this.near(this.lampPos[i][0][0], -this.lampPos[i][0][2], 2)) return;
      const st = sim.headState(h);
      const lit = h.ped ? [st === 0 ? LAMP.r : null, st === 2 ? LAMP.g : null]
        : [st === 0 || st === 1 ? LAMP.r : null, st === 1 || st === 3 ? LAMP.a : null, st === 2 ? LAMP.g : null];
      this.lampPos[i].forEach(([x, y, z], k) => {
        const r = h.ped ? 0.17 : 0.2;
        m.compose(pos.set(x, y, z), q, sc.set(r, r, r));
        const col = this.semantic ? c.set(SEM.light) : (lit[k] ?? LAMP_OFF);
        P.lamp.push(m, col, null);
      });
    });
  }

  // Picking: nearest vehicle body or pedestrian torso along the ray.
  pick(raycaster) {
    if (!this.group.visible) return null;
    const targets = [this.pools.paint, this.pools.cabin, this.pools.torso, this.pools.leg, this.pools.arm, this.pools.glass];
    let best = null;
    for (const pool of targets) {
      if (!pool.n) continue;
      const hits = raycaster.intersectObject(pool.mesh, false);
      if (hits.length && (!best || hits[0].distance < best.distance)) best = { distance: hits[0].distance, agent: pool.owner[hits[0].instanceId] };
    }
    return best;
  }

  select(agent) { this.selected = agent; this.marker.visible = !!agent && this.group.visible; }

  updateMarker(sim, alpha) {
    const a = this.selected;
    if (!a || !sim) { this.marker.visible = false; return; }
    const alive = a.rail ? !!sim.rail?.cars.includes(a) : a.ty ? sim.vehicles.includes(a) : sim.peds.includes(a);
    if (!alive) { this.marker.visible = false; return; }
    const isV = !!a.ty || !!a.rail;
    const L = isV ? a.L : 0.7, W = isV ? a.W : 0.7, H = isV ? a.H : 1.8 * a.size;
    const base = this.basis(a, alpha, a.pyaw, a.yaw, isV ? a.pitch : 0, 1);
    const local = new THREE.Matrix4().compose(new THREE.Vector3(0, H / 2, 0), new THREE.Quaternion(), new THREE.Vector3(L + 0.4, H + 0.3, W + 0.4));
    this.marker.matrixAutoUpdate = false;
    this.marker.matrix.multiplyMatrices(base, local);
    this.marker.visible = this.group.visible;
  }

  dispose() {
    for (const p of Object.values(this.pools)) p.dispose();
    this.viewer.scene.remove(this.group, this.marker);
  }
}
