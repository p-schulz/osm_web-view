// Glow and colour grade: the scene renders into an HDR target, bright light (lamps, neon,
// headlights, lit windows) blooms, and a final pass tone-maps and grades the image: cool
// shadows, warm highlights, a little more contrast and saturation, and a vignette. Both grow
// with the night (k: 0 day .. 1 night), so daylight stays close to the plain render.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

const GradeShader = {
  uniforms: { tDiffuse: { value: null }, uAmount: { value: 0.5 }, uNight: { value: 0 } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `
    uniform sampler2D tDiffuse; uniform float uAmount; uniform float uNight;
    varying vec2 vUv;
    void main() {
      gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      vec3 s = gl_FragColor.rgb;
      float a = uAmount;
      float l = dot(s, vec3(0.2126, 0.7152, 0.0722));
      // Split toning: teal in the shadows, warm amber in the highlights (stronger at night).
      vec3 cool = mix(vec3(0.94, 1.0, 1.04), vec3(0.80, 0.97, 1.10), uNight);
      vec3 warm = mix(vec3(1.03, 1.0, 0.96), vec3(1.10, 1.0, 0.86), uNight);
      s *= mix(vec3(1.0), mix(cool, warm, smoothstep(0.12, 0.75, l)), a);
      // Contrast around mid grey, then saturation.
      s = (s - 0.5) * (1.0 + 0.16 * a) + 0.5;
      l = dot(s, vec3(0.2126, 0.7152, 0.0722));
      s = mix(vec3(l), s, 1.0 + 0.22 * a);
      // Vignette.
      float d = distance(vUv, vec2(0.5));
      s *= 1.0 - a * (0.22 + 0.2 * uNight) * smoothstep(0.32, 0.82, d);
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
    this.grade.uniforms.uAmount.value = 0.45 + 0.55 * k;
    this.grade.uniforms.uNight.value = k;
    this.composer.render();
  }
  dispose() { this.composer.dispose(); this.bloom.dispose(); }
}
