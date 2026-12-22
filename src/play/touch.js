// Touch controls for free roam. A floating stick on the left points where to go: the camera
// is north-up, so a screen direction is a map direction. On foot the walker turns that way
// and walks (pushed fully: runs); at the wheel the vehicle steers toward it, and pointing
// behind a slow vehicle reverses. Buttons on the right: use (enter, leave, answer), jump /
// handbrake, fire (held: repeats) and, in the tank, the turret.

const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const R = 56;          // stick travel, CSS px
const DEAD = 0.2;      // fraction of R

export class TouchControls {
  // handlers: { use, jump, fire, turret(dir), zoom(factor), map, tilt, enabled }
  constructor(handlers) {
    this.h = handlers;
    this.on = false;
    this.stick = null;
    this.brake = false;
    this.firing = false;
    this.prevYaw = null;
    this.$ = id => document.getElementById(id);
    this.bind();
    window.addEventListener('blur', () => this.release());
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.release(); });
    // iOS Safari: no page pinch-zoom while playing.
    document.addEventListener('gesturestart', e => { if (this.on) e.preventDefault(); });
  }

  enable() {
    if (this.on) return;
    this.on = true;
    document.body.classList.add('touch');
    this.h.enabled?.();
  }

  release() {
    this.stick = null;
    this.brake = this.firing = false;
    this.h.turret(0);
    this.$('tStick').hidden = true;
    for (const b of document.querySelectorAll('#touch button.down')) b.classList.remove('down');
  }

  bind() {
    const zone = this.$('tZone'), base = this.$('tStick'), knob = this.$('tKnob');
    zone.addEventListener('pointerdown', e => {
      if (this.stick) return;
      e.preventDefault();
      zone.setPointerCapture(e.pointerId);
      this.stick = { id: e.pointerId, x0: e.clientX, y0: e.clientY, nx: 0, ny: 0, mag: 0 };
      base.style.left = `${e.clientX}px`; base.style.top = `${e.clientY}px`;
      knob.style.transform = '';
      base.hidden = false;
    });
    zone.addEventListener('pointermove', e => {
      const s = this.stick;
      if (!s || e.pointerId !== s.id) return;
      let dx = e.clientX - s.x0, dy = e.clientY - s.y0;
      const d = Math.hypot(dx, dy);
      if (d > R) {                          // the base follows the thumb
        s.x0 += dx * (1 - R / d); s.y0 += dy * (1 - R / d);
        dx = e.clientX - s.x0; dy = e.clientY - s.y0;
        base.style.left = `${s.x0}px`; base.style.top = `${s.y0}px`;
      }
      const dd = Math.max(1e-6, Math.hypot(dx, dy));
      s.nx = dx / dd; s.ny = -dy / dd; s.mag = Math.min(1, dd / R);
      knob.style.transform = `translate(${dx}px, ${dy}px)`;
    });
    const end = e => { if (this.stick?.id === e.pointerId) { this.stick = null; base.hidden = true; } };
    zone.addEventListener('pointerup', end);
    zone.addEventListener('pointercancel', end);

    const button = (id, down, up) => {
      const b = this.$(id);
      b.addEventListener('pointerdown', e => {
        e.preventDefault();
        b.setPointerCapture(e.pointerId);
        b.classList.add('down');
        down?.();
      });
      const rel = () => { if (!b.classList.contains('down')) return; b.classList.remove('down'); up?.(); };
      b.addEventListener('pointerup', rel);
      b.addEventListener('pointercancel', rel);
      b.addEventListener('contextmenu', e => e.preventDefault());
    };
    button('tUse', () => this.h.use());
    button('tJump', () => { this.brake = true; this.h.jump(); }, () => { this.brake = false; });
    button('tFire', () => { this.firing = true; this.h.fire(); }, () => { this.firing = false; });
    button('tTurL', () => this.h.turret(1), () => this.h.turret(0));
    button('tTurR', () => this.h.turret(-1), () => this.h.turret(0));
    button('tMap', () => this.h.map());
    button('tTilt', () => { const on = this.h.tilt(), b = this.$('tTilt'); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    button('tZoomIn', () => this.h.zoom(1 / 1.25));
    button('tZoomOut', () => this.h.zoom(1.25));
  }

  // The player's input for this frame: the stick while it is held, else the keyboard's keys
  // (plus the handbrake button).
  input(p, keys, dt) {
    if (this.firing) this.h.fire();       // the weapon's cooldown sets the rate
    const yawRate = this.prevYaw == null || !(dt > 0) ? 0 : wrap(p.yaw - this.prevYaw) / dt;
    this.prevYaw = p.yaw;
    const s = this.stick;
    if (!s || s.mag < DEAD) return this.brake ? { ...keys, brake: true } : keys;
    const k = { up: false, down: false, left: false, right: false, run: false, brake: this.brake };
    const face = Math.atan2(s.ny, s.nx);
    if (p.mode === 'foot') {
      k.face = face; k.up = true; k.run = s.mag > 0.8;
      return k;
    }
    const fwd = p.vx * Math.cos(p.yaw) + p.vy * Math.sin(p.yaw);
    const e = wrap(face - p.yaw);
    if (Math.abs(e) < 2.0 || fwd > 2.5) {
      // Ahead or to the side (or already rolling): throttle and steer toward the stick,
      // damped by the current turn rate. A light push only steers.
      k.up = s.mag > 0.35;
      k.steer = clamp((e - 0.3 * yawRate) / 0.5, -1, 1);
    } else {
      // Behind a slow vehicle: reverse, swinging the tail toward the stick.
      k.down = true;
      const eb = wrap(face - p.yaw - Math.PI);
      k.steer = clamp(-(eb - 0.3 * yawRate) / 0.5, -1, 1);
    }
    return k;
  }

  // Button labels and visibility for the current situation.
  sync({ mode, action, ready, classic, tank }) {
    const use = this.$('tUse');
    if (use.textContent !== action) use.textContent = action;
    use.classList.toggle('ready', ready);
    const jump = this.$('tJump'), j = mode === 'car' ? 'Brake' : 'Jump';
    if (jump.textContent !== j) jump.textContent = j;
    this.$('tFire').hidden = !classic;
    this.$('tTurL').hidden = this.$('tTurR').hidden = !tank;
  }
}
