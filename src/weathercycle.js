// The weather changing by itself: a state holds for one to three minutes, then the next one
// is drawn by season (snow in winter, rain otherwise; Christmas: mostly snow) and the weather
// eases toward it over about 20 s. DOM-free (tests run it in Node).
export const CYCLE_STATES = {
  clear:    { rain: 0, fog: 0, snow: 0, label: 'Clear' },
  overcast: { rain: 0, fog: 0.3, snow: 0, label: 'Overcast' },
  fog:      { rain: 0, fog: 0.75, snow: 0, label: 'Fog' },
  rain:     { rain: 0.45, fog: 0.1, snow: 0, label: 'Rain' },
  storm:    { rain: 1, fog: 0.25, snow: 0, label: 'Heavy rain' },
  snow:     { rain: 0, fog: 0.15, snow: 0.5, label: 'Snow' },
  blizzard: { rain: 0, fog: 0.45, snow: 1, label: 'Blizzard' },
};
export class WeatherCycle {
  constructor({ seed = 1, xmas = false } = {}) {
    this.xmas = xmas;
    this.s = seed >>> 0 || 1;
    this.state = 'clear';
    this.left = 0;
  }
  rnd() { this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0; return this.s / 4294967296; }
  weights(doy) {
    if (this.xmas) return { clear: 2, overcast: 1.5, fog: 0.5, snow: 5, blizzard: 1.2 };      // winter only, never rain
    const winter = doy < 60 || doy > 334, shoulder = !winter && (doy < 100 || doy > 300);
    return {
      clear: 4, overcast: 2.5, fog: 1,
      rain: winter ? 0.4 : 2.2, storm: winter ? 0.1 : 0.7,
      snow: winter ? 2.8 : shoulder ? 0.4 : 0, blizzard: winter ? 0.7 : 0,
    };
  }
  pick(doy) {
    const w = this.weights(doy);
    delete w[this.state];                           // always a change
    const tot = Object.values(w).reduce((a, b) => a + b, 0);
    let r = this.rnd() * tot;
    for (const [k, v] of Object.entries(w)) { if ((r -= v) <= 0) return k; }
    return 'clear';
  }
  // Advance by dt seconds; eases W.rain / fog / snow toward the current state.
  step(dt, W, doy) {
    this.left -= dt;
    if (this.left <= 0) {
      this.state = this.pick(doy);
      this.left = 60 + 120 * this.rnd();
    }
    const T = CYCLE_STATES[this.state], k = Math.min(1, dt / 8);
    for (const key of ['rain', 'fog', 'snow']) W[key] += (T[key] - W[key]) * k;
    return this.state;
  }
}
