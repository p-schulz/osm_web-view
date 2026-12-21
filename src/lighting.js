// Continuous time of day: sun position from latitude, longitude, date and local solar time,
// lighting interpolated over the sun's elevation, weather modifiers, and the retro pixel
// post-process.

import * as THREE from 'three';

import { RAD, dayOfYear, sunPosition, sunTimes, presetHour, formatClock, PRESET_ORDER, PRESET_LABEL } from './sun.js';
export { dayOfYear, sunPosition, sunTimes, presetHour, formatClock, PRESET_ORDER, PRESET_LABEL };

// Direction toward the sun in three.js axes (x east, y up, z south).
export function sunVector(azimuth, elevation, out = new THREE.Vector3()) {
  const a = azimuth * RAD, e = elevation * RAD;
  return out.set(Math.sin(a) * Math.cos(e), Math.sin(e), -Math.cos(a) * Math.cos(e));
}
// Lighting keyframes over sun elevation (degrees). sky: zenith, middle, horizon.
const KEYS = [
  { e: -14, sun: '#9fb3ea', sunI: 0, hemiSky: '#3a4a78', hemiGround: '#14141c', hemiI: 0.8, exposure: 1.2, sky: ['#03050c', '#0b1226', '#1a2240'], fog: '#0c1222', night: 1 },
  { e: -7, sun: '#9fb3ea', sunI: 0, hemiSky: '#46528a', hemiGround: '#1a1a24', hemiI: 0.82, exposure: 1.18, sky: ['#070b1e', '#1c2450', '#3d3a66'], fog: '#1e2240', night: 0.95 },
  { e: -2, sun: '#ff7040', sunI: 0, hemiSky: '#9a86b8', hemiGround: '#3a3040', hemiI: 0.95, exposure: 1.1, sky: ['#1d2656', '#7c6a9c', '#e88a68'], fog: '#6a5a7c', night: 0.75 },
  { e: 2, sun: '#ff8a50', sunI: 1.3, hemiSky: '#d0a8bf', hemiGround: '#4a3c42', hemiI: 1.05, exposure: 1.05, sky: ['#2c3566', '#b8728a', '#f39a5e'], fog: '#a67f86', night: 0.5 },
  { e: 8, sun: '#ffb684', sunI: 1.8, hemiSky: '#f3cdb6', hemiGround: '#5a4c45', hemiI: 1.15, exposure: 1.05, sky: ['#5f6f9a', '#e9a98f', '#f6cfa0'], fog: '#d9b3a2', night: 0.15 },
  { e: 20, sun: '#ffe6c4', sunI: 2.1, hemiSky: '#e4e8ee', hemiGround: '#5b5348', hemiI: 1.3, exposure: 1.05, sky: ['#5f86bd', '#a3bad3', '#d4d9dc'], fog: '#c4cbd2', night: 0 },
  { e: 45, sun: '#fff4e0', sunI: 2.2, hemiSky: '#dfe9f3', hemiGround: '#5b5348', hemiI: 1.4, exposure: 1.05, sky: ['#5a83c0', '#9fbbd9', '#c9d6e1'], fog: '#b9c8d6', night: 0 },
];
const MOON = sunVector(200, 52);
const tmpA = new THREE.Color(), tmpB = new THREE.Color();
const mixCol = (a, b, t, out) => out.copy(tmpA.set(a)).lerp(tmpB.set(b), t);
const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
// Desaturate toward grey of the same brightness, then darken.
const overcastCol = (c, k, dark) => { const l = c.r * 0.3 + c.g * 0.55 + c.b * 0.15; return c.lerp(tmpA.setRGB(l, l, l), k).multiplyScalar(1 - dark); };

// Full lighting state for a sun position and weather ({rain, fog} in 0..1).
export function lightingAt(sun, weather = {}) {
  const e = sun.elevation;
  let i = 0;
  while (i < KEYS.length - 2 && e > KEYS[i + 1].e) i++;
  const A = KEYS[i], B = KEYS[i + 1];
  const t = Math.max(0, Math.min(1, (e - A.e) / (B.e - A.e)));
  const L = {
    sunColor: mixCol(A.sun, B.sun, t, new THREE.Color()),
    hemiSky: mixCol(A.hemiSky, B.hemiSky, t, new THREE.Color()),
    hemiGround: mixCol(A.hemiGround, B.hemiGround, t, new THREE.Color()),
    hemiI: A.hemiI + (B.hemiI - A.hemiI) * t,
    exposure: A.exposure + (B.exposure - A.exposure) * t,
    sky: A.sky.map((c, k) => mixCol(c, B.sky[k], t, new THREE.Color())),
    fog: mixCol(A.fog, B.fog, t, new THREE.Color()),
    night: A.night + (B.night - A.night) * t,
  };
  // The sun lights the scene above the horizon; below it a dim moon takes over. Both are
  // nearly zero around -2 degrees, where the light direction switches.
  const sunI = A.sunI + (B.sunI - A.sunI) * t;
  const moonI = 0.45 * smooth(-2.5, -9, e);
  if (e > -2.2) { L.dir = sunVector(sun.azimuth, e); L.sunI = sunI * smooth(-2.2, 1, e); L.lightColor = L.sunColor; }
  else { L.dir = MOON.clone(); L.sunI = moonI; L.lightColor = new THREE.Color('#9fb3ea'); }
  // Weather: rain, snowfall and fog make it overcast, darker and greyer.
  const rain = weather.rain ?? 0, fog = weather.fog ?? 0, snow = weather.snow ?? 0;
  const oc = Math.min(1, Math.max(rain, snow * 0.85, fog * 0.75));
  if (oc > 0) {
    L.sunI *= 1 - 0.82 * oc;
    L.hemiI *= 1 - 0.18 * oc;
    overcastCol(L.hemiSky, 0.6 * oc, 0.1 * oc);
    for (const c of L.sky) overcastCol(c, 0.75 * oc, 0.22 * oc);
    overcastCol(L.fog, 0.7 * oc, 0.12 * oc);
    // Fog: the sky fades into the fog colour.
    for (const c of L.sky) c.lerp(L.fog, Math.min(1, fog * 1.1));
  }
  L.overcast = oc;
  // Snow on the ground throws light back up: a brighter, cooler ground bounce.
  const cover = weather.snowCover ?? 0;
  // At night the snow also throws back the city's light.
  if (cover > 0) { L.hemiGround.lerp(new THREE.Color('#c9d3de'), 0.65 * cover); L.hemiI *= 1 + cover * (0.2 + 1.5 * L.night); }
  // Darkness for lights: lamps, windows and headlights come on early in heavy weather.
  L.dark = Math.min(1, L.night + (1 - L.night) * 0.45 * oc);
  return L;
}

// Sky gradient canvas texture, updated in place.
export class SkyTexture {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 4; this.canvas.height = 256;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.key = '';
  }
  set(cols) {
    const key = cols.map(c => c.getHexString()).join();
    if (key === this.key) return false;
    this.key = key;
    const g = this.canvas.getContext('2d');
    const grd = g.createLinearGradient(0, 0, 0, 256);
    cols.forEach((c, i) => grd.addColorStop(i / (cols.length - 1), '#' + c.getHexString()));
    g.fillStyle = grd; g.fillRect(0, 0, 4, 256);
    this.texture.needsUpdate = true;
    return true;
  }
}

// Retro pixel style: the scene is rendered at 1/scale resolution into a half-float target,
// then drawn to the screen with nearest sampling, tone mapping, a saturation boost, ordered
// dithering and a reduced number of colour levels per channel.
export class RetroPass {
  constructor(scale = 3, levels = 14) {
    this.scale = scale;
    this.target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter, depthBuffer: true });
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.material = new THREE.ShaderMaterial({
      uniforms: { tex: { value: this.target.texture }, levels: { value: levels }, sat: { value: 1.35 }, cell: { value: scale } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `
        uniform sampler2D tex; uniform float levels; uniform float sat; uniform float cell;
        varying vec2 vUv;
        float bayer(vec2 p) {
          vec2 q = mod(floor(p), 4.0);
          int i = int(q.x + q.y * 4.0);
          int m[16] = int[16](0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5);
          return (float(m[i]) + 0.5) / 16.0;
        }
        void main() {
          gl_FragColor = vec4(texture2D(tex, vUv).rgb, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
          vec3 s = gl_FragColor.rgb;
          float l = dot(s, vec3(0.299, 0.587, 0.114));
          s = clamp(mix(vec3(l), s, sat) * 1.04 - 0.02, 0.0, 1.0);
          s += (bayer(gl_FragCoord.xy / cell) - 0.5) * 0.6 / levels;
          s = floor(s * levels + 0.5) / levels;
          gl_FragColor = vec4(clamp(s, 0.0, 1.0), 1.0);
        }`,
      depthTest: false, depthWrite: false,
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.quad.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.quad);
  }
  render(renderer, scene, camera) {
    const size = renderer.getSize(new THREE.Vector2());
    const w = Math.max(1, Math.ceil(size.x / this.scale)), h = Math.max(1, Math.ceil(size.y / this.scale));
    if (this.target.width !== w || this.target.height !== h) this.target.setSize(w, h);
    this.material.uniforms.cell.value = this.scale * renderer.getPixelRatio();
    renderer.setRenderTarget(this.target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(this.scene, this.camera);
  }
  dispose() { this.target.dispose(); this.material.dispose(); }
}
