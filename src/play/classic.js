// Classic mode for free roam: heat (0-5), police cars that chase on the streets and officers
// who arrest on foot, a pistol on Q, vehicle damage with burning wrecks, knocked-down
// pedestrians (they fall and fade, no gore), player health, and a tank parked somewhere in
// the generated region. Police do not shoot. Toggled at the start screen or with K.

import { Player } from './player.js';
import { VEHICLE_TYPES } from '../traffic/sim.js';

// Hit points: a car takes about four crashes at 50 km/h, ten at 30 km/h, or a dozen pistol
// rounds before it burns.
const HP = { car: 260, van: 320, bus: 520, truck: 520, tank: 2500 };
// The police scanner as the heat rises (levels 1-5).
const SCANNER = [null, 'All units: suspect wanted for questioning in the area.', 'All units: suspect is armed. Approach with care.',
  'All units: pursuit in progress. Requesting backup.', 'All units: shots fired. Roadblocks authorised.', 'All units: use every means available.'];
const TANK_HINT = 45;   // seconds the arrow points to the tank after classic mode starts
const COMPASS = ['east', 'north-east', 'north', 'north-west', 'west', 'south-west', 'south', 'south-east'];
const POLICE_HP = 340;
export const maxHp = v => (v.police ? POLICE_HP : HP[v.type] ?? HP.car);
const WITNESS = 45;      // police within this distance see a crime
const POLICE_COLOR = 0xeef0f2;

const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
// Distance from a point to a vehicle outline.
export function distToBox(x, y, v) {
  const c = Math.cos(v.yaw), s = Math.sin(v.yaw), dx = x - v.x, dy = y - v.y;
  const a = dx * c + dy * s, b = -dx * s + dy * c;
  return Math.hypot(Math.max(0, Math.abs(a) - v.L / 2), Math.max(0, Math.abs(b) - v.W / 2));
}

export class Classic {
  // ctx: { game, nav, fx, jobs, flash(t), banner(title, sub, kind), lanes() }
  constructor(ctx) {
    this.ctx = ctx;
    this.game = ctx.game;
    this.on = false;
    this.heat = 0;
    this.seen = 99;
    this.health = 100;
    this.hurt = 99;
    this.police = [];
    this.downed = [];
    this.shells = [];
    this.burning = [];
    this.cool = 0;
    this.spawnAt = 0;
    this.t = 0;
    this.down = null;
    this.tank = null;
    this.tankHint = 0;
    this.nextId = 1;
    this.stats = { shots: 0, shells: 0, knockdowns: 0, wrecks: 0, arrests: 0, knockouts: 0, unitsSpawned: 0 };
  }
  get level() { return Math.max(0, Math.min(5, Math.floor(this.heat))); }
  get frozen() { return !!this.down; }

  setEnabled(on) {
    const p = this.game.player;
    if (!on && p.mode === 'car' && (p.car.police || p.car.type === 'tank')) { this.ctx.flash('Leave this vehicle first.'); return false; }
    this.on = on;
    if (on) {
      if (!this.tank) this.placeTank();
      const gun = this.game.touch ? 'a pistol on Fire' : 'a pistol on Q';
      this.ctx.flash(`Classic mode: heat and police, ${gun}.`);
      // Where the tank is: a banner with the direction and distance, and the edge arrow (and a
      // blinking minimap pin) toward it for the first TANK_HINT seconds or until you are close.
      if (this.tank) {
        this.tankHint = TANK_HINT;
        const t = this.tank, dx = t.x - p.x, dy = t.y - p.y, d = Math.hypot(dx, dy);
        const dir = COMPASS[((Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) % 8) + 8) % 8];
        const area = { military: 'on the army grounds', industrial: 'on industrial land', lot: 'in a car park', open: 'in the open' }[t.where] ?? '';
        const place = this.ctx.placeName?.(t.x, t.y);
        const where = `${Math.round(d / 10) * 10} m ${dir}${area ? ', ' + area : ''}${place ? ' in ' + place : ''}`;
        if (this.ctx.say) this.ctx.say([{ who: 'tipster', text: `Word is an army tank stands unguarded, ${where}.` }, { who: 'tipster', text: "Nobody's watching it. Follow the green arrow. You didn't hear it from me." }]);
        else this.ctx.banner?.('Army tank', `Unguarded, ${where}. Follow the green arrow.`);
      }
    } else {
      this.tankHint = 0;
      this.clearPolice();
      this.heat = 0;
      this.health = 100;
      if (this.tank && !(p.mode === 'car' && p.car === this.tank)) { this.removeParked(this.tank); this.tank = null; }
      this.ctx.flash('Classic mode off.');
    }
    return true;
  }

  // ---------- crimes and heat ----------
  witnessed(x, y) {
    for (const u of this.police) {
      if (u.leaving) continue;
      if (dist(u.car, { x, y }) < WITNESS || (u.officer && dist(u.officer, { x, y }) < WITNESS)) return true;
    }
    return false;
  }
  crime(kind, x, y) {
    if (!this.on) return;
    const base = { shot: 0.1, knockdown: 0.6, carjack: 0, wreck: 0.7, police: 1.0, cannon: 0.5, ram: 0.15 }[kind] ?? 0.3;
    const seen = this.witnessed(x, y);
    const add = kind === 'police' ? base : seen ? Math.max(base * 2, kind === 'carjack' ? 1 : 0.6) : base;
    const before = this.level;
    this.heat = Math.min(5.99, this.heat + add);
    if (seen || kind === 'police') this.seen = 0;
    if (this.level > before) this.ctx.say?.({ who: 'scanner', text: SCANNER[this.level] ?? `All units: heat level ${this.level}.` });
  }

  // ---------- police ----------
  clearPolice() {
    for (const u of this.police) if (u.officer) u.officer = null;
    this.police = [];
  }
  spawnUnit() {
    const p = this.game.player, L = this.ctx.lanes();
    const far = L.filter(q => { const d = dist(q, p); return d > 90 && d < 170 && this.ctx.nav.free(q.x, q.y); });
    if (!far.length) return;
    const q = far[Math.floor(Math.random() * far.length)];
    const car = {
      id: -5000 - this.nextId++, type: 'car', ty: VEHICLE_TYPES.car, police: true, siren: true, L: 4.8, W: 1.9, H: 1.5, color: POLICE_COLOR,
      x: q.x, y: q.y, h: q.h, yaw: q.yaw, px: q.x, py: q.y, ph: q.h, pyaw: q.yaw, pitch: 0, ppitch: 0, v: 0, a: 0, out: 0, brake: 0, lightsOff: false, hp: POLICE_HP,
    };
    const drv = new Player(this.game.world, q.x, q.y, q.yaw);
    drv.enter(car);
    this.police.push({ car, drv, officer: null, path: null, pathAt: -9, goal: null, stuck: 0, rev: 0, side: 0, sideAim: null, leaving: false, grab: 0 });
    this.stats.unitsSpawned++;
  }
  officerFor(u) {
    const c = u.car, side = -Math.sin(c.yaw), sideY = Math.cos(c.yaw);
    const x = c.x + side * (c.W / 2 + 0.6), y = c.y + sideY * (c.W / 2 + 0.6);
    return { id: -7000 - this.nextId++, size: 1.02, gait: 0, state: 0, shirt: 0, shirtHex: 0x22345e, scale: 1, x, y, h: c.h, px: x, py: y, ph: c.h, yaw: c.yaw, pyaw: c.yaw, path: null, pathAt: -9 };
  }
  // Steer a police car toward a target point; returns the keys for its driver.
  driveKeys(u, dt) {
    const p = this.game.player, c = u.car, nav = this.ctx.nav;
    const k = { up: false, down: false, left: false, right: false, brake: false };
    let tgt;
    if (u.leaving) tgt = { x: c.x + (c.x - p.x), y: c.y + (c.y - p.y) };
    else tgt = p.mode === 'car' ? { x: p.x + p.vx * 0.4, y: p.y + p.vy * 0.4 } : { x: p.x, y: p.y };
    const d = dist(c, tgt);
    if (!u.leaving && (!u.path || this.t - u.pathAt > 1.0 || dist(u.goal, tgt) > 8)) {
      u.path = nav.path(c.x, c.y, tgt.x, tgt.y) ?? [tgt];
      u.pathAt = this.t; u.goal = tgt;
    }
    let aim = tgt;
    if (u.side > 0) { u.side -= dt; aim = u.sideAim; }
    else if (!u.leaving && !(d < 20 && nav.clear(c.x, c.y, tgt.x, tgt.y))) {
      while (u.path.length > 1 && dist(c, u.path[0]) < 6) u.path.shift();
      aim = u.path[0];
    }
    const e = wrap(Math.atan2(aim.y - c.y, aim.x - c.x) - u.drv.yaw);
    const fwd = u.drv.forwardSpeed;
    let want = Math.abs(e) > 1.2 ? 5 : Math.abs(e) > 0.5 ? 9 : 22;
    // Close in on a driver; pull up short of someone on foot.
    if (!u.leaving && d < 15) want = Math.min(want, 8 + p.speed);
    if (!u.leaving && d < 25 && (p.mode === 'foot' || p.speed < 2)) want = Math.min(want, Math.max(0, (d - 7) * 0.8));
    k.left = e > 0.06; k.right = e < -0.06;
    k.up = fwd < want && Math.abs(e) < 2.3;
    k.down = fwd > want + 2.5;
    k.brake = Math.abs(e) > 1.0 && fwd > 9;
    // Stuck against something: back up with the wheel turned the other way.
    // After backing up, aim a few metres to the side for a moment to get round the obstacle.
    if (u.rev > 0) {
      u.rev -= dt;
      if (u.rev <= 0) { const sd = Math.random() < 0.5 ? 1 : -1, a = u.drv.yaw + sd * 0.9; u.side = 1.6; u.sideAim = { x: c.x + Math.cos(a) * 10, y: c.y + Math.sin(a) * 10 }; }
      return { up: false, down: true, left: e < 0, right: e > 0, brake: false };
    }
    if (k.up && u.drv.speed < 1) { u.stuck += dt; if (u.stuck > 1.2) { u.stuck = 0; u.rev = 1.2; u.path = null; } } else u.stuck = 0;
    if (Math.abs(e) >= 2.3 && Math.abs(fwd) < 2) { u.rev = 0.9; }
    return k;
  }
  stepOfficer(o, tx, ty, speed, dt) {
    const w = this.game.world, nav = this.ctx.nav;
    let ax = tx, ay = ty;
    if (!nav.clear(o.x, o.y, tx, ty)) {
      if (!o.path || this.t - o.pathAt > 0.8) { o.path = nav.path(o.x, o.y, tx, ty) ?? [{ x: tx, y: ty }]; o.pathAt = this.t; }
      while (o.path.length > 1 && dist(o, o.path[0]) < 1.5) o.path.shift();
      ax = o.path[0].x; ay = o.path[0].y;
    }
    const d = Math.hypot(ax - o.x, ay - o.y);
    o.px = o.x; o.py = o.y; o.ph = o.h; o.pyaw = o.yaw;
    if (d < 0.05) { o.state = 1; return; }
    o.yaw = Math.atan2(ay - o.y, ax - o.x);
    const s = Math.min(d, speed * dt), dx = Math.cos(o.yaw) * s, dy = Math.sin(o.yaw) * s;
    const ok = (x, y) => !w.blocked(x, y, o.h);
    if (ok(o.x + dx, o.y + dy)) { o.x += dx; o.y += dy; } else if (ok(o.x + dx, o.y)) o.x += dx; else if (ok(o.x, o.y + dy)) o.y += dy;
    const h = w.height(o.x, o.y, o.h, 1.0);
    if (!Number.isNaN(h)) o.h = h;
    o.state = 0; o.gait += speed * dt * 3.6;
  }
  updatePolice(dt, near) {
    const p = this.game.player;
    // Units wanted for the heat level; extras leave.
    const active = this.police.filter(u => !u.leaving);
    if (active.length < this.level && this.t > this.spawnAt) { this.spawnUnit(); this.spawnAt = this.t + 2.5; }
    if (active.length > this.level) for (const u of active.slice(this.level)) { u.leaving = true; u.car.siren = false; }
    for (const u of [...this.police]) {
      const c = u.car;
      if (c.wreck) { this.police.splice(this.police.indexOf(u), 1); continue; }
      const d = dist(c, p);
      if (u.officer) {
        const o = u.officer;
        const playerFast = p.mode === 'car' && p.speed > 4 && dist(o, p) > 8;
        if (u.leaving || playerFast) {
          // Back to the car.
          this.stepOfficer(o, c.x, c.y, 5.3, dt);
          if (distToBox(o.x, o.y, c) < 1.0) u.officer = null;
        } else {
          const tg = p.mode === 'car' ? this.nearestOnBox(o, p.car) : p;
          this.stepOfficer(o, tg.x, tg.y, 5.3, dt);
          const reach = Math.abs(o.h - p.h) < 1.5 && (p.mode === 'car' ? distToBox(o.x, o.y, p.car) < 0.9 && p.speed < 1.5 : dist(o, p) < 1.0);
          u.grab = reach ? u.grab + dt : 0;
          if (u.grab > (p.mode === 'car' ? 0.8 : 0.5)) { this.bust('arrest'); return; }
        }
        // The empty car stands with its lights on.
        u.drv.update(dt, { brake: true }, near(c.x, c.y, c));
        continue;
      }
      if (u.leaving && (d > 110 || c.out > 0)) {
        c.out += dt; if (c.out >= 1.2) { this.police.splice(this.police.indexOf(u), 1); }
        continue;
      }
      const keys = this.driveKeys(u, dt);
      // Close and the player on foot or stopped: an officer gets out.
      if (!u.leaving && d < 14 && (p.mode === 'foot' || p.speed < 2) && u.drv.speed < 3) {
        u.officer = this.officerFor(u);
        u.drv.update(dt, { brake: true }, near(c.x, c.y, c));
        continue;
      }
      const steps = Math.ceil(dt / 0.02), obs = near(c.x, c.y, c);
      for (let i = 0; i < steps; i++) u.drv.update(dt / steps, keys, obs);
      // Collisions count from the player's side (impacts there).
      u.drv.impacts.length = 0;
    }
  }
  nearestOnBox(o, v) {
    const c = Math.cos(v.yaw), s = Math.sin(v.yaw), dx = o.x - v.x, dy = o.y - v.y;
    const a = Math.max(-v.L / 2 - 0.4, Math.min(v.L / 2 + 0.4, dx * c + dy * s)), b = Math.max(-v.W / 2 - 0.4, Math.min(v.W / 2 + 0.4, -dx * s + dy * c));
    return { x: v.x + a * c - b * s, y: v.y + a * s + b * c };
  }

  // ---------- damage ----------
  hpOf(v) { return (v.hp ??= maxHp(v)); }
  // cause: 'shot' | 'blast' | 'impact' | 'self'. Shooting or blowing up police is a crime.
  damage(v, amount, cause = 'shot') {
    if (!v || v.wreck || v.rail || amount <= 0) return;
    this.hpOf(v);
    v.hp -= amount;
    if ((cause === 'shot' || cause === 'blast') && v.police && this.t - (v._crimeAt ?? -9) > 3) { v._crimeAt = this.t; this.crime('police', v.x, v.y); }
    if (v.hp <= 0 && !v.burn) {
      v.burn = v === this.game.player.car ? 4 : 2.2;
      v.siren = false;
      this.burning.push(v);
      if (v === this.game.player.car) this.ctx.say?.({ who: 'self', text: "It's on fire. Get out, now." }, { replace: true });
    }
  }
  // Traffic vehicles leave the simulation once wrecked; the wreck stays where it is.
  wreck(v) {
    const g = this.game, sim = g.sim;
    v.wreck = true; v.lightsOff = true; v.siren = false; v.brake = 0; v.v = 0;
    if (sim?.vehicles.includes(v)) {
      sim.removeVehicle(v);
      v.out = 0; v.px = v.x; v.py = v.y; v.ph = v.h; v.pyaw = v.yaw; v.ppitch = v.pitch;
      v.curb = false; v.loose = true;
      g.parked.push(v);
    } else {
      const u = this.police.find(q => q.car === v);
      if (u) {
        this.police.splice(this.police.indexOf(u), 1);
        if (!g.parked.includes(v) && v !== g.player.car) g.parked.push(v);
        if (u.officer) this.knockdown(u.officer, v.x, v.y, true);
      }
      v.curb = false; v.loose = true;
    }
    this.stats.wrecks++;
    this.ctx.fx.explosion(v.x, v.y, v.h, v.type === 'tank' ? 1.6 : 1);
    this.blast(v.x, v.y, v.h, 6, 280, v);
    v.smoke = 10;
  }
  blast(x, y, h, r, dmg, source = null) {
    const g = this.game, p = g.player;
    g.world.knockNear?.(x, y, r * 0.8, 10);         // lamp and sign posts go down too
    g.sim?.scare?.(x, y, 60, 14);
    for (const q of [...(g.sim?.peds ?? [])]) {
      if (Math.abs(q.x - x) < r && Math.abs(q.y - y) < r && Math.hypot(q.x - x, q.y - y) < r) { this.knockdown(q, x, y, false, 1.4); this.crime('knockdown', q.x, q.y); }
    }
    for (const u of this.police) if (u.officer && dist(u.officer, { x, y }) < r) { this.knockdown(u.officer, x, y, true); u.officer = null; this.crime('police', x, y); }
    const vs = [...(g.sim?.vehicles ?? []), ...g.parked, ...this.police.map(u => u.car)];
    if (p.mode === 'car') vs.push(p.car);
    for (const v of vs) {
      if (v === source || v.wreck) continue;
      const d = distToBox(x, y, v);
      if (d < r) this.damage(v, dmg * (1 - d / r) * (v.type === 'tank' ? 0.1 : 1), 'blast');
    }
    if (p.mode === 'foot') { const d = Math.hypot(p.x - x, p.y - y); if (d < r) this.hurtPlayer(75 * (1 - d / r)); }
  }
  hurtPlayer(n) {
    if (!this.on || this.down || n <= 0) return;
    this.health -= n; this.hurt = 0;
    if (this.health <= 0) { this.health = 0; this.bust('knockout'); }
  }
  // A pedestrian (from the simulation, or an officer) falls over and fades after a while;
  // pushed away from (fx, fy). power: how hard (blood and splatter, when on).
  knockdown(q, fx, fy, officer = false, power = 1) {
    const g = this.game, sim = g.sim;
    if (!officer && sim?.peds.includes(q)) sim.removePed(q);
    sim?.scare?.(q.x, q.y, 30, 10);                 // the people around run away
    const yaw = Math.atan2(q.y - fy, q.x - fx) || q.yaw;
    if (g.blood && g.gore) g.gore.hit(q.x + (q.ox ?? 0), q.y + (q.oy ?? 0), q.h, Math.cos(yaw), Math.sin(yaw), power);
    this.downed.push({ id: q.id, size: q.size ?? 1, gait: 0, state: 1, shirt: q.shirt ?? 0, shirtHex: q.shirtHex, scale: q.scale ?? 1,
      x: q.x + (q.ox ?? 0), y: q.y + (q.oy ?? 0), h: q.h, px: q.x + (q.ox ?? 0), py: q.y + (q.oy ?? 0), ph: q.h, yaw, pyaw: yaw, fall: 0.01, t: 0 });
    this.stats.knockdowns++;
  }

  // ---------- weapons ----------
  fire() {
    if (!this.on || this.down) return;
    const g = this.game, p = g.player;
    if (p.mode === 'car') {
      if (p.car.type === 'tank') this.cannon();
      else if (this.cool <= 0) { this.ctx.flash('No shooting from the wheel.'); this.cool = 1; }
      return;
    }
    if (this.cool > 0) return;
    this.cool = 0.32;
    this.stats.shots++;
    g.sim?.scare?.(p.x, p.y, 40, 9);                // gunfire: everyone near runs
    const ox = p.x + Math.cos(p.yaw) * 0.55, oy = p.y + Math.sin(p.yaw) * 0.55, oh = p.h + 1.3;
    // Auto-aim: the target nearest the line of fire within 12 degrees and 30 m.
    let best = null, bs = Infinity;
    const consider = (o, kind, r) => {
      const dx = o.x + (o.ox ?? 0) - p.x, dy = o.y + (o.oy ?? 0) - p.y, d = Math.hypot(dx, dy);
      if (d > 30 || d < 0.3) return;
      const a = Math.abs(wrap(Math.atan2(dy, dx) - p.yaw));
      if (a > Math.max(0.21, Math.atan2(r, d))) return;
      let s = a * 30 + d * 0.05;
      // Mouse aim: what is under the crosshair comes first.
      if (this.aim) { const da = Math.hypot(o.x + (o.ox ?? 0) - this.aim.x, o.y + (o.oy ?? 0) - this.aim.y); if (da < r + 1.2) s = -10 + da; }
      if (s < bs) { bs = s; best = { o, kind, d }; }
    };
    for (const q of g.sim?.peds ?? []) if (Math.abs(q.x - p.x) < 31 && Math.abs(q.y - p.y) < 31) consider(q, 'ped', 0.4);
    for (const u of this.police) { if (u.officer) consider(u.officer, 'officer', 0.4); consider(u.car, 'vehicle', 1.2); }
    for (const v of g.sim?.vehicles ?? []) if (Math.abs(v.x - p.x) < 31 && Math.abs(v.y - p.y) < 31) consider(v, 'vehicle', v.W / 2 + 0.3);
    for (const v of g.parked) if (!v.wreck && Math.abs(v.x - p.x) < 31 && Math.abs(v.y - p.y) < 31) consider(v, 'vehicle', v.W / 2 + 0.3);
    // Buildings stop the shot.
    const len = best ? best.d : 30, dir = best ? Math.atan2(best.o.y + (best.o.oy ?? 0) - p.y, best.o.x + (best.o.ox ?? 0) - p.x) : p.yaw;
    let end = len;
    for (let s = 0.5; s < len; s += 0.5) if (g.world.blocked(p.x + Math.cos(dir) * s, p.y + Math.sin(dir) * s, p.h + 0.8)) { end = s; best = null; break; }
    const ex = p.x + Math.cos(dir) * end, ey = p.y + Math.sin(dir) * end;
    this.ctx.fx.flash(ox, oy, oh);
    this.ctx.fx.tracer(ox, oy, oh, ex, ey, best?.kind === 'vehicle' ? p.h + 1.0 : oh - 0.2);
    this.crime('shot', p.x, p.y);
    if (!best) return;
    if (best.kind === 'ped') { this.knockdown(best.o, p.x, p.y, false, 0.6); this.crime('knockdown', best.o.x, best.o.y); }
    else if (best.kind === 'officer') {
      const u = this.police.find(q => q.officer === best.o);
      this.knockdown(best.o, p.x, p.y, true, 0.6);
      if (u) { u.officer = null; u.car.siren = false; this.orphan(u); }
      this.crime('police', p.x, p.y);
    } else this.damage(best.o, 22, 'shot');
  }
  // A police car without its officer is left standing (and can be taken).
  orphan(u) {
    this.police.splice(this.police.indexOf(u), 1);
    const c = u.car;
    c.lightsOff = true; c.loose = true; c.curb = false; c.v = 0;
    this.game.parked.push(c);
  }
  cannon() {
    if (this.cool > 0) return;
    this.cool = 1.4;
    this.stats.shells++;
    const p = this.game.player, c = p.car, a = p.yaw + (c.turretYaw ?? 0);
    const x = p.x + Math.cos(p.yaw) * -0.4 + Math.cos(a) * 5.3, y = p.y + Math.sin(p.yaw) * -0.4 + Math.sin(a) * 5.3, h = p.h + 1.86;
    this.ctx.fx.flash(x, y, h, 0.9);
    this.ctx.fx.smoke(x, y, h, 0.8, 1.2);
    this.shells.push({ x, y, h, a, d: 0 });
    this.crime('cannon', p.x, p.y);
  }
  updateShells(dt) {
    const g = this.game, p = g.player;
    for (let i = this.shells.length - 1; i >= 0; i--) {
      const s = this.shells[i];
      let hit = false;
      for (let k = 0; k < 8 && !hit; k++) {
        const st = (70 * dt) / 8;
        s.x += Math.cos(s.a) * st; s.y += Math.sin(s.a) * st; s.d += st;
        if (s.d > 90 || g.world.blocked(s.x, s.y, s.h - 0.5)) { hit = true; break; }
        for (const v of [...(g.sim?.vehicles ?? []), ...g.parked, ...this.police.map(u => u.car)]) {
          if (v === p.car || Math.abs(v.x - s.x) > 8 || Math.abs(v.y - s.y) > 8) continue;
          if (distToBox(s.x, s.y, v) < 0.2) { hit = true; break; }
        }
        for (const q of g.sim?.peds ?? []) if (Math.abs(q.x - s.x) < 0.7 && Math.abs(q.y - s.y) < 0.7) { hit = true; break; }
      }
      s.mesh ??= this.ctx.fx.shell();
      s.mesh.position.set(s.x, s.h, -s.y);
      if (hit) {
        this.ctx.fx.explosion(s.x, s.y, s.h - 1.5, 1.3);
        this.blast(s.x, s.y, s.h - 1.5, 7, 560, p.car);
        this.ctx.fx.drop(s.mesh);
        this.shells.splice(i, 1);
      }
    }
  }

  // ---------- tank ----------
  placeTank() {
    const g = this.game, w = g.world, R = g.result;
    // Candidate spots: triangle centroids of the area meshes, one per 8 m cell (meshes draped
    // on terrain come in small triangles). The footprint test below checks the room.
    const pts = { military: [], industrial: [], lot: [], open: [] }, taken = new Set();
    const sample = (m, list) => {
      const P = m.positions, I = m.indices;
      for (let t = 0; t < I.length; t += 3) {
        const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
        const x = (P[a] + P[b] + P[c]) / 3, y = -(P[a + 2] + P[b + 2] + P[c + 2]) / 3, k = `${Math.floor(x / 8)},${Math.floor(y / 8)}`;
        if (taken.has(k)) continue;
        taken.add(k);
        list.push({ x, y });
      }
    };
    for (const m of R.meshes) {
      if (m.material === 'lu_military') sample(m, pts.military);
      else if (m.material === 'lu_industrial') sample(m, pts.industrial);
      else if (m.group === 'parking_lot') sample(m, pts.lot);
      else if (m.group === 'landuse_paved' || m.group === 'landcover') sample(m, pts.open);
    }
    const booth = this.ctx.jobs.boothPos;
    const fits = (x, y, yaw) => {
      const h0 = w.height(x, y, 0, 50);
      if (Number.isNaN(h0)) return null;
      const c = Math.cos(yaw), s = Math.sin(yaw);
      for (let a = -4.2; a <= 4.2; a += 1) for (let b = -2.2; b <= 2.2; b += 1.1) {
        const px = x + a * c - b * s, py = y + a * s + b * c, h = w.height(px, py, h0, 1);
        if (Number.isNaN(h) || Math.abs(h - h0) > 0.7 || w.blocked(px, py, h0)) return null;
      }
      for (const v of g.parked) if (Math.hypot(v.x - x, v.y - y) < 7) return null;
      if (this.ctx.jobs.nearLane(x, y, 4)) return null;
      return h0;
    };
    for (const kind of ['military', 'industrial', 'lot', 'open']) {
      const list = pts[kind].filter(q => Math.abs(q.x) < g.half - 20 && Math.abs(q.y) < g.half - 20 && (!booth || Math.hypot(q.x - booth.x, q.y - booth.y) > 60));
      // Spread the search over the area (a fixed stride), not just its first corner.
      const step = Math.max(1, Math.floor(list.length / 600));
      for (let i = 0; i < list.length; i += step) {
        const q = list[(i * 7919) % list.length];
        for (const yaw of [0, Math.PI / 2, Math.PI / 4, -Math.PI / 4]) {
          const h = fits(q.x, q.y, yaw);
          if (h == null) continue;
          this.tank = {
            id: -9000, type: 'tank', ty: VEHICLE_TYPES.truck, L: 7.4, W: 3.6, H: 2.4, color: 0x66744a, cargo: 0x84915f, x: q.x, y: q.y, h, yaw,
            px: q.x, py: q.y, ph: h, pyaw: yaw, pitch: 0, ppitch: 0, v: 0, a: 0, out: 0, brake: 0, lightsOff: true, curb: false, loose: false, hp: HP.tank, turretYaw: 0, where: kind,
          };
          g.parked.push(this.tank);
          return;
        }
      }
    }
  }
  // The tank as an arrow target while the hint lasts.
  hintTarget() { return this.tankHint > 0 && this.tank ? { x: this.tank.x, y: this.tank.y, h: this.tank.h, color: 0x9bb06a } : null; }
  removeParked(v) { const i = this.game.parked.indexOf(v); if (i >= 0) this.game.parked.splice(i, 1); }
  // Entering a vehicle: carjacking in front of the police, the tank.
  entered(v, fromTraffic) {
    if (!this.on) return;
    if (v === this.tank) { this.heat = Math.max(this.heat, 3); this.seen = 0; this.ctx.say?.({ who: 'tipster', text: "That's army property. They'll send everything they have." }, { replace: true }); }
    else if (fromTraffic) this.crime('carjack', v.x, v.y);
    else if (v.police) this.crime('police', v.x, v.y);
  }

  // ---------- arrest and knock-out ----------
  bust(kind) {
    if (this.down) return;
    const g = this.game;
    const fine = kind === 'arrest' ? Math.min(g.money, Math.max(100, Math.round(g.money * 0.1))) : Math.min(g.money, 150 + Math.round(g.money * 0.05));
    g.money -= fine;
    this.down = { kind, t: 0 };
    if (kind === 'arrest') this.stats.arrests++; else this.stats.knockouts++;
    this.ctx.jobs.fail(kind === 'arrest' ? 'You were arrested.' : 'You were knocked out.');
    this.ctx.banner(kind === 'arrest' ? 'Arrested' : 'Knocked out', fine ? `${kind === 'arrest' ? 'Fine' : 'Hospital bill'} $${fine.toLocaleString('en')}` : '', 'bad');
  }
  respawn() {
    const g = this.game, p = g.player;
    if (p.mode === 'car') {
      const c = p.car;
      p.mode = 'foot'; p.car = null; p.vx = p.vy = 0;
      c.lightsOff = true; c.loose = true; c.curb = false; c.v = 0;
      if (!c.wreck && c.burn) c.burn = 0.01;
      if (!g.parked.includes(c)) g.parked.push(c);
    }
    const s = this.ctx.jobs.spawnPoint();
    p.x = s.x; p.y = s.y; p.yaw = s.yaw; p.v = 0;
    p.h = p.surface(s.x, s.y, p.h, 50);
    Object.assign(p.ped, { x: p.x, y: p.y, h: p.h, px: p.x, py: p.y, ph: p.h, yaw: p.yaw, pyaw: p.yaw, state: 1 });
    this.heat = 0; this.health = 100; this.down = null;
    this.clearPolice();
    this.ctx.respawned?.();
  }

  // ---------- frame ----------
  // near(x, y, exclude): vehicle boxes around a point, for police drivers.
  update(dt, near) {
    this.t += dt;
    this.cool = Math.max(0, this.cool - dt);
    const g = this.game, p = g.player;
    if (this.tankHint > 0) {
      this.tankHint -= dt;
      if (!this.on || !this.tank || (p.mode === 'car' && p.car === this.tank) || Math.hypot(this.tank.x - p.x, this.tank.y - p.y) < 20) this.tankHint = 0;
    }
    // Falling and fading knocked-down pedestrians.
    for (let i = this.downed.length - 1; i >= 0; i--) {
      const q = this.downed[i];
      q.t += dt; q.fall = Math.min(1, q.fall + dt * 3.5);
      q.px = q.x; q.py = q.y; q.ph = q.h; q.pyaw = q.yaw;
      if (q.t > 6) q.scale = Math.max(0, 1 - (q.t - 6));
      if (q.t > 7) this.downed.splice(i, 1);
    }
    // Burning vehicles explode; wrecks smoke for a while.
    for (let i = this.burning.length - 1; i >= 0; i--) {
      const v = this.burning[i];
      v.burn -= dt;
      if (Math.random() < dt * 6) this.ctx.fx.smoke(v.x, v.y, v.h + 1.2, 0.7, 1.6);
      if (v.burn > 0) continue;
      this.burning.splice(i, 1);
      const inside = p.mode === 'car' && p.car === v;
      this.wreck(v);
      if (inside) this.bust('knockout');
    }
    for (const v of g.parked) if (v.smoke > 0) { v.smoke -= dt; if (Math.random() < dt * 2.5) this.ctx.fx.smoke(v.x, v.y, v.h + 1, 0.6, 2.2); }
    this.updateShells(dt);
    if (!this.on) return;
    if (this.down) { this.down.t += dt; if (this.down.t > 2.6) this.respawn(); return; }
    // Collisions the player caused or suffered.
    for (const im of p.impacts) {
      if (im.foot) { if (im.ref) { const k = im.ref._hitAt ?? -9; if (this.t - k > 0.6) { im.ref._hitAt = this.t; this.hurtPlayer((im.speed - 3) * 9); } } continue; }
      // Bumps under 4 m/s (14 km/h) are free; the player's own vehicle takes a bit less.
      const dmg = Math.max(0, im.speed - 4) * 7, mine = p.car;
      if (mine) this.damage(mine, mine.type === 'tank' ? dmg * 0.03 : dmg * 0.8, 'self');
      if (im.ref && !im.ref.rail) {
        this.damage(im.ref, mine?.type === 'tank' ? Math.max(60, dmg * 4) : dmg, 'impact');
        if (im.speed > 6 && p.speed > 5) this.crime('ram', im.ref.x, im.ref.y);
      }
    }
    // A hard landing hurts (more than 4 m).
    if (p.landed > 4) { this.hurtPlayer((p.landed - 4) * 11); if (this.health > 0) this.ctx.flash('Ouch.'); }
    // Health comes back slowly after a while without damage.
    this.hurt += dt;
    if (this.hurt > 8) this.health = Math.min(100, this.health + dt * 2);
    // Tank turret.
    if (p.mode === 'car' && p.car.type === 'tank') p.car.turretYaw = wrap((p.car.turretYaw ?? 0) + (this.turret ?? 0) * 1.6 * dt);
    this.updatePolice(dt, near);
    // Heat cools down when no officer has seen the player for a while.
    let seen = false;
    for (const u of this.police) {
      if (u.leaving) continue;
      for (const o of [u.car, u.officer]) if (o && dist(o, p) < 50 && this.ctx.nav.clear(o.x, o.y, p.x, p.y)) seen = true;
    }
    this.seen = seen ? 0 : this.seen + dt;
    if (this.heat > 0 && (this.seen > 25 || this.heat < 1)) this.heat = Math.max(0, this.heat - dt * (this.heat < 1 ? 0.05 : 0.12));
  }
  // Agents to draw.
  drawList() {
    return {
      vehicles: this.police.map(u => u.car),
      peds: [...this.downed, ...this.police.filter(u => u.officer).map(u => u.officer)],
    };
  }
}
