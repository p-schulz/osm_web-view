// three.js rendering of the traffic simulation: instanced vehicles and pedestrians,
// signal poles with live lamp states, picking and a selection marker.
// Coordinates: generator (x east, y north, h up) -> three (x, h, -y).

import * as THREE from 'three';
import { glowTexture } from '../materials.js';

const SEM = {
  car: 0x00008e, van: 0x00008e, truck: 0x000046, bus: 0x003c64,
  person: 0xdc143c, light: 0xfaaa1e, pole: 0x999999,
};
const SHIRTS = [0x2f4f6f, 0x8b2f2f, 0xd9d4c7, 0x3d5c3a, 0x6a4c93, 0xc28a2c, 0x1f1f1f, 0x4f7fa8];
const TROUSERS = [0x22252b, 0x34405a, 0x4a3d30, 0x2b2b2b];
const SKIN = [0xe0b48f, 0xc68a62, 0x8d5a3b, 0xf1c7a5];
const LAMP_OFF = new THREE.Color(0x1d1d1d);
const LAMP = { r: new THREE.Color(0xff2a1a), a: new THREE.Color(0xffb000), g: new THREE.Color(0x2bff6a) };

// Part boxes in the vehicle frame: x forward from the centre, y up from the road, z right.
// [material, colour slot, cx, cy, cz, sx, sy, sz]
function vehicleParts(v) {
  const L = v.L, W = v.W, H = v.H, P = [];
  const box = (m, c, cx, cy, cz, sx, sy, sz) => P.push([m, c, cx, cy, cz, sx, sy, sz]);
  if (v.type === 'car') {
    box('paint', 'body', 0, 0.52, 0, L, 0.5, W);
    box('glass', null, -0.06 * L, (0.77 + H - 0.07) / 2, 0, 0.52 * L, H - 0.07 - 0.77, W * 0.88);
    box('paint', 'body', -0.07 * L, H - 0.035, 0, 0.47 * L, 0.07, W * 0.84);
  } else if (v.type === 'van') {
    box('paint', 'body', -0.06 * L, (0.3 + H) / 2, 0, 0.88 * L, H - 0.3, W);
    box('paint', 'body', 0.41 * L, 0.66, 0, 0.18 * L, 0.72, W * 0.98);
    box('glass', null, 0.37 * L, 1.38, 0, 0.08, 0.62, W * 0.9);
    box('glass', null, 0.22 * L, 1.42, 0, 0.3 * L, 0.5, W + 0.02);
  } else if (v.type === 'bus') {
    box('paint', 'body', 0, (0.32 + H) / 2, 0, L, H - 0.32, W);
    box('glass', null, -0.01 * L, 1.95, 0, 0.94 * L, 0.95, W + 0.03);
    box('glass', null, L / 2 + 0.005, 1.55, 0, 0.04, 1.7, W * 0.9);
  } else {
    box('paint', 'body', L / 2 - 1.15, 1.65, 0, 2.3, 2.5, W);
    box('glass', null, L / 2 + 0.005, 2.25, 0, 0.04, 0.75, W * 0.86);
    box('paint', 'cargo', -1.25, (0.95 + H) / 2, 0, L - 2.6, H - 0.95, W);
    box('dark', null, -0.4, 0.72, 0, L - 1.2, 0.32, W * 0.7);
  }
  // Lights (rear: brake, front: head).
  const ly = v.type === 'car' ? 0.68 : 0.9;
  for (const s of [-1, 1]) {
    box('tail', null, -L / 2 - 0.012, ly, s * (W / 2 - 0.22), 0.03, 0.12, 0.28);
    box('head', null, L / 2 + 0.012, ly - 0.08, s * (W / 2 - 0.25), 0.03, 0.1, 0.26);
  }
  const r = v.type === 'car' ? 0.31 : v.type === 'van' ? 0.35 : 0.5;
  const ax = v.type === 'car' ? L / 2 - 0.8 : v.type === 'van' ? L / 2 - 0.9 : L / 2 - 1.5;
  const bx = v.type === 'bus' ? -L / 2 + 2.6 : -(L / 2 - (v.type === 'truck' ? 1.6 : 0.85));
  const wheels = [];
  for (const x of [ax, bx]) for (const s of [-1, 1]) wheels.push([x, r, s * (W / 2 - 0.16), r, 0.24]);
  const mats = [];
  const m = new THREE.Matrix4();
  for (const [mat, c, cx, cy, cz, sx, sy, sz] of P) {
    mats.push({ mat, c, local: new THREE.Matrix4().compose(new THREE.Vector3(cx, cy, cz), new THREE.Quaternion(), new THREE.Vector3(sx, sy, sz)) });
  }
  for (const [x, y, z, rr, w] of wheels) {
    mats.push({ mat: 'wheel', c: null, local: m.clone().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion(), new THREE.Vector3(2 * rr, 2 * rr, w)) });
  }
  return mats;
}

class Pool {
  // Growable instanced mesh with an owner per instance (for picking).
  constructor(group, geometry, material, name, cast = true) {
    this.group = group; this.geometry = geometry; this.material = material; this.name = name; this.cast = cast;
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
    mesh.frustumCulled = false;
    mesh.count = 0;
    if (this.mesh) { this.group.remove(this.mesh); this.mesh.dispose(); }
    this.group.add(mesh);
    this.mesh = mesh; this.cap = cap;
  }
  begin() { this.n = 0; }
  push(matrix, color, owner) {
    if (this.n >= this.cap) this.ensure(this.n + 1);
    this.mesh.setMatrixAt(this.n, matrix);
    this.mesh.instanceColor.setXYZ(this.n, color.r, color.g, color.b);
    this.owner[this.n] = owner;
    this.n++;
  }
  end() {
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.instanceColor.needsUpdate = true;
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
    const head = new THREE.SphereGeometry(0.5, 12, 8);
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
    this.pools = {
      paint: new Pool(g, box, this.mats.paint, 'vehicle_body'),
      glass: new Pool(g, box, this.mats.glass, 'vehicle_glass'),
      dark: new Pool(g, box, this.mats.dark, 'vehicle_chassis'),
      wheel: new Pool(g, wheel, this.mats.wheel, 'vehicle_wheels'),
      tail: new Pool(g, box, this.mats.lamp, 'vehicle_taillights', false),
      head: new Pool(g, box, this.mats.lamp, 'vehicle_headlights', false),
      torso: new Pool(g, box, this.mats.cloth, 'pedestrian_torso'),
      limb: new Pool(g, box, this.mats.cloth, 'pedestrian_limbs'),
      skin: new Pool(g, head, this.mats.skin, 'pedestrian_head'),
      lamp: new Pool(g, head, this.mats.lamp, 'signal_lamps', false),
    };
    // Headlight beams on the road at night (additive decals).
    this.night = 0;
    this.mats.beam = new THREE.MeshBasicMaterial({ map: glowTexture('beam'), color: '#fff0c8', transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    this.pools.beam = new Pool(g, new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), this.mats.beam, 'headlight_beams', false);
    this.pools.beam.mesh.renderOrder = 4;
    this.beamLocal = new THREE.Matrix4();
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
      if (k === 'beam') { pool.mesh.visible = !this.semantic; continue; }
      const real = { paint: M.paint, glass: M.glass, dark: M.dark, wheel: M.wheel, tail: M.lamp, head: M.lamp, torso: M.cloth, limb: M.cloth, skin: M.skin, lamp: M.lamp }[k];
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
    this.mats.beam.opacity = Math.min(1, f * 0.85);
  }

  // extra: {vehicles, peds} drawn like simulated agents (player, parked cars).
  update(sim, alpha, extra = null) {
    const P = this.pools;
    for (const p of Object.values(P)) p.begin();
    if (sim) {
      this.drawVehicles(extra?.vehicles ? [...sim.vehicles, ...extra.vehicles] : sim.vehicles, alpha);
      this.drawPeds(extra?.peds ? [...sim.peds, ...extra.peds] : sim.peds, alpha);
      this.drawLamps(sim);
    }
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

  drawVehicles(list, alpha) {
    const P = this.pools, c = this._c, white = this._c2.set(0xffffff);
    for (const v of list) {
      v._parts ??= vehicleParts(v);
      const pitch = v.ppitch + (v.pitch - v.ppitch) * alpha;
      const scale = 1 - Math.min(1, v.out / 1.2);
      const base = this.basis(v, alpha, v.pyaw, v.yaw, pitch, scale);
      const sem = this.semantic ? c.set(SEM[v.type]) : null;
      for (const part of v._parts) {
        const m = this._m.multiplyMatrices(base, part.local);
        let col;
        if (sem) col = sem;
        else if (part.mat === 'paint') col = c.set(part.c === 'cargo' ? (v.cargo ??= v.type === 'truck' ? v.color : 0xe8e8e8) : v.type === 'truck' ? 0xd0d0d0 : v.color);
        else if (part.mat === 'tail') col = c.set(v.brake ? (this.night > 0.3 ? 0xff5040 : 0xff1a10) : this.night > 0.3 && !v.lightsOff ? 0xc8140c : 0x5a0f0c);
        else if (part.mat === 'head') col = c.set(0xfff4d6);
        else col = white;
        P[part.mat].push(m, col, v);
      }
      if (this.night > 0.15 && !v.lightsOff && !this.semantic) {
        const len = v.type === 'bus' || v.type === 'truck' ? 18 : 15;
        this.beamLocal.makeScale(len, 1, v.W * 2.6).setPosition(v.L / 2 + len / 2 - 0.3, 0.07, 0);
        P.beam.push(this._m.multiplyMatrices(base, this.beamLocal), white, v);
      }
    }
  }

  drawPeds(list, alpha) {
    const P = this.pools, c = this._c;
    const m = this._m, q = this._q, e = new THREE.Euler(), pos = this._p, sc = this._s;
    const local = new THREE.Matrix4();
    for (const p of list) {
      const k = p.size;
      const base = this.basis(p, alpha, p.pyaw, p.yaw, 0, p.scale * k).clone();
      // States: 0 walking, 1 waiting to cross, 2 crossing, 3 sitting, 4 waiting at a stop,
      // 5 / 6 walking to / from a seat.
      const walking = p.state === 0 || p.state === 2 || p.state === 5 || p.state === 6;
      const sw = walking ? Math.sin(p.gait) * 0.5 : 0;
      const shirt = this.semantic ? SEM.person : (p.shirtHex ?? SHIRTS[p.shirt % SHIRTS.length]);
      const trousers = this.semantic ? SEM.person : TROUSERS[p.id % TROUSERS.length];
      const skin = this.semantic ? SEM.person : SKIN[p.id % SKIN.length];
      if (p.state === 3) {
        // Seated: hips on the seat (0.47 m), thighs forward, shins down, hands in the lap.
        const part = (pool, col, x, y, z, sx, sy, sz, rz = 0) => {
          e.set(0, 0, rz); q.setFromEuler(e);
          local.compose(pos.set(x, y, z), q, sc.set(sx, sy, sz));
          P[pool].push(m.multiplyMatrices(base, local), c.set(col), p);
        };
        part('torso', shirt, -0.1, 0.77, 0, 0.24, 0.6, 0.42, 0.06);
        part('skin', skin, -0.07, 1.21, 0, 0.21, 0.24, 0.2);
        for (const side of [-1, 1]) {
          part('limb', trousers, 0.13, 0.47, side * 0.1, 0.46, 0.16, 0.15);
          part('limb', trousers, 0.35, 0.24, side * 0.1, 0.15, 0.46, 0.14);
          part('limb', shirt, 0.02, 0.86, side * 0.24, 0.09, 0.46, 0.09, 0.55);
        }
        continue;
      }
      // Torso and head.
      local.compose(pos.set(0, 1.18, 0), q.identity(), sc.set(0.24, 0.6, 0.42));
      P.torso.push(m.multiplyMatrices(base, local), c.set(shirt), p);
      local.compose(pos.set(0.02, 1.62, 0), q.identity(), sc.set(0.21, 0.24, 0.2));
      P.skin.push(m.multiplyMatrices(base, local), c.set(skin), p);
      // Legs and arms swing about the lateral (z) axis at hip and shoulder.
      for (const [side, phase] of [[-1, 1], [1, -1]]) {
        e.set(0, 0, sw * phase);
        q.setFromEuler(e);
        local.compose(pos.set(0, 0.88, side * 0.1), q, sc.set(1, 1, 1));
        local.multiply(new THREE.Matrix4().compose(new THREE.Vector3(0, -0.44, 0), new THREE.Quaternion(), new THREE.Vector3(0.16, 0.88, 0.15)));
        P.limb.push(m.multiplyMatrices(base, local), c.set(trousers), p);
        e.set(0, 0, -sw * phase * 0.8);
        q.setFromEuler(e);
        local.compose(pos.set(0, 1.45, side * 0.27), q, sc.set(1, 1, 1));
        local.multiply(new THREE.Matrix4().compose(new THREE.Vector3(0, -0.29, 0), new THREE.Quaternion(), new THREE.Vector3(0.09, 0.58, 0.09)));
        P.limb.push(m.multiplyMatrices(base, local), c.set(shirt), p);
      }
    }
  }

  drawLamps(sim) {
    const P = this.pools, c = this._c, m = this._m, q = this._q.identity(), pos = this._p, sc = this._s;
    this.heads.forEach((h, i) => {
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
    const targets = [this.pools.paint, this.pools.torso, this.pools.limb, this.pools.glass];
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
    const alive = a.ty ? sim.vehicles.includes(a) : sim.peds.includes(a);
    if (!alive) { this.marker.visible = false; return; }
    const isV = !!a.ty;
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
