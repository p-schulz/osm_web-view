// Game controllers (the browser's standard mapping: Xbox and PlayStation layouts) for free roam.
// Polled once a frame; a controller takes over from the keyboard and mouse as soon as a stick
// or button is used, and hands back when the mouse or keyboard is used (see main.js).
//
// On foot: left stick walks where it points (north up; a full push runs, as does L3), the
//   right stick aims (you face it and walk with the left stick, like the mouse crosshair),
//   A jumps, X or RT fires (held: repeats).
// Driving: left stick steers, RT accelerates, LT (or B) brakes and reverses (analog), A is the
//   handbrake, X fires the tank gun, LB / RB or the right stick turn the turret.
// Always: Y enters or leaves a vehicle (and answers the phone), D-pad up / down zoom, right
//   tilts the camera (3D), left toggles the map, View / Back shows the key help, Menu / Start
//   pauses the traffic.

const DEAD = 0.18;                       // stick dead zone
export const PAD = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, BACK: 8, START: 9, L3: 10, R3: 11, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };

export class GamepadInput {
  // h: { use, jump, fire, turret(dir), aim(world point or null), zoom(factor), map, tilt, help, pause, start }
  constructor(h) {
    this.h = h; this.prev = []; this.active = false; this.name = '';
  }
  pad() {
    const list = (typeof navigator !== 'undefined' && navigator.getGamepads?.()) || [];
    for (const g of list) if (g && g.connected !== false && g.buttons?.length >= 10 && g.axes?.length >= 2) return g;
    return null;
  }
  // The player's input for this frame (null while no controller is in use); buttons trigger
  // their actions as they go down. running: false on the start screen (A starts the game).
  input(p, dt, running = true) {
    const g = this.pad();
    if (!g) { this.active = false; return null; }
    this.name = g.id;
    const val = i => { const x = g.buttons[i]; return x == null ? 0 : typeof x === 'object' ? (x.value || (x.pressed ? 1 : 0)) : +x; };
    const down = i => val(i) > 0.5;
    const edge = i => { const now = down(i), was = !!this.prev[i]; this.prev[i] = now; return now && !was; };
    const axis = i => { const v = g.axes[i] ?? 0, a = Math.abs(v); return a < DEAD ? 0 : Math.sign(v) * (a - DEAD) / (1 - DEAD); };
    const lx = axis(0), ly = axis(1), rx = axis(2), ry = axis(3);
    const used = lx || ly || rx || ry || g.buttons.some((b, i) => val(i) > 0.3);
    if (used && !this.active) { this.active = true; this.h.activated?.(g.id); }
    const ev = {};
    for (const k of ['A', 'B', 'X', 'Y', 'BACK', 'START', 'UP', 'DOWN', 'LEFT', 'RIGHT']) ev[k] = edge(PAD[k]);
    if (!this.active) return null;
    if (!running) { if (ev.A || ev.START) this.h.start?.(); return null; }
    if (ev.Y) this.h.use();
    if (ev.UP) this.h.zoom(1 / 1.2);
    if (ev.DOWN) this.h.zoom(1.2);
    if (ev.RIGHT) this.h.tilt();
    if (ev.LEFT) this.h.map();
    if (ev.BACK) this.h.help?.();
    if (ev.START) this.h.pause?.();
    const k = { up: false, down: false, left: false, right: false, run: false, brake: false };
    const mag = Math.min(1, Math.hypot(lx, ly)), rmag = Math.min(1, Math.hypot(rx, ry));
    if (p.mode === 'foot') {
      if (ev.A) this.h.jump();
      if (ev.B) this.h.skip?.();                     // on to the next line of a dialog
      if (down(PAD.X) || val(PAD.RT) > 0.5) this.h.fire();
      k.run = mag > 0.85 || down(PAD.L3);
      if (rmag > 0.35) {
        // Aiming: face the right stick, walk (strafe) with the left.
        k.face = Math.atan2(-ry, rx); k.snap = true;
        if (mag > 0) k.move = { x: lx, y: -ly };
      } else if (mag > 0) { k.face = Math.atan2(-ly, lx); k.up = true; }
      this.h.aim?.(null);
      return k;
    }
    // Driving: steer with the left stick, pedals on the triggers.
    k.steer = -lx;
    const gas = val(PAD.RT), brk = Math.max(val(PAD.LT), down(PAD.B) ? 1 : 0);
    if (gas > 0.05) { k.up = true; k.gas = gas; }
    else if (brk > 0.05) { k.down = true; k.gasDown = brk; }
    k.brake = down(PAD.A);
    if (down(PAD.X)) this.h.fire();
    // The tank's turret: shoulder buttons, or toward the right stick.
    const tur = (down(PAD.LB) ? 1 : 0) - (down(PAD.RB) ? 1 : 0);
    if (rmag > 0.35) this.h.aim?.({ x: p.x + rx * 30, y: p.y - ry * 30 });
    else { this.h.aim?.(null); this.h.turret(tur); }
    void dt;
    return k;
  }
}
