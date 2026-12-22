// Pedestrian textures: procedural clothing, shoes, hair and faces for the instanced people
// (src/traffic/view.js). Each part (torso, leg, arm, head) has PED_VARIANTS styles drawn into one
// texture, one row per style; an instance picks its row with the aVar attribute.
// RGB is the colour, A says what takes the instance colour: 1 cloth or skin (the texel's
// brightness times the pedestrian's shirt, trousers or skin colour), 0 a fixed colour (shoes,
// buttons, zips, stripes, hair, eyes). Coordinates of the boxes: x forward, y up, z to the side.

import * as THREE from 'three';

export const PED_VARIANTS = 8;
const CELL = 64;                     // pixels per face cell

// Columns of a box texture by face (BoxGeometry order: +x, -x, +y, -y, +z, -z).
const BOX_COLS = {
  torso: { n: 4, face: [0, 1, 3, 2, 2, 2] },   // front, back, top (shoulders), sides
  leg: { n: 4, face: [0, 1, 2, 3, 2, 2] },     // front, back, top, sole, sides
  arm: { n: 2, face: [0, 0, 1, 1, 0, 0] },     // sleeve all round, cuff ends
};

// A unit box whose faces map to their column of the part's texture (one row, v 0..1).
export function pedBoxGeometry(part) {
  const g = new THREE.BoxGeometry(1, 1, 1), uv = g.attributes.uv, C = BOX_COLS[part];
  for (let f = 0; f < 6; f++) for (let k = 0; k < 4; k++) {
    const i = f * 4 + k;
    uv.setX(i, (C.face[f] + uv.getX(i)) / C.n);
  }
  uv.needsUpdate = true;
  return g;
}

// A material that reads its row (aVar) of the part's texture and tints by the alpha mask.
export function pedMaterial(base, part) {
  const m = base.clone();
  m.map = pedTexture(part);
  m.userData.pedPart = part;
  m.onBeforeCompile = sh => {
    sh.uniforms.uPedN = { value: PED_VARIANTS };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aVar;\nuniform float uPedN;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\n  vMapUv.y = (vMapUv.y + (uPedN - 1.0 - aVar)) / uPedN;');
    // The map multiplied the colour already; the instance colour only where the mask says so.
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <color_fragment>', `#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vColor.rgb, sampledDiffuseColor.a);
#endif
  diffuseColor.a = opacity;`);
  };
  m.customProgramCacheKey = () => 'ped-' + part;
  return m;
}

const cache = new Map();
export function pedTexture(part) {
  if (cache.has(part)) return cache.get(part);
  const cols = part === 'head' ? 2 : BOX_COLS[part].n, W = cols * CELL, H = PED_VARIANTS * CELL;
  const col = canvas(W, H), mask = canvas(W, H);
  const c = col.getContext('2d'), k = mask.getContext('2d');
  c.fillStyle = '#e6e6e6'; c.fillRect(0, 0, W, H);
  k.fillStyle = '#fff'; k.fillRect(0, 0, W, H);
  const draw = { torso: drawTorso, leg: drawLeg, arm: drawArm, head: drawHead }[part];
  for (let v = 0; v < PED_VARIANTS; v++) draw(paint(c, k, 0, v * CELL), v);
  // Colour and mask into one RGBA texture (canvas alpha would lose the colour where the mask is 0).
  const C = c.getImageData(0, 0, W, H).data, M = k.getImageData(0, 0, W, H).data, out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, o = ((H - 1 - y) * W + x) * 4;      // rows bottom-up (v 0 at the bottom)
    out[o] = C[i]; out[o + 1] = C[i + 1]; out[o + 2] = C[i + 2]; out[o + 3] = M[i];
  }
  const t = new THREE.DataTexture(out, W, H, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  t.magFilter = THREE.NearestFilter;          // crisp pixels from above, like the vehicle skins
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  cache.set(part, t);
  return t;
}

function canvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const el = document.createElement('canvas'); el.width = w; el.height = h; return el;
}

// Drawing helpers for one row: cloth (tinted, a brightness) and fixed colours, in cell units
// (x 0..cols, y 0..1 from the top of the cell).
function paint(c, k, x0, y0) {
  const S = CELL;
  const P = {
    rect(cx, x, y, w, h, colour, fixed = false) {
      c.fillStyle = colour; c.fillRect(x0 + (cx + x) * S, y0 + y * S, w * S, h * S);
      k.fillStyle = fixed ? '#000' : '#fff'; k.fillRect(x0 + (cx + x) * S, y0 + y * S, w * S, h * S);
    },
    cloth(cx, x, y, w, h, b) { const g = Math.round(255 * b); P.rect(cx, x, y, w, h, `rgb(${g},${g},${g})`); },
    fixed(cx, x, y, w, h, colour) { P.rect(cx, x, y, w, h, colour, true); },
    dot(cx, x, y, r, colour, fixed = true) {
      c.fillStyle = colour; c.beginPath(); c.arc(x0 + (cx + x) * S, y0 + y * S, r * S, 0, 7); c.fill();
      k.fillStyle = fixed ? '#000' : '#fff'; k.beginPath(); k.arc(x0 + (cx + x) * S, y0 + y * S, r * S, 0, 7); k.fill();
    },
    // Fabric: a little noise in the brightness, so large areas are not flat.
    weave(cx, b = 0.9, amp = 0.06, seed = 1) {
      for (let y = 0; y < S; y += 2) for (let x = 0; x < S; x += 2) {
        const n = Math.sin((x * 12.9898 + y * 78.233 + seed * 37.7) * 0.5) * 43758.5453;
        const g = Math.round(255 * Math.max(0, Math.min(1, b + (n - Math.floor(n) - 0.5) * amp)));
        c.fillStyle = `rgb(${g},${g},${g})`; c.fillRect(x0 + cx * S + x, y0 + y, 2, 2);
      }
    },
  };
  return P;
}

// Torso (front, back, sides, top; on the top face x runs from the back (0) to the front (1)
// and y across the shoulders): 0 T-shirt, 1 shirt with collar and buttons, 2 open jacket
// over a light shirt, 3 hoodie, 4 striped top, 5 zip jacket, 6 long coat with a belt, 7 vest
// with a backpack.
function drawTorso(P, v) {
  for (let cx = 0; cx < 4; cx++) P.weave(cx, 0.9, 0.07, v * 4 + cx);
  const hem = (cx, b = 0.72) => P.cloth(cx, 0, 0.93, 1, 0.07, b);
  const neck = (cx, w = 0.3, d = 0.1, colour = '#2a2622') => P.fixed(cx, 0.5 - w / 2, 0, w, d, colour);
  switch (v) {
    case 0: hem(0); hem(1); P.cloth(0, 0.36, 0, 0.28, 0.08, 0.7); P.cloth(3, 0.25, 0.3, 0.5, 0.4, 0.78); break;
    case 1:
      P.fixed(0, 0.34, 0, 0.12, 0.12, '#f2f2ee'); P.fixed(0, 0.54, 0, 0.12, 0.12, '#f2f2ee');   // collar
      for (let y = 0.2; y < 0.9; y += 0.14) P.fixed(0, 0.48, y, 0.04, 0.04, '#2b2b2b');           // buttons
      P.cloth(0, 0.49, 0.12, 0.02, 0.85, 0.7); P.cloth(0, 0.12, 0.25, 0.18, 0.12, 0.72);        // placket, pocket
      P.fixed(3, 0.3, 0.35, 0.4, 0.3, '#f2f2ee'); hem(1); break;
    case 2:
      P.fixed(0, 0.36, 0, 0.28, 1, '#dcd8cc'); P.cloth(0, 0.33, 0, 0.04, 1, 0.55); P.cloth(0, 0.63, 0, 0.04, 1, 0.55); // shirt between the lapels
      P.cloth(0, 0.08, 0.6, 0.2, 0.05, 0.6); P.cloth(0, 0.72, 0.6, 0.2, 0.05, 0.6);              // pocket flaps
      P.cloth(1, 0.48, 0.1, 0.04, 0.9, 0.75); P.fixed(3, 0.36, 0.2, 0.28, 0.6, '#dcd8cc'); break;
    case 3:
      P.cloth(0, 0.2, 0.55, 0.6, 0.3, 0.78); P.cloth(0, 0.2, 0.55, 0.6, 0.03, 0.6);              // front pocket
      P.fixed(0, 0.42, 0.05, 0.02, 0.25, '#e8e8e8'); P.fixed(0, 0.56, 0.05, 0.02, 0.25, '#e8e8e8'); // drawstrings
      P.cloth(1, 0.15, 0, 0.7, 0.3, 0.72); P.cloth(1, 0.15, 0.28, 0.7, 0.03, 0.55);              // hood down the back
      P.cloth(3, 0, 0, 0.45, 1, 0.7); P.cloth(3, 0.43, 0, 0.03, 1, 0.55); hem(0, 0.68); hem(1, 0.68); break;   // hood lying at the back
    case 4:
      for (let y = 0.1; y < 1; y += 0.2) for (const cx of [0, 1, 2]) P.fixed(cx, 0, y, 1, 0.08, '#efeee8');
      neck(0, 0.28, 0.07, '#efeee8'); break;
    case 5:
      P.fixed(0, 0.485, 0, 0.03, 1, '#b8bcc0'); P.fixed(0, 0.47, 0.02, 0.06, 0.06, '#d8dce0');   // zip and puller
      P.cloth(0, 0, 0, 1, 0.1, 0.7); P.cloth(1, 0, 0, 1, 0.1, 0.7);                              // stand-up collar
      P.cloth(0, 0.1, 0.55, 0.06, 0.3, 0.68); P.cloth(0, 0.84, 0.55, 0.06, 0.3, 0.68);           // side pockets
      P.cloth(3, 0, 0, 1, 1, 0.82); P.fixed(3, 0.3, 0.4, 0.4, 0.2, '#2a2622'); hem(0, 0.6); break;
    case 6:
      P.cloth(0, 0, 0.62, 1, 0.06, 0.5); P.fixed(0, 0.45, 0.61, 0.1, 0.08, '#c9a53a');           // belt and buckle
      P.cloth(1, 0, 0.62, 1, 0.06, 0.5); P.cloth(2, 0, 0.62, 1, 0.06, 0.5);
      for (const y of [0.25, 0.45]) { P.fixed(0, 0.3, y, 0.05, 0.05, '#2b2b2b'); P.fixed(0, 0.65, y, 0.05, 0.05, '#2b2b2b'); }
      P.cloth(0, 0.25, 0, 0.18, 0.2, 0.7); P.cloth(0, 0.57, 0, 0.18, 0.2, 0.7); break;            // lapels
    case 7:
      // Backpack on the back and its straps over the shoulders (fixed dark grey / olive).
      P.fixed(1, 0.18, 0.12, 0.64, 0.68, '#3b4035'); P.fixed(1, 0.25, 0.2, 0.5, 0.12, '#2c3028'); P.fixed(1, 0.45, 0.45, 0.1, 0.04, '#9a9a90');
      P.fixed(0, 0.18, 0, 0.1, 0.7, '#2c3028'); P.fixed(0, 0.72, 0, 0.1, 0.7, '#2c3028');
      P.fixed(3, 0, 0.16, 1, 0.12, '#2c3028'); P.fixed(3, 0, 0.72, 1, 0.12, '#2c3028'); P.fixed(3, 0, 0.1, 0.38, 0.8, '#3b4035');
      neck(0); break;
  }
}

// Leg (front, back, top, sole; sides as the front): trouser styles with shoes at the bottom.
// Styles: 0 jeans, 1 chinos, 2 joggers with a side stripe, 3 suit trousers; shoes by row:
// black, white sneakers, brown boots, grey trainers.
function drawLeg(P, v) {
  for (let cx = 0; cx < 3; cx++) P.weave(cx, 0.88, v % 4 === 0 ? 0.12 : 0.06, v * 3 + cx);
  const style = v % 4, shoe = ['#1b1b1d', '#ecebe6', '#5a3a22', '#8a8d92'][Math.floor(v / 2) % 4];
  const sole = ['#0e0e0e', '#bdbdb8', '#2a1a10', '#3a3a3a'][Math.floor(v / 2) % 4];
  if (style === 0) { for (const cx of [0, 1, 2]) { P.cloth(cx, 0.08, 0, 0.03, 0.88, 0.7); P.cloth(cx, 0.89, 0, 0.03, 0.88, 0.7); } P.cloth(0, 0.2, 0.45, 0.6, 0.03, 0.75); }
  if (style === 1) { P.cloth(0, 0.49, 0, 0.02, 0.88, 0.75); P.cloth(1, 0.49, 0, 0.02, 0.88, 0.75); }
  if (style === 2) { P.fixed(2, 0.42, 0, 0.16, 0.86, '#efeee8'); P.cloth(0, 0, 0.8, 1, 0.06, 0.7); P.cloth(1, 0, 0.8, 1, 0.06, 0.7); }
  if (style === 3) { P.cloth(0, 0.48, 0, 0.04, 0.88, 0.62); P.cloth(1, 0.48, 0, 0.04, 0.88, 0.62); }
  for (const cx of [0, 1]) { P.fixed(cx, 0, 0.88, 1, 0.12, shoe); P.fixed(cx, 0, 0.96, 1, 0.04, sole); }
  P.fixed(0, 0, 0.86, 1, 0.03, shoe);
  // Sides: the shoe too (the side column also covers the top, which is hidden in the torso).
  P.fixed(2, 0, 0.88, 1, 0.12, shoe); P.fixed(2, 0, 0.96, 1, 0.04, sole);
  P.fixed(3, 0, 0, 1, 1, sole);
}

// Arm (sleeve; cuff ends): sleeves follow the torso styles (same row): stripes for the striped
// top, a darker cuff for jackets.
function drawArm(P, v) {
  P.weave(0, 0.88, 0.06, v + 40);
  P.cloth(1, 0, 0, 1, 1, 0.8);
  if (v === 4) for (let y = 0.1; y < 1; y += 0.2) P.fixed(0, 0, y, 1, 0.08, '#efeee8');
  if (v === 2 || v === 5 || v === 6) P.cloth(0, 0, 0.88, 1, 0.12, 0.62);
  if (v === 1) P.fixed(0, 0, 0.9, 1, 0.1, '#f2f2ee');
  if (v === 0) P.cloth(0, 0, 0.45, 1, 0.04, 0.72);
  if (v === 7) P.fixed(0, 0, 0, 0.25, 0.35, '#2c3028');       // the backpack strap at the shoulder
}

// Head (a sphere: u around, the face at u 0.5; v from the chin up): skin (tinted) with hair
// and eyes. Styles: short dark, short brown, long blond, grey, bald, long black, a cap, a bun.
function drawHead(P, v) {
  const S = CELL;
  // In cell units the head row is 2 cells wide: x 0..2 is u 0..1, y 0..1 is v 1..0.
  P.weave(0, 0.95, 0.03, v + 60); P.weave(1, 0.95, 0.03, v + 61);
  const hair = ['#2a1d14', '#6b4426', '#c9a15a', '#9c9a96', null, '#121212', null, '#7a3a1c'][v];
  if (hair) {
    const long = v === 2 || v === 5, top = 0.42;
    P.fixed(0, 0, 0, 2, top, hair);                                  // the crown and the top
    // Down the back (u near 0 and 1): longer hair covers the neck.
    const back = long ? 0.88 : 0.62;
    P.fixed(0, 0, 0, 0.45, back, hair); P.fixed(1, 0.55, 0, 0.45, back, hair);
    // Fringe over the forehead.
    P.fixed(0, 0.75, top - 0.02, 0.5, 0.06, hair);
    if (v === 7) P.dot(0, 0.12, 0.25, 0.22, hair);                  // a bun at the back
  } else if (v === 6) {
    P.fixed(0, 0, 0, 2, 0.4, '#2e4f86'); P.fixed(0, 0.78, 0.36, 0.44, 0.1, '#1f3a66'); // a cap and its brim
    P.fixed(0, 0, 0.38, 0.4, 0.2, '#2a1d14'); P.fixed(1, 0.6, 0.38, 0.4, 0.2, '#2a1d14');
  } else P.cloth(0, 0, 0, 2, 0.3, 0.88);                            // bald: a shine of skin
  // Eyes, brows and a mouth on the face (u 0.5 is x 1.0 of the 2-cell row).
  for (const dx of [-0.09, 0.09]) { P.dot(0, 1 + dx, 0.52, 0.035, '#1a1a1a'); if (hair) P.fixed(0, 1 + dx - 0.05, 0.46, 0.1, 0.025, hair); }
  P.cloth(0, 0.94, 0.68, 0.12, 0.025, 0.62);
  void S;
}
