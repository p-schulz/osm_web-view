// Player controller for free roam: walking with tank controls, taking over traffic
// vehicles, arcade driving with drift, collisions against buildings and vehicles.
// World frame: x east, y north, h up; yaw = heading angle from east, counter-clockwise.

// jump / g: up to 2.4 m (fences, walls, cars and vans; not buses), 1.1 s in the air.
// Above this speed (m/s, about 11 km/h) a vehicle runs lamp posts and sign posts over; a
// heavy one (the tank) at any speed.
export const KNOCK_V = 3;
const FOOT = { walk: 1.7, run: 5.0, back: 1.1, turn: 3.4, radius: 0.32, climb: 1.0, jump: 8.8, g: 16 };
export const CAR_SPECS = {
  car:   { vmax: 38, acc: 5.0, brake: 10, rev: 7, wheelbase: 2.7, steer: 0.62, grip: 9 },
  van:   { vmax: 32, acc: 3.8, brake: 9, rev: 6, wheelbase: 3.2, steer: 0.58, grip: 8 },
  bus:   { vmax: 22, acc: 1.6, brake: 6, rev: 3, wheelbase: 6.5, steer: 0.62, grip: 7 },
  truck: { vmax: 24, acc: 1.7, brake: 6, rev: 3, wheelbase: 5.0, steer: 0.58, grip: 7 },
  // Tracked: turns on the spot (skid steering, rad/s), shoves loose vehicles aside.
  tank:  { vmax: 11, acc: 2.4, brake: 7, rev: 4, wheelbase: 4.2, steer: 0.6, grip: 25, skid: 0.95, heavy: true },
};

// Separating-axis test of two oriented rectangles {x, y, yaw, L, W}; returns the minimal
// push (vector for a) or null.
export function obbPush(a, b) {
  const ax = [Math.cos(a.yaw), Math.sin(a.yaw)], ay = [-ax[1], ax[0]];
  const bx = [Math.cos(b.yaw), Math.sin(b.yaw)], by = [-bx[1], bx[0]];
  const d = [a.x - b.x, a.y - b.y];
  let best = Infinity, axis = null;
  for (const n of [ax, ay, bx, by]) {
    const ra = (a.L / 2) * Math.abs(ax[0] * n[0] + ax[1] * n[1]) + (a.W / 2) * Math.abs(ay[0] * n[0] + ay[1] * n[1]);
    const rb = (b.L / 2) * Math.abs(bx[0] * n[0] + bx[1] * n[1]) + (b.W / 2) * Math.abs(by[0] * n[0] + by[1] * n[1]);
    const dist = d[0] * n[0] + d[1] * n[1];
    const over = ra + rb - Math.abs(dist);
    if (over <= 0) return null;
    if (over < best) { best = over; axis = dist >= 0 ? n : [-n[0], -n[1]]; }
  }
  return { x: axis[0] * best, y: axis[1] * best, nx: axis[0], ny: axis[1] };
}

export class Player {
  constructor(world, x, y, yaw = 0) {
    this.world = world;
    this.mode = 'foot';
    this.x = x; this.y = y; this.yaw = yaw;
    this.h = this.surface(x, y, 0, 50);
    this.v = 0;                 // forward speed on foot
    this.car = null;            // the vehicle object while driving
    this.vx = 0; this.vy = 0;   // world velocity while driving
    this.steer = 0;
    this.bump = 0;              // seconds since the last collision (HUD flash)
    this.wet = 0;               // road wetness 0..1: less grip and longer braking
    this.impacts = [];          // collisions since the last read: {ref, speed, foot}
    // On foot: vertical speed while jumping or falling, the highest point of the current
    // fall, and the height of the last landing (read and reset by the game).
    this.vz = 0; this.air = false; this.fallTop = 0; this.landed = 0;
    // Rendered walker (same fields as simulated pedestrians).
    this.ped = { id: -1, size: 1.02, gait: 0, state: 1, shirt: 0, shirtHex: 0xff7a1a, scale: 1, x, y, h: this.h, px: x, py: y, ph: this.h, yaw, pyaw: yaw };
  }

  surface(x, y, ref, climb = 1.2) {
    const h = this.world.height(x, y, ref, climb);
    return Number.isNaN(h) ? ref : h;
  }

  get speed() { return this.mode === 'car' ? Math.hypot(this.vx, this.vy) : Math.abs(this.v); }
  get forwardSpeed() { return this.mode === 'car' ? this.vx * Math.cos(this.yaw) + this.vy * Math.sin(this.yaw) : this.v; }

  // Obstacles for the traffic simulation and for peds/vehicles avoidance.
  obstacle() {
    if (this.mode === 'car') return { x: this.x, y: this.y, h: this.h, yaw: this.yaw, L: this.car.L, W: this.car.W, v: this.speed, player: true };
    return { x: this.x, y: this.y, h: this.h, yaw: this.yaw, L: 0.6, W: 0.6, v: this.speed, player: true };
  }

  jump() {
    if (this.mode !== 'foot' || this.air) return false;
    this.air = true; this.vz = FOOT.jump; this.fallTop = this.h;
    return true;
  }

  update(dt, keys, others) {
    this.bump += dt;
    if (this.mode === 'foot') this.walk(dt, keys, others);
    else this.drive(dt, keys, others);
  }

  walk(dt, keys, others) {
    if (keys.face != null) {
      // Touch stick: turn quickly toward the pointed direction; mouse aim (snap): face it.
      const e = Math.atan2(Math.sin(keys.face - this.yaw), Math.cos(keys.face - this.yaw));
      this.yaw += keys.snap ? e : Math.sign(e) * Math.min(Math.abs(e), 10 * dt);
    } else this.yaw += ((keys.left ? 1 : 0) - (keys.right ? 1 : 0)) * FOOT.turn * dt;
    // keys.move (mouse aim): walk that way, whichever way the walker faces (strafing).
    const target = keys.move ? (keys.run ? FOOT.run : FOOT.walk) : keys.up ? (keys.run ? FOOT.run : FOOT.walk) : keys.down ? -FOOT.back : 0;
    this.v += Math.sign(target - this.v) * Math.min(Math.abs(target - this.v), (this.air ? 3 : 12) * dt);
    if (keys.move) this.mdir = Math.atan2(keys.move.y, keys.move.x);
    else if (keys.up || keys.down || Math.abs(this.v) < 0.05) this.mdir = null;
    const dir = this.mdir ?? this.yaw;
    const dx = Math.cos(dir) * this.v * dt, dy = Math.sin(dir) * this.v * dt;
    // Slide along building walls: try the full step, then each axis. Steps up to 1 m are
    // climbed; any drop is allowed (you fall); in the air only walls stop you.
    const ok = (x, y) => {
      if (this.world.blocked(x, y, this.h, 1.9, this.air ? 0.1 : 0.8)) return false;
      return this.air || this.surface(x, y, this.h, FOOT.climb) <= this.h + FOOT.climb;
    };
    if (ok(this.x + dx, this.y + dy)) { this.x += dx; this.y += dy; }
    else if (ok(this.x + dx, this.y)) this.x += dx;
    else if (ok(this.x, this.y + dy)) this.y += dy;
    else this.v = 0;
    // Vehicles push the walker out of the way.
    const me = { x: this.x, y: this.y, yaw: this.yaw, L: FOOT.radius * 2, W: FOOT.radius * 2 };
    for (const o of others) {
      if (Math.abs(o.x - this.x) > 12 || Math.abs(o.y - this.y) > 12 || Math.abs((o.h ?? this.h) - this.h) > 2) continue;
      if (this.h > (o.h ?? this.h) + (o.H ?? 2.5) - 0.05) continue;      // jumping over it
      const p = obbPush(me, o);
      if (p && (o.v ?? 0) > 3) this.impacts.push({ ref: o.ref ?? null, speed: o.v, foot: true });
      if (p && !this.world.blocked(this.x + p.x, this.y + p.y, this.h)) { this.x += p.x; this.y += p.y; me.x = this.x; me.y = this.y; }
    }
    // Ground under the feet; stepping off more than 0.7 m starts a fall.
    if (!this.air) {
      const g = this.surface(this.x, this.y, this.h, FOOT.climb);
      if (g < this.h - 0.7) { this.air = true; this.vz = 0; this.fallTop = this.h; } else this.h = g;
    }
    if (this.air) {
      const h0 = this.h;
      this.vz -= FOOT.g * dt;
      this.h += this.vz * dt;
      this.fallTop = Math.max(this.fallTop, this.h);
      // The surface below where this step started (a fast fall crosses a roof within one step,
      // and a search from the new, lower height would only find the street under it), or one
      // up to 0.6 m above: drifting in mid-air into a raised edge or rooftop unit lands on it
      // instead of falling through it.
      const gr = this.world.height(this.x, this.y, Math.max(h0, this.h), 0.6);
      const g = Number.isNaN(gr) ? this.fallTop - 60 : gr;
      if (this.vz <= 0 && this.h <= g) { this.landed = Math.max(0, this.fallTop - g); this.h = g; this.air = false; this.vz = 0; }
    }
    const P = this.ped;
    P.x = P.px = this.x; P.y = P.py = this.y; P.h = P.ph = this.h; P.yaw = P.pyaw = this.yaw;
    P.state = this.air ? 1 : Math.abs(this.v) > 0.05 ? 0 : 1;
    if (!this.air) P.gait += Math.abs(this.v) * dt * 3.6;
  }

  drive(dt, keys, others) {
    const c = this.car, S = CAR_SPECS[c.type] ?? CAR_SPECS.car;
    const hx = Math.cos(this.yaw), hy = Math.sin(this.yaw);
    let fwd = this.vx * hx + this.vy * hy, lat = -this.vx * hy + this.vy * hx;
    // Throttle, brake and reverse.
    let acc = 0;
    const brakeK = 1 - 0.3 * this.wet;
    // keys.gas / keys.gasDown: analog amounts (gamepad triggers), else full.
    if (keys.up) acc = (fwd < -0.5 ? S.brake * brakeK : S.acc * (1 - Math.max(0, fwd) / S.vmax)) * (keys.gas ?? 1);
    else if (keys.down) acc = (fwd > 0.5 ? -S.brake * brakeK : -S.acc * 0.6 * (1 + fwd / S.rev)) * (keys.gasDown ?? 1);
    fwd += acc * dt;
    fwd -= fwd * (0.02 + (keys.up || keys.down ? 0 : 0.35)) * dt;          // drag and engine braking
    if (keys.brake) fwd -= Math.sign(fwd) * Math.min(Math.abs(fwd), S.brake * 0.55 * dt);
    if (!keys.up && !keys.down && Math.abs(fwd) < 0.15) fwd = 0;
    // Steering eases off with speed; the handbrake loosens rear grip (drift).
    const steerIn = keys.steer ?? ((keys.left ? 1 : 0) - (keys.right ? 1 : 0));     // touch: analog -1..1
    const want = steerIn * S.steer / (1 + Math.abs(fwd) / 14);
    this.steer += Math.sign(want - this.steer) * Math.min(Math.abs(want - this.steer), 3.2 * dt);
    const yaw0 = this.yaw;
    const yawRate = S.skid ? steerIn * S.skid * (fwd < -0.5 || (keys.down && !keys.up && fwd < 0.5) ? -1 : 1)
      : (fwd * Math.tan(this.steer)) / S.wheelbase * (keys.brake ? 1.5 : 1);
    this.yaw += yawRate * dt;
    lat *= Math.exp(-(keys.brake ? 1.2 : S.grip * (1 - 0.45 * this.wet)) * dt);
    lat += -yawRate * fwd * dt * (keys.brake ? 0.35 : 0.05 + 0.07 * this.wet);    // a little slide out of the curve
    const nx = Math.cos(this.yaw), ny = Math.sin(this.yaw);
    this.vx = fwd * nx - lat * ny;
    this.vy = fwd * ny + lat * nx;
    let x = this.x + this.vx * dt, y = this.y + this.vy * dt;
    // Buildings, water and stairs along the outline; posts, trunks and barriers against the
    // exact body (see WorldGrid.carBlocked).
    const smash = S.heavy || Math.hypot(this.vx, this.vy) > KNOCK_V ? [] : null;
    const hit = (px, py, yaw) => this.world.carBlocked(px, py, yaw, c.L, c.W, this.h, c.H ?? 2, smash);
    // Already wedged (spawned or shoved into something): let it drive out.
    const stuck = hit(this.x, this.y, yaw0);
    // Turning into something: keep the old heading.
    if (!stuck && this.yaw !== yaw0 && hit(this.x, this.y, this.yaw)) {
      this.yaw = yaw0;
      const ux = Math.cos(yaw0), uy = Math.sin(yaw0);
      fwd = this.vx * ux + this.vy * uy; lat = -this.vx * uy + this.vy * ux;
      this.vx = fwd * ux - lat * uy; this.vy = fwd * uy + lat * ux;
      x = this.x + this.vx * dt; y = this.y + this.vy * dt;
    }
    if (!stuck && hit(x, y, this.yaw)) {
      // Glance off at a shallow angle: the same move shifted a little sideways (up to about
      // 35° off the path), turning slightly away; head-on, slide along an axis or stop.
      const m = Math.hypot(x - this.x, y - this.y), sx = -Math.sin(this.yaw), sy = Math.cos(this.yaw);
      let glance = null;
      for (const k of [0.18, -0.18, 0.35, -0.35, 0.7, -0.7]) {
        const d = Math.sign(k) * Math.max(0.03, Math.abs(k) * m);
        if (!hit(x + sx * d, y + sy * d, this.yaw)) { glance = d; break; }
      }
      if (glance != null) {
        const ang = Math.atan2(Math.abs(glance), Math.max(m, 1e-3)), sp = Math.hypot(this.vx, this.vy), into = sp * Math.sin(ang);
        if (into > 3) this.impacts.push({ ref: null, speed: into });
        x += sx * glance; y += sy * glance;
        const k = 1 - 0.7 * Math.sin(ang);
        this.vx *= k; this.vy *= k;
        const turn = Math.sign(glance) * Math.min(ang * 0.25, 0.04);
        if (!hit(x, y, this.yaw + turn)) {
          this.yaw += turn;
          const cs = Math.cos(turn), sn = Math.sin(turn), vx = this.vx;
          this.vx = vx * cs - this.vy * sn; this.vy = vx * sn + this.vy * cs;
        }
      } else {
        if (Math.abs(fwd) > 3) this.impacts.push({ ref: null, speed: Math.abs(fwd) });
        if (!hit(x, this.y, this.yaw)) { y = this.y; this.vy *= -0.2; }
        else if (!hit(this.x, y, this.yaw)) { x = this.x; this.vx *= -0.2; }
        else { x = this.x; y = this.y; this.vx *= -0.25; this.vy *= -0.25; }
      }
      this.bump = 0;
    }
    // Vehicles: separate and bounce.
    const me = { x, y, yaw: this.yaw, L: c.L, W: c.W };
    for (const o of others) {
      if (o === c || Math.abs(o.x - x) > 20 || Math.abs(o.y - y) > 20) continue;
      if (Math.abs((o.h ?? this.h) - this.h) > 2.5) continue;
      const p = obbPush(me, o);
      if (!p) continue;
      const ov = o.v ?? 0, rel = (this.vx - ov * Math.cos(o.yaw)) * p.nx + (this.vy - ov * Math.sin(o.yaw)) * p.ny;
      if (rel < -3) this.impacts.push({ ref: o.ref ?? null, speed: -rel });
      // A heavy vehicle shoves loose ones (parked, wrecks) out of its way.
      if (S.heavy && o.ref?.loose && !this.world.blocked(o.ref.x - p.x, o.ref.y - p.y, this.h)) {
        o.ref.x -= p.x; o.ref.y -= p.y; o.ref.px = o.ref.x; o.ref.py = o.ref.y; o.x = o.ref.x; o.y = o.ref.y;
        this.vx *= 0.97; this.vy *= 0.97; this.bump = 0;
        continue;
      }
      if (!hit(x + p.x, y + p.y, this.yaw)) { x += p.x; y += p.y; me.x = x; me.y = y; }
      const vn = this.vx * p.nx + this.vy * p.ny;
      if (vn < 0) { this.vx -= 1.3 * vn * p.nx; this.vy -= 1.3 * vn * p.ny; this.vx *= 0.7; this.vy *= 0.7; }
      this.bump = 0;
    }
    // Poles the body now touches go down: a lamp post costs about a fifth of the speed, a sign
    // post less; the hit counts as a (small) crash.
    if (smash) {
      const touch = [];
      this.world.carBlocked(x, y, this.yaw, c.L, c.W, this.h, c.H ?? 2, touch);
      for (const sh of new Set(touch)) {
        const sp = Math.hypot(this.vx, this.vy), lamp = sh.knock.kind === 'lamp';
        if (!this.world.knockDown(sh, this.vx, this.vy, sp)) continue;
        const k = S.heavy ? 0.98 : lamp ? 0.78 : 0.92;
        this.vx *= k; this.vy *= k;
        if (!S.heavy) this.impacts.push({ ref: null, speed: sp * (lamp ? 0.6 : 0.35), pole: true });
        this.bump = 0;
      }
    }
    this.x = x; this.y = y;
    // Height and pitch from the axles.
    const ax = Math.cos(this.yaw), ay = Math.sin(this.yaw);
    const ref = this.h;
    const hf = this.surface(x + ax * S.wheelbase / 2, y + ay * S.wheelbase / 2, ref, 1.5);
    const hr = this.surface(x - ax * S.wheelbase / 2, y - ay * S.wheelbase / 2, ref, 1.5);
    this.h = (hf + hr) / 2;
    const pitch = Math.atan2(hf - hr, S.wheelbase);
    c.px = c.x = x; c.py = c.y = y; c.ph = c.h = this.h;
    c.pyaw = c.yaw = this.yaw; c.ppitch = c.pitch = pitch;
    c.v = this.speed;
    c.brake = keys.brake || (keys.down && fwd > 0.5) || (!keys.up && Math.abs(fwd) < 0.2) ? 1 : 0;
    c.out = 0;
  }

  enter(car) {
    this.mode = 'car';
    this.car = car;
    this.x = car.x; this.y = car.y; this.h = car.h; this.yaw = car.yaw;
    this.vx = Math.cos(car.yaw) * (car.v ?? 0); this.vy = Math.sin(car.yaw) * (car.v ?? 0);
    this.steer = 0;
  }

  // Step out on the driver's side (left in right-hand traffic) or the other side.
  exit(leftHand) {
    const c = this.car;
    const side = leftHand ? -1 : 1;
    const nx = -Math.sin(this.yaw), ny = Math.cos(this.yaw);
    for (const s of [side, -side]) {
      const d = c.W / 2 + 0.7;
      const x = this.x + nx * d * s, y = this.y + ny * d * s;
      if (!this.world.blocked(x, y, this.h)) {
        this.mode = 'foot';
        this.air = false; this.vz = 0;
        const parked = c;
        parked.v = 0; parked.brake = 0;
        this.car = null;
        this.x = x; this.y = y; this.v = 0; this.vx = this.vy = 0;
        this.h = this.surface(x, y, this.h, 1.0);
        Object.assign(this.ped, { x, y, h: this.h, px: x, py: y, ph: this.h, yaw: this.yaw, pyaw: this.yaw, state: 1 });
        return parked;
      }
    }
    return null;
  }
}
