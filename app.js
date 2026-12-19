import { FilesetResolver, PoseLandmarker } from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/vision_bundle.mjs';
import { AudioEngine } from './audio.js';
import { PoseTracker, Detector, PRESETS, HussSet, learnMove, describeModel, modelValues } from './motion.js';

const WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task';
const ORIGINAL_FILE = 'Huss Huss Huss.m4a';   // your recording, in this folder
const STORE = 'hussLab.v1';
const SET = 3;               // huss huss huss: three swipes, three husses, then start over
// Swipe 1 starts from a standstill, so it's always caught ~50 ms later than swipes 2 and 3.
// Holding huss 2 and 3 back by the same amount keeps the spacing true to your movement.
// (Measured on the reference video: rhythm error 37 ms -> 22 ms.)
const EVEN_OUT_MS = 50;
const COLORS = ['#d7ff3d', '#ff4f2b', '#8a7bff', '#3de0ff', '#ffb13d', '#ff5fd2', '#5dffa8'];

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const audio = new AudioEngine();
const tracker = new PoseTracker();
const video = $('#cam'), cv = $('#stageCanvas'), ctx = cv.getContext('2d');
let landmarker = null, CONN = [];

const S = {
  moves: [], aspect: '9:16', running: false, pose: null, lastSeen: 0,
  original: { buffers: [] }, voice: null, audioReady: false,
  set: new HussSet(SET), lastHit: -1e9, words: 0, capT: -1e9, zoom: 1, zoomTarget: 1, zoomAt: null, punch: '', counting: false,
  teach: null, rec: null, handSeen: 0, view: null, fps: 0, detN: 0, fpsT: 0, lastVT: -1, lastTs: 0,
};
const activeSound = () => S.voice || S.original;
const DEBUG = new URLSearchParams(location.search).has('debug');   // open with ?debug to log every huss
if (DEBUG) window.huss = { S, audio };

/* ================= state & persistence ================= */
function makeMove(o) { return { active: false, sens: 50, count: 0, det: new Detector(), ...o }; }
function initState() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE)) || {}; } catch { }
  const sv = id => (saved.moves || []).find(m => m.id === id) || {};
  const fresh = (saved.v || 0) < 4;   // older saves: switch to the new default (Arm Swipe only)
  S.moves = PRESETS.map((p, i) => {
    const s = fresh ? {} : sv(p.id);
    return makeMove({ id: p.id, kind: 'preset', preset: p, name: p.name, hi: p.hi, color: COLORS[i % COLORS.length], timing: p.timing, both: !!p.both,
      active: s.active ?? p.id === 'swipe', sens: s.sens ?? 50 });
  });
  (saved.moves || []).filter(m => m.kind === 'custom' && m.model)
    .forEach(m => S.moves.push(makeMove({ ...m, timing: 'attack', both: !!m.model.both, count: 0 })));
  if (saved.aspect) S.aspect = saved.aspect;
  S.punch = saved.punch ?? 'bc u got no huzz';
}
function save() {
  const moves = S.moves.map(({ id, kind, name, desc, active, sens, hi, color, model }) => ({ id, kind, name, desc, active, sens, hi, color, model }));
  localStorage.setItem(STORE, JSON.stringify({ v: 4, moves, aspect: S.aspect, punch: S.punch }));
}
const sensFactor = sens => Math.pow(2, (50 - sens) / 30);

/* ================= UI: moves ================= */
function renderMoves() {
  const list = $('#moveList'); list.innerHTML = '';
  S.moves.forEach(m => {
    const el = document.createElement('div');
    el.className = 'move' + (m.active ? ' on' : '');
    el.style.setProperty('--c', m.color);
    el.title = m.kind === 'custom' ? m.desc : m.preset.desc;
    el.innerHTML = `
      <div class="move-top">
        <span class="led"></span><b>${esc(m.name)}</b>
        ${m.kind === 'custom' ? '<button class="del" title="Delete move">✕</button>' : ''}
        <label class="switch"><input type="checkbox" ${m.active ? 'checked' : ''}><i></i></label>
      </div>
      <div class="move-body">
        <span class="lbl">Sens</span><input type="range" min="0" max="100" value="${m.sens}"><span class="count">${m.count}</span>
      </div>`;
    m.ledEl = el.querySelector('.led'); m.countEl = el.querySelector('.count');
    el.querySelector('.switch input').onchange = e => { m.active = e.target.checked; el.classList.toggle('on', m.active); m.det.reset(); save(); };
    el.querySelector('input[type=range]').oninput = e => { m.sens = +e.target.value; save(); };
    const del = el.querySelector('.del');
    if (del) del.onclick = () => { if (confirm(`Delete “${m.name}”?`)) { S.moves = S.moves.filter(x => x !== m); save(); renderMoves(); } };
    list.appendChild(el);
  });
}
function flashLed(m) {
  if (!m.ledEl) return;
  m.ledEl.classList.add('fire'); clearTimeout(m.ledT); m.ledT = setTimeout(() => m.ledEl.classList.remove('fire'), 110);
}

/* ================= UI: sound ================= */
function renderSound() {
  const n = activeSound().buffers.length;
  if (S.voice) { $('#soundName').textContent = 'Your voice'; $('#soundInfo').textContent = n < SET ? `huss ${n} of ${SET} · hold for huss ${n + 1}` : 'huss huss huss ready'; }
  else if (S.original.err) { $('#soundName').textContent = 'No sound yet'; $('#soundInfo').textContent = 'add the original audio, or record yours below'; }
  else { $('#soundName').textContent = 'Huss Huss Huss'; $('#soundInfo').textContent = n ? `${n} husses · one per move` : 'loads when you start'; }
  $('#resetBtn').classList.toggle('hidden', !S.voice || !S.original.buffers.length);
}
async function ensureAudio() {
  await audio.init();
  if (S.audioReady) return;
  S.audioReady = true;
  try { S.original.buffers = await audio.loadTakes(encodeURIComponent(ORIGINAL_FILE)); }
  catch (e) { console.error(e); S.original.err = true; }
  renderSound();
}

// press-and-hold mic capture: the first recording replaces the file, later ones add takes
function bindHold(btn) {
  let cap = null, raf = 0, down = false, t0 = 0;
  const txt = btn.querySelector('.hold-txt'), idleTxt = txt.textContent;
  const meter = () => { btn.style.setProperty('--lvl', audio.micLevel().toFixed(3)); raf = requestAnimationFrame(meter); };
  btn.addEventListener('pointerdown', async e => {
    e.preventDefault(); if (down) return; down = true; t0 = performance.now();
    try {
      await ensureAudio(); await audio.ensureMic();
      if (!down) return;           // released while the permission prompt was up
      cap = audio.startCapture(); btn.classList.add('on'); txt.textContent = 'Say “huss”… then let go'; meter();
    } catch (err) { down = false; toast(err?.name === 'NotAllowedError' ? 'Microphone blocked — allow it in the address bar.' : (err?.message || 'Microphone unavailable.'), true); }
  });
  const up = async () => {
    if (!down) return; down = false;
    cancelAnimationFrame(raf); btn.style.setProperty('--lvl', 0); btn.classList.remove('on'); txt.textContent = idleTxt;
    if (!cap) return;
    const c = cap; cap = null;
    if (performance.now() - t0 < 250) { c.stop().catch(() => { }); toast('Hold it a bit longer while you speak.', true); return; }
    try {
      const buf = await c.stop();
      if (!S.voice || S.voice.buffers.length >= SET) S.voice = { buffers: [] };   // a 4th take starts a fresh set
      S.voice.buffers.push(buf); renderSound(); audio.play({ buffers: [buf] });
      const k = S.voice.buffers.length;
      toast(k < SET ? `Got huss ${k}. Hold again for huss ${k + 1}.` : 'Your huss huss huss is ready.');
    } catch (err) { toast(err.message || 'Could not record that.', true); }
  };
  btn.addEventListener('pointerup', up); btn.addEventListener('pointerleave', up); btn.addEventListener('pointercancel', up);
}

/* ================= camera + vision ================= */
async function createLandmarker() {
  const fs = await FilesetResolver.forVisionTasks(WASM);
  const opts = delegate => ({
    baseOptions: { modelAssetPath: MODEL, delegate }, runningMode: 'VIDEO', numPoses: 1,
    minPoseDetectionConfidence: 0.6, minPosePresenceConfidence: 0.6, minTrackingConfidence: 0.6,
  });
  try { return await PoseLandmarker.createFromOptions(fs, opts('GPU')); }
  catch (e) { console.warn('GPU delegate failed, using CPU', e); return await PoseLandmarker.createFromOptions(fs, opts('CPU')); }
}
async function start() {
  const btn = $('#startBtn'); btn.disabled = true; $('#startErr').textContent = '';
  try {
    setStatus('starting…');
    await ensureAudio();
    setStatus('asking for camera…');
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60, max: 60 } }, audio: false,
    });
    video.srcObject = stream; await video.play();
    setStatus('loading vision…'); btn.textContent = 'Loading vision…';
    landmarker = await createLandmarker();
    CONN = PoseLandmarker.POSE_CONNECTIONS.filter(c => c.start >= 11 && c.end >= 11 && !(c.start >= 17 && c.start <= 22) && !(c.end >= 17 && c.end <= 22));
    S.running = true;
    $('#startOverlay').classList.add('hidden'); $('#recBtn').disabled = false;
    if (S.original.err && !S.voice) toast(`No sound yet. Put the original huss audio in the app folder as “${ORIGINAL_FILE}” and reload, or hold “Hold to record your voice” three times to record your own.`, true);
    else toast('Locked in. Swipe an arm across your body: huss huss huss.');
  } catch (e) {
    console.error(e);
    $('#startErr').textContent = e?.name === 'NotAllowedError' ? 'Camera blocked — allow it in the address bar, then try again.'
      : e?.name === 'NotFoundError' ? 'No camera found.' : `Couldn't start: ${e?.message || e}`;
    btn.disabled = false; btn.textContent = 'Try again'; setStatus('camera off', 'warn');
  }
}
function setStatus(text, cls = '') { $('#statusText').textContent = text; $('#status').className = 'status ' + cls; }

function detect(now) {
  if (!S.running || video.readyState < 2 || video.currentTime === S.lastVT) return;
  S.lastVT = video.currentTime;
  const ts = Math.max(now, S.lastTs + 1); S.lastTs = ts;
  const res = landmarker.detectForVideo(video, ts);
  S.detN++;
  const lms = res.landmarks?.[0];
  if (!lms) {
    if (ts - S.lastSeen > 400 && S.pose) { S.pose = null; tracker.reset(); S.moves.forEach(m => m.det.reset()); }
    return;
  }
  S.lastSeen = ts;
  const pose = S.pose = tracker.update(lms, ts, video.videoWidth / video.videoHeight);
  if ([15, 16].some(w => pose.body[w].v > 0.15 && pose.body[w].inFrame)) S.handSeen = ts;
  if (S.teach?.phase === 'rec') S.teach.frames.push({ t: ts, f: Float32Array.from(pose.f), vis: Float32Array.from(pose.vis) });
  for (const m of S.moves) {
    if (!m.active) continue;
    const vals = m.kind === 'preset' ? m.preset.channels(pose.body) : modelValues(m.model, pose);
    const thr = m.hi * sensFactor(m.sens) * S.set.boost(ts);
    const { fired, level } = m.det.update(vals, ts, thr, m.timing, m.both);
    if (DEBUG) debugFrame(pose, vals, level, ts);
    if (fired != null && !S.teach) hit(m, fired, pose, ts);
  }
}

// ?debug: once a second, log why swipes were or weren't counted
const dbg = { t0: 0, n: 0, noWrist: 0, outFrame: 0, maxLevel: 0 };
function debugFrame(pose, vals, level, ts) {
  dbg.n++; dbg.maxLevel = Math.max(dbg.maxLevel, level);
  for (const w of [15, 16]) { if (pose.body[w].v <= 0.15) dbg.noWrist++; else if (!pose.body[w].inFrame) dbg.outFrame++; }
  if (ts - dbg.t0 > 1000) {
    console.log(`DBG frames=${dbg.n} cam=${video.videoWidth}x${video.videoHeight} wrist-hidden=${dbg.noWrist} wrist-outside=${dbg.outFrame} (of ${dbg.n * 2}) peak-speed=${dbg.maxLevel.toFixed(2)} (needs >1)`);
    Object.assign(dbg, { t0: ts, n: 0, noWrist: 0, outFrame: 0, maxLevel: 0 });
  }
}
function hit(m, ch, pose, t) {
  const idx = S.set.next(t);             // which huss of the set (null = arm drifting back after the 3rd)
  if (idx == null) return;
  const delay = idx > 0 ? EVEN_OUT_MS : 0;
  audio.play(activeSound(), idx, delay / 1000);   // sound first — everything else is cosmetic
  if (DEBUG) console.log(`HUSS ${idx + 1} t=${Math.round(t)} +${delay}ms audio=${audio.ctx?.state} takes=${activeSound().buffers.length}`);
  m.count++; if (m.countEl) m.countEl.textContent = m.count; flashLed(m);
  S.lastHit = t;
  const face = pose.img[0].v > 0.5 ? toCanvas(pose.img[0]) : null;
  // captions + zoom land with the sound
  setTimeout(() => {
    S.words = idx + 1; S.capT = performance.now(); S.zoomTarget = ZOOM[idx];
    if (face) S.zoomAt = face;   // punch in on the face
  }, delay);
}

/* ================= teach a move ================= */
async function teach(name) {
  const ov = $('#teachOverlay'), cnt = $('#teachCount'), msg = $('#teachMsg'), bar = $('#teachBar');
  S.teach = { phase: 'count', frames: [] };
  ov.classList.remove('hidden'); bar.style.width = '0%'; cnt.classList.remove('go-txt');
  msg.textContent = `get ready: ${name}`;
  for (const n of [3, 2, 1]) { cnt.textContent = n; audio.tick(false); await sleep(800); }
  S.teach.phase = 'rec'; cnt.textContent = 'GO'; cnt.classList.add('go-txt'); audio.tick(true);
  const T = 5000, t0 = performance.now();
  await new Promise(res => {
    const step = () => {
      const p = (performance.now() - t0) / T; bar.style.width = `${Math.min(100, p * 100)}%`;
      msg.textContent = S.pose ? 'do the move 3–5 times' : "I can't see you!";
      p >= 1 ? res() : requestAnimationFrame(step);
    };
    step();
  });
  const frames = S.teach.frames; S.teach = null; ov.classList.add('hidden');
  try {
    const model = learnMove(frames);
    S.moves.push(makeMove({
      id: `custom-${Date.now()}`, kind: 'custom', name, desc: describeModel(model), hi: model.hi, model,
      color: COLORS[S.moves.length % COLORS.length], timing: 'attack', both: model.both, active: true,
    }));
    save(); renderMoves();
    toast(`Learned “${name}” — caught ${model.reps} reps. Go!`);
  } catch (e) { toast(e.message, true); }
}

/* ================= rendering ================= */
// Reel look: just you, a small punch-in zoom per huss, and reel-style captions.
// The stick figure and the set dots only show in the preview, never in recordings.
const ZOOM = [1.04, 1.08, 1.13];
function toCanvas(p) {
  const v = S.view; if (!v || !p) return { x: cv.width / 2, y: cv.height / 2 };
  return { x: v.W - (v.ox + p.x * v.dw), y: v.oy + p.y * v.dh };   // mirrored, cover-cropped
}

function draw(now) {
  const W = cv.width, H = cv.height, g = ctx, preview = !S.rec;
  // zoom: snap in on each huss, ease back out once the set is over
  const setOver = now - S.capT > (S.words === SET ? 650 : S.set.gapMs);
  if (setOver) S.zoomTarget = 1;
  S.zoom += (S.zoomTarget - S.zoom) * (S.zoomTarget > S.zoom ? 0.55 : 0.12);

  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = '#0c0c0b'; g.fillRect(0, 0, W, H);
  g.save();
  if (S.zoom > 1.001) { const c = S.zoomAt || { x: W / 2, y: H * 0.4 }; g.translate(c.x, c.y); g.scale(S.zoom, S.zoom); g.translate(-c.x, -c.y); }
  if (S.running && video.videoWidth) {
    const vw = video.videoWidth, vh = video.videoHeight, s = Math.max(W / vw, H / vh);
    const dw = vw * s, dh = vh * s, ox = (W - dw) / 2, oy = (H - dh) / 2;
    S.view = { ox, oy, dw, dh, W };
    g.save(); g.translate(W, 0); g.scale(-1, 1); g.drawImage(video, ox, oy, dw, dh); g.restore();
  }
  if (preview && S.pose && now - S.lastSeen < 300) skeleton(g, S.pose.img, W);
  g.restore();
  captions(g, now, W, H);
  if (preview) dots(g, now, W);
}

function skeleton(g, img, W) {
  const P = i => toCanvas(img[i]);
  g.save(); g.lineCap = 'round'; g.lineJoin = 'round';
  g.strokeStyle = 'rgba(215,255,61,.75)'; g.lineWidth = W * 0.007;
  g.beginPath();
  for (const c of CONN) {
    if (img[c.start].v < 0.5 || img[c.end].v < 0.5) continue;
    const a = P(c.start), b = P(c.end); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
  }
  g.stroke();
  g.restore();
}

// "HUSS" -> "HUSS HUSS" -> "HUSS HUSS HUSS", then the punchline under it
function captions(g, now, W, H) {
  const n = S.words; if (!n) return;
  const age = now - S.capT, punch = n === SET && S.punch.trim();
  const hold = n === SET ? (punch ? 2400 : 1200) : S.set.gapMs;
  if (age > hold) return;
  const fade = Math.min(1, (hold - age) / 250), pop = Math.max(0, 1 - age / 140);
  const y = H * 0.76, text = Array(n).fill('HUSS').join(' ');
  g.save(); g.globalAlpha = fade; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  let size = W * 0.11;
  g.font = `800 ${size}px "Bricolage Grotesque", sans-serif`;
  const w = g.measureText(text).width; if (w > W * 0.9) { size *= W * 0.9 / w; g.font = `800 ${size}px "Bricolage Grotesque", sans-serif`; }
  g.save(); g.translate(W / 2, y); g.scale(1 + pop * 0.07, 1 + pop * 0.07);
  g.lineWidth = size * 0.16; g.strokeStyle = '#000'; g.strokeText(text, 0, 0);
  g.fillStyle = '#fff'; g.fillText(text, 0, 0);
  g.restore();
  if (punch && age > 180) {
    const ps = W * 0.068;
    g.globalAlpha = fade * Math.min(1, (age - 180) / 150);
    g.font = `600 ${ps}px "Bricolage Grotesque", sans-serif`;
    g.lineWidth = ps * 0.18; g.strokeStyle = '#000'; g.strokeText(punch, W / 2, y + size * 0.95);
    g.fillStyle = '#fff'; g.fillText(punch, W / 2, y + size * 0.95);
  }
  g.restore();
}

// three dots = where you are in "huss huss huss" (preview only)
function dots(g, now, W) {
  const fresh = now - S.lastHit < S.set.gapMs, filled = fresh ? S.set.filled : 0;
  const r = W * 0.02, gap = W * 0.07, cy = W * 0.05 + r;
  g.save(); g.lineWidth = W * 0.005;
  for (let i = 0; i < SET; i++) {
    const cx = W / 2 + (i - (SET - 1) / 2) * gap;
    g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2);
    if (i < filled) { g.fillStyle = '#d7ff3d'; g.fill(); } else { g.strokeStyle = 'rgba(255,255,255,.6)'; g.stroke(); }
  }
  g.restore();
}

/* ================= recording ================= */
async function toggleRec() {
  if (S.rec) { S.rec.mr.stop(); return; }
  if (!S.running || S.counting || S.teach) return;
  // 3-2-1 so you can get into position (the countdown itself isn't recorded)
  S.counting = true;
  const ov = $('#teachOverlay'), cnt = $('#teachCount');
  ov.classList.remove('hidden'); ov.classList.add('countdown'); cnt.classList.remove('go-txt'); $('#teachMsg').textContent = 'get in position';
  for (const n of [3, 2, 1]) { cnt.textContent = n; audio.tick(false); await sleep(700); }
  ov.classList.add('hidden'); ov.classList.remove('countdown'); S.counting = false;
  startRecording();
}
function startRecording() {
  const stream = new MediaStream([...cv.captureStream(60).getVideoTracks(), ...audio.recDest.stream.getAudioTracks()]);
  const mime = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    .find(t => MediaRecorder.isTypeSupported(t));
  const mr = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 8_000_000 } : {});
  const chunks = [];
  mr.ondataavailable = e => e.data.size && chunks.push(e.data);
  mr.onstop = () => {
    stream.getVideoTracks().forEach(t => t.stop());
    const type = mr.mimeType || mime || 'video/webm';
    const url = URL.createObjectURL(new Blob(chunks, { type }));
    const v = $('#clipVideo'); if (v.src) URL.revokeObjectURL(v.src); v.src = url;
    const dl = $('#clipDl'); dl.href = url; dl.download = `huss-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${type.includes('mp4') ? 'mp4' : 'webm'}`;
    S.rec = null; $('#recBtn').classList.remove('on'); $('#recLabel').textContent = 'REC'; $('#recBadge').classList.add('hidden');
    $('#clipDialog').showModal(); v.play().catch(() => { });
  };
  S.set.reset(); S.lastHit = -1e9; S.words = 0;
  mr.start(250);
  S.rec = { mr, t0: performance.now() };
  $('#recBtn').classList.add('on'); $('#recLabel').textContent = 'STOP'; $('#recBadge').classList.remove('hidden');
}

/* ================= layout ================= */
function fit() {
  const [aw, ah] = S.aspect.split(':').map(Number);
  const W = aw > ah ? 1280 : 720, H = aw > ah ? 720 : 1280;
  if (cv.width !== W) { cv.width = W; cv.height = H; }
  const box = $('#stage').getBoundingClientRect(), bw = box.width - 40, bh = box.height - 40, ar = aw / ah;
  let w = bw, h = bw / ar; if (h > bh) { h = bh; w = bh * ar; }
  Object.assign($('#frame').style, { width: `${Math.max(0, w)}px`, height: `${Math.max(0, h)}px` });
}
function bindAspect() {
  const seg = $('#aspectSeg');
  const sync = () => seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === S.aspect));
  seg.querySelectorAll('button').forEach(b => b.onclick = () => { S.aspect = b.dataset.v; sync(); save(); fit(); });
  sync();
}
function toast(text, err = false) {
  const t = $('#toast'); t.textContent = text; t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(S.toastT); S.toastT = setTimeout(() => t.className = 'toast' + (err ? ' err' : ''), err ? 4200 : 2800);
}

/* ================= main loop ================= */
function loop(now) {
  requestAnimationFrame(loop);
  try { detect(now); } catch (e) { console.error(e); }
  draw(now);
  // tell the user when the camera can't see what it needs (page overlay only, never in recordings)
  const hint = !S.running || S.teach ? '' : !S.pose ? 'Step into the picture'
    : now - S.handSeen > 2000 ? "Can't see your hands. Sit back so they stay in the picture" : '';
  const hEl = $('#hint'); if (hEl.textContent !== hint) { hEl.textContent = hint; hEl.classList.toggle('hidden', !hint); }
  if (now - S.fpsT > 1000) {
    S.fps = S.detN; S.detN = 0; S.fpsT = now;
    if (S.running) setStatus(S.pose ? `tracking · ${S.fps} fps` : 'step into frame', S.pose ? 'live' : 'warn');
  }
  if (S.rec) { const s = Math.floor((now - S.rec.t0) / 1000); $('#recTime').textContent = `${String(s / 60 | 0).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }
}

/* ================= boot ================= */
initState();
renderMoves();
renderSound();
bindAspect();
bindHold($('#holdBtn'));
$('#startBtn').onclick = start;
$('#recBtn').onclick = toggleRec;
$('#playBtn').onclick = async () => {   // preview the whole set: huss, huss, huss
  await ensureAudio();
  for (let i = 0; i < SET; i++) setTimeout(() => audio.play(activeSound(), i), i * 260);
};
$('#resetBtn').onclick = () => { S.voice = null; renderSound(); toast('Back to Huss Huss Huss.'); };
$('#teachBtn').onclick = () => {
  if (!S.running) { toast('Start the camera first.', true); return; }
  if (S.teach) return;
  $('#moveName').value = ''; $('#teachDialog').returnValue = ''; $('#teachDialog').showModal(); $('#moveName').focus();
};
$('#moveName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#teachDialog').close('go'); } });
$('#teachDialog').addEventListener('close', () => {
  if ($('#teachDialog').returnValue !== 'go') return;
  teach($('#moveName').value.trim() || `Move ${S.moves.filter(m => m.kind === 'custom').length + 1}`);
});
$('#clipClose').onclick = () => $('#clipDialog').close();
window.addEventListener('keydown', e => {
  if (e.target.closest('input, select, textarea, dialog')) return;
  if (e.key === 'r' || e.key === 'R') toggleRec();
});
window.addEventListener('resize', fit);
document.fonts?.load('100px Anton'); document.fonts?.load('800 100px "Bricolage Grotesque"'); document.fonts?.load('600 100px "Bricolage Grotesque"');
$('#punchIn').value = S.punch;
$('#punchIn').oninput = e => { S.punch = e.target.value; save(); };
fit();
requestAnimationFrame(loop);
