// motion.js — turns pose landmarks into "hit" moments.
// Pipeline: raw landmarks -> One Euro smoothing -> body units (torso = 1)
//           -> 1-D signal per move -> velocity -> threshold w/ hysteresis -> FIRE

export const KEY = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
export const JOINT_NAMES = {
  0: 'head', 11: 'left shoulder', 12: 'right shoulder', 13: 'left elbow', 14: 'right elbow',
  15: 'left hand', 16: 'right hand', 23: 'left hip', 24: 'right hip',
  25: 'left knee', 26: 'right knee', 27: 'left foot', 28: 'right foot',
};
export const REFRACT_MS = 130;   // never fire the same move twice within this window
const VEL_KEEP = 0.4;            // velocity smoothing (shared by live + learning so they match)

/* ---------- One Euro filter: kills jitter when still, near-zero lag when fast ---------- */
function alpha(cutoff, dt) { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / dt); }
export class OneEuro {
  constructor(minCutoff = 2.5, beta = 12, dCutoff = 1) { Object.assign(this, { minCutoff, beta, dCutoff }); this.t = null; }
  filter(x, t) {
    if (this.t == null) { this.x = x; this.dx = 0; this.t = t; return x; }
    const dt = Math.max(1e-3, (t - this.t) / 1000);
    const aD = alpha(this.dCutoff, dt);
    this.dx = aD * ((x - this.x) / dt) + (1 - aD) * this.dx;
    const a = alpha(this.minCutoff + this.beta * Math.abs(this.dx), dt);
    this.x = a * x + (1 - a) * this.x; this.t = t;
    return this.x;
  }
}

export function smoothVel(prevVel, val, prevVal, dt) {
  if (prevVal == null || !(dt > 0) || dt > 0.25) return 0;
  return VEL_KEEP * prevVel + (1 - VEL_KEEP) * (val - prevVal) / dt;
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/* ---------- PoseTracker: smoothing + scale normalisation + feature vector ---------- */
export class PoseTracker {
  constructor() { this.reset(); }
  reset() {
    this.fx = Array.from({ length: 33 }, () => new OneEuro());
    this.fy = Array.from({ length: 33 }, () => new OneEuro());
    this.scale = null; this.hold = null;
  }
  update(lms, t, aspect) {
    const img = new Array(33);
    for (let i = 0; i < 33; i++) {
      const p = lms[i];
      img[i] = { x: this.fx[i].filter(p.x, t), y: this.fy[i].filter(p.y, t), v: p.visibility ?? 1 };
    }
    // scale = torso length (distance from camera stops mattering)
    const A = i => ({ x: img[i].x * aspect, y: img[i].y });
    const sw = dist(A(11), A(12));
    const hipsOk = img[23].v > 0.5 && img[24].v > 0.5;
    let s = hipsOk ? dist(mid(A(11), A(12)), mid(A(23), A(24))) : sw * 1.3;
    if (!(s > 0.02)) s = this.scale ?? 0.3;
    this.scale = this.scale == null ? s : this.scale * 0.93 + s * 0.07;
    // inFrame: landmarks well outside the picture are the model's guesses, not something it saw
    // (10% margin: a blurred arm close to the camera is often placed just past the edge)
    const inF = q => q >= -0.1 && q <= 1.1;
    const body = img.map(p => ({ x: p.x * aspect / this.scale, y: p.y / this.scale, v: p.v, inFrame: inF(p.x) && inF(p.y) }));

    // feature vector over key joints, holding last good value for hidden joints
    const K = KEY.length, f = new Float32Array(2 * K), vis = new Float32Array(K);
    if (!this.hold) this.hold = new Float32Array(2 * K).fill(NaN);
    KEY.forEach((j, k) => {
      vis[k] = body[j].v;
      if (body[j].v >= 0.5 || Number.isNaN(this.hold[2 * k])) { this.hold[2 * k] = body[j].x; this.hold[2 * k + 1] = body[j].y; }
      f[2 * k] = this.hold[2 * k]; f[2 * k + 1] = this.hold[2 * k + 1];
    });
    return { t, img, body, f, vis };
  }
}

/* ---------- The huss move ---------- */
// Tuned on the reference video + a real recording: only a hand that's actually in the picture counts,
// so an arm dropping out of frame after the 3rd swipe doesn't start a new set.
const seen = (b, w) => b[w].v > 0.15 && b[w].inFrame;
export const PRESETS = [
  {
    id: 'swipe', name: 'Arm Swipe', desc: 'Swipe an arm across your body, back and forth: huss huss huss', hi: 3, timing: 'attack', both: true,
    channels: b => [seen(b, 15) ? b[15].x : null, seen(b, 16) ? b[16].x : null],
    emit: (img, ch) => img[ch === 1 ? 16 : 15], joints: [15, 16],
  },
];

/* ---------- Custom move: learn the dominant motion axis (PCA) from a recording ---------- */
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

export function learnMove(frames) {
  if (frames.length < 30) throw new Error("Couldn't see you for long enough — step into frame and try again.");
  const K = KEY.length, D = 2 * K, N = frames.length;
  const jointOk = KEY.map((_, k) => frames.reduce((a, fr) => a + fr.vis[k], 0) / N > 0.55);
  if (jointOk.filter(Boolean).length < 3) throw new Error('Too much of your body was hidden. Step back a little.');
  const dimOk = Array.from({ length: D }, (_, d) => jointOk[d >> 1]);

  const mean = new Float64Array(D);
  frames.forEach(fr => { for (let d = 0; d < D; d++) mean[d] += fr.f[d] / N; });
  const C = Array.from({ length: D }, () => new Float64Array(D));
  frames.forEach(fr => {
    for (let a = 0; a < D; a++) { if (!dimOk[a]) continue; const xa = fr.f[a] - mean[a];
      for (let b = 0; b < D; b++) if (dimOk[b]) C[a][b] += xa * (fr.f[b] - mean[b]); }
  });
  let v = Float64Array.from({ length: D }, (_, d) => dimOk[d] ? 1 + (d % 5) * 0.13 : 0);
  for (let it = 0; it < 120; it++) {
    const w = new Float64Array(D);
    for (let a = 0; a < D; a++) for (let b = 0; b < D; b++) w[a] += C[a][b] * v[b];
    const n = Math.hypot(...w); if (!(n > 0)) throw new Error('No motion detected.'); v = w.map(x => x / n);
  }
  const project = vec => frames.map(fr => { let s = 0; for (let d = 0; d < D; d++) s += (fr.f[d] - mean[d]) * vec[d]; return s; });
  const velOf = s => { const out = [0]; for (let i = 1; i < N; i++) out.push(smoothVel(out[i - 1], s[i], s[i - 1], (frames[i].t - frames[i - 1].t) / 1000)); return out; };

  let s = project(v), vel = velOf(s);
  const range = pct(s, 0.95) - pct(s, 0.05);
  if (range < 0.1) throw new Error('Barely any movement — go bigger!');

  // the "hit" direction is whichever stroke is sharper (faster)
  const pos = vel.filter(x => x > 0), neg = vel.filter(x => x < 0).map(x => -x);
  if (pct(neg, 0.9) > pct(pos, 0.9)) { v = v.map(x => -x); s = s.map(x => -x); vel = vel.map(x => -x); }
  // if the return stroke is nearly as fast as the main one, it's a back-and-forth move: count both ways
  const both = pct(vel.filter(x => x < 0).map(x => -x), 0.9) > 0.7 * pct(vel.filter(x => x > 0), 0.9);
  const sv = both ? vel.map(Math.abs) : vel;

  const ref = pct(sv.filter(x => x > 0), 0.95);
  const peaks = []; let lastT = -1e9;
  for (let i = 1; i < N - 1; i++) {
    if (sv[i] > 0.4 * ref && sv[i] >= sv[i - 1] && sv[i] >= sv[i + 1] && frames[i].t - lastT > 150) { peaks.push(sv[i]); lastT = frames[i].t; }
  }
  if (peaks.length < 2) throw new Error(`Only caught ${peaks.length} rep — do the move 3–5 times.`);

  let kMax = 0, best = -1;
  KEY.forEach((_, k) => { const w = v[2 * k] ** 2 + v[2 * k + 1] ** 2; if (w > best) { best = w; kMax = k; } });
  const lo = Math.min(...s), hi = Math.max(...s);
  const step = Math.max(1, Math.floor(N / 60));
  const sig = []; for (let i = 0; i < N; i += step) sig.push(((s[i] - lo) / (hi - lo || 1)) * 2 - 1);

  return {
    mean: Array.from(mean), v: Array.from(v), emitter: KEY[kMax], emitterK: kMax,
    arrow: [v[2 * kMax], v[2 * kMax + 1]], reps: peaks.length, hi: 0.5 * median(peaks), sig, both,
  };
}

export function describeModel(m) {
  const [dx, dy] = m.arrow;
  const vert = Math.abs(dy) > Math.abs(dx);
  const dir = m.both ? (vert ? 'up & down' : 'side to side') : vert ? (dy < 0 ? 'up' : 'down') : (dx > 0 ? 'to your left' : 'to your right');
  return `${JOINT_NAMES[m.emitter]} · ${dir} · learned from ${m.reps} reps`;
}

export function modelValues(m, pose) {
  if (!pose || pose.vis[m.emitterK] < 0.3) return [null];
  let s = 0; for (let d = 0; d < m.v.length; d++) if (m.v[d]) s += (pose.f[d] - m.mean[d]) * m.v[d];
  return [s];
}

/* ---------- Detector: velocity threshold + hysteresis, two timing styles ---------- */
// attack ("Swing"): fires the instant the stroke gets fast — feels like the sound pushes the move
// impact ("Snap"):  fires when the stroke brakes hard — claps, hits, stops
export class Detector {
  constructor() { this.reset(); }
  reset() { this.ch = []; this.lastFire = -1e9; }
  // both = fire on strokes in either direction (back-and-forth swipes); a direction change re-arms
  update(values, t, hi, timing, both = false) {
    let level = 0, fired = null;
    values.forEach((val, i) => {
      const c = this.ch[i] ||= { prev: null, pt: 0, vel: 0, armed: true, stroking: false, peak: 0 };
      if (val == null) { c.prev = null; c.vel = 0; c.stroking = false; return; }
      c.vel = smoothVel(c.vel, val, c.prev, (t - c.pt) / 1000);
      c.prev = val; c.pt = t;
      const sign = Math.sign(c.vel), v = both ? Math.abs(c.vel) : c.vel;
      if (both && !c.armed && !c.stroking && sign && c.sign && sign !== c.sign) c.armed = true;
      level = Math.max(level, v / hi);
      if (timing === 'attack') {
        if (c.armed && v > hi) { c.armed = false; c.sign = sign; if (t - this.lastFire > REFRACT_MS) { fired = i; this.lastFire = t; } }
      } else {
        if (c.armed && v > hi) { c.armed = false; c.sign = sign; c.stroking = true; c.peak = v; }
        if (c.stroking) {
          c.peak = Math.max(c.peak, v);
          if (v < c.peak * 0.55) { c.stroking = false; if (t - this.lastFire > REFRACT_MS) { fired = i; this.lastFire = t; } }
        }
      }
      if (!c.armed && !c.stroking && v < hi * 0.3) c.armed = true;
    });
    return { fired, level };
  }
}

/* ---------- HussSet: turns hits into huss 1, 2, 3 ---------- */
// Tuned on the reference video: husses inside a set are ~0.2 s apart, sets are ~0.55 s apart.
export class HussSet {
  // firstBoost: the 1st swipe of a set needs 1.3x the speed, so a lone hand gesture rarely starts a set
  constructor(size = 3, { gapMs = 800, lockMs = 450, firstBoost = 1.3 } = {}) { Object.assign(this, { size, gapMs, lockMs, firstBoost }); this.reset(); }
  // threshold multiplier for the next swipe at time t
  boost(t) { return this.seq === 0 || this.seq >= this.size || t - this.last > this.gapMs ? this.firstBoost : 1; }
  reset() { this.seq = 0; this.last = -1e9; this.iv = 0; }
  // returns which huss to play (0-based), or null to stay silent
  next(t) {
    const gap = t - this.last;
    if (this.seq >= this.size && gap < this.lockMs) return null;   // arm drifting back after the 3rd swipe
    const lostRhythm = this.seq >= 2 && this.iv && gap > 1.8 * this.iv + 80; // a swipe was missed: re-sync on the next set
    if (this.seq >= this.size || gap > this.gapMs || lostRhythm) this.seq = 0;
    if (this.seq === 1) this.iv = gap;
    this.last = t;
    return this.seq++;
  }
  get filled() { return this.seq; }
}
