// Weathered surface textures: worn asphalt with district tints, flagstone paving with grates
// and hatches, brick / plaster / concrete / glass / metal facades with grime, tar-and-gravel
// roofs, rooftop equipment and road decals. Procedural canvas painters, tileable.
// Painter signature: (ctx, width, height, look, rng).

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// Periodic value noise on a G x G lattice (tileable over the unit square).
function noise2(r, G) {
  const v = new Float32Array(G * G);
  for (let i = 0; i < v.length; i++) v[i] = r();
  return (x, y) => {
    const fx = x * G, fy = y * G;
    const i0 = Math.floor(fx), j0 = Math.floor(fy);
    let tx = fx - i0, ty = fy - j0;
    tx = tx * tx * (3 - 2 * tx); ty = ty * ty * (3 - 2 * ty);
    const a = ((i0 % G) + G) % G, b = (a + 1) % G, c = ((j0 % G) + G) % G, d = (c + 1) % G;
    const top = v[c * G + a] * (1 - tx) + v[c * G + b] * tx;
    const bot = v[d * G + a] * (1 - tx) + v[d * G + b] * tx;
    return top * (1 - ty) + bot * ty;
  };
}

// Multi-octave brightness noise and fine grain over what is already painted.
function grain(g, w, h, r, amp, octaves = [[3, 0.5], [12, 0.3], [48, 0.2]], fine = 0.35, tint = [1, 1, 1]) {
  const img = g.getImageData(0, 0, w, h), d = img.data;
  const ns = octaves.map(([G, wgt]) => [noise2(r, G), wgt]);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let n = 0;
    for (const [f, wgt] of ns) n += (f(x / w, y / h) - 0.5) * wgt;
    n += (r() - 0.5) * fine;
    const o = (y * w + x) * 4, k = n * amp * 255;
    d[o] = clamp(d[o] + k * tint[0], 0, 255); d[o + 1] = clamp(d[o + 1] + k * tint[1], 0, 255); d[o + 2] = clamp(d[o + 2] + k * tint[2], 0, 255);
  }
  g.putImageData(img, 0, 0);
}

// Draw f at (x, y) and its wrapped copies so blotches cross tile edges seamlessly.
function wrap(w, h, x, y, rad, f) {
  for (const dx of [0, -w, w]) for (const dy of [0, -h, h]) {
    const X = x + dx, Y = y + dy;
    if (X + rad < 0 || X - rad > w || Y + rad < 0 || Y - rad > h) continue;
    f(X, Y);
  }
}
const blot = (g, x, y, rad, rgba) => {
  const grd = g.createRadialGradient(x, y, 0, x, y, rad);
  grd.addColorStop(0, rgba); grd.addColorStop(1, rgba.replace(/[\d.]+\)$/, '0)'));
  g.fillStyle = grd; g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.fill();
};

// ---------- ground ----------

// Worn asphalt: grain, longitudinal tyre streaks (v runs along the road), oil stains, sealed
// crack lines and patched rectangles. o: { stains, cracks, patches } counts per tile.
// Street grime with some character: damp dark patches with a faint lighter rim, flecks of
// spilt and sprayed paint (red, teal, green, yellow, pink) and dark gum spots.
function grime(g, w, h, r, { damp = 3, flecks = 4, gum = 30, dampA = 0.32 } = {}) {
  for (let i = 0; i < damp; i++) {
    const x = r() * w, y = r() * h, rad = w * (0.06 + r() * 0.1);
    wrap(w, h, x, y, rad * 1.1, (X, Y) => blot(g, X, Y, rad * 1.1, `rgba(200,205,215,${0.04 + r() * 0.03})`));
    wrap(w, h, x, y, rad, (X, Y) => blot(g, X, Y, rad, `rgba(4,6,9,${dampA * (0.7 + r() * 0.6)})`));
  }
  const PAINT = [[196, 40, 40], [40, 170, 170], [70, 160, 60], [220, 180, 40], [210, 70, 150], [235, 235, 225]];
  for (let i = 0; i < flecks; i++) {
    const [cr, cg, cb] = PAINT[Math.floor(r() * PAINT.length)], cx = r() * w, cy = r() * h, spread = 6 + r() * 22;
    for (let k = 0, n = 8 + r() * 22; k < n; k++) {
      const a = r() * 6.283, d = spread * Math.sqrt(r());
      g.fillStyle = `rgba(${cr},${cg},${cb},${0.45 + r() * 0.4})`;
      g.beginPath(); g.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, 0.8 + r() * 2.2, 0, 7); g.fill();
    }
  }
  for (let i = 0; i < gum; i++) { g.fillStyle = `rgba(18,18,20,${0.25 + r() * 0.35})`; g.beginPath(); g.arc(r() * w, r() * h, 1 + r() * 2.2, 0, 7); g.fill(); }
}

function asphalt(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.28, [[3, 0.45], [10, 0.3], [40, 0.25]], 0.5, look.tint ?? [1, 1, 1]);
  // Tyre wear: soft darker/polished streaks along v.
  for (let i = 0; i < 14; i++) {
    const x = r() * w, wd = 3 + r() * 14, a = 0.015 + r() * 0.035, dark = r() < 0.5;
    g.fillStyle = dark ? `rgba(0,0,0,${a})` : `rgba(255,255,255,${a * 0.6})`;
    for (const dx of [0, -w, w]) g.fillRect(x + dx - wd / 2, 0, wd, h);
  }
  // Patches: slightly different mix with a darker sealed seam.
  for (let i = 0; i < (look.patches ?? 2); i++) {
    const pw = w * (0.12 + r() * 0.25), ph = h * (0.08 + r() * 0.2), x = r() * (w - pw), y = r() * (h - ph);
    const v = r() < 0.5 ? 0 : 255;
    g.fillStyle = `rgba(${v},${v},${v},${0.03 + r() * 0.03})`; g.fillRect(x, y, pw, ph);
    g.strokeStyle = 'rgba(10,10,10,0.3)'; g.lineWidth = 1.5; g.strokeRect(x, y, pw, ph);
  }
  // Oil stains and grime.
  for (let i = 0; i < (look.stains ?? 6); i++) {
    const x = r() * w, y = r() * h, rad = 6 + r() * w * 0.06;
    wrap(w, h, x, y, rad, (X, Y) => blot(g, X, Y, rad, `rgba(8,8,10,${0.1 + r() * 0.14})`));
  }
  // Cracks: branching random walks, dark with a faint light edge.
  for (let i = 0; i < (look.cracks ?? 4); i++) {
    let x = r() * w, y = r() * h, ang = r() * Math.PI * 2;
    const n = 20 + r() * 50;
    g.lineWidth = 1 + r() * 1.2; g.strokeStyle = 'rgba(20,20,20,0.6)';
    g.beginPath(); g.moveTo(x, y);
    for (let k = 0; k < n; k++) {
      ang += (r() - 0.5) * 1.1; x += Math.cos(ang) * 4; y += Math.sin(ang) * 4;
      g.lineTo(x, y);
      if (r() < 0.06) { g.stroke(); g.beginPath(); g.moveTo(x, y); ang += (r() < 0.5 ? 1 : -1) * 0.9; }
    }
    g.stroke();
  }
  // Tar snakes: sealed cracks, wide glossy black squiggles.
  for (let i = 0, n = 1 + Math.floor(r() * 2); i < n; i++) {
    let x = r() * w, y = r() * h, ang = r() * Math.PI * 2;
    g.lineWidth = 2 + r() * 2; g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = `rgba(6,6,8,${0.4 + r() * 0.2})`;
    g.beginPath(); g.moveTo(x, y);
    for (let k = 0, n = 15 + r() * 30; k < n; k++) { ang += (r() - 0.5) * 0.9; x += Math.cos(ang) * 5; y += Math.sin(ang) * 5; g.lineTo(x, y); }
    g.stroke();
  }
  grime(g, w, h, r, { damp: look.damp ?? 3, flecks: 3, gum: 18 });
}

// Urban lot surface (open ground between buildings): large concrete slabs, small pavers or an
// asphalt patchwork, with weeds in the joints, worn lawn patches, oil stains, cracks and
// litter. look: { slabs: [nx, ny] | pavers: [nx, ny] | mix, grass 0..1, stains, cracks }.
function lot(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.14, [[3, 0.45], [12, 0.35], [48, 0.2]], 0.5);
  const joints = [];
  if (look.slabs) {
    const [nx, ny] = look.slabs, fw = w / nx, fh = h / ny;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const v = (r() - 0.5) * 30;
      g.fillStyle = v > 0 ? `rgba(255,255,255,${v / 255})` : `rgba(0,0,0,${-v / 255})`;
      g.fillRect(i * fw, j * fh, fw, fh);
      // Broken corner on some slabs.
      if (r() < 0.25) {
        const cx = i * fw + (r() < 0.5 ? 0 : fw), cy = j * fh + (r() < 0.5 ? 0 : fh), k = fw * (0.2 + r() * 0.25);
        g.fillStyle = 'rgba(20,20,18,0.18)'; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + (cx > i * fw ? -k : k), cy); g.lineTo(cx, cy + (cy > j * fh ? -k : k)); g.fill();
      }
    }
    g.fillStyle = 'rgba(22,21,19,0.75)';
    for (let i = 0; i <= nx; i++) { g.fillRect(i * fw - 2, 0, 4, h); joints.push([i * fw, 0, i * fw, h]); }
    for (let j = 0; j <= ny; j++) { g.fillRect(0, j * fh - 2, w, 4); joints.push([0, j * fh, w, j * fh]); }
  }
  if (look.pavers) {
    // Running bond: rows of bricks, every other row offset by half a brick.
    const [nx, ny] = look.pavers, bw = w / nx, bh = h / ny;
    for (let j = 0; j < ny; j++) {
      const off = j % 2 ? bw / 2 : 0;
      for (let i = -1; i < nx; i++) {
        const x = i * bw + off, v = (r() - 0.5) * 34;
        g.fillStyle = v > 0 ? `rgba(255,255,255,${v / 255})` : `rgba(0,0,0,${-v / 255})`;
        g.fillRect(x, j * bh, bw, bh);
        g.fillStyle = 'rgba(30,28,24,0.55)'; g.fillRect(x - 1, j * bh, 2, bh);
      }
      g.fillStyle = 'rgba(30,28,24,0.55)'; g.fillRect(0, j * bh - 1, w, 2);
      joints.push([0, j * bh, w, j * bh]);
    }
  }
  if (look.mix) {
    // Asphalt patches of different age over the base.
    for (let k = 0; k < 5; k++) {
      const pw = w * (0.15 + r() * 0.35), ph = h * (0.12 + r() * 0.3), x = r() * w, y = r() * h, v = 45 + r() * 40;
      for (const dx of [0, -w]) for (const dy of [0, -h]) {
        g.fillStyle = `rgba(${v},${v},${v + 4},${0.12 + r() * 0.16})`; g.fillRect(x + dx, y + dy, pw, ph);
        g.strokeStyle = 'rgba(15,15,15,0.35)'; g.lineWidth = 2; g.strokeRect(x + dx, y + dy, pw, ph);
      }
    }
  }
  // Weeds along the joints and worn lawn patches.
  const grass = look.grass ?? 0;
  for (const [x0, y0, x1, y1] of joints) {
    const L = Math.hypot(x1 - x0, y1 - y0), n = Math.round((L / 6) * grass);
    for (let k = 0; k < n; k++) {
      const t = r(), x = x0 + (x1 - x0) * t + (r() - 0.5) * 3, y = y0 + (y1 - y0) * t + (r() - 0.5) * 3;
      g.fillStyle = `rgba(${70 + r() * 30},${95 + r() * 35},${45 + r() * 15},${0.45 + r() * 0.4})`;
      g.beginPath(); g.arc(x, y, 1 + r() * 2.2, 0, 7); g.fill();
    }
  }
  for (let k = 0; k < Math.round(grass * 5); k++) {
    const x = r() * w, y = r() * h, rad = w * (0.05 + r() * 0.08);
    wrap(w, h, x, y, rad, (X, Y) => blot(g, X, Y, rad, `rgba(${80 + r() * 25},${100 + r() * 25},${50 + r() * 15},${0.22 + r() * 0.18})`));
    // Bare trodden centre.
    wrap(w, h, x, y, rad * 0.4, (X, Y) => blot(g, X, Y, rad * 0.4, `rgba(110,98,80,${0.2 + r() * 0.15})`));
  }
  for (let i = 0; i < (look.stains ?? 3); i++) {
    const x = r() * w, y = r() * h, rad = 8 + r() * w * 0.07;
    wrap(w, h, x, y, rad, (X, Y) => blot(g, X, Y, rad, `rgba(10,10,12,${0.12 + r() * 0.18})`));
  }
  for (let i = 0; i < (look.cracks ?? 3); i++) {
    let x = r() * w, y = r() * h, ang = r() * Math.PI * 2;
    g.lineWidth = 1 + r(); g.strokeStyle = 'rgba(14,14,12,0.6)';
    g.beginPath(); g.moveTo(x, y);
    for (let k = 0, n = 15 + r() * 40; k < n; k++) { ang += (r() - 0.5) * 1.2; x += Math.cos(ang) * 4; y += Math.sin(ang) * 4; g.lineTo(x, y); }
    g.stroke();
  }
  grime(g, w, h, r, { damp: 2, flecks: 3, gum: 25, dampA: 0.25 });
  // Litter specks.
  for (let i = 0; i < 30; i++) { g.fillStyle = `rgba(${200 + r() * 55},${190 + r() * 55},${170 + r() * 60},${0.25 + r() * 0.3})`; g.fillRect(r() * w, r() * h, 1.5 + r() * 2.5, 1 + r() * 2); }
}

// Flagstone paving: square flags with mortar grooves, bevel highlights, per-flag tone, grime,
// scuffs and (once per tile) a drain grate at the curb side (u = 0) and a utility hatch.
function flags(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  const nx = look.flagsU ?? 4, ny = look.flagsV ?? 16;
  const fw = w / nx, fh = h / ny;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = i * fw, y = j * fh;
    let v = (r() - 0.5) * 26;
    if (look.pattern === 'checker' && (i + j) % 2) v -= 9;
    if (look.pattern === 'band' && j % 4 === 0) v -= 18;
    g.fillStyle = v > 0 ? `rgba(255,255,255,${v / 255})` : `rgba(0,0,0,${-v / 255})`;
    g.fillRect(x, y, fw, fh);
  }
  grain(g, w, h, r, 0.12, [[4, 0.4], [16, 0.35], [64, 0.25]], 0.6);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = i * fw, y = j * fh;
    g.fillStyle = 'rgba(255,255,255,0.10)'; g.fillRect(x + 2, y + 2, fw - 4, 2); g.fillRect(x + 2, y + 2, 2, fh - 4);
    g.fillStyle = 'rgba(0,0,0,0.16)'; g.fillRect(x + 2, y + fh - 4, fw - 4, 2); g.fillRect(x + fw - 4, y + 2, 2, fh - 4);
  }
  g.fillStyle = 'rgba(28,26,24,0.85)';
  for (let i = 0; i <= nx; i++) g.fillRect(i * fw - 1.5, 0, 3, h);
  for (let j = 0; j <= ny; j++) g.fillRect(0, j * fh - 1.5, w, 3);
  // Grime in the joints near the curb and random scuffs / gum.
  const gr = g.createLinearGradient(0, 0, w * 0.3, 0);
  gr.addColorStop(0, 'rgba(20,18,14,0.28)'); gr.addColorStop(1, 'rgba(20,18,14,0)');
  g.fillStyle = gr; g.fillRect(0, 0, w * 0.3, h);
  for (let i = 0; i < 40; i++) {
    g.strokeStyle = `rgba(0,0,0,${0.05 + r() * 0.1})`; g.lineWidth = 1 + r() * 2;
    const x = r() * w, y = r() * h;
    g.beginPath(); g.arc(x, y, 4 + r() * 12, r() * 6, r() * 6 + 1.5); g.stroke();
  }
  for (let i = 0; i < 25; i++) { g.fillStyle = `rgba(230,225,215,${0.15 + r() * 0.2})`; g.beginPath(); g.arc(r() * w, r() * h, 1.5 + r() * 2, 0, 7); g.fill(); }
  for (let i = 0; i < (look.stains ?? 3); i++) { const x = r() * w, y = r() * h, rad = 10 + r() * 30; wrap(w, h, x, y, rad, (X, Y) => blot(g, X, Y, rad, `rgba(25,22,18,${0.12 + r() * 0.15})`)); }
  grime(g, w, h, r, { damp: 2, flecks: 2, gum: 45, dampA: 0.22 });
  if (look.clutter !== false) {
    // Drain grate against the curb.
    const gy = h * (0.2 + r() * 0.5), gw = fw * 0.75, gh = fh * 0.55;
    g.fillStyle = '#2b2b2b'; g.fillRect(4, gy, gw, gh);
    g.fillStyle = '#121212';
    for (let k = 0; k < 6; k++) g.fillRect(8, gy + 4 + k * (gh - 8) / 6, gw - 8, (gh - 8) / 12);
    g.strokeStyle = '#4a4a48'; g.lineWidth = 2; g.strokeRect(4, gy, gw, gh);
    // Utility hatch on one flag.
    const hx = fw * (1 + Math.floor(r() * (nx - 1))), hy = fh * Math.floor(r() * ny);
    g.fillStyle = '#56544f'; g.fillRect(hx + 6, hy + 6, fw - 12, fh - 12);
    g.strokeStyle = '#2a2926'; g.lineWidth = 3; g.strokeRect(hx + 6, hy + 6, fw - 12, fh - 12);
    g.strokeStyle = 'rgba(0,0,0,0.35)'; g.lineWidth = 2;
    for (let k = 1; k < 4; k++) { g.beginPath(); g.moveTo(hx + 6 + k * (fw - 12) / 4, hy + 6); g.lineTo(hx + 6 + k * (fw - 12) / 4, hy + fh - 6); g.stroke(); }
  }
}

// ---------- facades ----------
// Windows: relative rects [x, y, w, h] per tile (y from the top); used for the night glow too.
function windows(g, w, h, look, r, frame = '#d9d3c7', glass = '#26313a') {
  for (const [x, y, ww, hh] of look.windows ?? []) {
    const X = x * w, Y = y * h, W = ww * w, H = hh * h;
    g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(X - 3, Y - 3, W + 6, H + 6);          // reveal shadow
    g.fillStyle = frame; g.fillRect(X, Y, W, H);
    g.fillStyle = glass; g.fillRect(X + 4, Y + 4, W - 8, H - 8);
    g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(X + 4, Y + 4, W - 8, 6); g.fillRect(X + 4, Y + 4, 5, H - 8);   // recess
    g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(X + W * 0.55, Y + 8, W * 0.18, H - 16);
    g.fillStyle = 'rgba(200,195,185,0.9)'; g.fillRect(X - 4, Y + H, W + 8, 5);                // sill
    // Grime streak below the sill.
    const gr = g.createLinearGradient(0, Y + H + 5, 0, Y + H + h * 0.18);
    gr.addColorStop(0, `rgba(30,25,20,${0.2 + r() * 0.15})`); gr.addColorStop(1, 'rgba(30,25,20,0)');
    g.fillStyle = gr; g.fillRect(X + W * 0.1, Y + H + 5, W * 0.8, h * 0.18);
  }
}
function weather(g, w, h, r, base = 0.25) {
  // Rain streaks and a darker splash band at the bottom of each tile (floor line).
  for (let i = 0; i < 10; i++) {
    const x = r() * w, wd = 2 + r() * 8;
    const gr = g.createLinearGradient(0, 0, 0, h);
    gr.addColorStop(0, `rgba(20,18,15,${0.05 + r() * 0.1})`); gr.addColorStop(1, 'rgba(20,18,15,0)');
    g.fillStyle = gr; g.fillRect(x, 0, wd, h * (0.4 + r() * 0.6));
  }
  const b = g.createLinearGradient(0, h * 0.85, 0, h);
  b.addColorStop(0, 'rgba(0,0,0,0)'); b.addColorStop(1, `rgba(0,0,0,${base})`);
  g.fillStyle = b; g.fillRect(0, h * 0.85, w, h * 0.15);
}
function brick(g, w, h, look, r) {
  g.fillStyle = '#5e5a54'; g.fillRect(0, 0, w, h);
  const rows = 24, bh = h / rows, bw = w / 6;
  const [br, bg, bb] = look.brick ?? [138, 72, 52];
  for (let j = 0; j < rows; j++) for (let i = -1; i < 7; i++) {
    const x = i * bw + (j % 2 ? bw / 2 : 0), v = (r() - 0.5) * 40;
    g.fillStyle = `rgb(${clamp(br + v, 0, 255) | 0},${clamp(bg + v * 0.7, 0, 255) | 0},${clamp(bb + v * 0.6, 0, 255) | 0})`;
    g.fillRect(x + 1.5, j * bh + 1.5, bw - 3, bh - 3);
  }
  grain(g, w, h, r, 0.12, [[4, 0.5], [16, 0.5]], 0.5);
  weather(g, w, h, r);
  windows(g, w, h, look, r, '#cfc8ba');
}
function plaster(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.16, [[2, 0.5], [8, 0.3], [32, 0.2]], 0.4);
  g.fillStyle = 'rgba(60,55,50,0.35)'; g.fillRect(0, h * 0.97, w, h * 0.03);
  for (let i = 0; i < 3; i++) { const x = r() * w, y = r() * h; blot(g, x, y, 20 + r() * 40, `rgba(70,60,45,${0.08 + r() * 0.1})`); }
  weather(g, w, h, r, 0.2);
  windows(g, w, h, look, r);
}
function concrete(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.18, [[3, 0.5], [12, 0.3], [48, 0.2]], 0.6);
  // Formwork panel seams and tie holes.
  g.fillStyle = 'rgba(0,0,0,0.25)';
  g.fillRect(0, h * 0.28, w, 2); g.fillRect(0, h * 0.66, w, 2); g.fillRect(w * 0.5, 0, 2, h * 0.28);
  for (let i = 0; i < 6; i++) { g.beginPath(); g.arc(w * (0.1 + 0.16 * i), h * 0.08, 2.5, 0, 7); g.fill(); }
  weather(g, w, h, r, 0.3);
  windows(g, w, h, look, r, '#55595c', '#1c2329');
}
function office(g, w, h, look, r) {
  g.fillStyle = '#6f7478'; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.08);
  for (const [x, y, ww, hh] of look.windows) {
    const X = x * w, Y = y * h, W = ww * w, H = hh * h;
    const gr = g.createLinearGradient(X, Y, X + W, Y + H);
    gr.addColorStop(0, '#1d2a35'); gr.addColorStop(0.6, '#24384a'); gr.addColorStop(1, '#162029');
    g.fillStyle = gr; g.fillRect(X, Y, W, H);
    g.fillStyle = 'rgba(160,200,230,0.10)'; g.fillRect(X, Y, W * 0.3, H);
    g.strokeStyle = '#2b2f33'; g.lineWidth = 4; g.strokeRect(X, Y, W, H);
  }
  weather(g, w, h, r, 0.15);
}
function corrugated(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  for (let i = 0; i < 32; i++) {
    const gr = g.createLinearGradient((i * w) / 32, 0, ((i + 1) * w) / 32, 0);
    gr.addColorStop(0, 'rgba(255,255,255,0.12)'); gr.addColorStop(0.5, 'rgba(0,0,0,0.12)'); gr.addColorStop(1, 'rgba(255,255,255,0.12)');
    g.fillStyle = gr; g.fillRect((i * w) / 32, 0, w / 32, h);
  }
  grain(g, w, h, r, 0.1);
  for (let i = 0; i < 8; i++) {
    const x = r() * w, gr = g.createLinearGradient(0, 0, 0, h);
    gr.addColorStop(0, `rgba(120,60,20,${0.15 + r() * 0.2})`); gr.addColorStop(1, 'rgba(120,60,20,0)');
    g.fillStyle = gr; g.fillRect(x, r() * h * 0.3, 3 + r() * 6, h * 0.7);
  }
  weather(g, w, h, r, 0.35);
  windows(g, w, h, look, r, '#7c8285', '#2a3238');
}

// ---------- roofs and structures ----------
function tar(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.2, [[3, 0.4], [12, 0.3], [64, 0.3]], 0.9);
  // Membrane seams and patches, ponding stains.
  g.strokeStyle = 'rgba(10,10,10,0.5)'; g.lineWidth = 2;
  for (let k = 1; k < 4; k++) { g.beginPath(); g.moveTo(0, (k * h) / 4 + (r() - 0.5) * 6); g.lineTo(w, (k * h) / 4 + (r() - 0.5) * 6); g.stroke(); }
  for (let i = 0; i < 4; i++) { const x = r() * w, y = r() * h, rad = 20 + r() * 50; wrap(w, h, x, y, rad, (X, Y) => blot(g, X, Y, rad, `rgba(25,25,28,${0.2 + r() * 0.2})`)); }
  for (let i = 0; i < 3; i++) { g.fillStyle = `rgba(120,120,115,${0.15 + r() * 0.1})`; g.fillRect(r() * w * 0.8, r() * h * 0.8, w * 0.15, h * 0.1); }
}
function tiles(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  const n = 8;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const v = (r() - 0.5) * 40;
    g.fillStyle = `rgba(${v > 0 ? 255 : 0},${v > 0 ? 190 : 0},${v > 0 ? 150 : 0},${Math.abs(v) / 260})`;
    g.fillRect(((i + (j % 2) * 0.5) * w) / n, (j * h) / n, w / n - 2, h / n - 3);
    g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(0, ((j + 1) * h) / n - 3, w, 3);
  }
  grain(g, w, h, r, 0.12);
  for (let i = 0; i < 5; i++) { const x = r() * w, y = r() * h, rad = 10 + r() * 25; wrap(w, h, x, y, rad, (X, Y) => blot(g, X, Y, rad, `rgba(60,80,40,${0.15 + r() * 0.2})`)); }
}
function bridgeConcrete(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.2, [[3, 0.5], [12, 0.3], [48, 0.2]], 0.6);
  // Rust streaks running down from bearings, spalled patches with exposed rebar.
  for (let i = 0; i < 6; i++) {
    const x = r() * w, gr = g.createLinearGradient(0, 0, 0, h);
    gr.addColorStop(0, `rgba(130,65,25,${0.2 + r() * 0.2})`); gr.addColorStop(1, 'rgba(130,65,25,0)');
    g.fillStyle = gr; g.fillRect(x, 0, 2 + r() * 5, h * (0.3 + r() * 0.5));
  }
  for (let i = 0; i < 2; i++) {
    const x = r() * w * 0.7, y = r() * h * 0.7, pw = w * 0.2, ph = h * 0.12;
    g.fillStyle = 'rgba(70,65,60,0.85)'; g.beginPath(); g.ellipse(x + pw / 2, y + ph / 2, pw / 2, ph / 2, 0, 0, 7); g.fill();
    g.strokeStyle = '#6e3a1c'; g.lineWidth = 3;
    for (let k = 0; k < 3; k++) { g.beginPath(); g.moveTo(x + pw * 0.15, y + ph * (0.3 + k * 0.2)); g.lineTo(x + pw * 0.85, y + ph * (0.3 + k * 0.2)); g.stroke(); }
  }
  weather(g, w, h, r, 0.3);
}

// ---------- decals (UVs span the texture) ----------
function manhole(g, w, h) {
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#3b3a38'; g.beginPath(); g.arc(w / 2, h / 2, w / 2, 0, 7); g.fill();
  g.strokeStyle = '#1a1a1a'; g.lineWidth = 6; g.beginPath(); g.arc(w / 2, h / 2, w / 2 - 6, 0, 7); g.stroke();
  g.fillStyle = '#545250';
  for (let k = 0; k < 7; k++) for (let i = 0; i < 7; i++) {
    const x = w * (0.2 + i * 0.1), y = h * (0.2 + k * 0.1);
    if (Math.hypot(x - w / 2, y - h / 2) < w * 0.36) g.fillRect(x, y, w * 0.06, h * 0.06);
  }
}
function pothole(g, w, h, look, r) {
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#1a1917';
  g.beginPath();
  for (let k = 0; k < 14; k++) { const a = (k / 14) * Math.PI * 2, rr = w * (0.36 + r() * 0.12); g.lineTo(w / 2 + Math.cos(a) * rr, h / 2 + Math.sin(a) * rr); }
  g.closePath(); g.fill();
  g.fillStyle = 'rgba(90,85,78,0.7)';
  for (let k = 0; k < 40; k++) g.fillRect(w * (0.3 + r() * 0.4), h * (0.3 + r() * 0.4), 3, 3);
}
function expansion(g, w, h) {
  g.fillStyle = '#5c5f62'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#2a2c2e'; g.fillRect(0, h * 0.42, w, h * 0.16);
  g.fillStyle = '#8b8f93';
  for (let x = 0; x < w; x += 16) { g.fillRect(x, h * 0.18, 8, h * 0.26); g.fillRect(x + 8, h * 0.56, 8, h * 0.26); }
}
function hvac(g, w, h, look, r) {
  g.fillStyle = '#8d9296'; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.08);
  g.fillStyle = '#2d3135'; g.beginPath(); g.arc(w * 0.3, h * 0.5, w * 0.2, 0, 7); g.fill(); g.beginPath(); g.arc(w * 0.72, h * 0.5, w * 0.2, 0, 7); g.fill();
  g.strokeStyle = '#a6abaf'; g.lineWidth = 3;
  for (const cx of [0.3, 0.72]) for (let k = 0; k < 4; k++) { g.beginPath(); g.moveTo(w * cx, h * 0.5); g.lineTo(w * cx + Math.cos(k * 1.57) * w * 0.18, h * 0.5 + Math.sin(k * 1.57) * w * 0.18); g.stroke(); }
  for (let i = 0; i < 4; i++) { const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, 'rgba(120,60,20,0.3)'); gr.addColorStop(1, 'rgba(120,60,20,0)'); g.fillStyle = gr; g.fillRect(r() * w, 0, 4, h); }
}
function skylight(g, w, h) {
  g.fillStyle = '#4b5156'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#1e2a33';
  for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) g.fillRect(8 + i * (w - 16) / 3, 8 + j * (h - 16) / 2, (w - 16) / 3 - 6, (h - 16) / 2 - 6);
  g.fillStyle = 'rgba(180,210,230,0.15)'; g.fillRect(8, 8, w * 0.25, h - 16);
}
function fan(g, w, h) {
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#3c4044'; g.beginPath(); g.arc(w / 2, h / 2, w / 2, 0, 7); g.fill();
  g.fillStyle = '#16181a'; g.beginPath(); g.arc(w / 2, h / 2, w / 2 - 8, 0, 7); g.fill();
  g.fillStyle = '#9aa0a5';
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2;
    g.beginPath(); g.moveTo(w / 2, h / 2);
    g.arc(w / 2, h / 2, w / 2 - 12, a, a + 0.6); g.closePath(); g.fill();
  }
  g.fillStyle = '#c4c8cc'; g.beginPath(); g.arc(w / 2, h / 2, w * 0.08, 0, 7); g.fill();
  g.strokeStyle = '#5a5f63'; g.lineWidth = 3;
  for (let k = -3; k <= 3; k++) { g.beginPath(); g.moveTo(8, h / 2 + k * h / 8); g.lineTo(w - 8, h / 2 + k * h / 8); g.stroke(); }
}
function helipad(g, w, h) {
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#3f4448'; g.beginPath(); g.arc(w / 2, h / 2, w / 2, 0, 7); g.fill();
  g.strokeStyle = '#e8c21a'; g.lineWidth = w * 0.04; g.beginPath(); g.arc(w / 2, h / 2, w * 0.42, 0, 7); g.stroke();
  g.fillStyle = '#f2f2f2';
  g.fillRect(w * 0.33, h * 0.28, w * 0.08, h * 0.44); g.fillRect(w * 0.59, h * 0.28, w * 0.08, h * 0.44); g.fillRect(w * 0.33, h * 0.46, w * 0.34, h * 0.08);
}
function rollerDoor(g, w, h, look) {
  g.fillStyle = '#7b8084'; g.fillRect(0, 0, w, h);
  for (let y = 0; y < h; y += 10) { g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(0, y, w, 2); g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(0, y + 2, w, 2); }
  const gr = g.createLinearGradient(0, h * 0.7, 0, h);
  gr.addColorStop(0, 'rgba(40,30,20,0)'); gr.addColorStop(1, 'rgba(40,30,20,0.5)');
  g.fillStyle = gr; g.fillRect(0, h * 0.7, w, h * 0.3);
  if (look.hazard) {
    // Yellow / black frame.
    const b = w * 0.07;
    g.save();
    g.beginPath(); g.rect(0, 0, w, h); g.rect(b, b, w - 2 * b, h - b); g.clip('evenodd');
    g.fillStyle = '#e8b80f'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#141414';
    for (let k = -h; k < w + h; k += 28) { g.beginPath(); g.moveTo(k, 0); g.lineTo(k + 14, 0); g.lineTo(k + 14 - h, h); g.lineTo(k - h, h); g.closePath(); g.fill(); }
    g.restore();
  }
}
// ---------- props (procedural open-space fill) ----------

// Painted sheet metal with grime and rust streaks (dumpsters, barrels, stand bodies).
function paintedMetal(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  grain(g, w, h, r, 0.12, [[3, 0.5], [12, 0.3], [40, 0.2]], 0.4);
  for (let i = 0; i < 10; i++) {
    const x = r() * w, y = r() * h * 0.5, len = h * (0.2 + r() * 0.6), wd = 2 + r() * 5;
    const gr = g.createLinearGradient(0, y, 0, y + len);
    gr.addColorStop(0, `rgba(${110 + r() * 40},${55 + r() * 20},${25},${0.25 + r() * 0.25})`); gr.addColorStop(1, 'rgba(90,50,20,0)');
    g.fillStyle = gr; g.fillRect(x, y, wd, len);
  }
  const gr = g.createLinearGradient(0, h * 0.75, 0, h);
  gr.addColorStop(0, 'rgba(20,18,15,0)'); gr.addColorStop(1, 'rgba(20,18,15,0.45)');
  g.fillStyle = gr; g.fillRect(0, h * 0.75, w, h * 0.25);
  if (look.bands) for (const y of look.bands) { g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(0, y * h, w, 4); g.fillStyle = 'rgba(255,255,255,0.15)'; g.fillRect(0, y * h + 4, w, 2); }
}

// Shipping container side: vertical corrugation ribs, faded paint, rust and dents.
function container(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  const ribs = 10, rw = w / ribs;
  for (let i = 0; i < ribs; i++) {
    const x = i * rw;
    const gr = g.createLinearGradient(x, 0, x + rw, 0);
    gr.addColorStop(0, 'rgba(255,255,255,0.14)'); gr.addColorStop(0.5, 'rgba(0,0,0,0.16)'); gr.addColorStop(1, 'rgba(255,255,255,0.12)');
    g.fillStyle = gr; g.fillRect(x, 0, rw, h);
  }
  grain(g, w, h, r, 0.12, [[4, 0.5], [16, 0.3], [48, 0.2]], 0.4);
  for (let i = 0; i < 14; i++) {
    const x = r() * w, y = r() * h, rad = 4 + r() * 18;
    wrap(w, h, x, y, rad, (X, Y) => blot(g, X, Y, rad, `rgba(${120 + r() * 40},${60 + r() * 20},25,${0.25 + r() * 0.3})`));
  }
  g.fillStyle = 'rgba(15,15,15,0.55)'; g.fillRect(0, 0, w, 6); g.fillRect(0, h - 8, w, 8);
}

// Wood: planks along u with gaps (pallets, crates, picnic tables).
function planks(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  const n = look.planks ?? 6, ph = h / n;
  for (let j = 0; j < n; j++) {
    const v = (r() - 0.5) * 40;
    g.fillStyle = v > 0 ? `rgba(255,240,210,${v / 255})` : `rgba(0,0,0,${-v / 255})`;
    g.fillRect(0, j * ph, w, ph);
    for (let k = 0; k < 6; k++) { g.strokeStyle = `rgba(60,40,20,${0.15 + r() * 0.15})`; g.lineWidth = 1; g.beginPath(); const y = j * ph + r() * ph; g.moveTo(0, y); g.lineTo(w, y + (r() - 0.5) * 4); g.stroke(); }
    g.fillStyle = `rgba(20,14,8,${look.gaps ?? 0.6})`; g.fillRect(0, j * ph, w, Math.max(2, ph * 0.12));
  }
  if (look.frame) { g.strokeStyle = 'rgba(40,28,15,0.7)'; g.lineWidth = 10; g.strokeRect(5, 5, w - 10, h - 10); g.beginPath(); g.moveTo(5, 5); g.lineTo(w - 5, h - 5); g.stroke(); }
  grain(g, w, h, r, 0.1, [[4, 0.5], [24, 0.5]], 0.4);
}

// Striped canvas (awnings, umbrellas) with soiling at the edge.
function stripes(g, w, h, look) {
  const [a, b] = look.stripes;
  const n = look.count ?? 2;
  for (let i = 0; i < n * 2; i++) { g.fillStyle = i % 2 ? b : a; g.fillRect((i * w) / (n * 2), 0, w / (n * 2) + 1, h); }
  const gr = g.createLinearGradient(0, h * 0.7, 0, h);
  gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(30,25,20,0.35)');
  g.fillStyle = gr; g.fillRect(0, 0, w, h);
}

// Vending machine front: lit panel with rows of cans, a coin slot and a pickup flap.
function vendingFront(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  g.fillStyle = '#dfe9f0'; g.fillRect(w * 0.08, h * 0.06, w * 0.6, h * 0.62);
  const cols = 5, rows = 6;
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const hue = Math.floor(r() * 360);
    g.fillStyle = `hsl(${hue},70%,45%)`;
    g.fillRect(w * 0.1 + i * (w * 0.56 / cols) + 3, h * 0.08 + j * (h * 0.58 / rows) + 6, w * 0.56 / cols - 8, h * 0.58 / rows - 14);
  }
  g.fillStyle = '#1b1d21'; g.fillRect(w * 0.74, h * 0.2, w * 0.18, h * 0.2);
  g.fillStyle = '#9aa1a8'; g.fillRect(w * 0.78, h * 0.25, w * 0.1, h * 0.04);
  g.fillStyle = '#111214'; g.fillRect(w * 0.12, h * 0.76, w * 0.5, h * 0.1);
}
// Emissive map for the vending panel (the can window glows at night).
export function vendingGlow(g, w, h) {
  g.fillStyle = '#000'; g.fillRect(0, 0, w, h);   // mask, multiplied onto the front picture
  g.fillStyle = '#ffffff'; g.fillRect(w * 0.08, h * 0.06, w * 0.6, h * 0.62);
  g.fillStyle = '#7fd0ff'; g.fillRect(w * 0.74, h * 0.2, w * 0.18, h * 0.2);
}

// Stand front: serving hatch with a counter, menu board and price stickers.
function standFront(g, w, h, look, r) {
  g.fillStyle = look.color; g.fillRect(0, 0, w, h);
  g.fillStyle = '#2a2622'; g.fillRect(w * 0.08, h * 0.22, w * 0.84, h * 0.38);
  g.fillStyle = '#f2d9a0'; g.fillRect(w * 0.1, h * 0.25, w * 0.8, h * 0.32);
  g.fillStyle = 'rgba(60,40,20,0.8)';
  for (let k = 0; k < 6; k++) g.fillRect(w * 0.14, h * 0.28 + k * h * 0.045, w * (0.3 + r() * 0.35), h * 0.018);
  g.fillStyle = '#c9c4ba'; g.fillRect(w * 0.04, h * 0.6, w * 0.92, h * 0.05);
  grain(g, w, h, r, 0.08, [[4, 0.6], [24, 0.4]], 0.3);
}

// Ground decals with transparent background (alpha tested).
function decal(g, w, h, look, r) {
  g.clearRect(0, 0, w, h);
  const kind = look.decal;
  const blotch = (n, col, rad) => { for (let i = 0; i < n; i++) { const a = r() * 6.28, d = r() * w * 0.28; blot(g, w / 2 + Math.cos(a) * d, h / 2 + Math.sin(a) * d, rad * (0.5 + r()), col); } };
  if (kind === 'oil') {
    blotch(9, 'rgba(12,12,14,0.32)', w * 0.18);
    blot(g, w * 0.48, h * 0.5, w * 0.16, 'rgba(70,40,110,0.25)');
    blot(g, w * 0.55, h * 0.45, w * 0.1, 'rgba(30,110,90,0.2)');
  } else if (kind === 'tyre') {
    g.strokeStyle = 'rgba(15,15,15,0.3)'; g.lineCap = 'round';
    for (const off of [-0.17, 0.17]) {
      g.lineWidth = w * 0.06; g.beginPath();
      g.moveTo(w * (0.5 + off), h * 0.04); g.bezierCurveTo(w * (0.5 + off + 0.2), h * 0.35, w * (0.5 + off - 0.2), h * 0.65, w * (0.5 + off + 0.1), h * 0.96); g.stroke();
    }
  } else if (kind === 'crack') {
    blot(g, w / 2, h / 2, w * 0.42, 'rgba(30,28,25,0.22)');
    g.strokeStyle = 'rgba(10,10,10,0.75)'; g.lineWidth = 2;
    for (let k = 0; k < 5; k++) {
      let x = w / 2, y = h / 2, a = r() * 6.28;
      g.beginPath(); g.moveTo(x, y);
      for (let s = 0; s < 14; s++) { a += (r() - 0.5) * 1.2; x += Math.cos(a) * w * 0.03; y += Math.sin(a) * h * 0.03; g.lineTo(x, y); }
      g.stroke();
    }
  } else if (kind === 'weeds') {
    for (let i = 0; i < 70; i++) {
      const a = r() * 6.28, d = Math.sqrt(r()) * w * 0.4;
      g.fillStyle = `rgba(${60 + r() * 40},${90 + r() * 50},${35 + r() * 20},${0.7 + r() * 0.3})`;
      g.beginPath(); g.ellipse(w / 2 + Math.cos(a) * d, h / 2 + Math.sin(a) * d, 2 + r() * 5, 1 + r() * 2, r() * 3, 0, 7); g.fill();
    }
  } else if (kind === 'litter') {
    for (let i = 0; i < 16; i++) {
      const x = w * (0.15 + r() * 0.7), y = h * (0.15 + r() * 0.7);
      g.fillStyle = r() < 0.5 ? `rgba(${200 + r() * 55},${195 + r() * 55},${180 + r() * 60},0.95)` : `hsla(${r() * 360},60%,45%,0.95)`;
      g.save(); g.translate(x, y); g.rotate(r() * 6.28); g.fillRect(-4 - r() * 6, -2 - r() * 4, 8 + r() * 12, 4 + r() * 8); g.restore();
    }
  } else if (kind === 'drain') {
    g.fillStyle = '#2b2b2b'; g.fillRect(w * 0.1, h * 0.25, w * 0.8, h * 0.5);
    g.fillStyle = '#0d0d0d';
    for (let k = 0; k < 7; k++) g.fillRect(w * 0.14 + k * w * 0.105, h * 0.3, w * 0.05, h * 0.4);
    g.strokeStyle = '#4a4a48'; g.lineWidth = 4; g.strokeRect(w * 0.1, h * 0.25, w * 0.8, h * 0.5);
  } else if (kind === 'dirt') {
    blotch(10, `rgba(${96 + r() * 16},${84 + r() * 12},${62},0.45)`, w * 0.2);
    for (let i = 0; i < 40; i++) { g.fillStyle = 'rgba(70,58,42,0.6)'; g.fillRect(w * (0.2 + r() * 0.6), h * (0.2 + r() * 0.6), 2, 2); }
  } else if (kind === 'flowers') {
    blotch(8, 'rgba(70,105,45,0.55)', w * 0.2);
    const hues = [[220, 40, 60], [240, 200, 40], [250, 250, 245], [170, 70, 200], [240, 120, 40]];
    for (let i = 0; i < 90; i++) {
      const a = r() * 6.28, d = Math.sqrt(r()) * w * 0.33, [cr, cg, cb] = hues[Math.floor(r() * hues.length)];
      g.fillStyle = `rgba(${cr},${cg},${cb},0.95)`; g.beginPath(); g.arc(w / 2 + Math.cos(a) * d, h / 2 + Math.sin(a) * d, 1.5 + r() * 2.5, 0, 7); g.fill();
    }
  } else if (kind === 'leaves') {
    for (let i = 0; i < 120; i++) {
      const a = r() * 6.28, d = Math.sqrt(r()) * w * 0.42;
      g.fillStyle = `rgba(${150 + r() * 80},${70 + r() * 70},${20 + r() * 20},${0.7 + r() * 0.3})`;
      g.beginPath(); g.ellipse(w / 2 + Math.cos(a) * d, h / 2 + Math.sin(a) * d, 2 + r() * 3, 1 + r() * 1.5, r() * 3, 0, 7); g.fill();
    }
  }
}

function curbShadow(g, w, h) {
  // Opaque grey ramp: three.js alpha maps read the green channel, not alpha.
  const gr = g.createLinearGradient(0, 0, w, 0);
  gr.addColorStop(0, '#d8d8d8'); gr.addColorStop(0.3, '#8a8a8a'); gr.addColorStop(1, '#000000');
  g.fillStyle = gr; g.fillRect(0, 0, w, h);
}

export const GRIT = {
  asphalt, flags, lot, brick, plaster, concrete, office, corrugated, tar, tiles, bridgeConcrete,
  manhole, pothole, expansion, hvac, skylight, fan, helipad, rollerDoor, curbShadow,
  paintedMetal, container, planks, stripes, vendingFront, standFront, decal,
};

// ---------- neon signs ----------
export const NEON_COLOURS = ['#ff2f9a', '#27e3ff', '#5dff6a', '#ffd23a', '#ff7a2a', '#b46bff', '#ff3a3a'];
export function drawNeon(word, colour) {
  const H = 128, W = Math.max(256, 64 + word.length * 74);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#121214'; g.fillRect(0, 0, W, H);
  g.strokeStyle = '#2b2b30'; g.lineWidth = 8; g.strokeRect(4, 4, W - 8, H - 8);
  g.font = 'bold 84px "Arial Black", Arial, Helvetica, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  // Tube look: wide coloured glow, coloured tube, pale hot core.
  g.shadowColor = colour; g.shadowBlur = 30;
  g.strokeStyle = colour; g.lineWidth = 13; g.strokeText(word, W / 2, H / 2 + 4);
  g.shadowBlur = 0;
  g.strokeStyle = colour; g.lineWidth = 9; g.strokeText(word, W / 2, H / 2 + 4);
  g.strokeStyle = 'rgba(255,255,255,0.85)'; g.lineWidth = 3; g.strokeText(word, W / 2, H / 2 + 4);
  return c;
}
