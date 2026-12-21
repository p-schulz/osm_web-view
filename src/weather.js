// Weather: rain and snow particles, wet surfaces and puddles that build up while it rains and
// dry afterwards, and snow that settles while it snows and melts afterwards. Wetness, puddles
// and snow are a shader patch on the realistic materials, driven by shared uniforms, so
// changing them never recompiles anything. WeatherCycle changes the weather by itself.
//
// Puddles form where a tileable noise field lies below a water level. The level is set from
// the noise distribution, so `puddles` is the covered fraction of flat paved ground. Puddles
// reflect the current sky gradient (analytic, with a stylised Fresnel term so they read from
// above too) and show ripple rings while it rains. Potholes and unpaved ground fill first.

import * as THREE from 'three';

// Per material: k = how much it darkens when wet, puddle = puddles on flat parts,
// bias = fills earlier (potholes, unpaved ground). Unlisted materials stay dry.
// snow = how much snow settles on its upward faces, track = ground where lane tracks
// (traffic) keep the snow down to grey slush.
function spec(key) {
  const g = { snow: 1, track: 1 }, top = { snow: 1, track: 0 };
  if (/^(road_unpaved|path_unpaved)$/.test(key)) return { k: 0.8, puddle: true, bias: 0.07, ...g };
  if (key === 'pothole') return { k: 1, puddle: true, bias: 0.35, ...g };
  if (/^(roof_flat|parapet|helipad)$/.test(key)) return { k: 1, puddle: true, bias: 0, ...top };
  if (/^(road|sidewalk|path_paved|cycleway|steps|bus_lane|marking_|curb$|manhole|expansion_joint|bridge|lu_)/.test(key)) return { k: 1, puddle: true, bias: 0, ...g };
  if (/^decal_(dirt|flowers|leaves)$/.test(key)) return { k: 0.4, puddle: false, bias: 0, ...g };
  if (/^decal_/.test(key)) return { k: 1, puddle: true, bias: 0, ...g };
  if (/^(facade_|roller_door)/.test(key)) return { k: 0.5, puddle: false, bias: 0, ...top };
  if (/^(car_paint|car_glass|car_trim)/.test(key)) return { k: 0.5, puddle: false, bias: 0, snow: 0.9, track: 0 };
  if (/^(dumpster_|wheelie_|container_|barrel_|vending_body|stand_|awning_|pallet|crate|cone|trash_bag|stair_steel|bike_|tyre)/.test(key)) return { k: 0.5, puddle: false, bias: 0, ...top };
  if (/^(roof_tiles|roof_hvac|ballast|sleeper|rail_steel|wall|fence|guard_rail|pole_metal|bench_wood|bin|bollard|hydrant|post_box|cabinet|ad_column|shelter_frame|sign_back|trunk)$/.test(key)) return { k: 0.6, puddle: false, bias: 0, ...top };
  if (/^(hedge|foliage|foliage_conifer)$/.test(key)) return { k: 0.4, puddle: false, bias: 0, ...top };
  if (/^(ground|grass|forest_floor|farmland|sand|pitch|playground)$/.test(key)) return { k: 0.4, puddle: false, bias: 0, ...g };
  return null;
}

// Tileable fractal value noise, 0..1.
function noiseData(N = 256, seed = 7) {
  const rnd = (i, j, o) => {
    let h = (Math.imul(i, 0x27d4eb2d) ^ Math.imul(j, 0x165667b1) ^ Math.imul(o + seed, 0x9e3779b1)) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const out = new Float32Array(N * N);
  let amp = 1, total = 0;
  for (let o = 0, cells = 4; o < 5; o++, cells *= 2, amp *= 0.5) {
    const s = N / cells;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const gx = x / s, gy = y / s, i = Math.floor(gx), j = Math.floor(gy);
      let fx = gx - i, fy = gy - j;
      fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
      const v = (a, b) => rnd(((a % cells) + cells) % cells, ((b % cells) + cells) % cells, o);
      const top = v(i, j) + (v(i + 1, j) - v(i, j)) * fx, bot = v(i, j + 1) + (v(i + 1, j + 1) - v(i, j + 1)) * fx;
      out[y * N + x] += amp * (top + (bot - top) * fy);
    }
    total += amp;
  }
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k < out.length; k++) { out[k] /= total; lo = Math.min(lo, out[k]); hi = Math.max(hi, out[k]); }
  for (let k = 0; k < out.length; k++) out[k] = (out[k] - lo) / (hi - lo);
  return { N, data: out };
}
// World-scale sampling shared by the shader and the coverage table.
const S1 = 1 / 15, S2 = 1 / 5.5, W1 = 0.7, W2 = 0.3;
function bilinear(T, u, v) {
  const N = T.N, x = (((u % 1) + 1) % 1) * N - 0.5, y = (((v % 1) + 1) % 1) * N - 0.5;
  const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
  const g = (a, b) => T.data[(((b % N) + N) % N) * N + (((a % N) + N) % N)];
  return (g(i, j) * (1 - fx) + g(i + 1, j) * fx) * (1 - fy) + (g(i, j + 1) * (1 - fx) + g(i + 1, j + 1) * fx) * fy;
}
function coverageTable(T) {
  const vals = [];
  let s = 12345;
  const r = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
  for (let k = 0; k < 20000; k++) {
    const x = r() * 900, z = r() * 900;
    vals.push(W1 * bilinear(T, x * S1, z * S1) + W2 * bilinear(T, (x * 0.8 - z * 0.6) * S2, (x * 0.6 + z * 0.8) * S2));
  }
  vals.sort((a, b) => a - b);
  return cov => vals[Math.max(0, Math.min(vals.length - 1, Math.round(cov * (vals.length - 1))))];
}

const GLSL_COMMON = /* glsl */ `
uniform float uWxWet, uWxPuddle, uWxRain, uWxTime, uWxK, uWxBias, uWxPuddleOn;
uniform float uWxSnow, uWxSnowOn, uWxTrackOn;
uniform sampler2D uWxNoise, uWxTrack;
uniform vec3 uWxTrackBox;
uniform vec3 uWxSkyZ, uWxSkyM, uWxSkyH, uWxGlow;
varying vec3 vWxPos;
varying float vWxUp;
float wxHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec2 wxRipple(vec2 p, float t) {
  vec2 g = vec2(0.0);
  for (int k = 0; k < 2; k++) {
    vec2 q = p * (k == 0 ? 2.2 : 3.1) + float(k) * 17.3;
    vec2 id = floor(q), f = fract(q) - 0.5;
    float h = wxHash(id + float(k) * 5.1);
    vec2 d = f - (vec2(wxHash(id + 3.7), wxHash(id + 9.1)) - 0.5) * 0.5;
    float r = length(d), ph = fract(t * 0.9 + h), w = r - ph * 0.45;
    float ring = sin(w * 40.0) * exp(-w * w * 400.0) * (1.0 - ph);
    g += (r > 1e-4 ? d / r : vec2(0.0)) * ring;
  }
  return g;
}
`;
const GLSL_SURFACE = /* glsl */ `
float wxPud = 0.0, wxW = 0.0;
if (uWxWet + uWxPuddle > 0.0005) {
  float flatK = smoothstep(0.9, 0.985, vWxUp);
  vec2 p = vWxPos.xz;
  float n = ${W1.toFixed(2)} * texture2D(uWxNoise, p * ${S1.toFixed(6)}).r
          + ${W2.toFixed(2)} * texture2D(uWxNoise, vec2(p.x * 0.8 - p.y * 0.6, p.x * 0.6 + p.y * 0.8) * ${S2.toFixed(6)}).r - uWxBias;
  float lev = uWxPuddle * uWxPuddleOn;
  wxPud = (1.0 - smoothstep(lev - 0.012, lev + 0.004, n)) * flatK * step(0.0005, lev);
  float rim = (1.0 - smoothstep(lev, lev + 0.05, n)) * flatK * step(0.0005, lev);
  wxW = clamp(max(uWxWet, rim) * uWxK, 0.0, 1.0);
  diffuseColor.rgb *= mix(1.0, 0.58, wxW);
  roughnessFactor = mix(roughnessFactor, 0.32, wxW * 0.85);
  diffuseColor.rgb *= mix(1.0, 0.4, wxPud);
  roughnessFactor = mix(roughnessFactor, 0.03, wxPud);
  float rip = uWxRain * (0.9 * wxPud + 0.25 * wxW * flatK);
  if (rip > 0.01) {
    vec2 g = wxRipple(p, uWxTime) * rip;
    normal = normalize(normal + (viewMatrix * vec4(g.x * 0.6, 0.0, g.y * 0.6, 0.0)).xyz);
  }
}
// Snow: settles on what faces up, in patches that close up as the cover grows; where traffic
// drives (lane tracks, also through junctions) it stays grey slush.
if (uWxSnow > 0.001 && uWxSnowOn > 0.0) {
  vec2 p = vWxPos.xz;
  float n = 0.6 * texture2D(uWxNoise, p * 0.09).r + 0.4 * texture2D(uWxNoise, p * 0.41).r;
  float c = clamp(uWxSnow * 1.45 - n * 0.6, 0.0, 1.0);
  float wxS = smoothstep(0.04, 0.32, c) * smoothstep(0.3, 0.72, vWxUp) * uWxSnowOn;
  if (uWxTrackOn > 0.0) {
    vec2 t2 = texture2D(uWxTrack, (p - uWxTrackBox.xy) * uWxTrackBox.z).rg;
    float tr = max(t2.r, t2.g * 0.55) * uWxTrackOn;     // wheel tracks, trodden footways
    float sl = tr * smoothstep(0.02, 0.25, uWxSnow);
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.62 + vec3(0.05, 0.055, 0.06), sl);
    roughnessFactor = mix(roughnessFactor, 0.38, sl);
    wxS *= 1.0 - tr * (0.93 - 0.25 * smoothstep(0.85, 1.0, uWxSnow));
  }
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.85, 0.88, 0.93) * (0.92 + 0.08 * n), wxS);
  roughnessFactor = mix(roughnessFactor, 0.82, wxS);
  metalnessFactor = mix(metalnessFactor, 0.0, wxS);
}
`;
const GLSL_REFLECT = /* glsl */ `
if (wxPud + wxW > 0.001) {
  vec3 V = normalize(cameraPosition - vWxPos);
  vec3 Nw = normalize(inverseTransformDirection(normal, viewMatrix));
  vec3 R = reflect(-V, Nw);
  float up = clamp(R.y, 0.0, 1.0);
  vec3 sky = up < 0.5 ? mix(uWxSkyH, uWxSkyM, up * 2.0) : mix(uWxSkyM, uWxSkyZ, up * 2.0 - 1.0);
  // At night wet ground picks up the glow of street lights and windows around it.
  sky += uWxGlow * (0.55 + 0.45 * (1.0 - up)) * (0.6 + 0.4 * wxHash(floor(vWxPos.xz * 0.12)));
  float F = 0.06 + 0.94 * pow(1.0 - clamp(dot(Nw, V), 0.0, 1.0), 5.0);
  reflectedLight.indirectSpecular += sky * F * (0.55 * wxPud + 0.1 * wxW);
}
`;

export class Weather {
  constructor() {
    this.rain = 0; this.fog = 0;    // set by the user
    this.snow = 0;                  // snowfall 0..1, set by the user
    this.wet = 0; this.puddles = 0; // grow while it rains, dry afterwards
    this.snowCover = 0;             // settles while it snows, melts afterwards
    this.xmas = false;              // Christmas: snow stays put
    const T = noiseData();
    this.level = coverageTable(T);
    const bytes = new Uint8Array(T.N * T.N * 4);
    for (let k = 0; k < T.data.length; k++) { const v = Math.round(T.data[k] * 255); bytes[k * 4] = bytes[k * 4 + 1] = bytes[k * 4 + 2] = v; bytes[k * 4 + 3] = 255; }
    const tex = new THREE.DataTexture(bytes, T.N, T.N, THREE.RGBAFormat);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.generateMipmaps = true;
    tex.needsUpdate = true;
    this.uniforms = {
      uWxWet: { value: 0 }, uWxPuddle: { value: 0 }, uWxRain: { value: 0 }, uWxTime: { value: 0 }, uWxNoise: { value: tex },
      uWxSkyZ: { value: new THREE.Color() }, uWxSkyM: { value: new THREE.Color() }, uWxSkyH: { value: new THREE.Color() }, uWxGlow: { value: new THREE.Color(0, 0, 0) },
      uWxSnow: { value: 0 }, uWxTrack: { value: blankTrack() }, uWxTrackBox: { value: new THREE.Vector3(0, 0, 0) },
    };
    this.rainFx = new RainFX();
    this.snowFx = new SnowFX();
  }

  // Advance wetness and puddles. sunK: 0 at night, 1 in full sun (faster drying).
  update(dt, sunK = 0.5) {
    const r = this.rain;
    // Snow settles in about a minute of heavy snowfall (three of light); without snow it melts
    // over minutes (faster in sun and rain; hardly at all at Christmas).
    if (this.snow > 0.02) this.snowCover = Math.min(1, this.snowCover + dt * this.snow * 0.017);
    else if (this.snowCover > 0) this.snowCover = Math.max(0, this.snowCover - dt * (0.0015 + 0.006 * sunK + 0.02 * r) * (this.xmas ? 0.1 : 1));
    if (this.xmas) this.snowCover = Math.max(this.snowCover, 0.8);      // Christmas: it stays white
    if (r > 0.02) {
      this.wet = Math.min(1, this.wet + dt * (0.08 + 0.35 * r));
      // Up to 22 % of flat paved ground, in about 90 s of heavy rain.
      const cap = 0.06 + 0.16 * r;
      if (this.puddles < cap) this.puddles = Math.min(cap, this.puddles + dt * r * 0.0025);
    } else {
      this.puddles = Math.max(0, this.puddles - dt * (0.0008 + 0.0025 * sunK));
      // Ground around standing water stays damp.
      this.wet = Math.max(this.puddles > 0.005 ? Math.min(this.wet, 0.3) : 0, this.wet - dt * (0.004 + 0.01 * sunK));
    }
    this.uniforms.uWxTime.value += dt;
    this.sync();
  }
  sync() {
    const u = this.uniforms;
    u.uWxWet.value = this.wet;
    u.uWxRain.value = this.rain;
    u.uWxPuddle.value = this.puddles > 0.001 ? this.level(this.puddles) : 0;
    u.uWxSnow.value = this.snowCover;
  }
  // Lane tracks of the traffic as a top-down texture over [-half, half]^2 (three.js x, z).
  setTracks(tex, half) {
    this.uniforms.uWxTrack.value = tex ?? blankTrack();
    this.uniforms.uWxTrackBox.value.set(-half, -half, 1 / (2 * half));
  }
  setSky([z, m, h], night = 0) {
    const u = this.uniforms;
    u.uWxSkyZ.value.copy(z); u.uWxSkyM.value.copy(m); u.uWxSkyH.value.copy(h);
    u.uWxGlow.value.setRGB(1, 0.55, 0.25).multiplyScalar(0.24 * night);
  }

  // Add the wet-surface shader patch to a realistic material.
  patch(m, key) {
    const sp = spec(key);
    if (!sp || m.userData.wx) return;
    m.userData.wx = sp;
    const shared = this.uniforms, prev = m.onBeforeCompile;
    m.onBeforeCompile = (sh, r) => {
      prev?.call(m, sh, r);
      Object.assign(sh.uniforms, shared, { uWxK: { value: sp.k }, uWxBias: { value: sp.bias }, uWxPuddleOn: { value: sp.puddle ? 1 : 0 },
        uWxSnowOn: { value: sp.snow ?? 0 }, uWxTrackOn: { value: sp.track ?? 0 } });
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWxPos;\nvarying float vWxUp;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvWxPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvWxUp = normalize(mat3(modelMatrix) * objectNormal).y;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\n' + GLSL_COMMON)
        .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + GLSL_SURFACE)
        .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + GLSL_REFLECT);
    };
    m.customProgramCacheKey = () => 'wx2' + (m.userData.skinKey ?? '');
    m.needsUpdate = true;
  }
}

// Falling rain streaks in a box around a centre point; the drops stay fixed in the world and
// wrap around the box, so moving the camera does not drag the rain along.
export class RainFX {
  constructor(max = 24000) {
    this.max = max;
    const seed = new Float32Array(max * 2 * 3), tip = new Float32Array(max * 2);
    let s = 99;
    const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < max; i++) {
      const a = r(), b = r(), c = r();
      seed.set([a, b, c, a, b, c], i * 6);
      tip[i * 2] = 0; tip[i * 2 + 1] = 1;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(seed, 3));
    g.setAttribute('tip', new THREE.BufferAttribute(tip, 1));
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 }, uCenter: { value: new THREE.Vector3() }, uBox: { value: new THREE.Vector3(60, 40, 60) },
        uWind: { value: new THREE.Vector2(1.5, 0.8) }, uSpeed: { value: 9 }, uLen: { value: 0.7 },
        uColor: { value: new THREE.Color('#c8d0d8') }, uOpacity: { value: 0.35 },
      },
      vertexShader: /* glsl */ `
        attribute float tip;
        uniform float uTime, uSpeed, uLen;
        uniform vec3 uCenter, uBox;
        uniform vec2 uWind;
        varying float vA;
        void main() {
          vec3 s = position;
          float sp = uSpeed * (0.8 + 0.4 * fract(s.x * 7.13 + s.z * 3.7));
          vec3 p;
          p.xz = uCenter.xz + mod(s.xz * uBox.xz + uWind * uTime - uCenter.xz, uBox.xz) - uBox.xz * 0.5;
          p.y = uCenter.y - uBox.y * 0.15 + mod(s.y * uBox.y - sp * uTime, uBox.y);
          vec3 vel = vec3(uWind.x, -sp, uWind.y);
          p -= vel * (uLen / sp) * tip;
          vec2 e = abs(p.xz - uCenter.xz) / uBox.xz;
          vA = (1.0 - tip) * (1.0 - smoothstep(0.32, 0.5, max(e.x, e.y)));
          gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor; uniform float uOpacity; varying float vA;
        void main() { gl_FragColor = vec4(uColor, uOpacity * vA); }`,
      transparent: true, depthWrite: false,
    });
    this.mesh = new THREE.LineSegments(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.name = 'rain';
    this.mesh.visible = false;
  }
  // Rain intensity 0..1 around a centre point; size from the camera distance.
  update(dt, rain, center, dist, color) {
    const on = rain > 0.01;
    this.mesh.visible = on;
    if (!on) return;
    const u = this.material.uniforms;
    u.uTime.value += dt;
    const W = Math.max(36, Math.min(150, dist * 1.25)), H = Math.max(25, Math.min(90, dist * 0.95));
    u.uBox.value.set(W, H, W);
    u.uCenter.value.copy(center);
    u.uSpeed.value = 8 + rain * 4;
    u.uLen.value = 0.7 + rain * 0.9;
    u.uOpacity.value = 0.28 + rain * 0.32;
    if (color) u.uColor.value.copy(color);
    this.mesh.geometry.setDrawRange(0, 2 * Math.round(this.max * Math.min(1, rain)));
  }
}

let blank = null;
function blankTrack() {
  if (!blank) { blank = new THREE.DataTexture(new Uint8Array(4), 1, 1, THREE.RGBAFormat); blank.needsUpdate = true; }
  return blank;
}

// Falling snow: soft flakes drifting down in a box around a centre point, fixed in the world
// like the rain.
export class SnowFX {
  constructor(max = 14000) {
    this.max = max;
    const seed = new Float32Array(max * 3);
    let s = 7;
    const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < max * 3; i++) seed[i] = r();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(seed, 3));
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 }, uCenter: { value: new THREE.Vector3() }, uBox: { value: new THREE.Vector3(60, 40, 60) },
        uWind: { value: new THREE.Vector2(0.8, 0.4) }, uSpeed: { value: 1.3 }, uSize: { value: 0.09 }, uScale: { value: 600 },
        uColor: { value: new THREE.Color('#ffffff') }, uOpacity: { value: 0.9 },
      },
      vertexShader: /* glsl */ `
        uniform float uTime, uSpeed, uSize, uScale;
        uniform vec3 uCenter, uBox;
        uniform vec2 uWind;
        varying float vA;
        void main() {
          vec3 s = position;
          float sp = uSpeed * (0.7 + 0.6 * fract(s.x * 13.1 + s.z * 7.7));
          float sway = sin(uTime * (0.8 + s.y) + s.x * 40.0) * 0.6;
          vec3 p;
          p.xz = uCenter.xz + mod(s.xz * uBox.xz + uWind * uTime + vec2(sway, -sway * 0.6) - uCenter.xz, uBox.xz) - uBox.xz * 0.5;
          p.y = uCenter.y - uBox.y * 0.15 + mod(s.y * uBox.y - sp * uTime, uBox.y);
          vec2 e = abs(p.xz - uCenter.xz) / uBox.xz;
          vA = 1.0 - smoothstep(0.32, 0.5, max(e.x, e.y));
          vec4 mv = viewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = max(1.5, uSize * (0.6 + 0.8 * fract(s.z * 31.7)) * uScale / -mv.z);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor; uniform float uOpacity; varying float vA;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          gl_FragColor = vec4(uColor, uOpacity * vA * (1.0 - smoothstep(0.25, 0.5, d)));
        }`,
      transparent: true, depthWrite: false,
    });
    this.mesh = new THREE.Points(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.name = 'snow';
    this.mesh.visible = false;
  }
  // scale: pixels per metre at 1 m from the camera (viewport height / (2 tan(fov / 2))).
  update(dt, snow, center, dist, color, scale) {
    const on = snow > 0.01;
    this.mesh.visible = on;
    if (!on) return;
    const u = this.material.uniforms;
    u.uTime.value += dt;
    const W = Math.max(36, Math.min(150, dist * 1.25)), H = Math.max(25, Math.min(90, dist * 0.95));
    u.uBox.value.set(W, H, W);
    u.uCenter.value.copy(center);
    u.uSpeed.value = 1.0 + snow * 1.6;
    u.uWind.value.set(0.6 + snow * 3.5, 0.3 + snow * 1.6);
    u.uScale.value = scale;
    u.uOpacity.value = 0.65 + 0.3 * snow;
    if (color) u.uColor.value.copy(color);
    this.mesh.geometry.setDrawRange(0, Math.round(this.max * Math.min(1, 0.15 + snow)));
  }
}

export { WeatherCycle, CYCLE_STATES } from './weathercycle.js';
