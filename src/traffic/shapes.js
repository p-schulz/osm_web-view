// Vehicle shapes shared by the instanced renderer (src/traffic/view.js) and the static parked
// cars of the generator (src/parked.js), and the layout of the vehicle texture atlas they use
// (painted in src/traffic/skins.js). DOM-free.
//
// A part is a box (or the sloped car cabin) in the vehicle frame: x forward from the centre,
// y up from the road, z to the right. Each face of a part can show one atlas cell:
// cells = [sides, front, back, top]; -1 leaves the face untextured.

// ---------- atlas layout ----------
export const ATLAS = { cols: 8, rows: 16, cellW: 256, cellH: 128 };
// Cells in painting order with their width in atlas columns (long sides span two).
const CELL_LIST = [
  ['plain', 1], ['plain_dark', 1], ['car_side', 1], ['car_front', 1], ['car_back', 1], ['car_top', 1], ['car_roof', 1], ['car_win_side', 1],
  ['car_windshield', 1], ['car_rear_window', 1], ['police_side', 1], ['police_roof', 1], ['hatch', 1], ['van_side', 1], ['van_front', 1], ['van_back', 1],
  ['van_roof', 1], ['van_hood_side', 1], ['van_grille', 1], ['van_hood_top', 1], ['cab_side', 1], ['cab_front', 1], ['cab_roof', 1], ['cargo_back', 1],
  ['bus_side', 2], ['bus_roof', 2], ['cargo_side', 2], ['cargo_roof', 2],
  ['bus_front', 1], ['bus_back', 1], ['ac_top', 1], ['tram_front', 1], ['tram_end', 1], ['loco_front', 1], ['coach_end', 1], ['wagon_end', 1],
  ['tram_side', 2], ['tram_roof', 2], ['loco_side', 2], ['loco_roof', 2],
  ['coach_side', 2], ['coach_roof', 2], ['metro_side', 2], ['wagon_side', 2],
  ['wagon_top', 2], ['track_side', 2], ['track_top', 2], ['hull_top', 2],
  ['hull_side', 1], ['hull_front', 1], ['hull_back', 1], ['turret_side', 1], ['turret_front', 1], ['turret_top', 1], ['track_end', 1], ['bumper', 1],
  ['car_side_b', 1], ['car_top_b', 1], ['car_front_b', 1], ['car_back_b', 1],
];
export const CELL = {};      // name -> index + 1000 * span (the shader's encoding)
export const CELL_RECT = {}; // name -> { col, row, span }
{
  let col = 0, row = 0;
  for (const [name, span] of CELL_LIST) {
    if (col + span > ATLAS.cols) { col = 0; row++; }
    CELL[name] = row * ATLAS.cols + col + (span > 1 ? 1000 * span : 0);
    CELL_RECT[name] = { col, row, span };
    col += span;
  }
  if (row >= ATLAS.rows) throw new Error('vehicle atlas too small');
}
export const CELL_NAMES = CELL_LIST.map(c => c[0]);

// Atlas UV of a face point (fu, fv in 0..1) inside a cell, inset by a few texels against
// bleeding. Atlas v runs up (three.js texture convention, row 0 at the top of the image).
export function atlasUV(cell, fu, fv) {
  if (cell < 0) return [0, 0];
  const span = Math.max(1, Math.floor(cell / 1000)), idx = cell % 1000;
  const col = idx % ATLAS.cols, row = Math.floor(idx / ATLAS.cols);
  const W = ATLAS.cols * ATLAS.cellW, H = ATLAS.rows * ATLAS.cellH, pad = 3;
  const u0 = col * ATLAS.cellW + pad, u1 = (col + span) * ATLAS.cellW - pad;
  const y0 = row * ATLAS.cellH + pad, y1 = (row + 1) * ATLAS.cellH - pad;   // image rows, top down
  const x = u0 + (u1 - u0) * fu, y = y1 - (y1 - y0) * fv;
  return [x / W, 1 - y / H];
}

// ---------- the sloped cabin ----------
// The car cabin is a box whose top is set in from the front (windscreen), the back (rear
// window) and the sides, as fractions of its size.
export const CABIN = { front: 0.27, back: 0.18, side: 0.06 };

// ---------- shapes ----------
const C = name => CELL[name];
const cells = (side, front, back, top) => [side == null ? -1 : C(side), front == null ? -1 : C(front), back == null ? -1 : C(back), top == null ? -1 : C(top)];
// Variant per vehicle (hash of the id): a second car body style.
const variant = v => ((((v.id ?? 0) * 2654435761) >>> 0) % 2);

// Parts of a vehicle: { mat, c (colour slot), x, y, z, sx, sy, sz, shape, cells, turret }.
// mat: 'paint' (tinted by the vehicle colour where the atlas says so), 'glass', 'dark',
// 'wheel', 'tail', 'head'. v: { type, L, W, H, id, police, rail, lightsOff, last }.
export function vehicleShape(v) {
  const P = [];
  const box = (mat, c, x, y, z, sx, sy, sz, cl = null, extra = {}) => P.push({ mat, c, x, y, z, sx, sy, sz, shape: 'box', cells: cl ?? [-1, -1, -1, -1], ...extra });
  if (v.rail) return railShape(v, P, box);
  if (v.type === 'tank') return tankShape(v, P, box);
  const L = v.L, W = v.W, H = v.H, t = v.type;
  if (t === 'car') {
    const b = variant(v) && !v.police ? '_b' : '';
    box('paint', 'body', 0, 0.52, 0, L, 0.5, W, cells(v.police ? 'police_side' : 'car_side' + b, 'car_front' + b, 'car_back' + b, 'car_top' + b));
    const cl = 0.56 * L, cx = -0.05 * L, cw = W * 0.9, ch = H - 0.84;
    box('glass', null, cx, 0.77 + ch / 2, 0, cl, ch, cw, cells('car_win_side', 'car_windshield', 'car_rear_window', 'car_roof'), { shape: 'cabin' });
    // Roof panel on the cabin top.
    const rl = cl * (1 - CABIN.front - CABIN.back), rx = cx + cl * (CABIN.back - CABIN.front) / 2, rw = cw * (1 - 2 * CABIN.side);
    box('paint', 'body', rx, H - 0.035, 0, rl, 0.07, rw, cells('plain', 'plain', 'plain', v.police ? 'police_roof' : 'car_roof'));
    // Bumpers and mirrors.
    for (const s of [-1, 1]) box('dark', null, s * (L / 2 - 0.05), 0.42, 0, 0.16, 0.2, W * 1.02, cells('plain_dark', 'bumper', 'bumper', 'plain_dark'));
    for (const s of [-1, 1]) box('dark', null, cx + cl / 2 - 0.06 * L, 0.92, s * (W / 2 + 0.07), 0.1, 0.09, 0.14);
  } else if (t === 'van') {
    box('paint', 'body', -0.06 * L, (0.3 + H) / 2, 0, 0.88 * L, H - 0.3, W, cells('van_side', 'van_front', 'van_back', 'van_roof'));
    box('paint', 'body', 0.41 * L, 0.66, 0, 0.18 * L, 0.72, W * 0.98, cells('van_hood_side', 'van_grille', 'plain', 'van_hood_top'));
    for (const s of [-1, 1]) box('dark', null, s * (L / 2 - 0.05), 0.42, 0, 0.16, 0.22, W * 1.02, cells('plain_dark', 'bumper', 'bumper', 'plain_dark'));
    for (const s of [-1, 1]) box('dark', null, 0.36 * L, 1.45, s * (W / 2 + 0.08), 0.1, 0.18, 0.16);
  } else if (t === 'bus') {
    box('paint', 'body', 0, (0.32 + H) / 2, 0, L, H - 0.32, W, cells('bus_side', 'bus_front', 'bus_back', 'bus_roof'));
    box('paint', 'cargo', -0.12 * L, H + 0.14, 0, 2.6, 0.28, 1.7, cells('plain', 'plain', 'plain', 'ac_top'));
    for (const s of [-1, 1]) box('dark', null, s * (L / 2 - 0.05), 0.45, 0, 0.16, 0.25, W * 1.01, cells('plain_dark', 'bumper', 'bumper', 'plain_dark'));
  } else {
    box('paint', 'body', L / 2 - 1.15, 1.65, 0, 2.3, 2.5, W, cells('cab_side', 'cab_front', 'plain_dark', 'cab_roof'));
    box('paint', 'cargo', -1.25, (0.95 + H) / 2, 0, L - 2.6, H - 0.95, W, cells('cargo_side', 'cargo_back', 'cargo_back', 'cargo_roof'));
    box('dark', null, -0.4, 0.72, 0, L - 1.2, 0.32, W * 0.7, cells('plain_dark', 'plain_dark', 'plain_dark', 'plain_dark'));
    box('dark', null, L / 2 - 0.05, 0.5, 0, 0.16, 0.3, W * 1.02, cells('plain_dark', 'bumper', 'bumper', 'plain_dark'));
  }
  // Police: a light bar on the roof (the livery is in the texture).
  if (v.police) {
    box('head', 'sirenL', -0.08 * L, H + 0.07, -0.3, 0.32, 0.14, 0.56);
    box('head', 'sirenR', -0.08 * L, H + 0.07, 0.3, 0.32, 0.14, 0.56);
  }
  // Lights (rear: brake, front: head) for the night and the brake lamps.
  const ly = t === 'car' ? 0.68 : 0.9;
  for (const s of [-1, 1]) {
    box('tail', null, -L / 2 - 0.012, ly, s * (W / 2 - 0.22), 0.03, 0.12, 0.28);
    box('head', null, L / 2 + 0.012, ly - 0.08, s * (W / 2 - 0.25), 0.03, 0.1, 0.26);
  }
  const r = t === 'car' ? 0.31 : t === 'van' ? 0.35 : 0.5;
  const ax = t === 'car' ? L / 2 - 0.8 : t === 'van' ? L / 2 - 0.9 : L / 2 - 1.5;
  const bx = t === 'bus' ? -L / 2 + 2.6 : -(L / 2 - (t === 'truck' ? 1.6 : 0.85));
  for (const x of [ax, bx]) for (const s of [-1, 1]) box('wheel', null, x, r, s * (W / 2 - 0.16), 2 * r, 2 * r, 0.24);
  return P;
}

// Tank: tracks, hull and a turret with its gun (turret parts turn with v.turretYaw about
// the turret ring at x = -0.4).
function tankShape(v, P, box) {
  const L = v.L, W = v.W;
  const tbox = (...a) => box(...a.slice(0, 10), { turret: true });
  for (const s of [-1, 1]) {
    box('dark', null, 0, 0.5, s * (W / 2 - 0.4), L, 0.95, 0.8, cells('track_side', 'track_end', 'track_end', 'track_top'));
    for (let i = 0; i < 6; i++) box('wheel', null, -L / 2 + 0.9 + i * (L - 1.8) / 5, 0.42, s * (W / 2 + 0.01), 0.62, 0.62, 0.06);
  }
  box('paint', 'body', 0.1, 1.2, 0, L * 0.94, 0.55, W * 0.98, cells('hull_side', 'hull_front', 'hull_back', 'hull_top'));
  box('paint', 'body', L / 2 - 0.55, 0.85, 0, 0.9, 0.55, W * 0.6, cells('hull_side', 'hull_front', 'hull_front', 'hull_front'));
  tbox('paint', 'cargo', -0.5, 1.82, 0, 3.0, 0.72, 2.5, cells('turret_side', 'turret_front', 'turret_side', 'turret_top'));
  tbox('dark', null, -1.3, 2.23, 0.55, 0.7, 0.12, 0.7, cells('plain_dark', 'plain_dark', 'plain_dark', 'hatch'));
  tbox('dark', null, 1.0 + 2.1, 1.86, 0, 4.2, 0.22, 0.22, cells('plain_dark', 'plain_dark', 'plain_dark', 'plain_dark'));
  tbox('dark', null, 1.15, 1.86, 0, 0.5, 0.42, 0.5, cells('plain_dark', 'plain_dark', 'plain_dark', 'plain_dark'));
  for (const s of [-1, 1]) box('head', null, L / 2 + 0.01, 1.1, s * (W / 2 - 0.5), 0.03, 0.12, 0.22);
  return P;
}

// Rail cars: tram sections, locomotives, coaches and freight wagons on two bogies. The lead
// car (lights on) carries head lights and the cab end; the last car the tail lights.
function railShape(v, P, box) {
  const L = v.L, W = v.W, H = v.H, lead = !v.lightsOff, last = v.last, t = v.type;
  const tram = t === 'tram', r = tram ? 0.34 : 0.46, floor = tram ? 0.38 : 1.05;
  if (tram) {
    box('paint', 'body', 0, (floor + H - 0.25) / 2, 0, L, H - 0.25 - floor, W, cells('tram_side', lead ? 'tram_front' : 'tram_end', last ? 'tram_front' : 'tram_end', 'plain'));
    box('paint', 'cargo', 0, H - 0.12, 0, L * 0.94, 0.24, W * 0.84, cells('plain', 'plain', 'plain', 'tram_roof'));
    box('dark', null, 0.1 * L, H + 0.05, 0, L * 0.3, 0.2, W * 0.5, cells('plain_dark', 'plain_dark', 'plain_dark', 'track_top'));
    if (lead) box('dark', null, -0.15 * L, H + 0.3, 0, 1.6, 0.12, 0.5);
  } else if (t === 'loco') {
    box('paint', 'body', 0, (floor + H - 0.2) / 2, 0, L, H - 0.2 - floor, W, cells('loco_side', 'loco_front', 'loco_front', 'plain'));
    box('paint', 'cargo', 0, H - 0.1, 0, L * 0.94, 0.2, W * 0.9, cells('plain', 'plain', 'plain', 'loco_roof'));
    for (const x of [-0.25, 0, 0.25]) box('dark', null, x * L, H + 0.02, 0, 1.4, 0.12, W * 0.55, cells('plain_dark', 'plain_dark', 'plain_dark', 'ac_top'));
    box('dark', null, 0, floor - 0.15, 0, L * 0.9, 0.3, W * 0.8, cells('plain_dark', 'plain_dark', 'plain_dark', 'plain_dark'));
  } else if (t === 'coach') {
    const metro = v.cls === 'subway';
    box('paint', 'body', 0, (floor + H - 0.25) / 2, 0, L, H - 0.25 - floor, W, cells(metro ? 'metro_side' : 'coach_side', lead ? 'tram_front' : 'coach_end', 'coach_end', 'plain'));
    box('paint', 'cargo', 0, H - 0.12, 0, L * 0.96, 0.25, W * 0.92, cells('plain', 'plain', 'plain', 'coach_roof'));
    box('dark', null, 0, floor - 0.15, 0, L * 0.9, 0.3, W * 0.8, cells('plain_dark', 'plain_dark', 'plain_dark', 'plain_dark'));
  } else {
    box('dark', null, 0, floor - 0.1, 0, L, 0.3, W * 0.95, cells('plain_dark', 'plain_dark', 'plain_dark', 'plain_dark'));
    box('paint', 'body', 0, (floor + 0.05 + H - 0.5) / 2, 0, L - 0.4, H - 0.5 - floor - 0.05, W * 0.96, cells('wagon_side', 'wagon_end', 'wagon_end', 'wagon_top'));
  }
  const ly = tram ? 0.8 : 1.3;
  for (const s of [-1, 1]) {
    if (lead) box('head', null, L / 2 + 0.012, ly, s * (W / 2 - 0.3), 0.03, 0.14, 0.3);
    if (last) box('tail', null, -L / 2 - 0.012, ly, s * (W / 2 - 0.3), 0.03, 0.14, 0.3);
  }
  const bog = tram ? L / 2 - 2 : L / 2 - 3, ax = tram ? 0.9 : 1.25;
  for (const b of [-bog, bog]) {
    box('dark', null, b, r + 0.05, 0, 2 * ax + 2 * r, 0.5, 1.9, cells('plain_dark', 'plain_dark', 'plain_dark', 'plain_dark'));
    for (const x of [b - ax, b + ax]) for (const s of [-1, 1]) box('wheel', null, x, r, s * 0.78, 2 * r, 2 * r, 0.16);
  }
  return P;
}

// Corners of a part in the vehicle frame, per face, with face UVs; used for static meshes.
// Returns [{ face: 0 sides | 1 front | 2 back | 3 top, normal: [x, y, z], pts: [[x, y, z, fu, fv] x 4] }].
export function partFaces(p) {
  const hx = p.sx / 2, hy = p.sy / 2, hz = p.sz / 2;
  const cab = p.shape === 'cabin';
  // Top corners, set in for the cabin.
  const tf = cab ? hx - p.sx * CABIN.front : hx, tb = cab ? -hx + p.sx * CABIN.back : -hx, ts = cab ? hz - p.sz * CABIN.side : hz;
  const B = (x, z) => [p.x + x, p.y - hy, p.z + z], T = (x, z) => [p.x + x, p.y + hy, p.z + z];
  const uvS = (x, y) => [(x + hx) / p.sx, y];
  const F = [];
  // Right side (+z) and left side (-z): u along x (front at u = 1), v up.
  for (const s of [1, -1]) {
    const pts = [[...B(-hx, s * hz), ...uvS(-hx, 0)], [...B(hx, s * hz), ...uvS(hx, 0)], [...T(tf, s * ts), ...uvS(tf, 1)], [...T(tb, s * ts), ...uvS(tb, 1)]];
    F.push({ face: 0, normal: [0, cab ? 0.3 : 0, s], pts });
  }
  // Front (+x) and back (-x): u along z, v up.
  const uz = (z, w) => (z + w) / (2 * w);
  F.push({ face: 1, normal: [1, cab ? 0.9 : 0, 0], pts: [[...B(hx, -hz), uz(-hz, hz), 0], [...B(hx, hz), uz(hz, hz), 0], [...T(tf, ts), uz(ts, hz), 1], [...T(tf, -ts), uz(-ts, hz), 1]] });
  F.push({ face: 2, normal: [-1, cab ? 0.9 : 0, 0], pts: [[...B(-hx, -hz), uz(-hz, hz), 0], [...B(-hx, hz), uz(hz, hz), 0], [...T(tb, ts), uz(ts, hz), 1], [...T(tb, -ts), uz(-ts, hz), 1]] });
  // Top: u along x, v across (right side at v = 1).
  F.push({ face: 3, normal: [0, 1, 0], pts: [[...T(tb, -ts), (tb + hx) / p.sx, (hz - ts) / p.sz], [...T(tf, -ts), (tf + hx) / p.sx, (hz - ts) / p.sz], [...T(tf, ts), (tf + hx) / p.sx, (hz + ts) / p.sz], [...T(tb, ts), (tb + hx) / p.sx, (hz + ts) / p.sz]] });
  return F;
}
