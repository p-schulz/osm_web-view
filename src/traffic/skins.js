// Vehicle skins: one procedurally painted texture atlas for every vehicle face (cells laid
// out in src/traffic/shapes.js), in a gritty hand-painted style: panel seams, painted-on
// light and shade, rubber and chrome trim, lamps, plates without text, grime gathering low
// and in the seams, rust around the wheel arches. Original artwork, generated at load.
//
// Two images: the detail map (colours; paint areas in grey, multiplied by the vehicle colour)
// and a mask (R: paint, G: where dirt collects, B: where rust shows). Each vehicle sets how
// dirty and how rusty it is; the shader patch below mixes it all.

import * as THREE from 'three';
import { ATLAS, CELL_RECT } from './shapes.js';

const CW = ATLAS.cellW, CH = ATLAS.cellH;

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

// Drawing in one cell, in metres (x along the face, y up), onto the detail and mask images.
class Cell {
  constructor(d, m, name, Lm, Hm, seed) {
    const R = CELL_RECT[name];
    this.d = d; this.m = m; this.Lm = Lm; this.Hm = Hm;
    this.x0 = R.col * CW; this.y0 = R.row * CH; this.w = R.span * CW; this.h = CH;
    this.kx = this.w / Lm; this.ky = this.h / Hm;
    this.r = rng(seed);
    for (const g of [d, m]) { g.save(); g.beginPath(); g.rect(this.x0, this.y0, this.w, this.h); g.clip(); }
  }
  done() { this.d.restore(); this.m.restore(); }
  X(x) { return this.x0 + x * this.kx; }
  Y(y) { return this.y0 + this.h - y * this.ky; }
  path(g, pts) { g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo : g.moveTo).call(g, this.X(x), this.Y(y))); g.closePath(); }
  // Fills: paint (grey shade, tinted by the vehicle colour) or trim (its own colour).
  fillRect(x, y, w, h, det, paint) {
    for (const [g, c] of [[this.d, det], [this.m, paint ? '#ff0000' : '#000000']]) { g.fillStyle = c; g.fillRect(this.X(x), this.Y(y + h), w * this.kx, h * this.ky); }
  }
  fillPoly(pts, det, paint) { for (const [g, c] of [[this.d, det], [this.m, paint ? '#ff0000' : '#000000']]) { g.fillStyle = c; this.path(g, pts); g.fill(); } }
  fillEll(cx, cy, rx, ry, det, paint) {
    for (const [g, c] of [[this.d, det], [this.m, paint ? '#ff0000' : '#000000']]) { g.fillStyle = c; g.beginPath(); g.ellipse(this.X(cx), this.Y(cy), rx * this.kx, ry * this.ky, 0, 0, 7); g.fill(); }
  }
  paint(x = 0, y = 0, w = this.Lm, h = this.Hm, shade = 0.93) { this.fillRect(x, y, w, h, grey(shade), true); }
  trim(x, y, w, h, c) { this.fillRect(x, y, w, h, c, false); }
  // Detail only (keeps the mask): washes and shadows over paint.
  tone(x, y, w, h, c) { this.d.fillStyle = c; this.d.fillRect(this.X(x), this.Y(y + h), w * this.kx, h * this.ky); }
  // Lines on the detail image only (seams, creases); width in pixels.
  line(x1, y1, x2, y2, c = 'rgba(0,0,0,0.6)', wpx = 1.5) {
    const g = this.d; g.strokeStyle = c; g.lineWidth = wpx;
    g.beginPath(); g.moveTo(this.X(x1), this.Y(y1)); g.lineTo(this.X(x2), this.Y(y2)); g.stroke();
  }
  outline(x, y, w, h, c = 'rgba(0,0,0,0.55)', wpx = 1.5) { const g = this.d; g.strokeStyle = c; g.lineWidth = wpx; g.strokeRect(this.X(x), this.Y(y + h), w * this.kx, h * this.ky); }
  // A crease: dark line with a light line above it.
  crease(x1, x2, y) { this.line(x1, y, x2, y, 'rgba(0,0,0,0.45)', 1.5); this.line(x1, y + 1.6 / this.ky, x2, y + 1.6 / this.ky, 'rgba(255,255,255,0.35)', 1); }
  // Glass: dark gradient, a diagonal reflection, a rubber edge.
  glass(pts, frame = true) {
    const d = this.d;
    const ys = pts.map(p => p[1]), y0 = Math.min(...ys), y1 = Math.max(...ys), xs = pts.map(p => p[0]);
    const gr = d.createLinearGradient(0, this.Y(y1), 0, this.Y(y0));
    gr.addColorStop(0, '#46576a'); gr.addColorStop(0.45, '#1d2731'); gr.addColorStop(1, '#0d1217');
    this.fillPoly(pts, gr, false);
    d.save(); this.path(d, pts); d.clip();
    const x0 = Math.min(...xs), x1 = Math.max(...xs), span = x1 - x0;
    d.fillStyle = 'rgba(210,225,235,0.16)';
    for (const [a, b] of [[0.15, 0.32], [0.42, 0.5]]) {
      d.beginPath();
      d.moveTo(this.X(x0 + span * a), this.Y(y1)); d.lineTo(this.X(x0 + span * b), this.Y(y1));
      d.lineTo(this.X(x0 + span * b - (y1 - y0) * 0.8), this.Y(y0)); d.lineTo(this.X(x0 + span * a - (y1 - y0) * 0.8), this.Y(y0));
      d.fill();
    }
    d.restore();
    if (frame) { d.strokeStyle = '#0a0b0c'; d.lineWidth = 2; this.path(d, pts); d.stroke(); }
  }
  glassRect(x, y, w, h, frame = true) { this.glass([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], frame); }
  lamp(x, y, w, h, kind) {
    const C = { head: ['#cfc9b4', '#fffbea'], tail: ['#6e100d', '#c8251c'], amber: ['#8a5410', '#e39a2a'], white: ['#8f8f8a', '#e0e0d8'] }[kind];
    this.trim(x, y, w, h, C[0]);
    this.trim(x + w * 0.15, y + h * 0.2, w * 0.7, h * 0.6, C[1]);
    this.outline(x, y, w, h, 'rgba(0,0,0,0.7)', 1.2);
  }
  // Number plate without text: light plate, dark rim, smudges where characters would be.
  plate(cx, y, w = 0.52, h = 0.11) {
    this.trim(cx - w / 2, y, w, h, '#d6d2c0');
    this.outline(cx - w / 2, y, w, h, 'rgba(0,0,0,0.75)', 1.2);
    for (let i = 0; i < 6; i++) this.trim(cx - w / 2 + w * (0.12 + i * 0.13), y + h * 0.28, w * 0.07, h * 0.44, 'rgba(40,40,40,0.55)');
  }
  grille(x, y, w, h, slats = 5) {
    this.trim(x, y, w, h, '#17181a');
    for (let i = 1; i < slats; i++) this.line(x, y + (h * i) / slats, x + w, y + (h * i) / slats, 'rgba(120,120,120,0.55)', 1.2);
    this.outline(x, y, w, h, 'rgba(160,160,160,0.5)', 1.2);
  }
  arch(cx, cy, r) {
    this.fillEll(cx, cy, r, r, '#0d0d0e', false);
    const g = this.d; g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 3;
    g.beginPath(); g.ellipse(this.X(cx), this.Y(cy), (r + 0.03) * this.kx, (r + 0.03) * this.ky, 0, Math.PI, 2 * Math.PI); g.stroke();
  }
  // ---------- shading and grime ----------
  // Painted-on light: brighter at the top, darker low (multiply), and ambient occlusion at
  // the bottom edge.
  shadeV(top = 1, bottom = 0.78, ao = 0.45, aoH = 0.22) {
    const d = this.d; d.save(); d.globalCompositeOperation = 'multiply';
    let gr = d.createLinearGradient(0, this.y0, 0, this.y0 + this.h);
    gr.addColorStop(0, grey(top)); gr.addColorStop(1, grey(bottom));
    d.fillStyle = gr; d.fillRect(this.x0, this.y0, this.w, this.h);
    gr = d.createLinearGradient(0, this.y0 + this.h * (1 - aoH), 0, this.y0 + this.h);
    gr.addColorStop(0, 'rgba(40,34,28,0)'); gr.addColorStop(1, `rgba(40,34,28,${ao})`);
    d.fillStyle = gr; d.fillRect(this.x0, this.y0, this.w, this.h);
    d.restore();
  }
  // Top faces: darker towards the edges (rounded panels), a soft highlight down the middle.
  shadeTop(edge = 0.5, wpx = 18) {
    const d = this.d; d.save(); d.globalCompositeOperation = 'multiply';
    for (const [x0, y0, x1, y1, w, h, fx, fy] of [
      [this.x0, this.y0, this.x0, this.y0 + wpx, this.w, wpx, 0, 0], [this.x0, this.y0 + this.h, this.x0, this.y0 + this.h - wpx, this.w, -wpx, 0, 0],
      [this.x0, this.y0, this.x0 + wpx, this.y0, wpx, this.h, 0, 0], [this.x0 + this.w, this.y0, this.x0 + this.w - wpx, this.y0, -wpx, this.h, 0, 0]]) {
      const gr = d.createLinearGradient(x0, y0, x1, y1);
      gr.addColorStop(0, `rgba(30,28,26,${edge})`); gr.addColorStop(1, 'rgba(30,28,26,0)');
      d.fillStyle = gr; d.fillRect(x0, y0, w, h);
      void fx; void fy;
    }
    d.restore();
    d.save(); d.globalCompositeOperation = 'screen';
    const gr = d.createLinearGradient(0, this.y0, 0, this.y0 + this.h);
    gr.addColorStop(0.25, 'rgba(255,255,255,0)'); gr.addColorStop(0.42, 'rgba(255,255,255,0.2)'); gr.addColorStop(0.5, 'rgba(255,255,255,0.08)'); gr.addColorStop(0.7, 'rgba(255,255,255,0)');
    d.fillStyle = gr; d.fillRect(this.x0, this.y0, this.w, this.h);
    d.restore();
  }
  // Paint chips, scuffs and specks.
  wear(n = 400, a = 0.25) {
    const d = this.d, r = this.r;
    for (let i = 0; i < n; i++) {
      const light = r() < 0.35;
      d.fillStyle = light ? `rgba(255,250,240,${a * r()})` : `rgba(25,20,15,${a * r()})`;
      const s = 0.6 + r() * 1.8;
      d.fillRect(this.x0 + r() * this.w, this.y0 + r() * this.h, s, s);
    }
  }
  // Dirt in the mask (G), gathering low; plus streaks running down from y0.
  dirt(low = 0.9, base = 0.25, specks = 300, lowH = 0.45) {
    const m = this.m, r = this.r; m.save(); m.globalCompositeOperation = 'lighter';
    let gr = m.createLinearGradient(0, this.y0 + this.h * (1 - lowH), 0, this.y0 + this.h);
    gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(1, `rgb(0,${Math.round(255 * low)},0)`);
    m.fillStyle = gr; m.fillRect(this.x0, this.y0, this.w, this.h);
    m.fillStyle = `rgb(0,${Math.round(255 * base)},0)`; m.fillRect(this.x0, this.y0, this.w, this.h);
    for (let i = 0; i < specks; i++) { m.fillStyle = `rgb(0,${Math.round(120 * r())},0)`; const s = 1 + r() * 4; m.fillRect(this.x0 + r() * this.w, this.y0 + r() * this.h, s, s * (0.5 + r())); }
    m.restore();
  }
  streaks(n, yTop, len, x0 = 0, x1 = this.Lm) {
    const m = this.m, d = this.d, r = this.r;
    for (let i = 0; i < n; i++) {
      const x = this.X(x0 + (x1 - x0) * r()), y = this.Y(yTop), l = len * this.ky * (0.4 + r() * 0.6), w = 1 + r() * 2.5;
      for (const [g, c] of [[m, `rgba(0,${Math.round(140 + 100 * r())},0,1)`], [d, `rgba(60,48,36,${0.15 + 0.2 * r()})`]]) {
        g.save(); g.globalCompositeOperation = g === m ? 'lighter' : 'multiply';
        const gr = g.createLinearGradient(0, y, 0, y + l); gr.addColorStop(0, c); gr.addColorStop(1, g === m ? 'rgba(0,0,0,0)' : 'rgba(255,255,255,0)');
        g.fillStyle = gr; g.fillRect(x, y, w, l); g.restore();
      }
    }
  }
  // Rust in the mask (B) around a point, ragged.
  rust(cx, cy, rad, k = 1) {
    const m = this.m, r = this.r; m.save(); m.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 14; i++) {
      const a = r() * 6.28, d = rad * Math.sqrt(r()), x = this.X(cx + Math.cos(a) * d), y = this.Y(cy + Math.sin(a) * d * 0.7);
      const s = (2 + r() * 7) * k;
      const gr = m.createRadialGradient(x, y, 0, x, y, s);
      gr.addColorStop(0, `rgba(0,0,${Math.round(150 + 100 * r())},1)`); gr.addColorStop(1, 'rgba(0,0,0,0)');
      m.fillStyle = gr; m.fillRect(x - s, y - s, 2 * s, 2 * s);
    }
    m.restore();
  }
}
const grey = v => { const c = Math.round(Math.max(0, Math.min(1, v)) * 255); return `rgb(${c},${c},${c})`; };

// ---------- painters ----------
// Car body side: wheel arches, doors, handles, a crease, sills, marker lamps.
function carSide(c, { police = false, b = false } = {}) {
  const L = c.Lm, fa = L - 0.8, ra = 0.85;
  c.paint();
  if (b) c.trim(0, 0, L, 0.13, '#2b2c2e');                 // plastic cladding along the sill
  else c.paint(0, 0, L, 0.08, 0.6);
  if (police) {
    c.trim(0, 0.09, L, 0.16, '#1a2238');
    c.trim(0, 0.245, L, 0.025, '#d8c04a');
    c.fillPoly([[2.2, 0.28], [2.5, 0.28], [2.5, 0.44], [2.35, 0.48], [2.2, 0.44]], '#b99a3a', false);
  }
  c.arch(fa, 0.04, 0.4); c.arch(ra, 0.04, 0.4);
  const doors = b ? [[1.55, 3.05]] : [[1.25, 2.2], [2.2, 3.2]];
  for (const [x0, x1] of doors) { c.line(x0, 0.02, x0, 0.5); c.line(x1, 0.02, x1, 0.5); c.trim(x1 - 0.28, 0.36, 0.14, 0.03, '#1b1b1b'); }
  c.crease(0.05, L - 0.1, b ? 0.3 : 0.34);
  c.lamp(L - 0.12, 0.3, 0.1, 0.05, 'amber'); c.lamp(0.02, 0.3, 0.1, 0.05, 'tail');
  c.line(L - 0.7, 0.5, L - 0.7, 0.3, 'rgba(0,0,0,0.4)', 1);   // bonnet line
  c.shadeV(1, 0.8, 0.5, 0.3);
  c.wear(350);
  c.dirt(1, 0.15, 260, 0.6);
  c.streaks(5, 0.3, 0.25);
  for (const x of [fa, ra]) c.rust(x, 0.12, 0.42);
  c.rust(L * 0.5, 0.02, 1.2, 0.8);
}
function carFront(c, b = false) {
  const W = c.Lm;
  c.paint();
  c.grille(W * 0.32, 0.12, W * 0.36, b ? 0.12 : 0.18, b ? 3 : 5);
  for (const s of [0, 1]) {
    const x = s ? W - 0.42 : 0.06;
    c.lamp(x, 0.3, 0.36, b ? 0.1 : 0.13, 'head');
    c.lamp(s ? W - 0.14 : 0.06, 0.18, 0.08, 0.06, 'amber');
  }
  c.line(0.1, 0.47, W - 0.1, 0.47, 'rgba(0,0,0,0.35)', 1.2);
  c.shadeV(1, 0.82, 0.55, 0.35); c.wear(150); c.dirt(1, 0.2, 140, 0.7); c.rust(0.2, 0.05, 0.25); c.rust(W - 0.2, 0.05, 0.25);
}
function carBack(c, b = false) {
  const W = c.Lm;
  c.paint();
  for (const s of [0, 1]) {
    const x = s ? W - 0.4 : 0.04;
    c.lamp(x, 0.26, 0.36, b ? 0.15 : 0.12, 'tail');
    c.lamp(s ? W - 0.14 : 0.04, 0.26, 0.1, 0.06, 'amber');
  }
  c.line(0.45, 0.2, W - 0.45, 0.2, 'rgba(0,0,0,0.5)'); c.line(0.45, 0.2, 0.45, 0.5); c.line(W - 0.45, 0.2, W - 0.45, 0.5);
  c.trim(W / 2 - 0.06, 0.35, 0.12, 0.03, '#2a2a2a');
  c.shadeV(1, 0.82, 0.6, 0.35); c.wear(150); c.dirt(1, 0.3, 160, 0.8); c.streaks(4, 0.5, 0.3);
  c.trim(W / 2 + 0.35, 0.02, 0.08, 0.05, '#111');   // exhaust pipe
}
// Body seen from above: bonnet with creases and a cowl, boot lid, rounded edges.
function carTop(c, b = false) {
  const L = c.Lm, W = c.Hm;
  c.paint();
  const bonnet = L - (b ? 1.0 : 1.25);
  c.line(bonnet, 0.12, bonnet, W - 0.12, 'rgba(0,0,0,0.55)', 2);
  c.trim(bonnet - 0.12, 0.2, 0.1, W - 0.4, '#141516');           // cowl in front of the windscreen
  c.line(bonnet + 0.1, W * 0.35, L - 0.12, W * 0.38, 'rgba(0,0,0,0.3)', 1.2);
  c.line(bonnet + 0.1, W * 0.65, L - 0.12, W * 0.62, 'rgba(0,0,0,0.3)', 1.2);
  if (!b) { c.line(0.95, 0.15, 0.95, W - 0.15, 'rgba(0,0,0,0.55)', 2); c.line(0.12, 0.3, 0.12, W - 0.3, 'rgba(0,0,0,0.3)', 1); }
  else c.line(0.35, 0.15, 0.35, W - 0.15, 'rgba(0,0,0,0.55)', 2);
  c.fillEll(1.25, 0.1, 0.06, 0.05, '#2a2a2a', false);           // fuel cap
  c.shadeTop(0.8, 28); c.wear(500, 0.3);
  c.dirt(0.3, 0.35, 500, 1); c.streaks(6, W - 0.1, 1.4, 0.2, bonnet - 0.2);
  c.rust(L - 0.1, 0.1, 0.3, 0.8); c.rust(0.1, W - 0.1, 0.3, 0.8);
}
function carRoof(c, police = false) {
  const L = c.Lm, W = c.Hm;
  c.paint();
  if (police) { c.trim(L * 0.25, W * 0.15, L * 0.35, W * 0.7, '#14161a'); c.trim(L * 0.62, W * 0.3, L * 0.25, W * 0.4, '#e8e6dc'); }
  else { c.line(0.15, 0.12, L - 0.15, 0.12, 'rgba(0,0,0,0.3)', 1.2); c.line(0.15, W - 0.12, L - 0.15, W - 0.12, 'rgba(0,0,0,0.3)', 1.2); }
  c.shadeTop(0.8, 26); c.wear(300, 0.3); c.dirt(0.2, 0.45, 600, 1);
  c.streaks(4, W * 0.9, 0.8);
}
// Cabin side (a trapezoid: the top runs from 18 % to 73 % of the length): two windows and
// a black pillar between them.
function carWinSide(c) {
  const L = c.Lm, H = c.Hm, tb = L * 0.18, tf = L * 0.73;
  c.trim(0, 0, L, H, '#121315');
  const top = H - 0.05, bot = 0.07, mid = L * 0.47;
  const slopeF = (y) => L - 0.06 - (L - 0.06 - tf) * (y / H), slopeB = (y) => 0.06 + (tb - 0.06) * (y / H);
  c.glass([[mid + 0.05, bot], [slopeF(bot), bot], [slopeF(top), top], [mid + 0.05, top]]);
  c.glass([[slopeB(bot), bot], [mid - 0.05, bot], [mid - 0.05, top], [slopeB(top), top]]);
  c.trim(0, 0, L, 0.035, '#8b8e91');   // chrome belt line
  c.dirt(0.6, 0.15, 200, 0.5); c.streaks(6, top, 0.3, 0.2, L - 0.2);
}
function windshield(c, wipers = true) {
  const W = c.Lm, H = c.Hm;
  c.trim(0, 0, W, H, '#0c0d0e');
  c.glass([[0.06, 0.05], [W - 0.06, 0.05], [W - 0.12, H - 0.04], [0.12, H - 0.04]], false);
  c.trim(0.1, H - 0.14, W - 0.2, 0.1, 'rgba(20,40,70,0.55)');   // tint band
  if (wipers) { c.line(0.3, 0.07, 0.85, 0.3, 'rgba(0,0,0,0.85)', 2); c.line(0.95, 0.07, 1.45, 0.3, 'rgba(0,0,0,0.85)', 2); }
  else for (let i = 1; i < 6; i++) c.line(0.2, H * i / 6, W - 0.2, H * i / 6, 'rgba(140,90,60,0.25)', 1);
  c.dirt(0.8, 0.2, 300, 0.35);
}
// Van: cab door and window at the front, a sliding-door seam, a crease, rear arch.
function vanSide(c) {
  const L = c.Lm, H = c.Hm;
  c.paint();
  c.glass([[L - 1.15, H * 0.5], [L - 0.15, H * 0.5], [L - 0.05, H * 0.86], [L - 1.15, H * 0.86]]);
  c.line(L - 1.2, 0.05, L - 1.2, H * 0.9); c.line(L - 2.4, 0.05, L - 2.4, H * 0.9);
  c.line(1.8, H * 0.92, L - 2.45, H * 0.92, 'rgba(0,0,0,0.5)', 2);  // sliding door rail
  c.trim(L - 1.45, H * 0.42, 0.16, 0.04, '#1b1b1b'); c.trim(L - 2.6, H * 0.42, 0.16, 0.04, '#1b1b1b');
  c.crease(0.1, L - 0.1, H * 0.38);
  c.arch(0.85, 0.05, 0.45); c.arch(L + 0.0, 0.05, 0.45);
  c.paint(0, 0, L, 0.09, 0.55);
  c.lamp(0.02, H * 0.25, 0.1, 0.06, 'amber');
  c.shadeV(1, 0.78, 0.5, 0.25); c.wear(500); c.dirt(1, 0.2, 400, 0.5); c.streaks(10, H * 0.95, 0.8);
  c.rust(0.85, 0.15, 0.5); c.rust(L - 0.2, 0.15, 0.4); c.rust(L / 2, 0.05, 1.5, 0.8);
}
function vanFront(c) {
  const W = c.Lm, H = c.Hm;
  c.paint();
  c.glass([[0.1, H * 0.45], [W - 0.1, H * 0.45], [W - 0.16, H * 0.88], [0.16, H * 0.88]]);
  c.trim(0.1, H * 0.78, W - 0.2, H * 0.08, 'rgba(20,40,70,0.55)');
  c.line(0.4, H * 0.47, 0.9, H * 0.6, 'rgba(0,0,0,0.85)', 2); c.line(1.1, H * 0.47, 1.6, H * 0.6, 'rgba(0,0,0,0.85)', 2);
  c.shadeV(1, 0.82, 0.4, 0.3); c.wear(200); c.dirt(0.6, 0.25, 200, 0.6);
}
function vanBack(c) {
  const W = c.Lm, H = c.Hm;
  c.paint();
  c.line(W / 2, 0.05, W / 2, H - 0.05, 'rgba(0,0,0,0.65)', 2);
  c.glassRect(0.2, H * 0.6, W / 2 - 0.3, H * 0.25); c.glassRect(W / 2 + 0.1, H * 0.6, W / 2 - 0.3, H * 0.25);
  c.lamp(0.03, H * 0.15, 0.14, 0.3, 'tail'); c.lamp(W - 0.17, H * 0.15, 0.14, 0.3, 'tail');
  c.trim(W / 2 - 0.14, H * 0.45, 0.1, 0.04, '#1b1b1b');
  c.plate(W / 2, 0.04);
  c.shadeV(1, 0.8, 0.6, 0.3); c.wear(300); c.dirt(1, 0.35, 300, 0.8); c.streaks(8, H * 0.55, 0.8);
  c.rust(0.1, 0.1, 0.3); c.rust(W - 0.1, 0.1, 0.3);
}
function ribbedRoof(c, ribs = 10, hatch = false) {
  const L = c.Lm, W = c.Hm;
  c.paint();
  for (let i = 1; i < ribs; i++) c.crease(L * i / ribs - 0.02, L * i / ribs + 0.02, 0);
  for (let i = 1; i < ribs; i++) { c.line(L * i / ribs, 0.08, L * i / ribs, W - 0.08, 'rgba(0,0,0,0.35)', 1.5); c.line(L * i / ribs + 0.04, 0.08, L * i / ribs + 0.04, W - 0.08, 'rgba(255,255,255,0.18)', 1); }
  if (hatch) { c.trim(L * 0.3, W * 0.3, 0.7, W * 0.4, '#4a4d50'); c.outline(L * 0.3, W * 0.3, 0.7, W * 0.4); c.trim(L * 0.7, W * 0.3, 0.7, W * 0.4, '#4a4d50'); c.outline(L * 0.7, W * 0.3, 0.7, W * 0.4); }
  c.shadeTop(0.55, 16); c.wear(600, 0.3); c.dirt(0.3, 0.45, 800, 1); c.streaks(8, W - 0.05, W * 0.9);
}
function vanHoodSide(c) {
  const L = c.Lm, H = c.Hm;
  c.paint(); c.arch(0.05, 0.05, 0.45); c.lamp(L - 0.12, H * 0.55, 0.1, 0.07, 'amber');
  c.shadeV(1, 0.8, 0.5, 0.3); c.wear(120); c.dirt(1, 0.2, 100, 0.6); c.rust(0.2, 0.2, 0.3);
}
function vanGrille(c) {
  const W = c.Lm, H = c.Hm;
  c.paint();
  c.grille(W * 0.28, H * 0.35, W * 0.44, H * 0.4, 6);
  c.lamp(0.08, H * 0.45, 0.4, H * 0.3, 'head'); c.lamp(W - 0.48, H * 0.45, 0.4, H * 0.3, 'head');
  c.shadeV(1, 0.82, 0.55, 0.35); c.wear(150); c.dirt(1, 0.25, 140, 0.7);
}
function vanHoodTop(c) {
  const L = c.Lm, W = c.Hm;
  c.paint(); c.line(0.1, 0.1, 0.1, W - 0.1, 'rgba(0,0,0,0.5)', 2); c.grille(L * 0.35, W * 0.3, L * 0.3, W * 0.4, 4);
  c.shadeTop(0.55, 18); c.wear(200); c.dirt(0.3, 0.35, 200, 1);
}
// Bus: window band with pillars, two doors, a coloured band, an advertising panel.
function busSide(c) {
  const L = c.Lm, H = c.Hm;
  c.paint();
  c.paint(0, H * 0.3, L, H * 0.06, 0.6);
  const doors = [[L - 1.25, L - 0.25], [L * 0.46, L * 0.46 + 1.1]];
  for (let x = 0.3; x < L - 0.3; x += 1.45) {
    if (doors.some(([a, b]) => x + 1.3 > a && x < b)) continue;
    c.glassRect(x, H * 0.42, 1.3, H * 0.36);
  }
  for (const [a, b] of doors) { c.trim(a, 0.02, b - a, H * 0.78, '#111'); c.glassRect(a + 0.05, 0.1, (b - a) / 2 - 0.07, H * 0.68); c.glassRect(a + (b - a) / 2 + 0.02, 0.1, (b - a) / 2 - 0.07, H * 0.68); }
  // Advertising panel: blocks of colour, no lettering.
  c.trim(L * 0.12, H * 0.08, L * 0.28, H * 0.2, '#ded7c4');
  c.trim(L * 0.13, H * 0.1, L * 0.1, H * 0.16, '#c23a2a'); c.trim(L * 0.25, H * 0.15, L * 0.13, H * 0.06, '#2d4f7a');
  c.outline(L * 0.12, H * 0.08, L * 0.28, H * 0.2, 'rgba(0,0,0,0.5)', 2);
  c.arch(2.6, 0.05, 0.6); c.arch(L - 1.5, 0.05, 0.6);
  c.shadeV(1, 0.8, 0.5, 0.2); c.wear(1200); c.dirt(1, 0.2, 900, 0.45); c.streaks(18, H * 0.42, 0.9);
  c.rust(2.6, 0.2, 0.7, 0.8); c.rust(L - 1.5, 0.2, 0.7, 0.8);
}
function busFront(c) {
  const W = c.Lm, H = c.Hm;
  c.paint();
  c.glass([[0.08, H * 0.3], [W - 0.08, H * 0.3], [W - 0.08, H * 0.86], [0.08, H * 0.86]]);
  c.trim(0.25, H * 0.88, W - 0.5, H * 0.09, '#0c0c0c');
  for (let i = 0; i < 18; i++) c.trim(0.35 + i * (W - 0.7) / 18, H * 0.91, 0.04, 0.04, i % 3 ? '#5a3c08' : '#d89a20');
  c.lamp(0.08, H * 0.1, 0.35, 0.12, 'head'); c.lamp(W - 0.43, H * 0.1, 0.35, 0.12, 'head');
  c.plate(W / 2, 0.05);
  c.line(W * 0.3, H * 0.32, W * 0.5, H * 0.55, 'rgba(0,0,0,0.85)', 2.5); c.line(W * 0.55, H * 0.32, W * 0.75, H * 0.55, 'rgba(0,0,0,0.85)', 2.5);
  c.shadeV(1, 0.8, 0.5, 0.25); c.wear(300); c.dirt(0.9, 0.2, 300, 0.4);
}
function busBack(c) {
  const W = c.Lm, H = c.Hm;
  c.paint();
  c.glassRect(0.2, H * 0.62, W - 0.4, H * 0.22);
  c.grille(0.3, H * 0.12, W - 0.6, H * 0.28, 9);
  c.lamp(0.05, H * 0.1, 0.16, 0.45, 'tail'); c.lamp(W - 0.21, H * 0.1, 0.16, 0.45, 'tail');
  c.plate(W / 2, 0.04);
  c.shadeV(1, 0.78, 0.6, 0.3); c.wear(400); c.dirt(1, 0.4, 400, 0.8); c.streaks(14, H * 0.45, 1.2);
  c.tone(0.4, H * 0.42, W - 0.8, 0.05, 'rgba(10,8,6,0.65)');   // soot above the engine
}
function busRoof(c) {
  const L = c.Lm, W = c.Hm;
  c.paint(0, 0, L, W, 0.9);
  for (const x of [0.25, 0.7]) { c.trim(L * x, W * 0.3, 0.8, W * 0.4, '#5e6266'); c.outline(L * x, W * 0.3, 0.8, W * 0.4); }
  for (let i = 1; i < 8; i++) c.line(L * i / 8, 0.1, L * i / 8, W - 0.1, 'rgba(0,0,0,0.22)', 1);
  c.shadeTop(0.5, 14); c.wear(1500, 0.35); c.dirt(0.3, 0.55, 1500, 1); c.streaks(14, W - 0.05, W);
}
function acTop(c) {
  const L = c.Lm, W = c.Hm;
  c.trim(0, 0, L, W, '#8c9094');
  for (const x of [0.25, 0.75]) { c.fillEll(L * x, W / 2, 0.42, 0.42, '#202224', false); for (let a = 0; a < 6; a++) c.line(L * x, W / 2, L * x + Math.cos(a) * 0.4, W / 2 + Math.sin(a) * 0.4, 'rgba(120,120,120,0.6)', 1.5); }
  c.shadeTop(0.5, 12); c.wear(300, 0.3); c.dirt(0.3, 0.5, 300, 1);
}
// Truck cab and cargo box.
function cabSide(c) {
  const L = c.Lm, H = c.Hm;
  c.paint();
  c.glass([[0.25, H * 0.6], [L - 0.3, H * 0.6], [L - 0.15, H * 0.9], [0.25, H * 0.9]]);
  c.line(0.15, H * 0.12, 0.15, H * 0.95); c.line(L - 0.1, H * 0.12, L - 0.1, H * 0.95);
  c.trim(0.35, H * 0.5, 0.2, 0.05, '#1b1b1b');
  c.trim(0.3, 0, 0.5, H * 0.14, '#2b2b2b'); c.line(0.3, H * 0.07, 0.8, H * 0.07, 'rgba(160,160,160,0.6)', 2);   // step
  c.arch(L - 0.35, 0.1, 0.62);
  c.crease(0.05, L - 0.05, H * 0.45);
  c.shadeV(1, 0.78, 0.5, 0.25); c.wear(500); c.dirt(1, 0.25, 400, 0.5); c.streaks(8, H * 0.6, 0.9); c.rust(L - 0.35, 0.3, 0.6);
}
function cabFront(c) {
  const W = c.Lm, H = c.Hm;
  c.paint();
  c.glass([[0.12, H * 0.55], [W - 0.12, H * 0.55], [W - 0.18, H * 0.9], [0.18, H * 0.9]]);
  c.grille(W * 0.2, H * 0.15, W * 0.6, H * 0.32, 8);
  c.lamp(0.08, H * 0.12, 0.35, 0.16, 'head'); c.lamp(W - 0.43, H * 0.12, 0.35, 0.16, 'head');
  for (let i = 0; i < 5; i++) c.lamp(W * 0.3 + i * W * 0.1, H * 0.94, 0.08, 0.05, 'amber');
  c.shadeV(1, 0.8, 0.55, 0.3); c.wear(400); c.dirt(1, 0.25, 300, 0.6); c.streaks(6, H * 0.5, 0.6);
}
function cabRoof(c) {
  const L = c.Lm, W = c.Hm;
  c.paint();
  c.trim(L - 0.35, 0.1, 0.28, W - 0.2, '#2a2b2d');    // sun visor
  for (let i = 0; i < 5; i++) c.lamp(L - 0.12, W * 0.2 + i * W * 0.15, 0.08, 0.08, 'amber');
  c.shadeTop(0.55, 18); c.wear(300); c.dirt(0.3, 0.5, 400, 1);
}
function cargoSide(c) {
  const L = c.Lm, H = c.Hm;
  c.paint(0, 0, L, H, 0.88);
  for (let x = 0.3; x < L; x += 0.6) { c.line(x, 0.12, x, H - 0.12, 'rgba(0,0,0,0.3)', 2); c.line(x + 0.05, 0.12, x + 0.05, H - 0.12, 'rgba(255,255,255,0.18)', 1); }
  c.trim(0, H - 0.12, L, 0.12, '#7a7d80'); c.trim(0, 0, L, 0.14, '#5d6064');
  c.outline(0, 0, L, H, 'rgba(0,0,0,0.6)', 2);
  // Faded patches where old lettering was painted over.
  c.tone(L * 0.2, H * 0.35, L * 0.4, H * 0.3, 'rgba(255,255,255,0.1)');
  c.shadeV(1, 0.85, 0.45, 0.2); c.wear(1500, 0.3); c.dirt(0.8, 0.3, 1200, 0.5); c.streaks(28, H - 0.15, H * 0.8);
  c.rust(L * 0.1, 0.1, 0.6); c.rust(L * 0.9, H - 0.1, 0.5); c.rust(L * 0.6, 0.05, 1.2, 0.8);
}
function cargoBack(c) {
  const W = c.Lm, H = c.Hm;
  c.paint(0, 0, W, H, 0.85);
  c.line(W / 2, 0.05, W / 2, H - 0.05, 'rgba(0,0,0,0.7)', 2.5);
  for (const x of [W * 0.3, W * 0.42, W * 0.58, W * 0.7]) { c.trim(x - 0.02, 0.1, 0.04, H - 0.2, '#8f9295'); c.outline(x - 0.02, 0.1, 0.04, H - 0.2, 'rgba(0,0,0,0.5)', 1); }
  for (const y of [0.25, H / 2, H - 0.3]) { c.trim(0.02, y, 0.12, 0.08, '#2b2b2b'); c.trim(W - 0.14, y, 0.12, 0.08, '#2b2b2b'); }
  for (let i = 0; i < 6; i++) c.fillPoly([[i * W / 6, 0], [i * W / 6 + W / 12, 0], [i * W / 6 + W / 6, 0.12], [i * W / 6 + W / 12, 0.12]], i % 2 ? '#c03a2a' : '#e8e4d8', false);
  c.lamp(0.05, 0.16, 0.2, 0.12, 'tail'); c.lamp(W - 0.25, 0.16, 0.2, 0.12, 'tail');
  c.shadeV(1, 0.82, 0.5, 0.25); c.wear(500); c.dirt(1, 0.4, 500, 0.7); c.streaks(12, H - 0.1, H * 0.7);
}
function cargoRoof(c) { ribbedRoof(c, 12); c.rust(c.Lm * 0.3, c.Hm * 0.5, 0.8, 0.8); }
// Rail.
function railSide(c, { winY0, winY1, pitch, winW, doors = [], skirt = 0.45, stripe = null, lou = false, cab = 0 }) {
  const L = c.Lm, H = c.Hm;
  c.paint();
  c.paint(0, 0, L, skirt, 0.62);
  if (stripe) c.paint(0, stripe[0], L, stripe[1], 0.55);
  const inDoor = x => doors.some(([a, b]) => x + winW > a - 0.1 && x < b + 0.1);
  for (let x = 0.6 + cab; x + winW < L - 0.4 - cab; x += pitch) if (!inDoor(x)) c.glassRect(x, winY0, winW, winY1 - winY0);
  for (const [a, b] of doors) {
    c.trim(a, skirt * 0.3, b - a, winY1 - skirt * 0.3 + 0.05, '#18191b');
    c.glassRect(a + 0.05, winY0 - 0.25, (b - a) / 2 - 0.07, winY1 - winY0 + 0.25); c.glassRect(a + (b - a) / 2 + 0.02, winY0 - 0.25, (b - a) / 2 - 0.07, winY1 - winY0 + 0.25);
  }
  if (cab) for (const x of [0.25, L - cab + 0.15]) c.glassRect(x, winY0, cab - 0.4, winY1 - winY0);
  if (lou) for (let x = cab + 0.8; x < L - cab - 0.8; x += 2.4) { c.grille(x, H * 0.35, 1.6, H * 0.45, 12); }
  c.shadeV(1, 0.8, 0.5, 0.2); c.wear(1600, 0.3); c.dirt(1, 0.25, 1500, 0.45); c.streaks(30, winY0, 1.0);
  for (let i = 0; i < 4; i++) c.rust(L * (0.1 + 0.27 * i), 0.15, 0.9, 0.8);
}
function railEnd(c, { cab = false, warn = false, gangway = false }) {
  const W = c.Lm, H = c.Hm;
  c.paint();
  if (warn) { c.trim(0, 0, W, H * 0.55, '#d6ac1e'); for (let i = -2; i < 6; i++) c.fillPoly([[i * 0.5, 0], [i * 0.5 + 0.25, 0], [i * 0.5 + 0.25 + 0.4, H * 0.25], [i * 0.5 + 0.4, H * 0.25]], '#151515', false); }
  if (cab) {
    c.glass([[0.15, H * 0.55], [W - 0.15, H * 0.55], [W - 0.25, H * 0.88], [0.25, H * 0.88]]);
    c.line(W / 2, H * 0.55, W / 2, H * 0.88, '#0a0a0a', 3);
    c.trim(W * 0.25, H * 0.9, W * 0.5, H * 0.07, '#0c0c0c');
    for (let i = 0; i < 10; i++) c.trim(W * 0.28 + i * W * 0.045, H * 0.92, 0.04, 0.04, i % 2 ? '#5a3c08' : '#d89a20');
  }
  if (gangway) { c.trim(W * 0.3, H * 0.05, W * 0.4, H * 0.85, '#1c1c1d'); for (let i = 1; i < 8; i++) c.line(W * 0.3, H * 0.05 + i * H * 0.1, W * 0.7, H * 0.05 + i * H * 0.1, 'rgba(90,90,90,0.6)', 1.5); }
  c.shadeV(1, 0.8, 0.55, 0.25); c.wear(400); c.dirt(1, 0.3, 400, 0.6); c.streaks(8, H * 0.55, H * 0.5);
}
function railRoof(c, { fans = 0, vents = 6, soot = 0.3 }) {
  const L = c.Lm, W = c.Hm;
  c.paint(0, 0, L, W, 0.82);
  for (let i = 1; i < vents; i++) { c.trim(L * i / vents - 0.2, W * 0.42, 0.4, W * 0.16, '#3c3f42'); c.outline(L * i / vents - 0.2, W * 0.42, 0.4, W * 0.16); }
  for (let i = 0; i < fans; i++) { const x = L * (0.2 + 0.3 * i); c.fillEll(x, W / 2, 0.55, 0.55, '#1c1d1f', false); for (let a = 0; a < 8; a++) c.line(x, W / 2, x + Math.cos(a * 0.8) * 0.5, W / 2 + Math.sin(a * 0.8) * 0.5, 'rgba(120,120,120,0.6)', 1.5); }
  c.shadeTop(0.5, 14); c.wear(2000, 0.3); c.dirt(0.3, 0.6, 2500, 1);
  if (soot) { const d = c.d; d.save(); d.globalCompositeOperation = 'multiply'; for (let i = 0; i < 40; i++) { d.fillStyle = `rgba(30,28,26,${soot * c.r()})`; d.fillRect(c.X(L * c.r()), c.Y(W * (0.3 + 0.4 * c.r())), 20 + 40 * c.r(), 4 + 6 * c.r()); } d.restore(); }
}
function wagonSide(c) {
  const L = c.Lm, H = c.Hm;
  c.paint(0, 0, L, H, 0.8);
  for (let x = 0.4; x < L; x += 0.9) { c.tone(x, 0.05, 0.08, H - 0.1, 'rgba(0,0,0,0.25)'); c.line(x + 0.09, 0.05, x + 0.09, H - 0.05, 'rgba(255,255,255,0.15)', 1); }
  c.trim(0, 0, L, 0.15, '#3a3b3c'); c.trim(0, H - 0.1, L, 0.1, '#4a4b4c');
  // Spray-painted shapes (abstract, no lettering).
  for (const [x, col] of [[L * 0.22, '#c83a6a'], [L * 0.6, '#3a9ac8']]) {
    c.fillEll(x, H * 0.45, 1.3, 0.55, col, false); c.fillEll(x + 1.1, H * 0.5, 0.9, 0.45, '#e8d84a', false);
    const g = c.d; g.strokeStyle = '#121212'; g.lineWidth = 2.5; g.beginPath(); g.ellipse(c.X(x), c.Y(H * 0.45), 1.3 * c.kx, 0.55 * c.ky, 0, 0, 7); g.stroke();
  }
  c.shadeV(1, 0.82, 0.45, 0.2); c.wear(2500, 0.35); c.dirt(1, 0.4, 1800, 0.6); c.streaks(40, H - 0.1, H * 0.8);
  for (let i = 0; i < 6; i++) c.rust(L * c.r(), H * c.r(), 1, 1);
}
function wagonTop(c) {
  const L = c.Lm, W = c.Hm;
  c.paint(0, 0, L, W, 0.75);
  c.trim(0.25, 0.25, L - 0.5, W - 0.5, '#151413');
  // A heap of coal or gravel inside.
  const d = c.d, r = c.r;
  for (let i = 0; i < 900; i++) { const v = 20 + 50 * r(); d.fillStyle = `rgb(${v},${v * 0.97},${v * 0.92})`; const s = 2 + r() * 4; d.fillRect(c.X(0.3 + (L - 0.6) * r()), c.Y(0.3 + (W - 0.6) * r()), s, s); }
  for (let k = 0; k < 4; k++) { const gr = d.createRadialGradient(c.X(L * (0.15 + k * 0.23)), c.Y(W / 2), 0, c.X(L * (0.15 + k * 0.23)), c.Y(W / 2), 45); gr.addColorStop(0, 'rgba(255,255,255,0.18)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); d.fillStyle = gr; d.fillRect(c.x0, c.y0, c.w, c.h); }
  c.dirt(0.2, 0.6, 600, 1);
  for (let i = 0; i < 5; i++) c.rust(L * r(), W * (r() < 0.5 ? 0.1 : 0.9), 0.8, 1);
}
// Tank.
function camo(c, k = 1) {
  const r = c.r;
  for (let i = 0; i < 9 * k; i++) {
    const x = c.Lm * r(), y = c.Hm * r(), rx = c.Lm * (0.06 + 0.1 * r()), ry = c.Hm * (0.1 + 0.2 * r());
    c.fillEll(x, y, rx, ry, grey(r() < 0.5 ? 0.62 : 0.74), true);
  }
}
function hullTop(c) {
  const L = c.Lm, W = c.Hm;
  c.paint(); camo(c, 2);
  c.grille(0.3, W * 0.2, 1.6, W * 0.6, 14);
  c.fillEll(L - 1.3, W * 0.7, 0.3, 0.3, '#2c2e2a', false); c.fillEll(L - 1.3, W * 0.7, 0.2, 0.2, '#3a3c37', false);
  for (const y of [0.25, W - 0.25]) { c.trim(2.2, y - 0.08, 2.4, 0.16, '#3a3b36'); c.outline(2.2, y - 0.08, 2.4, 0.16); }
  for (let x = 0.2; x < L; x += 0.5) { c.fillEll(x, 0.08, 0.03, 0.03, '#202020', false); c.fillEll(x, W - 0.08, 0.03, 0.03, '#202020', false); }
  c.shadeTop(0.55, 14); c.wear(1500, 0.35); c.dirt(0.6, 0.5, 1500, 1); c.rust(L * 0.2, W / 2, 0.8, 0.6);
}
function hullSide(c) {
  const L = c.Lm, H = c.Hm;
  c.paint(); camo(c);
  for (let x = 0.3; x < L; x += 0.9) c.line(x, 0.03, x, H - 0.03, 'rgba(0,0,0,0.4)', 1.5);
  c.shadeV(1, 0.78, 0.6, 0.4); c.wear(600, 0.3); c.dirt(1, 0.4, 600, 0.8);
}
function hullFront(c) {
  const W = c.Lm, H = c.Hm;
  c.paint(); camo(c);
  c.lamp(0.3, H * 0.4, 0.22, 0.12, 'head'); c.lamp(W - 0.52, H * 0.4, 0.22, 0.12, 'head');
  c.shadeV(1, 0.8, 0.5, 0.35); c.wear(300); c.dirt(1, 0.4, 300, 0.8);
}
function turretSide(c) {
  const L = c.Lm, H = c.Hm;
  c.paint(); camo(c);
  for (let x = 0.2; x < L; x += 0.35) c.fillEll(x, H * 0.75, 0.04, 0.04, '#252525', false);
  c.trim(0.1, H * 0.2, 0.6, H * 0.35, '#3c3e39'); c.outline(0.1, H * 0.2, 0.6, H * 0.35);
  c.shadeV(1, 0.8, 0.5, 0.3); c.wear(400); c.dirt(0.8, 0.35, 400, 0.6);
}
function turretFront(c) {
  const W = c.Lm, H = c.Hm;
  c.paint(); camo(c);
  c.trim(W * 0.35, 0.05, W * 0.3, H - 0.1, '#3a3c37'); c.outline(W * 0.35, 0.05, W * 0.3, H - 0.1);
  c.shadeV(1, 0.8, 0.5, 0.3); c.wear(300); c.dirt(0.8, 0.35, 300, 0.6);
}
function turretTop(c) {
  const L = c.Lm, W = c.Hm;
  c.paint(); camo(c);
  c.fillEll(L * 0.3, W * 0.3, 0.32, 0.32, '#2c2e2a', false); c.fillEll(L * 0.3, W * 0.3, 0.24, 0.24, '#3a3c37', false);
  c.fillEll(L * 0.55, W * 0.72, 0.22, 0.22, '#2c2e2a', false);
  for (let i = 0; i < 4; i++) c.trim(L * 0.7 + i * 0.12, W * 0.15, 0.08, 0.12, '#111');
  c.shadeTop(0.6, 16); c.wear(800, 0.35); c.dirt(0.4, 0.45, 800, 1);
}
function trackSide(c) {
  const L = c.Lm, H = c.Hm;
  c.trim(0, 0, L, H, '#1c1d1e');
  for (let x = 0; x < L; x += 0.18) c.trim(x, 0, 0.09, 0.12, '#3c3d3e');
  for (let x = 0; x < L; x += 0.18) c.trim(x, H - 0.12, 0.09, 0.12, '#3c3d3e');
  for (let i = 0; i < 6; i++) { const x = 0.9 + i * (L - 1.8) / 5; c.fillEll(x, H * 0.45, 0.31, 0.31, '#2e302c', false); c.fillEll(x, H * 0.45, 0.12, 0.12, '#4a4c46', false); }
  c.shadeV(1, 0.8, 0.4, 0.3); c.dirt(1, 0.6, 800, 0.7); c.wear(400, 0.3);
}
function trackTop(c) {
  const L = c.Lm, W = c.Hm;
  c.trim(0, 0, L, W, '#242526');
  for (let x = 0; x < L; x += 0.16) { c.trim(x, 0.04, 0.1, W - 0.08, '#3e4042'); c.line(x + 0.05, 0.04, x + 0.05, W - 0.08, 'rgba(0,0,0,0.5)', 1); }
  c.dirt(0.5, 0.6, 600, 1); c.wear(300, 0.3);
}
function hatch(c) {
  const L = c.Lm;
  c.trim(0, 0, L, c.Hm, '#2b2d2a'); c.fillEll(L / 2, c.Hm / 2, L * 0.42, c.Hm * 0.42, '#3b3d38', false);
  c.line(L * 0.15, c.Hm / 2, L * 0.85, c.Hm / 2, 'rgba(0,0,0,0.6)', 2); c.dirt(0.4, 0.4, 100, 1);
}
function bumper(c) {
  const W = c.Lm, H = c.Hm;
  c.trim(0, 0, W, H, '#202123');
  c.line(0.05, H * 0.8, W - 0.05, H * 0.8, 'rgba(150,150,150,0.4)', 1);
  c.plate(W / 2, H * 0.12, 0.52, H * 0.7);
  c.wear(150, 0.35); c.dirt(1, 0.4, 150, 1);
}
function plain(c) { c.paint(); c.shadeV(1, 0.85, 0.35, 0.3); c.wear(300); c.dirt(0.6, 0.3, 300, 0.7); c.rust(c.Lm * 0.3, 0.1, 0.3, 0.6); }
function plainDark(c) { c.trim(0, 0, c.Lm, c.Hm, '#262729'); c.wear(400, 0.3); c.dirt(0.8, 0.5, 300, 1); }

const PAINT = {
  plain: [2, 1, plain], plain_dark: [2, 1, plainDark], bumper: [1.8, 0.2, bumper], hatch: [0.7, 0.7, hatch],
  car_side: [4.6, 0.5, c => carSide(c)], car_side_b: [4.4, 0.5, c => carSide(c, { b: true })], police_side: [4.7, 0.5, c => carSide(c, { police: true })],
  car_front: [1.8, 0.5, c => carFront(c)], car_front_b: [1.8, 0.5, c => carFront(c, true)],
  car_back: [1.8, 0.5, c => carBack(c)], car_back_b: [1.8, 0.5, c => carBack(c, true)],
  car_top: [4.6, 1.8, c => carTop(c)], car_top_b: [4.4, 1.8, c => carTop(c, true)],
  car_roof: [1.45, 1.4, c => carRoof(c)], police_roof: [1.5, 1.45, c => carRoof(c, true)],
  car_win_side: [2.6, 0.62, carWinSide], car_windshield: [1.62, 0.75, c => windshield(c, true)], car_rear_window: [1.62, 0.6, c => windshield(c, false)],
  van_side: [4.7, 1.75, vanSide], van_front: [2.0, 1.75, vanFront], van_back: [2.0, 1.75, vanBack], van_roof: [4.7, 2.0, c => ribbedRoof(c, 9)],
  van_hood_side: [0.95, 0.72, vanHoodSide], van_grille: [1.96, 0.72, vanGrille], van_hood_top: [0.95, 1.96, vanHoodTop],
  cab_side: [2.3, 2.5, cabSide], cab_front: [2.5, 2.5, cabFront], cab_roof: [2.3, 2.5, cabRoof],
  cargo_side: [6, 2.45, cargoSide], cargo_back: [2.5, 2.45, cargoBack], cargo_roof: [6, 2.5, cargoRoof],
  bus_side: [12, 2.78, busSide], bus_front: [2.55, 2.78, busFront], bus_back: [2.55, 2.78, busBack], bus_roof: [12, 2.55, busRoof], ac_top: [2.6, 1.7, acTop],
  tram_side: [10, 2.77, c => railSide(c, { winY0: 0.75, winY1: 2.0, pitch: 1.6, winW: 1.3, doors: [[2.1, 3.4], [6.6, 7.9]], skirt: 0.35, stripe: [2.15, 0.12] })],
  tram_front: [2.4, 2.77, c => railEnd(c, { cab: true })], tram_end: [2.4, 2.77, c => railEnd(c, { gangway: true })], tram_roof: [9.4, 2.0, c => railRoof(c, { vents: 5, soot: 0 })],
  loco_side: [19, 2.75, c => railSide(c, { winY0: 1.6, winY1: 2.3, pitch: 99, winW: 1, cab: 2.2, lou: true, skirt: 0.4, stripe: [0.45, 0.15] })],
  loco_front: [2.9, 2.75, c => railEnd(c, { cab: true, warn: true })], loco_roof: [18, 2.6, c => railRoof(c, { fans: 3, vents: 4, soot: 0.6 })],
  coach_side: [24, 2.7, c => railSide(c, { winY0: 1.0, winY1: 1.9, pitch: 1.9, winW: 1.35, doors: [[0.8, 1.7], [22.3, 23.2]], skirt: 0.3, stripe: [2.05, 0.15] })],
  metro_side: [18, 2.5, c => railSide(c, { winY0: 0.9, winY1: 1.9, pitch: 1.5, winW: 1.2, doors: [[2.2, 3.6], [8.3, 9.7], [14.4, 15.8]], skirt: 0.25 })],
  coach_end: [2.9, 2.7, c => railEnd(c, { gangway: true })], coach_roof: [23, 2.7, c => railRoof(c, { vents: 8, soot: 0.35 })],
  wagon_side: [13.6, 2.4, wagonSide], wagon_end: [2.8, 2.4, c => railEnd(c, { gangway: false })], wagon_top: [13.6, 2.7, wagonTop],
  hull_top: [7, 3.5, hullTop], hull_side: [7, 0.55, hullSide], hull_front: [3.5, 0.55, hullFront], hull_back: [3.5, 0.55, hullSide],
  turret_side: [3, 0.72, turretSide], turret_front: [2.5, 0.72, turretFront], turret_top: [3, 2.5, turretTop],
  track_side: [7.4, 0.95, trackSide], track_top: [7.4, 0.8, trackTop], track_end: [0.8, 0.95, plainDark],
};

let atlas = null;
// The atlas images as textures: { map, mask }. Painted once (about 0.1-0.3 s).
export function vehicleAtlas() {
  if (atlas) return atlas;
  const W = ATLAS.cols * CW, H = ATLAS.rows * CH;
  const dc = document.createElement('canvas'), mc = document.createElement('canvas');
  dc.width = mc.width = W; dc.height = mc.height = H;
  const d = dc.getContext('2d'), m = mc.getContext('2d');
  d.fillStyle = '#808080'; d.fillRect(0, 0, W, H);
  m.fillStyle = '#000'; m.fillRect(0, 0, W, H);
  let seed = 11;
  for (const name of Object.keys(CELL_RECT)) {
    const p = PAINT[name];
    if (!p) continue;
    const c = new Cell(d, m, name, p[0], p[1], seed++ * 7919);
    p[2](c);
    c.done();
  }
  const map = new THREE.CanvasTexture(dc), mask = new THREE.CanvasTexture(mc);
  map.colorSpace = THREE.SRGBColorSpace;
  for (const t of [map, mask]) { t.anisotropy = 8; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; }
  atlas = { map, mask, canvas: dc, maskCanvas: mc };
  return atlas;
}

// ---------- shader patch ----------
// instanced: face cells and wear per instance (aCells, aWear) with face UVs from the
// geometry (aFace, aFaceUV); otherwise the mesh UVs point into the atlas and the wear is
// a uniform. Paint (mask R) takes the vehicle colour: the instance colour, or the material
// colour of static meshes. wear.x > 1.5 marks a burnt-out wreck.
export function skinMaterial(m, { instanced = false, wear = [0.55, 0.15] } = {}) {
  const A = vehicleAtlas();
  const uniforms = {
    uSkinMap: { value: A.map }, uSkinMask: { value: A.mask },
    uSkinGrid: { value: new THREE.Vector2(ATLAS.cols, ATLAS.rows) },
    uSkinPad: { value: new THREE.Vector2(3 / (ATLAS.cols * CW), 3 / (ATLAS.rows * CH)) },
    uSkinWear: { value: new THREE.Vector2(...wear) },
  };
  m.userData.skin = true;
  m.userData.skinKey = instanced ? 'vskinI' : 'vskinS';
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
${instanced ? 'attribute float aFace; attribute vec2 aFaceUV; attribute vec4 aCells; attribute vec2 aWear;' : ''}
uniform vec2 uSkinGrid; uniform vec2 uSkinPad; uniform vec2 uSkinWear;
varying vec2 vSkinUV; varying vec4 vSkinRect; varying float vSkinOn; varying vec2 vSkinWear;`)
      .replace('#include <uv_vertex>', `#include <uv_vertex>
${instanced ? `
  float sCell = aFace < 0.5 ? aCells.x : aFace < 1.5 ? aCells.y : aFace < 2.5 ? aCells.z : aFace < 3.5 ? aCells.w : -1.0;
  vSkinOn = step(-0.5, sCell);
  float sSpan = floor(max(sCell, 0.0) / 1000.0 + 1e-3);
  float sIdx = max(sCell, 0.0) - sSpan * 1000.0;
  float sCol = mod(sIdx + 0.5, uSkinGrid.x) - 0.5, sRow = floor((sIdx + 0.5) / uSkinGrid.x);
  vec2 sLo = vec2(sCol / uSkinGrid.x, 1.0 - (sRow + 1.0) / uSkinGrid.y) + uSkinPad;
  vec2 sHi = vec2((sCol + max(sSpan, 1.0)) / uSkinGrid.x, 1.0 - sRow / uSkinGrid.y) - uSkinPad;
  vSkinRect = vec4(sLo, sHi);
  vSkinUV = mix(sLo, sHi, aFaceUV);
  vSkinWear = aWear;` : `
  vSkinOn = 1.0; vSkinRect = vec4(0.0, 0.0, 1.0, 1.0); vSkinUV = uv; vSkinWear = uSkinWear;`}`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
uniform sampler2D uSkinMap; uniform sampler2D uSkinMask;
varying vec2 vSkinUV; varying vec4 vSkinRect; varying float vSkinOn; varying vec2 vSkinWear;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
  float sDirt = 0.0, sRust = 0.0;
  if (vSkinOn > 0.5) {
    vec2 suv = clamp(vSkinUV, vSkinRect.xy, vSkinRect.zw);
    vec3 det = texture2D(uSkinMap, suv).rgb;
    vec3 msk = texture2D(uSkinMask, suv).rgb;
    vec3 base = mix(det, det * diffuseColor.rgb, msk.r);
    sDirt = clamp(msk.g * min(vSkinWear.x, 1.0), 0.0, 1.0);
    sRust = clamp(msk.b * vSkinWear.y * 1.4, 0.0, 1.0);
    base *= mix(vec3(1.0), vec3(0.6, 0.53, 0.43), sDirt);
    base = mix(base, vec3(0.30, 0.15, 0.07) * (0.55 + det), sRust * msk.r + sRust * 0.35 * (1.0 - msk.r));
    if (vSkinWear.x > 1.5) base = base * 0.22 + vec3(0.02);
    diffuseColor.rgb = base;
  }`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
  roughnessFactor = mix(roughnessFactor, 0.95, max(sDirt * 0.8, sRust));`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
  metalnessFactor *= 1.0 - max(sDirt * 0.7, sRust);`);
    prev?.call(m, sh, r);
  };
  const prevKey = m.customProgramCacheKey;
  m.customProgramCacheKey = () => m.userData.skinKey + (prevKey && prevKey !== THREE.Material.prototype.customProgramCacheKey ? prevKey.call(m) : '');
  m.needsUpdate = true;
  return m;
}

// Unit part geometry (box or sloped cabin, centred, size 1) with per-face UVs (aFaceUV) and
// face ids (aFace: 0 sides, 1 front, 2 back, 3 top) for skinned instancing.
export function partGeometry(faces) {
  const pos = [], nrm = [], fuv = [], fid = [], idx = [];
  for (const F of faces) {
    const p = F.pts, base = pos.length / 3;
    const a = p[0], b = p[1], c = p[2];
    let n = [(b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]), (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]), (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])];
    const flip = n[0] * F.normal[0] + n[1] * F.normal[1] + n[2] * F.normal[2] < 0;
    if (flip) n = n.map(v => -v);
    const l = Math.hypot(...n) || 1;
    for (const q of p) { pos.push(q[0], q[1], q[2]); nrm.push(n[0] / l, n[1] / l, n[2] / l); fuv.push(q[3], q[4]); fid.push(F.face); }
    if (flip) idx.push(base, base + 2, base + 1, base, base + 3, base + 2); else idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(fuv, 2));
  g.setAttribute('aFaceUV', new THREE.Float32BufferAttribute(fuv, 2));
  g.setAttribute('aFace', new THREE.Float32BufferAttribute(fid, 1));
  g.setIndex(idx);
  g.computeBoundingSphere(); g.computeBoundingBox();
  return g;
}

// Soft rounded-rectangle shadow for under the vehicles (alpha in the green channel).
let shadowTex = null;
export function vehicleShadowTexture() {
  if (shadowTex) return shadowTex;
  // A solid core the size of the vehicle (the quad is about 1 m longer and wider) with a
  // blurred edge.
  const c = document.createElement('canvas'); c.width = 128; c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, 128, 64);
  g.filter = 'blur(5px)';
  g.fillStyle = '#fff';
  g.beginPath(); g.roundRect(12, 10, 104, 44, 12); g.fill();
  g.filter = 'none';
  shadowTex = new THREE.CanvasTexture(c);
  return shadowTex;
}
