// audio.js — low-latency playback of your huss file, plus voice capture with auto-trim.

function normalize(buf, peakTo = 0.95) {
  let peak = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) for (const x of buf.getChannelData(c)) peak = Math.max(peak, Math.abs(x));
  if (peak > 0) for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] *= peakTo / peak; }
  return buf;
}
function toMono(b) {
  const len = b.length, mono = new Float32Array(len);
  for (let c = 0; c < b.numberOfChannels; c++) { const d = b.getChannelData(c); for (let i = 0; i < len; i++) mono[i] += d[i] / b.numberOfChannels; }
  return mono;
}
function slice(ctx, mono, sr, start, end, fadeOutMs) {
  const out = ctx.createBuffer(1, end - start, sr), d = out.getChannelData(0);
  d.set(mono.subarray(start, end));
  const fi = Math.round(sr * 0.002), fo = Math.min(d.length, Math.round(sr * fadeOutMs / 1000));
  for (let i = 0; i < fi && i < d.length; i++) d[i] *= i / fi;
  for (let i = 0; i < fo; i++) d[d.length - 1 - i] *= i / fo;
  return normalize(out);
}

export class AudioEngine {
  constructor() { this.ctx = null; this.ready = false; this.micStream = null; }

  async init() {
    if (this.ctx) { if (this.ctx.state !== 'running') await this.ctx.resume(); return; }
    const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    this.master = ctx.createGain(); this.master.gain.value = 0.9;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10; comp.knee.value = 6; comp.ratio.value = 4; comp.attack.value = 0.002; comp.release.value = 0.12;
    this.master.connect(comp); comp.connect(ctx.destination);
    this.recDest = ctx.createMediaStreamDestination();   // feeds the video recorder
    comp.connect(this.recDest);
    if (ctx.state !== 'running') await ctx.resume();
    this.ready = true;
  }

  // plays take number `index` exactly as recorded. A sound with only one take gets a tiny
  // pitch/level change each time so repeating it doesn't sound robotic.
  // delay (seconds) is scheduled on the audio clock, so it's sample-accurate
  play(sound, index = 0, delay = 0) {
    if (!this.ready || !sound || !sound.buffers.length) return;
    const n = sound.buffers.length, buf = sound.buffers[index % n];
    const src = this.ctx.createBufferSource(); src.buffer = buf;
    const g = this.ctx.createGain();
    const level = n === 1 ? 0.9 + Math.random() * 0.1 : 1;
    if (n === 1) src.playbackRate.value = 1 + (Math.random() - 0.5) * 0.06;
    const at = this.ctx.currentTime + delay;
    g.gain.setValueAtTime(level, at);
    // One voice can't overlap itself: when a huss starts, the previous one is cut with a 10 ms fade.
    // Without this, a quick 3rd swipe starts inside huss 2's "ss" tail and sounds late.
    const prev = this.current;
    if (prev && prev.end > at) {
      prev.g.gain.setValueAtTime(prev.level, at);
      prev.g.gain.linearRampToValueAtTime(0, at + 0.01);
      prev.src.stop(at + 0.012);
    }
    src.connect(g).connect(this.master); src.start(at);
    this.current = { src, g, level, end: at + buf.duration / src.playbackRate.value };
  }

  tick(high = false) {
    if (!this.ready) return;
    const t = this.ctx.currentTime, o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.frequency.value = high ? 1320 : 880;
    g.gain.setValueAtTime(0.25, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
    o.connect(g).connect(this.master); o.start(t); o.stop(t + 0.1);
  }

  // Load a clip like "huss huss huss" and cut it into one buffer per huss,
  // so each rep plays a single huss (rotating through them) instead of all three.
  async loadTakes(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not load ${decodeURIComponent(url)} (${res.status})`);
    const b = await this.ctx.decodeAudioData(await res.arrayBuffer());
    const sr = b.sampleRate, len = b.length, mono = toMono(b);
    const win = Math.round(sr * 0.01), rms = [];
    for (let i = 0; i + win <= len; i += win) { let s = 0; for (let j = i; j < i + win; j++) s += mono[j] ** 2; rms.push(Math.sqrt(s / win)); }
    const thr = Math.max(...rms) * 0.12, segs = [];
    let on = null, last = null;
    rms.forEach((r, i) => {
      if (r > thr) { if (on == null) on = i; last = i; }
      else if (on != null && i - last >= 4) { segs.push([on, last]); on = null; }   // 40 ms of quiet = next huss
    });
    if (on != null) segs.push([on, last]);
    const keep = segs.filter(([a, z]) => (z - a + 1) * 10 >= 60);
    if (!keep.length) throw new Error('That file seems silent.');
    return keep.map(([a, z]) => slice(this.ctx, mono, sr,
      Math.max(0, a * win - Math.round(sr * 0.008)), Math.min(len, (z + 1) * win + Math.round(sr * 0.03)), 20));
  }

  /* ----- microphone ----- */
  async ensureMic() {
    if (this.micStream) return;
    // noise suppression would eat breathy "huss" sounds, so it's off
    this.micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const node = this.ctx.createMediaStreamSource(this.micStream);
    this.analyser = this.ctx.createAnalyser(); this.analyser.fftSize = 1024; node.connect(this.analyser);
  }
  micLevel() {
    if (!this.analyser) return 0;
    const d = new Float32Array(this.analyser.fftSize); this.analyser.getFloatTimeDomainData(d);
    let s = 0; for (const x of d) s += x * x; return Math.min(1, Math.sqrt(s / d.length) * 6);
  }
  startCapture() {
    const mr = new MediaRecorder(this.micStream), chunks = [];
    mr.ondataavailable = e => e.data.size && chunks.push(e.data);
    mr.start();
    return {
      stop: () => new Promise((res, rej) => {
        mr.onstop = async () => {
          try { res(await this.process(await new Blob(chunks, { type: mr.mimeType }).arrayBuffer())); } catch (e) { rej(e); }
        };
        setTimeout(() => mr.stop(), 220); // keep the tail of the "ss"
      }),
    };
  }

  // decode -> mono -> trim leading/trailing silence -> fade -> normalise.
  // Trimming the front is what makes a recorded voice land exactly on the move.
  async process(arrayBuf) {
    const b = await this.ctx.decodeAudioData(arrayBuf);
    const sr = b.sampleRate, len = b.length, mono = toMono(b);
    const win = Math.round(sr * 0.005), rms = [];
    for (let i = 0; i < len; i += win) { let s = 0; const e = Math.min(len, i + win); for (let j = i; j < e; j++) s += mono[j] ** 2; rms.push(Math.sqrt(s / (e - i))); }
    const thr = Math.max(0.01, Math.max(...rms) * 0.12);
    const first = rms.findIndex(r => r > thr);
    if (first < 0) throw new Error('That was too quiet — get closer to the mic.');
    let last = rms.length - 1; while (last > first && rms[last] <= thr) last--;
    return slice(this.ctx, mono, sr, Math.max(0, (first - 1) * win), Math.min(len, (last + 6) * win), 15);
  }
}
