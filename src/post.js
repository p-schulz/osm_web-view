// Glow and colour grade: the scene renders into an HDR target, bright light (lamps, neon,
// headlights, lit windows) blooms, and a final pass tone-maps and grades the image. By day:
// a bit brighter, a cool blue-grey cast with a light haze, softer contrast and colour. At
// night: teal shadows, warm highlights, more contrast and saturation, a deeper vignette.
// k: 0 day .. 1 night blends the two.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

const GradeShader = {
  uniforms: { tDiffuse: { value: null }, uNight: { value: 0 }, uExposure: { value: 1 } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `
    uniform sampler2D tDiffuse; uniform float uNight; uniform float uExposure;
    varying vec2 vUv;
    void main() {
      gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb * uExposure, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      vec3 s = gl_FragColor.rgb;
      float n = uNight, d = 1.0 - uNight;
      float l = dot(s, vec3(0.2126, 0.7152, 0.0722));
      // Day: a cool blue-grey cast and a light haze that lifts the darks most.
      s *= mix(vec3(1.0), vec3(0.95, 0.99, 1.06), d);
      s = mix(s, vec3(0.64, 0.71, 0.80), d * 0.14 * (1.0 - 0.7 * l));
      // Night: split toning, teal in the shadows and warm amber in the highlights.
      s *= mix(vec3(1.0), mix(vec3(0.80, 0.97, 1.10), vec3(1.10, 1.0, 0.86), smoothstep(0.12, 0.75, l)), n);
      // Contrast and saturation: softer by day, punchier at night.
      s = (s - 0.5) * (1.0 - 0.07 * d + 0.16 * n) + 0.5;
      l = dot(s, vec3(0.2126, 0.7152, 0.0722));
      s = mix(vec3(l), s, 1.0 - 0.14 * d + 0.22 * n);
      // Vignette: a touch by day, deeper at night.
      float r = distance(vUv, vec2(0.5));
      s *= 1.0 - (0.05 * d + 0.42 * n) * smoothstep(0.32, 0.82, r);
      gl_FragColor = vec4(clamp(s, 0.0, 1.0), 1.0);
    }`,
};

export class StylePass {
  constructor(renderer) {
    this.renderer = renderer;
    this.composer = new EffectComposer(renderer);
    this.renderPass = new RenderPass(null, null);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.6, 0.55, 1.0);
    this.grade = new ShaderPass(GradeShader);
    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.bloom);
    this.composer.addPass(this.grade);
    this._size = new THREE.Vector2();
  }
  setSize(w, h) {
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);
  }
  render(scene, camera, k) {
    const s = this.renderer.getSize(this._size);
    if (this.composer._width !== s.x || this.composer._height !== s.y || this.composer._pixelRatio !== this.renderer.getPixelRatio()) this.setSize(s.x, s.y);
    this.renderPass.scene = scene; this.renderPass.camera = camera;
    // Day: only what is really bright glows a little. Night: lamps, neon and headlights bloom.
    this.bloom.strength = 0.15 + 0.5 * k;
    this.bloom.radius = 0.4 + 0.15 * k;
    this.bloom.threshold = 1.3 - 0.35 * k;
    this.grade.uniforms.uNight.value = k;
    this.grade.uniforms.uExposure.value = 1.18 - 0.18 * k;    // daylight a little brighter
    this.composer.render();
  }
  dispose() { this.composer.dispose(); this.bloom.dispose(); }
}
