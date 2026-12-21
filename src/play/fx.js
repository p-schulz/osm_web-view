// Free-roam effects: target markers (light column and ground ring), the phone booth,
// explosions with smoke, tracer lines, muzzle flashes and cannon shells. Plain three.js
// meshes in the viewer's scene; world frame x east, y north, h up -> three (x, h, -y).

import * as THREE from 'three';

const additive = (color, opacity = 1) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });

// Vertical column of light with a pulsing ring on the ground.
export class Marker {
  constructor(scene, color) {
    this.group = new THREE.Group();
    const beamGeo = new THREE.CylinderGeometry(1.1, 1.1, 60, 20, 1, true).translate(0, 30, 0);
    // Fades upward: vertex alpha via a gradient texture on the side.
    const cv = document.createElement('canvas'); cv.width = 4; cv.height = 64;
    const ctx = cv.getContext('2d'), gr = ctx.createLinearGradient(0, 64, 0, 0);
    gr.addColorStop(0, 'rgba(255,255,255,0.9)'); gr.addColorStop(0.35, 'rgba(255,255,255,0.35)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gr; ctx.fillRect(0, 0, 4, 64);
    const tex = new THREE.CanvasTexture(cv);
    this.beamMat = new THREE.MeshBasicMaterial({ color, map: tex, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    this.beam = new THREE.Mesh(beamGeo, this.beamMat);
    this.ringMat = additive(color, 0.9);
    this.ring = new THREE.Mesh(new THREE.RingGeometry(2.2, 2.7, 48).rotateX(-Math.PI / 2), this.ringMat);
    this.ring.position.y = 0.06;
    this.ring.renderOrder = 6; this.beam.renderOrder = 6;
    this.group.add(this.beam, this.ring);
    this.group.visible = false;
    scene.add(this.group);
    this.t = 0;
  }
  set(p, color) {
    if (!p) { this.group.visible = false; return; }
    this.group.visible = true;
    this.group.position.set(p.x, p.h ?? 0, -p.y);
    if (color != null) { this.beamMat.color.set(color); this.ringMat.color.set(color); }
  }
  update(dt) {
    if (!this.group.visible) return;
    this.t += dt;
    const k = 1 + 0.15 * Math.sin(this.t * 5);
    this.ring.scale.set(k, 1, k);
    this.beamMat.opacity = 0.45 + 0.15 * Math.sin(this.t * 3);
  }
}

// Phone booth: a slim box with glass panels, a lit sign on top and a lamp that flashes
// while the phone rings. 1.0 x 1.0 x 2.4 m.
export function phoneBooth(scene) {
  const g = new THREE.Group();
  const frame = new THREE.MeshStandardMaterial({ color: 0x2f7d6d, roughness: 0.5, metalness: 0.3 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x9fc4d6, roughness: 0.1, metalness: 0.2, transparent: true, opacity: 0.35, depthWrite: false });
  const dark = new THREE.MeshStandardMaterial({ color: 0x1b1d20, roughness: 0.6 });
  const box = (m, x, y, z, sx, sy, sz) => { const b = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), m); b.position.set(x, y, z); g.add(b); return b; };
  for (const [x, z] of [[-0.48, -0.48], [0.48, -0.48], [-0.48, 0.48], [0.48, 0.48]]) box(frame, x, 1.15, z, 0.07, 2.3, 0.07);
  box(frame, 0, 2.36, 0, 1.06, 0.14, 1.06);
  box(frame, 0, 0.04, 0, 1.0, 0.08, 1.0);
  for (const [x, z, sx, sz] of [[0, -0.48, 0.9, 0.02], [-0.48, 0, 0.02, 0.9], [0.48, 0, 0.02, 0.9]]) box(glass, x, 1.25, z, sx, 1.9, sz);
  box(dark, 0, 1.35, -0.42, 0.34, 0.5, 0.1);                         // the phone
  const signMat = new THREE.MeshBasicMaterial({ color: 0xf2f2e8, toneMapped: false });
  box(signMat, 0, 2.52, 0, 0.9, 0.18, 0.9);
  const lampMat = new THREE.MeshBasicMaterial({ color: 0xffb000, toneMapped: false });
  const lamp = box(lampMat, 0, 2.7, 0, 0.22, 0.18, 0.22);
  const glowMat = additive(0xffb000, 0);
  const glow = new THREE.Mesh(new THREE.SphereGeometry(1.4, 16, 10), glowMat);
  glow.position.y = 2.7;
  g.add(glow);
  g.visible = false;
  scene.add(g);
  return {
    group: g,
    // Open side toward (fx, fy) in the world frame.
    place(x, y, h, fx, fy) { g.position.set(x, h, -y); g.rotation.y = Math.atan2(fx, -fy); g.visible = true; },
    ring(on, t) {
      const blink = on && Math.floor(t * 4) % 2 === 0;
      lampMat.color.set(blink ? 0xffd040 : on ? 0x8a5a00 : 0x3a3020);
      glowMat.opacity = blink ? 0.35 : 0;
      lamp.scale.setScalar(on ? 1 + 0.25 * Math.sin(t * 25) : 1);
    },
  };
}

// Short-lived effects: explosions (fireball, flash light, smoke), tracers, flashes, shells.
export class Effects {
  constructor(scene) {
    this.scene = scene;
    this.items = [];
    this.sphere = new THREE.SphereGeometry(1, 14, 10);
    this.smokeMat = new THREE.MeshStandardMaterial({ color: 0x3a3836, roughness: 1, transparent: true, opacity: 0.6, depthWrite: false });
  }
  add(mesh, life, update) { this.scene.add(mesh); this.items.push({ mesh, life, t: 0, update }); }
  explosion(x, y, h, size = 1) {
    const fire = new THREE.Mesh(this.sphere, additive(0xffa030, 1));
    fire.position.set(x, h + 1, -y);
    this.add(fire, 0.7, (m, k) => { m.scale.setScalar(size * (1.5 + 5 * k)); m.material.opacity = 1 - k; m.material.color.setHSL(0.08 - 0.06 * k, 1, 0.6 - 0.3 * k); });
    const light = new THREE.PointLight(0xffa040, 60 * size, 30 * size, 2);
    light.position.set(x, h + 3, -y);
    this.add(light, 0.5, (m, k) => { m.intensity = 60 * size * (1 - k); });
    for (let i = 0; i < 7; i++) this.smoke(x + (Math.random() - 0.5) * 3 * size, y + (Math.random() - 0.5) * 3 * size, h + 0.5, 1.2 * size, 2.5 + Math.random() * 2);
  }
  smoke(x, y, h, size = 1, life = 2.5) {
    const m = new THREE.Mesh(this.sphere, this.smokeMat.clone());
    m.position.set(x, h, -y);
    const vx = (Math.random() - 0.5) * 0.8, vy = (Math.random() - 0.5) * 0.8;
    this.add(m, life, (o, k, dt) => { o.position.x += vx * dt; o.position.z -= vy * dt; o.position.y += 1.6 * dt; o.scale.setScalar(size * (0.6 + 1.8 * k)); o.material.opacity = 0.55 * (1 - k); });
  }
  tracer(ax, ay, ah, bx, by, bh) {
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(ax, ah, -ay), new THREE.Vector3(bx, bh, -by)]);
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0xfff2b0, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
    this.add(line, 0.08, (o, k) => { o.material.opacity = 0.9 * (1 - k); });
  }
  flash(x, y, h, size = 0.35) {
    const m = new THREE.Mesh(this.sphere, additive(0xffe080, 1));
    m.position.set(x, h, -y);
    m.scale.setScalar(size);
    this.add(m, 0.06, (o, k) => { o.material.opacity = 1 - k; });
  }
  // Cannon shell: a small glowing slug the caller moves; drop() removes it.
  shell() {
    const m = new THREE.Mesh(this.sphere, additive(0xffd080, 1));
    m.scale.setScalar(0.22);
    this.scene.add(m);
    return m;
  }
  drop(m) { this.scene.remove(m); m.material.dispose(); }
  update(dt) {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      it.t += dt;
      const k = Math.min(1, it.t / it.life);
      it.update?.(it.mesh, k, dt);
      if (k >= 1) {
        this.scene.remove(it.mesh);
        if (it.mesh.geometry && it.mesh.geometry !== this.sphere) it.mesh.geometry.dispose();
        it.mesh.material?.dispose?.();
        this.items.splice(i, 1);
      }
    }
  }
}

// ---------- blood (opt-in) ----------
// When a pedestrian is run over, shot or caught in a blast: droplets fly and fall, a pool
// spreads under the body, splatter lands in the direction of the hit, and a vehicle that
// drives through a fresh pool prints red tyre marks for a while. Stains are lit like the
// ground (dark at night), dry to brown and go after about two minutes. Stylised: no wounds or
// body parts, only stains.
function bloodTexture(kind) {
  const S = 128, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  let s = kind === 'pool' ? 3 : kind === 'splat' ? 11 : 29;
  const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const blob = (x, y, rad, a) => {
    g.fillStyle = `rgba(${110 + r() * 40 | 0},${8 + r() * 10 | 0},${8 + r() * 8 | 0},${a})`;
    g.beginPath();
    for (let k = 0; k <= 18; k++) {
      const t = (k / 18) * 6.283, rr = rad * (0.75 + 0.35 * r());
      if (k) g.lineTo(x + Math.cos(t) * rr, y + Math.sin(t) * rr); else g.moveTo(x + Math.cos(t) * rr, y + Math.sin(t) * rr);
    }
    g.fill();
  };
  if (kind === 'pool') {
    for (let k = 0; k < 9; k++) blob(S / 2 + (r() - 0.5) * 34, S / 2 + (r() - 0.5) * 34, 16 + r() * 18, 0.85);
    blob(S / 2, S / 2, 30, 0.9);
    for (let k = 0; k < 14; k++) { const a = r() * 6.283, d = 40 + r() * 20; blob(S / 2 + Math.cos(a) * d, S / 2 + Math.sin(a) * d, 1.5 + r() * 3, 0.85); }
  } else if (kind === 'splat') {
    // Spray toward +u: a blob at the near end and droplets thinning out ahead.
    blob(S * 0.22, S / 2, 14, 0.85);
    for (let k = 0; k < 60; k++) {
      const u = 0.2 + 0.75 * Math.pow(r(), 0.7), v = (r() - 0.5) * (0.25 + 0.6 * u);
      blob(S * u, S / 2 + v * S, (1 + 5 * (1 - u)) * (0.5 + r()), 0.8);
    }
  } else {
    // Tyre print along u: rows of tread blocks.
    for (let x = 4; x < S - 4; x += 10) for (const y of [S * 0.3, S * 0.55]) { g.fillStyle = `rgba(120,10,10,${0.5 + r() * 0.4})`; g.fillRect(x + r() * 2, y, 6, S * 0.15); }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

class DecalPool {
  // Flat, lit, alpha-blended decals in a ring buffer; per-instance alpha and colour.
  constructor(scene, kind, cap) {
    this.cap = cap; this.n = 0; this.next = 0; this.items = [];
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.alpha = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
    this.alpha.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aAlpha', this.alpha);
    const m = new THREE.MeshLambertMaterial({ map: bloodTexture(kind), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
    m.onBeforeCompile = sh => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float aAlpha;\nvarying float vAlpha;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAlpha = aAlpha;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vAlpha;')
        .replace('#include <map_fragment>', '#include <map_fragment>\ndiffuseColor.a *= vAlpha;');
    };
    this.mesh = new THREE.InstancedMesh(geo, m, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.name = `blood_${kind}`;
    scene.add(this.mesh);
    this._m = new THREE.Matrix4(); this._q = new THREE.Quaternion(); this._p = new THREE.Vector3(); this._s = new THREE.Vector3(); this._up = new THREE.Vector3(0, 1, 0);
  }
  // it: { x, y, h, yaw (map heading: +u of the texture points that way), sx, sz, grow, life, a, t }
  add(it) {
    const i = this.next;
    this.next = (this.next + 1) % this.cap;
    this.n = Math.min(this.cap, this.n + 1);
    this.items[i] = { t: 0, grow: 0.2, life: 120, a: 1, ...it };
    this.mesh.count = this.n;
    return this.items[i];
  }
  update(dt) {
    for (let i = 0; i < this.n; i++) {
      const it = this.items[i];
      if (!it) continue;
      it.t += dt;
      const g = it.grow > 0 ? Math.min(1, 0.3 + (0.7 * it.t) / it.grow) : 1;
      const fade = Math.min(1, Math.max(0, (it.life - it.t) / 6));
      const dry = Math.min(1, it.t / 70);
      this._q.setFromAxisAngle(this._up, it.yaw);
      this._m.compose(this._p.set(it.x, it.h, -it.y), this._q, this._s.set(it.sx * g, 1, it.sz * g));
      this.mesh.setMatrixAt(i, this._m);
      this.alpha.array[i] = it.a * fade;
      this.mesh.instanceColor.setXYZ(i, 1 - 0.45 * dry, 1 - 0.55 * dry, 1 - 0.5 * dry);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.instanceColor.needsUpdate = true;
    this.alpha.needsUpdate = true;
  }
}

export class Blood {
  // groundAt(x, y, h): the surface height near h.
  constructor(scene, groundAt) {
    this.scene = scene; this.groundAt = groundAt;
    this.pools = new DecalPool(scene, 'pool', 160);
    this.splats = new DecalPool(scene, 'splat', 320);
    this.tracks = new DecalPool(scene, 'track', 600);
    const N = this.dropN = 900;
    this.drops = new Float32Array(N * 7);            // x, y, h, vx, vy, vh, floor (world frame)
    for (let i = 0; i < N; i++) this.drops[i * 7 + 2] = -1e4;   // parked
    this.dropNext = 0;
    const pos = new Float32Array(N * 3).fill(-1e4);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.dropMat = new THREE.PointsMaterial({ color: 0x8a0d0d, size: 0.13, sizeAttenuation: true, transparent: true, depthWrite: false });
    this.dropMesh = new THREE.Points(g, this.dropMat);
    this.dropMesh.frustumCulled = false;
    this.dropMesh.name = 'blood_drops';
    scene.add(this.dropMesh);
    this.live = 0;
  }
  // A hit at (x, y, h) pushed along (dx, dy); power ~ 0.5 (shot) .. 2 (fast car).
  hit(x, y, h, dx, dy, power = 1) {
    power = Math.min(2, power);
    const L = Math.hypot(dx, dy) || 1, ux = dx / L, uy = dy / L, g = this.groundAt(x, y, h);
    // Droplets: a cone along the hit with some spread, launched from chest height.
    const n = Math.round(30 + 40 * power);
    for (let k = 0; k < n; k++) {
      const i = this.dropNext, o = i * 7;
      this.dropNext = (this.dropNext + 1) % this.dropN;
      const sp = (1.5 + Math.random() * 4) * (0.6 + power * 0.5), side = (Math.random() - 0.5) * 1.4;
      const D = this.drops;
      D[o] = x; D[o + 1] = y; D[o + 2] = h + 0.6 + Math.random() * 0.7;
      D[o + 3] = (ux - uy * side) * sp; D[o + 4] = (uy + ux * side) * sp; D[o + 5] = 1 + Math.random() * 3;
      D[o + 6] = g;
    }
    this.live = 2.5;
    // Splatter thrown ahead, then the pool spreading under the body.
    const yaw = Math.atan2(uy, ux);
    for (let k = 0, m = 2 + Math.round(power * 2); k < m; k++) {
      const d = 0.6 + Math.random() * (1.2 + 2 * power), a = yaw + (Math.random() - 0.5) * 0.7;
      const sx = x + Math.cos(a) * d, sy = y + Math.sin(a) * d;
      this.splats.add({ x: sx, y: sy, h: this.groundAt(sx, sy, h) + 0.03, yaw: a, sx: 1.6 + Math.random() * 1.6 * power, sz: 0.9 + Math.random() * 0.8, grow: 0.15, life: 110 + Math.random() * 20 });
    }
    this.pools.add({ x: x + ux * 0.5, y: y + uy * 0.5, h: g + 0.035, yaw: Math.random() * 6.283, sx: 1.7 + 0.6 * power, sz: 1.5 + 0.6 * power, grow: 3, life: 120, fresh: true });
  }
  // A fresh pool (younger than 90 s) within r of (x, y).
  nearPool(x, y, r) {
    for (const it of this.pools.items) if (it && it.t < 90 && Math.abs(it.x - x) < r && Math.abs(it.y - y) < r && Math.hypot(it.x - x, it.y - y) < r) return it;
    return null;
  }
  // One tyre print, a = strength 0..1.
  track(x, y, h, yaw, a) { this.tracks.add({ x, y, h: h + 0.025, yaw, sx: 0.75, sz: 0.24, grow: 0, life: 90, a }); }
  update(dt, night = 0) {
    this.pools.update(dt); this.splats.update(dt); this.tracks.update(dt);
    // Lit stains need no help; the unlit droplets darken at night.
    this.dropMat.color.setRGB(0.54, 0.05, 0.05).multiplyScalar(1 - 0.6 * night);
    if (this.live <= 0) return;
    this.live -= dt;
    const D = this.drops, pos = this.dropMesh.geometry.attributes.position.array;
    for (let i = 0; i < this.dropN; i++) {
      const o = i * 7;
      if (D[o + 2] < -1e3) continue;
      if (D[o + 2] <= D[o + 6]) { pos[i * 3 + 1] = -1e4; D[o + 2] = -1e4; continue; }   // landed: gone into the stains
      D[o + 5] -= 9.8 * dt;
      D[o] += D[o + 3] * dt; D[o + 1] += D[o + 4] * dt; D[o + 2] += D[o + 5] * dt;
      pos[i * 3] = D[o]; pos[i * 3 + 1] = D[o + 2]; pos[i * 3 + 2] = -D[o + 1];
    }
    this.dropMesh.geometry.attributes.position.needsUpdate = true;
  }
  setVisible(v) { for (const m of [this.pools.mesh, this.splats.mesh, this.tracks.mesh, this.dropMesh]) m.visible = v; }
}
