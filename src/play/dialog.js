// Dialog box at the bottom of the screen: a portrait frame, the speaker's name and the line,
// typed out letter by letter. Lines queue up and move on by themselves once read (a click, a
// tap, Tab or the controller's B skips ahead). An original look in the spirit of late-1990s
// top-down games; nothing comes from an existing game.
//
// Speakers: { name, colour, face }. face: an image URL for a portrait, or null for the
// placeholder (a silhouette on the speaker's colour with their initial). Portraits can be
// dropped in later: set CONTACTS.x.face = 'faces/x.png'.

export const CONTACTS = {
  dispatch: { name: 'Rosa · dispatch', colour: '#b4553c', face: null },      // courier runs
  garage: { name: 'Kessler · the garage', colour: '#3c6fb4', face: null },   // car deliveries
  runner: { name: 'Dex', colour: '#4f9a52', face: null },                    // checkpoint runs
  tipster: { name: 'A voice on the line', colour: '#6c6f76', face: null },   // tips (the tank)
  scanner: { name: 'Police scanner', colour: '#3b5bd6', face: null },        // heat rising
  self: { name: 'You', colour: '#ff7a1a', face: null },                      // your own warnings
};

const CPS = 42;            // characters per second while typing
const SVG_NS = 'http://www.w3.org/2000/svg';

export class Dialog {
  constructor(root) {
    this.root = root;
    this.queue = []; this.cur = null; this.shown = 0; this.t = 0; this.hold = 0;
    root.innerHTML = '';
    const face = this.face = el('div', 'dlgFace');
    const body = el('div', 'dlgBody');
    this.nameEl = el('div', 'dlgName');
    this.textEl = el('div', 'dlgText');
    this.moreEl = el('div', 'dlgMore'); this.moreEl.textContent = '▼';
    body.append(this.nameEl, this.textEl, this.moreEl);
    root.append(face, body);
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.addEventListener('pointerdown', e => { e.stopPropagation(); this.skip(); });
    root.hidden = true;
  }
  get open() { return !!this.cur; }
  // Lines: [{ who: CONTACTS key or speaker, text }] (or one line). replace: drop what is queued.
  say(lines, { replace = false } = {}) {
    const list = (Array.isArray(lines) ? lines : [lines]).map(l => ({ who: typeof l.who === 'string' ? CONTACTS[l.who] ?? { name: l.who } : l.who ?? CONTACTS.tipster, text: l.text }));
    if (replace) { this.queue = []; this.cur = null; }
    this.queue.push(...list);
    if (!this.cur) this.next();
  }
  clear() { this.queue = []; this.cur = null; this.root.hidden = true; document.body.classList.remove('talking'); }
  // Finish typing, or on to the next line.
  skip() {
    if (!this.cur) return;
    if (this.shown < this.cur.text.length) { this.shown = this.cur.text.length; this.textEl.textContent = this.cur.text; this.hold = 0; return; }
    this.next();
  }
  next() {
    this.cur = this.queue.shift() ?? null;
    if (!this.cur) { this.root.hidden = true; document.body.classList.remove('talking'); return; }
    this.shown = 0; this.t = 0; this.hold = 0;
    this.setFace(this.cur.who);
    this.nameEl.textContent = this.cur.who.name ?? '';
    this.nameEl.style.color = this.cur.who.colour ?? '';
    this.textEl.textContent = '';
    this.root.hidden = false;
    document.body.classList.add('talking');
  }
  setFace(who) {
    const f = this.face;
    f.innerHTML = '';
    f.style.setProperty('--face', who.colour ?? '#666');
    if (who.face) {
      const img = new Image(); img.src = who.face; img.alt = who.name ?? ''; f.append(img);
      return;
    }
    // Placeholder: head and shoulders on the speaker's colour, the initial in the corner.
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 64 64'); svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = '<circle cx="32" cy="25" r="12" fill="rgba(0,0,0,0.55)"/><path d="M10 64c2-14 11-20 22-20s20 6 22 20z" fill="rgba(0,0,0,0.55)"/>';
    const tag = el('span', 'dlgInitial'); tag.textContent = (who.name ?? '?').trim()[0]?.toUpperCase() ?? '?';
    f.append(svg, tag);
  }
  // Each frame: type the line out, then hold it long enough to read before moving on. On the
  // wall clock (slow frames stretch game time, not reading time).
  update() {
    const now = performance.now(), dt = Math.min(0.5, (now - (this.last ?? now)) / 1000);
    this.last = now;
    if (!this.cur) return;
    const L = this.cur.text.length;
    if (this.shown < L) {
      this.t += dt;
      const n = Math.min(L, Math.floor(this.t * CPS));
      if (n !== this.shown) { this.shown = n; this.textEl.textContent = this.cur.text.slice(0, n); }
      this.moreEl.hidden = true;
      return;
    }
    this.moreEl.hidden = !this.queue.length;
    this.hold += dt;
    const words = this.cur.text.split(/\s+/).length;
    if (this.hold > Math.max(2.2, words * 0.3)) this.next();
  }
}

function el(tag, cls) { const e = document.createElement(tag); e.className = cls; return e; }
