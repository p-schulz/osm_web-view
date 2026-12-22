// Phone-booth jobs for free roam. A booth near the start rings; answering it starts a short
// job: a courier run (pick up a parcel, drop it), a car delivery (collect a parked car,
// bring it to a garage), or a checkpoint run against the clock. The booth rings again a few
// seconds after each job. Locations are named after the nearest street, else the district.

import { Marker, phoneBooth } from './fx.js';

const COL = { pickup: 0xffc23a, drop: 0x3aff8a, check: 0x4ac8ff, car: 0xff7a3a };

export function colourName(hex) {
  const r = ((hex >> 16) & 255) / 255, g = ((hex >> 8) & 255) / 255, b = (hex & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  const s = d < 1e-6 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (s < 0.18) return l > 0.82 ? 'white' : l > 0.55 ? 'silver' : l > 0.25 ? 'grey' : 'black';
  let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h < 15 || h >= 340) return l < 0.3 ? 'maroon' : 'red';
  if (h < 40) return l < 0.4 ? 'brown' : 'orange';
  if (h < 65) return l < 0.4 ? 'olive' : 'yellow';
  if (h < 160) return 'green';
  if (h < 200) return 'teal';
  if (h < 255) return l < 0.3 ? 'navy' : 'blue';
  if (h < 300) return 'purple';
  return 'pink';
}

export class Jobs {
  // ctx: { game, scene, flash(text), banner(title, sub) }
  constructor(ctx) {
    this.ctx = ctx;
    this.game = ctx.game;
    this.T = ctx.game.result.traffic;
    this.marker = new Marker(ctx.scene, COL.pickup);
    this.booth = phoneBooth(ctx.scene);
    this.state = 'ringing';
    this.cool = 0;
    this.t = 0;
    this.job = null;
    this.count = 0;
    this.done = 0;
    this.indexLanes();
    this.placeBooth();
  }

  // Lane samples (every ~8 m) with their street names, in a 20 m hash.
  indexLanes() {
    const T = this.T, names = T?.streets ?? [];
    this.lanes = [];
    this.hash = new Map();
    for (const P of T?.paths ?? []) {
      if (P.kind !== 'lane' || P.busOnly) continue;
      const name = names[P.edge] ?? '';
      let acc = 8;
      for (let i = 0; i + 3 < P.pts.length; i += 3) {
        const ax = P.pts[i], ay = P.pts[i + 1], dx = P.pts[i + 3] - ax, dy = P.pts[i + 4] - ay, L = Math.hypot(dx, dy);
        for (; acc < L; acc += 8) {
          const q = { x: ax + (dx * acc) / L, y: ay + (dy * acc) / L, h: P.pts[i + 2], yaw: Math.atan2(dy, dx), name };
          this.lanes.push(q);
          const k = `${Math.floor(q.x / 20)},${Math.floor(q.y / 20)}`;
          if (!this.hash.has(k)) this.hash.set(k, []);
          this.hash.get(k).push(q);
        }
        acc -= L;
      }
    }
  }
  nearLane(x, y, r) {
    let best = null, bd = r;
    const i0 = Math.floor((x - r) / 20), i1 = Math.floor((x + r) / 20), j0 = Math.floor((y - r) / 20), j1 = Math.floor((y + r) / 20);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) for (const q of this.hash.get(`${i},${j}`) ?? []) {
      const d = Math.hypot(q.x - x, q.y - y);
      if (d < bd) { bd = d; best = q; }
    }
    return best;
  }
  placeName(x, y) {
    const near = (r, named) => {
      let best = null, bd = r;
      const i0 = Math.floor((x - r) / 20), i1 = Math.floor((x + r) / 20), j0 = Math.floor((y - r) / 20), j1 = Math.floor((y + r) / 20);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) for (const q of this.hash.get(`${i},${j}`) ?? []) {
        if (named && !q.name) continue;
        const d = Math.hypot(q.x - x, q.y - y);
        if (d < bd) { bd = d; best = q; }
      }
      return best;
    };
    const q = near(40, true);
    if (q) return q.name;
    const D = this.game.districts;
    if (D?.regions?.length) {
      // No street name nearby: the district, if the point lies in one.
      const id = this.ctx.districtAt?.(x, y) ?? -1;
      if (id >= 0) return `${this.compass(x, y)} in ${D.regions[id].name}`;
    }
    return this.compass(x, y);
  }
  // "on Main Street" for a street, the bare phrase otherwise.
  on(x, y) { const n = this.placeName(x, y); return / of the booth| in /.test(n) ? n : `on ${n}`; }
  compass(x, y) {
    const b = this.boothPos, dx = x - b.x, dy = y - b.y, d = Math.hypot(dx, dy);
    const dir = ['east', 'north-east', 'north', 'north-west', 'west', 'south-west', 'south', 'south-east'][Math.round(((Math.atan2(dy, dx) / (Math.PI / 4)) % 8 + 8) % 8) % 8];
    return `${Math.round(d / 10) * 10} m ${dir} of the booth`;
  }

  // On the sidewalk near the start, off the lanes, with room around it.
  placeBooth() {
    const p = this.game.player, w = this.game.world, N = this.T?.ped.nodes ?? [];
    const cand = [];
    for (let i = 0; i < N.length; i += 3) {
      const d = Math.hypot(N[i] - p.x, N[i + 1] - p.y);
      if (d > 3 && d < 30) cand.push([d, N[i], N[i + 1], N[i + 2]]);
    }
    cand.sort((a, b) => a[0] - b[0]);
    const roomy = (x, y, h) => {
      for (const [dx, dy] of [[0, 0], [0.6, 0.6], [-0.6, 0.6], [0.6, -0.6], [-0.6, -0.6]]) {
        if (w.blocked(x + dx, y + dy, h) || Number.isNaN(w.height(x + dx, y + dy, h, 1))) return false;
      }
      return !this.nearLane(x, y, 3.2);
    };
    for (const [, nx, ny, nh] of cand) {
      for (let k = 0; k < 8; k++) {
        const a = (k * Math.PI) / 4, x = nx + Math.cos(a) * 1.5, y = ny + Math.sin(a) * 1.5;
        if (!roomy(x, y, nh)) continue;
        const h = w.height(x, y, nh, 1);
        this.boothPos = { x, y, h, nx, ny };
        this.booth.place(x, y, h, nx - x, ny - y);
        return;
      }
    }
    // Fallback: right where the player starts.
    this.boothPos = { x: p.x + 1.5, y: p.y, h: p.h, nx: p.x, ny: p.y };
    this.booth.place(p.x + 1.5, p.y, p.h, -1, 0);
  }
  // Where the player reappears (in front of the booth).
  spawnPoint() { const b = this.boothPos; return { x: b.nx, y: b.ny, yaw: Math.atan2(b.ny - b.y, b.nx - b.x) }; }
  obstacle() { const b = this.boothPos; return { x: b.x, y: b.y, h: b.h, yaw: 0, L: 1.1, W: 1.1, booth: true }; }
  nearBooth(r = 2.1) { const b = this.boothPos, p = this.game.player; return p.mode === 'foot' && Math.hypot(p.x - b.x, p.y - b.y) < r; }

  rnd() { return Math.random(); }
  pick(list, from, d0, d1) {
    let ok = list.filter(q => { const d = Math.hypot(q.x - from.x, q.y - from.y); return d >= d0 && d <= d1; });
    if (!ok.length) ok = list.filter(q => Math.hypot(q.x - from.x, q.y - from.y) >= d0 * 0.4);
    return ok.length ? ok[Math.floor(this.rnd() * ok.length)] : null;
  }
  pedPoints() {
    if (this._ped) return this._ped;
    const N = this.T?.ped.nodes ?? [], out = [];
    for (let i = 0; i < N.length; i += 3) out.push({ x: N[i], y: N[i + 1], h: N[i + 2] });
    const w = this.game.world;
    return (this._ped = out.filter(q => !w.blocked(q.x, q.y, q.h) && Math.abs(q.x) < w.half - 15 && Math.abs(q.y) < w.half - 15));
  }
  lanePoints() { const h = this.game.world.half - 15; return (this._lp ??= this.lanes.filter(q => Math.abs(q.x) < h && Math.abs(q.y) < h)); }

  // ---------- job setup ----------
  answer() {
    if (this.state !== 'ringing') return false;
    const kinds = [];
    const b = this.boothPos;
    const cars = this.game.parked.filter(v => v.curb && !v.wreck && v.type !== 'tank' && Math.hypot(v.x - b.x, v.y - b.y) > 50 && Math.hypot(v.x - b.x, v.y - b.y) < 260);
    if (this.pedPoints().length > 10) kinds.push('parcel');
    if (cars.length && this.lanePoints().length > 20) kinds.push('car');
    if (this.lanePoints().length > 40) kinds.push('run');
    if (!kinds.length) { this.ctx.flash('Nobody on the line.'); return false; }
    // The first call is always a courier run; after that, any kind.
    const kind = this.count === 0 && kinds.includes('parcel') ? 'parcel' : kinds[Math.floor(this.rnd() * kinds.length)];
    const job = kind === 'parcel' ? this.parcelJob() : kind === 'car' ? this.carJob(cars) : this.runJob();
    if (!job) { this.ctx.flash('The line went dead. Try again.'); return false; }
    this.count++;
    this.job = job;
    this.state = 'active';
    job.time = 0;
    // The title in large letters, the briefing from the caller in the dialog box.
    if (this.ctx.say) { this.ctx.banner(job.title); this.ctx.say(job.lines.map(text => ({ who: job.who, text })), { replace: true }); }
    else this.ctx.banner(job.title, job.brief);
    return true;
  }
  parcelJob() {
    const b = this.boothPos, P = this.pedPoints();
    const A = this.pick(P, b, 60, 220); if (!A) return null;
    const B = this.pick(P, A, 120, 320); if (!B) return null;
    const d = Math.hypot(A.x - b.x, A.y - b.y) + Math.hypot(B.x - A.x, B.y - A.y);
    const a = this.placeName(A.x, A.y), c = this.placeName(B.x, B.y);
    return {
      kind: 'parcel', title: 'Courier run', brief: `Pick up a parcel ${this.on(A.x, A.y)} and drop it ${this.on(B.x, B.y)}.`, who: 'dispatch',
      lines: [`Got a parcel that needs moving. Pick it up ${this.on(A.x, A.y)}.`, `Drop it ${this.on(B.x, B.y)}. You have ${Math.round(d / 4.5 + 60)} seconds. Don't shake it.`],
      steps: [{ ...A, label: `Pick up the parcel · ${a}`, color: COL.pickup, r: 3.5, msg: 'Parcel collected.' }, { ...B, label: `Deliver the parcel · ${c}`, color: COL.drop, r: 3.5 }],
      i: 0, limit: Math.round(d / 4.5 + 60), reward: Math.round((120 + d * 0.6) / 10) * 10,
    };
  }
  carJob(cars) {
    const b = this.boothPos;
    const car = cars[Math.floor(this.rnd() * cars.length)];
    const D = this.pick(this.lanePoints(), car, 150, 350); if (!D) return null;
    const a = this.placeName(car.x, car.y), c = this.placeName(D.x, D.y);
    const d1 = Math.hypot(car.x - b.x, car.y - b.y), d2 = Math.hypot(D.x - car.x, D.y - car.y);
    car.job = true;
    return {
      kind: 'car', car, title: 'Car delivery', brief: `Collect the ${colourName(car.color)} ${car.type} parked ${this.on(car.x, car.y)} and bring it to the garage ${this.on(D.x, D.y)}. In one piece.`, who: 'garage',
      lines: [`There's a ${colourName(car.color)} ${car.type} parked ${this.on(car.x, car.y)}. Nobody's using it.`, `Bring it to my garage ${this.on(D.x, D.y)}. In one piece, or don't come back.`],
      steps: [{ car, label: `Get the ${colourName(car.color)} ${car.type} · ${a}`, color: COL.car, msg: 'Got the car. Now to the garage.' }, { ...D, label: `Drop the car at the garage · ${c}`, color: COL.drop, r: 6 }],
      i: 0, limit: Math.round(d1 / 4.5 + d2 / 7 + 75), reward: Math.round((200 + d2 * 0.8) / 10) * 10,
    };
  }
  runJob() {
    const b = this.boothPos, L = this.lanePoints(), steps = [];
    let from = b, total = 0;
    for (let k = 0; k < 3; k++) {
      const q = this.pick(L, from, 90, 170);
      if (!q) return null;
      const d = Math.hypot(q.x - from.x, q.y - from.y);
      total += d;
      steps.push({ ...q, label: `Checkpoint ${k + 1} of 3 · ${this.placeName(q.x, q.y)}`, color: COL.check, r: 5, msg: k < 2 ? `Checkpoint ${k + 1}. Next one.` : null, limit: Math.round(d / 8 + (k ? 15 : 35)) });
      from = q;
    }
    return {
      kind: 'run', title: 'Checkpoint run', brief: `Three markers, one after the other, each against its own clock. First: ${this.placeName(steps[0].x, steps[0].y)}.`, who: 'runner',
      lines: ['Three markers, one after the other, each on its own clock.', `First one: ${this.placeName(steps[0].x, steps[0].y)}. Go. Don't stop for anything.`],
      steps, i: 0, limit: steps[0].limit, reward: Math.round((150 + total * 0.5) / 10) * 10,
    };
  }

  // ---------- running ----------
  target() {
    if (this.state === 'active') {
      const s = this.job.steps[this.job.i];
      const p = s.car ? s.car : s;
      return { x: p.x, y: p.y, h: p.h, color: s.color, label: s.label };
    }
    if (this.state === 'ringing') { const b = this.boothPos; return { x: b.x, y: b.y, h: b.h, color: 0xffb000, label: `Phone ringing · answer at the booth (${this.game.touch ? 'Answer' : 'E'})`, booth: true }; }
    return null;
  }
  timeLeft() { return this.state === 'active' && this.job.limit ? this.job.limit - this.job.time : null; }

  update(dt) {
    this.t += dt;
    this.booth.ring(this.state === 'ringing', this.t);
    if (this.state === 'idle') {
      this.cool -= dt;
      if (this.cool <= 0) { this.state = 'ringing'; this.ctx.flash('The phone at the booth is ringing.'); }
    }
    const tg = this.state === 'active' ? this.target() : null;
    this.marker.set(tg, tg?.color);
    this.marker.update(dt);
    if (this.state !== 'active') return;
    const J = this.job, s = J.steps[J.i], p = this.game.player;
    J.time += dt;
    if (J.kind === 'car' && J.car.wreck) return this.fail('The car is scrap. The client cancelled.');
    if (J.limit && J.time > J.limit) return this.fail('Out of time.');
    let reached = false;
    if (s.car) reached = p.mode === 'car' && p.car === s.car;
    else if (J.kind === 'car') reached = p.mode === 'car' && p.car === J.car && Math.hypot(p.x - s.x, p.y - s.y) < s.r && p.speed < 2.5;
    else reached = Math.hypot(p.x - s.x, p.y - s.y) < s.r;
    if (!reached) return;
    if (J.i < J.steps.length - 1) {
      J.i++;
      if (s.msg) { if (this.ctx.say) this.ctx.say({ who: J.who, text: s.msg }); else this.ctx.flash(s.msg); }
      if (J.kind === 'run') { J.limit = J.steps[J.i].limit; J.time = 0; }
      return;
    }
    this.complete();
  }
  complete() {
    const J = this.job;
    if (J.kind === 'car') this.ctx.deliverCar?.(J.car);
    this.game.money += J.reward;
    this.done++;
    this.ctx.banner('Job done', `+$${J.reward.toLocaleString('en')}`, 'good');
    const thanks = { dispatch: 'Delivered. Nice and quiet, just how I like it.', garage: 'Not a scratch. You might have a future in this.', runner: 'Not bad. Not bad at all.' }[J.who];
    this.ctx.say?.({ who: J.who, text: `${thanks} $${J.reward.toLocaleString('en')} is yours.` }, { replace: true });
    this.end();
  }
  fail(reason) {
    if (this.state !== 'active') return;
    this.ctx.banner('Job failed', reason, 'bad');
    const J = this.job, gripe = { dispatch: 'I had a customer waiting. Next time, be on time.', garage: 'I asked for one thing. One.', runner: 'Too slow. Come back when you can drive.' }[J?.who];
    if (gripe) this.ctx.say?.({ who: J.who, text: gripe }, { replace: true });
    this.end();
  }
  end() {
    if (this.job?.car) this.job.car.job = false;
    this.job = null;
    this.state = 'idle';
    this.cool = 6;
  }
}
