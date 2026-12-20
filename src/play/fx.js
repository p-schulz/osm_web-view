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
