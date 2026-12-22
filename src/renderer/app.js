// NiceMoves - make animals dance by jogging a clip to the beat.
'use strict';

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const DPR = () => window.devicePixelRatio || 1;
const C = window.Curve;

// ---------------------------------------------------------------- settings
const SETTINGS_KEY = 'nm.settings';
const settings = Object.assign({
  smoothingMs: 60, writeMode: 'latch', stopReturn: true, blendPrev: true, click: false,
  speed: 1, lastDir: '', tool: 'draw', yFit: 'clip',
  export: { range: 'dance', frames: 'blend', fit: 'fit', fmt: 'mp4', audio: false },
  bounce: { every: 1, shape: 'smooth', start: 'A', times: 4 },
  midi: { jog: null, play: null, rec: null, jogMode: 'abs', sens: 1 }
}, safeJSON(localStorage.getItem(SETTINGS_KEY)) || {});
function safeJSON(s) { try { return JSON.parse(s); } catch (_) { return null; } }
settings.bounce.drift = Object.assign({ on: true, max: 10, seed: 1 }, settings.bounce.drift);
if (!(settings.bounce.times >= 1)) settings.bounce.times = 4;
function saveSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {} }

// ---------------------------------------------------------------- state
const S = {
  clip: null,      // { path, info, frames, fps, dur, bitmaps[], aspect }
  song: null,      // { path, buffer, peaks, dur }
  projectPath: null,
  dirty: false,
  takes: [{ name: 'Take 1', keys: [] }],
  active: 0,
  smoothingMs: settings.smoothingMs,
  range: { a: 0, b: 1 },
  bpm: 128, beatOffset: 0, beatsPerBar: 4,
  loop: { on: false, a: 0, b: 0 },
  mirror: false,
  inOut: { in: null, out: null }, // marks on the clip, seconds
  lock: false,    // keep every move between In and Out
  stops: [],      // extra stops between In and Out (clip seconds)
  stopOrder: 'seq', stopsBack: false, bounceSeed: 1,
  spill: null,    // how far drifting bounces may go past In/Out when locked, seconds {a, b}
  yView: null,    // custom up/down zoom of the curve lane {a, b}
  playhead: 0,
  playing: false,
  armed: false,
  jogTarget: 0,   // where the slider (or MIDI) asks the clip to be, seconds
  liveVal: 0,     // smoothed version shown live
  display: 0,     // clip position shown in the preview
  view: { t0: 0, pps: 20 },
  undo: [], redo: []
};
const activeTake = () => S.takes[S.active];
// The dance = what will be in the video. { a, b: from/to on the timeline, back: short glide back to the first
// position (s), kind: 'bounce' | 'hand', times: how often it plays }. A bounce already contains its repeats.
const dance = () => { const t = activeTake(); return t.dance && t.keys.length ? t.dance : null; };
const danceLen = d => d.kind === 'hand' ? d.times * (d.b - d.a) + (d.times - 1) * d.back : d.b - d.a;
const secs = v => v < 60 ? `${v.toFixed(1)} s` : fmtTime(v, 1);

// ---------------------------------------------------------------- small UI helpers
let toastTimer = 0;
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
function fmtTime(t, dec = 3) {
  if (!isFinite(t)) t = 0;
  const neg = t < 0; t = Math.abs(t);
  const m = Math.floor(t / 60), s = t - m * 60;
  return (neg ? '-' : '') + m + ':' + s.toFixed(dec).padStart(dec ? dec + 3 : 2, '0');
}
function segInit(id, value, onChange) {
  const el = $(id);
  const set = v => { [...el.querySelectorAll('button')].forEach(b => b.classList.toggle('on', b.dataset.v === String(v))); };
  el.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    set(b.dataset.v); onChange(b.dataset.v); b.blur();
  });
  set(value);
  return set;
}
function segValue(id) { const b = $(id).querySelector('button.on'); return b ? b.dataset.v : null; }
function show(id) { $(id).classList.remove('hidden'); }
function hide(id) { $(id).classList.add('hidden'); }
const anyDialogOpen = () => [...document.querySelectorAll('.overlay')].some(o => !o.classList.contains('hidden') && !o.classList.contains('panelMode'));
function dirOf(p) { return p ? p.replace(/[\\/][^\\/]*$/, '') : ''; }
function baseName(p) { return p ? p.replace(/^.*[\\/]/, '') : ''; }
function stem(p) { return baseName(p).replace(/\.[^.]*$/, ''); }
function sep(p) { return p && p.includes('\\') ? '\\' : '/'; }

function setDirty(d = true) {
  S.dirty = d;
  const name = S.projectPath ? stem(S.projectPath) : (S.clip ? stem(S.clip.path) : 'Untitled');
  nm.setTitle(`NiceMoves — ${name}${S.dirty ? ' •' : ''}`);
}

// ---------------------------------------------------------------- undo
const copyTake = t => ({ name: t.name, keys: t.keys, dance: t.dance ? { ...t.dance } : null });
function snapshot() { return { takes: S.takes.map(copyTake), active: S.active, inOut: { ...S.inOut }, stops: S.stops.slice(), spill: S.spill }; }
function pushUndo() { S.undo.push(snapshot()); if (S.undo.length > 80) S.undo.shift(); S.redo = []; }
function restore(snap) { S.takes = snap.takes.map(copyTake); S.active = clamp(snap.active, 0, S.takes.length - 1); S.spill = snap.spill || null; if (snap.inOut) { S.inOut = { ...snap.inOut }; } if (snap.stops) S.stops = snap.stops.slice(); resetReach(); refreshInOut(); refreshTakes(); setDirty(); syncJogToCurve(); }
function undo() { if (!S.undo.length) return toast('Nothing to undo'); S.redo.push(snapshot()); restore(S.undo.pop()); }
function redo() { if (!S.redo.length) return toast('Nothing to redo'); S.undo.push(snapshot()); restore(S.redo.pop()); }

// ---------------------------------------------------------------- curve cache
let curveCache = { keys: null, ms: -1, dur: -1, arr: null };
function songDur() {
  const dn = dance();
  if (S.song) return Math.max(S.song.dur, dn ? dn.b + dn.back : 0, rec.grab ? S.playhead + 5 : 0);
  const k = activeTake().keys;
  return Math.max(120, k.length ? k[k.length - 1][0] + 10 : 0, rec.grab ? S.playhead + 5 : 0);
}
function getCurve() {
  const keys = activeTake().keys, dur = songDur();
  if (curveCache.keys === keys && curveCache.ms === S.smoothingMs && curveCache.dur === dur) return curveCache.arr;
  curveCache = { keys, ms: S.smoothingMs, dur, arr: keys.length ? C.smooth(keys, dur, S.smoothingMs) : null };
  return curveCache.arr;
}
// what the height of the curve lane shows (clip seconds)
// the part of the clip moves are allowed in (In..Out when locked, else the whole clip)
function lockSpan() {
  if (!S.lock || S.inOut.in == null || S.inOut.out == null || !S.clip) return null;
  return { a: Math.min(S.inOut.in, S.inOut.out), b: Math.max(S.inOut.in, S.inOut.out) };
}
function lim(v) { const L = lockSpan(); return L ? clamp(v, L.a, L.b) : v; }
// Same limit for recorded moves (playback and export), with room for the drift of an Auto-bounce.
function limPlay(v) { const L = lockSpan(); return L ? clamp(v, L.a - (S.spill ? S.spill.a : 0), L.b + (S.spill ? S.spill.b : 0)) : v; }
function activeStops() {
  const L = lockSpan(); if (!L) return [];
  return S.stops.filter(v => v > L.a + 1e-6 && v < L.b - 1e-6).sort((a, b) => a - b);
}
// Live stops: each new move to the right may only reach the next stop (then the next, ..., then Out).
// With "stops going back too", each move to the left stops at a stop on the way down as well.
const reach = { dir: 0, raw: null, max: null, min: null, hiI: 0, loI: 0 };
function resetReach() { reach.dir = 0; reach.raw = null; reach.max = null; reach.min = null; reach.hiI = 0; reach.loI = 0; }
function pickStop(list, idxKey, ok) {
  const valid = list.filter(ok);
  if (!valid.length) return null;
  if (S.stopOrder === 'random') return valid[Math.floor(Math.random() * valid.length)];
  for (let n = 0; n < list.length; n++) { const v = list[(reach[idxKey] + n) % list.length]; if (ok(v)) { reach[idxKey] = (reach[idxKey] + n + 1) % list.length; return v; } }
  return null;
}
// raw = where the slider/MIDI asks to go (already inside In/Out). Returns where the clip may go.
function applyReach(raw) {
  const L = lockSpan(), stops = activeStops();
  if (!L || !stops.length) { reach.raw = raw; return raw; }
  const cur = S.jogTarget;
  if (reach.raw != null) {
    const dv = raw - reach.raw, thr = 0.5 / S.clip.fps;
    if (Math.abs(dv) > thr) {
      const dir = dv > 0 ? 1 : -1;
      if (dir !== reach.dir) {
        reach.dir = dir;
        if (dir > 0) { reach.min = null; reach.max = pickStop(stops.concat([L.b]), 'hiI', v => v > cur + 1e-6); }
        else { reach.max = null; reach.min = S.stopsBack ? pickStop(stops.slice().reverse().concat([L.a]), 'loI', v => v < cur - 1e-6) : null; }
      }
      reach.raw = raw;
    }
  } else reach.raw = raw;
  let v = raw;
  if (reach.max != null) v = Math.min(v, Math.max(reach.max, reach.dir > 0 ? cur : -Infinity));
  if (reach.min != null) v = Math.max(v, Math.min(reach.min, reach.dir < 0 ? cur : Infinity));
  return v;
}
function yRange() {
  if (!S.clip) return { a: 0, b: 1 };
  if (S.yView) return S.yView;
  if (settings.yFit === 'range') return S.range;
  return { a: 0, b: S.clip.dur };
}
function setKeys(keys) {
  const wasEmpty = !activeTake().keys.length;
  activeTake().keys = keys; setDirty();
  if (wasEmpty !== !keys.length) refreshTakes();
}

// ---------------------------------------------------------------- audio clock
const A = { ctx: null, gain: null, src: null, startCtx: 0, startSong: 0, speed: 1, looping: false, la: 0, lb: 0, playFrom: 0, span: null };
function ensureCtx() {
  if (!A.ctx) {
    A.ctx = new AudioContext({ latencyHint: 'interactive' });
    A.gain = A.ctx.createGain(); A.gain.connect(A.ctx.destination);
  }
  if (A.ctx.state === 'suspended') A.ctx.resume();
  return A.ctx;
}
const latency = () => A.ctx ? (A.ctx.outputLatency || 0) + (A.ctx.baseLatency || 0) : 0;
function wrap(t) {
  if (A.looping && t >= A.lb) return A.la + ((t - A.la) % (A.lb - A.la));
  return t;
}
// Song position in the raw audio stream (what is being sent to the speakers now)
function rawTime() { return wrap(A.startSong + Math.max(0, A.ctx.currentTime - A.startCtx) * A.speed); }
// Song position you are hearing right now (corrected for audio output delay)
function heardTime() { return wrap(A.startSong + Math.max(0, A.ctx.currentTime - A.startCtx - latency()) * A.speed); }

function startAudio(from) {
  const ctx = ensureCtx();
  stopAudioSource();
  A.speed = settings.speed;
  const lp = rec.grab ? null : A.span || (S.loop.on ? S.loop : null); // a span = watching the dance over and over
  A.looping = !!lp && lp.b - lp.a > 0.05 && from < lp.b;
  if (lp) { A.la = lp.a; A.lb = lp.b; }
  A.startSong = from;
  A.startCtx = ctx.currentTime + 0.03;
  if (S.song) {
    const src = ctx.createBufferSource();
    src.buffer = S.song.buffer;
    src.playbackRate.value = A.speed;
    if (A.looping) { src.loop = true; src.loopStart = A.la; src.loopEnd = A.lb; }
    src.connect(A.gain);
    src.start(A.startCtx, from);
    A.src = src;
  }
  clickState.last = -Infinity; clickState.prevRaw = from;
}
function stopAudioSource() { if (A.src) { try { A.src.stop(); } catch (_) {} A.src.disconnect(); A.src = null; } }

// metronome
const clickState = { last: -Infinity, prevRaw: 0 };
function scheduleClicks() {
  if (!settings.click || !S.playing) return;
  const raw = rawTime();
  if (raw < clickState.prevRaw - 0.05) clickState.last = -Infinity; // looped around
  clickState.prevRaw = raw;
  const beat = 60 / S.bpm;
  const ahead = 0.15 * A.speed;
  let k = Math.ceil((raw - S.beatOffset) / beat - 1e-6);
  for (;; k++) {
    const bt = S.beatOffset + k * beat;
    if (bt > raw + ahead) break;
    if (A.looping && bt >= A.lb) break;
    if (bt <= clickState.last + 1e-6) continue;
    clickState.last = bt;
    const when = A.ctx.currentTime + (bt - raw) / A.speed;
    const accent = ((k % S.beatsPerBar) + S.beatsPerBar) % S.beatsPerBar === 0;
    const o = A.ctx.createOscillator(), g = A.ctx.createGain();
    o.frequency.value = accent ? 1760 : 1180;
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(accent ? 0.5 : 0.3, when + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, when + 0.05);
    o.connect(g); g.connect(A.ctx.destination);
    o.start(when); o.stop(when + 0.06);
  }
}

// ---------------------------------------------------------------- transport
function play(span = null) {
  if (!S.clip) return toast('Load a video clip first');
  A.span = span;
  let from = span ? span.a : S.playhead;
  if (!span && !rec.grab && S.loop.on && (from < S.loop.a || from >= S.loop.b)) from = S.loop.a;
  if (from >= songDur() - 0.05) from = 0;
  A.playFrom = from;
  S.playing = true;
  rec.active = S.armed && !span;
  rec.segs = []; rec.cur = null; rec.prevT = from;
  resetReach();
  startAudio(from);
  updateTransportUI();
}
function stop() {
  if (!S.playing) return;
  const t = heardTime();
  stopAudioSource();
  S.playing = false;
  finishRecording(t);
  const home = settings.stopReturn || rec.grab || A.span;
  S.playhead = home ? A.playFrom : clamp(t, 0, songDur());
  rec.grab = null; A.span = null;
  if (home) syncJogToCurve();
  refreshDance();
  updateTransportUI();
}
function togglePlay() { S.playing ? stop() : play(); }
// Watch exactly what will be in the video, over and over.
function watchDance() {
  if (S.playing) { const was = A.span; stop(); if (was) return; }
  const d = dance(); if (!d) return toast('Make a dance first: ● and wiggle the slider, or ⇄ Auto-bounce');
  play({ a: d.a, b: d.b + d.back });
}
function toggleArm() {
  S.armed = !S.armed;
  if (S.playing) {
    if (S.armed) { rec.active = !A.span; }
    else { finishRecording(heardTime()); rec.active = false; }
  }
  updateTransportUI();
}
function seek(t) {
  t = clamp(t, 0, songDur());
  if (S.playing) {
    finishRecording(heardTime());
    rec.active = S.armed; rec.prevT = t;
    if (A.span && (t < A.span.a || t >= A.span.b)) A.span = null;
    A.playFrom = t;
    startAudio(t);
  } else {
    S.playhead = t;
    syncJogToCurve();
  }
}
function syncJogToCurve() {
  const c = getCurve();
  if (c) { S.jogTarget = S.liveVal = limPlay(C.sample(c, S.playhead)); }
}
function updateTransportUI() {
  $('bPlay').textContent = S.playing ? '■' : '▶';
  $('bRec').classList.toggle('on', S.armed);
  $('bLoop').classList.toggle('on', S.loop.on);
  $('recBadge').classList.toggle('show', S.armed);
  $('bWatch').textContent = S.playing && A.span ? '■ Stop' : '▶ Watch it';
}

// ---------------------------------------------------------------- recording
const rec = { active: false, cur: null, segs: [], prevT: 0, grab: null };
const input = { pointerDown: false, lastMidi: -1e9 };
const midiTouching = () => performance.now() - input.lastMidi < 300;
const touching = () => input.pointerDown || midiTouching();

function nowKeyTime() { return S.playing ? heardTime() : S.playhead; }
function engage(t) { rec.cur = { t0: t, keys: [[t, S.jogTarget]] }; }
function disengage(t) {
  if (!rec.cur) return;
  rec.cur.t1 = Math.max(t, rec.cur.t0);
  rec.segs.push(rec.cur); rec.cur = null;
}
// called whenever the slider / MIDI moves
function onJogInput() {
  if (!(S.playing && rec.active)) return;
  const t = heardTime();
  if (!rec.cur) {
    if (settings.writeMode === 'latch' || touching()) engage(t);
    return;
  }
  const last = rec.cur.keys[rec.cur.keys.length - 1];
  if (t <= last[0]) last[1] = S.jogTarget; else rec.cur.keys.push([t, S.jogTarget]);
}
// ● is on and nothing plays: moving the slider starts everything, letting go ends it.
const canGrab = () => S.armed && !S.playing && S.clip && !anyDialogOpen() && !bounceOpen();
function grabStart(how) {
  rec.grab = { how };
  play();
  rec.active = true;
  engage(A.playFrom);
  refreshDance();
}
function grabEnd(t) {
  if (!rec.grab || !S.playing) return;
  if (t != null && rec.cur) rec.cur.t1max = t;
  stop();
}
const GLIDE = 0.25; // seconds back to the first position when a hand-made dance repeats
function saveGrab() {
  const s = rec.segs[0]; rec.segs = [];
  if (!s) return;
  if (s.t1max != null) s.t1 = Math.min(s.t1, s.t1max);
  if (s.t1 - s.t0 < 0.2 || s.keys.length < 3) return toast('That was too short to keep. Hold the slider and keep moving.');
  pushUndo();
  const tk = activeTake(), old = dance(), first = s.keys[0][1], last = s.keys[s.keys.length - 1][1];
  const back = Math.abs(first - last) < 1 / S.clip.fps ? 0 : GLIDE, end = s.t1 + back;
  const keys = s.keys.filter(k => k[0] <= s.t1);
  for (let x = 0.01; x < back + 1e-9; x += 0.01) keys.push([s.t1 + x, last + (first - last) * (0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, x / back)))]);
  setKeys(C.replaceRange(withoutOld(tk.keys, old, s.t0, end), s.t0, end, keys));
  tk.dance = { a: s.t0, b: s.t1, back, kind: 'hand', times: old && old.kind === 'hand' ? old.times : 1 };
  refreshDance(); showDance();
  toast(`${secs(s.t1 - s.t0)} recorded. Grab the slider again to redo it.`, 3500);
}
// The other moves on the timeline, minus the dance that is being replaced. Without a song nothing else is worth keeping.
function withoutOld(keys, old, t0, t1) {
  if (!S.song) return [];
  return old && old.a < t1 && old.b + old.back > t0 ? C.eraseRange(keys, old.a, old.b + old.back) : keys;
}
function finishRecording(t) {
  disengage(t);
  if (rec.grab) return saveGrab();
  if (!rec.segs.length) return;
  pushUndo();
  let keys = activeTake().keys;
  let a = Infinity, b = -Infinity;
  for (const s of rec.segs) { keys = C.replaceRange(keys, s.t0, s.t1, s.keys); a = Math.min(a, s.t0); b = Math.max(b, s.t1); }
  rec.segs = [];
  setKeys(keys);
  // fixing a part of the dance keeps it whole; moves somewhere else become the new dance
  const tk = activeTake(), d = tk.dance;
  if (d && a <= d.b + 0.05 && b >= d.a - 0.05) { if (a < d.a || b > d.b) tk.dance = { ...d, a: Math.min(a, d.a), b: Math.max(b, d.b), back: b > d.b ? 0 : d.back }; }
  else if (b - a > 0.2) tk.dance = { a, b, back: 0, kind: 'hand', times: 1 };
  refreshDance();
}
function recTick(t) {
  if (!(S.playing && rec.active)) { rec.prevT = t; return; }
  const wrapped = t < rec.prevT - 0.05;
  if (wrapped) {
    // loop came around: keep this pass, start a new one at the loop start
    const was = !!rec.cur;
    disengage(A.lb);
    finishRecording(A.lb);
    if (was && (settings.writeMode === 'latch' || touching())) engage(A.la);
  }
  if (rec.cur && !rec.grab && settings.writeMode === 'touch' && !touching()) disengage(t);
  rec.prevT = t;
  if (rec.grab && rec.grab.how === 'midi' && performance.now() - input.lastMidi > 700) grabEnd(t - 0.6 * A.speed); // a fader can't say "let go"
}

// ---------------------------------------------------------------- clip loading
async function loadClip(p) {
  if (S.playing) stop();
  showBusy('Reading clip…', 0);
  const off = (() => { let fn = v => setBusy(null, v * 0.6); onVideoProgress = fn; return () => { onVideoProgress = null; }; })();
  try {
    const r = await nm.loadVideo(p);
    off();
    setBusy('Preparing preview frames…', 0.6);
    const bitmaps = new Array(r.frames);
    let done = 0;
    const loadOne = async i => {
      const img = new Image();
      img.src = r.urls[i];
      await img.decode();
      bitmaps[i] = await createImageBitmap(img);
      done++;
      if ((done & 15) === 0) setBusy(null, 0.6 + 0.4 * done / r.frames);
    };
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { while (next < r.frames) await loadOne(next++); }));
    if (S.clip) S.clip.bitmaps.forEach(b => b && b.close && b.close());
    const fps = r.info.fpsRational.num / r.info.fpsRational.den;
    S.clip = { path: p, info: r.info, frames: r.frames, fps, dur: Math.max(1 / fps, (r.frames - 1) / fps), bitmaps, aspect: bitmaps[0].width / bitmaps[0].height };
    const keepRange = S.range.b > S.range.a && S.range.b <= S.clip.dur + 1e-6 && S._keepRange;
    if (!keepRange) { S.range = { a: 0, b: S.clip.dur }; S.inOut = { in: null, out: null }; S.lock = false; S.stops = []; S.spill = null; }
    S.yView = null;
    S._keepRange = false;
    S.jogTarget = S.liveVal = clamp(S.jogTarget, 0, S.clip.dur);
    settings.lastDir = dirOf(p); saveSettings();
    updateInfo(); refreshInOut();
    $('dropHint').classList.add('hidden');
    setDirty(S.dirty);
    hideBusy();
    return true;
  } catch (e) {
    off(); hideBusy();
    await nm.ask({ type: 'error', message: 'Could not open this clip.', detail: String(e.message || e).slice(0, 900), buttons: ['OK'] });
    return false;
  }
}
let onVideoProgress = null;
nm.on('video:progress', v => { if (onVideoProgress) onVideoProgress(v); });

async function loadSong(p) {
  if (S.playing) stop();
  showBusy('Loading song…', 0.3);
  try {
    const bin = await nm.readBinary(p);
    const buffer = await ensureCtx().decodeAudioData(bin);
    S.song = { path: p, buffer, dur: buffer.duration, peaks: makePeaks(buffer) };
    settings.lastDir = dirOf(p); saveSettings();
    fitView();
    updateInfo();
    hideBusy();
    return true;
  } catch (e) {
    hideBusy();
    await nm.ask({ type: 'error', message: 'Could not open this song.', detail: String(e.message || e), buttons: ['OK'] });
    return false;
  }
}
const PEAK_RATE = 200;
function makePeaks(buf) {
  const n = Math.ceil(buf.duration * PEAK_RATE);
  const mn = new Float32Array(n), mx = new Float32Array(n);
  const chs = Math.min(2, buf.numberOfChannels);
  const data = []; for (let c = 0; c < chs; c++) data.push(buf.getChannelData(c));
  const per = buf.sampleRate / PEAK_RATE;
  for (let i = 0; i < n; i++) {
    let lo = 0, hi = 0;
    const s0 = Math.floor(i * per), s1 = Math.min(data[0].length, Math.floor((i + 1) * per));
    for (let s = s0; s < s1; s++) {
      let v = data[0][s]; if (chs > 1) v = (v + data[1][s]) * 0.5;
      if (v < lo) lo = v; if (v > hi) hi = v;
    }
    mn[i] = lo; mx[i] = hi;
  }
  return { mn, mx };
}
function updateInfo() {
  const parts = [];
  if (S.clip) { const i = S.clip.info; parts.push(`🎞 ${baseName(S.clip.path)} · ${i.width}×${i.height} · ${+S.clip.fps.toFixed(3)} fps · ${S.clip.frames} frames`); }
  if (S.song) parts.push(`🎵 ${baseName(S.song.path)} · ${fmtTime(S.song.dur, 0)}`);
  $('fileInfo').textContent = parts.join('    ');
  $('fileInfo').title = parts.join('\n');
}

// busy overlay
function showBusy(text, v, cancellable = false) { $('busyText').textContent = text; $('busyBar').style.width = (v * 100) + '%'; $('bBusyCancel').classList.toggle('hidden', !cancellable); show('busy'); }
function setBusy(text, v) { if (text) $('busyText').textContent = text; if (v != null) $('busyBar').style.width = (clamp(v, 0, 1) * 100) + '%'; }
function hideBusy() { hide('busy'); }

// ---------------------------------------------------------------- canvases
function fitCanvas(cv) {
  const r = cv.getBoundingClientRect(), d = DPR();
  const w = Math.max(1, Math.round(r.width * d)), h = Math.max(1, Math.round(r.height * d));
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  return { w, h, d, cssW: r.width, cssH: r.height };
}
const COL = { bg: '#0e161f', edge: '#2a3a4b', text: '#e9eef3', dim: '#8394a6', faint: '#3b4d60', blue: '#5ab4e8', gold: '#f2c14e', rec: '#ef6a5e', badge: '#0d151d' };

// preview ----
function drawPreview() {
  const wrapEl = $('previewWrap'), cv = $('preview');
  const W = wrapEl.clientWidth, H = wrapEl.clientHeight;
  if (!S.clip) { cv.style.width = '0px'; return; }
  let w = W, h = W / (16 / 9);
  if (h > H) { h = H; w = H * 16 / 9; }
  cv.style.width = w + 'px'; cv.style.height = h + 'px';
  const d = DPR(); const cw = Math.round(w * d), ch = Math.round(h * d);
  if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
  const g = cv.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, cw, ch);
  const c = S.clip;
  const p = clamp(S.display * c.fps, 0, c.frames - 1);
  // fit the clip into the 16:9 output frame (same as export "Fit")
  let iw = cw, ih = cw / c.aspect;
  if (ih > ch) { ih = ch; iw = ch * c.aspect; }
  const ix = (cw - iw) / 2, iy = (ch - ih) / 2;
  g.save();
  if (S.mirror) { g.translate(cw, 0); g.scale(-1, 1); }
  g.imageSmoothingQuality = 'high';
  if (settings.blendPrev) {
    const i0 = Math.floor(p), i1 = Math.min(c.frames - 1, i0 + 1), f = p - i0;
    g.drawImage(c.bitmaps[i0], ix, iy, iw, ih);
    if (f > 0.02 && i1 !== i0) { g.globalAlpha = f; g.drawImage(c.bitmaps[i1], ix, iy, iw, ih); g.globalAlpha = 1; }
  } else {
    g.drawImage(c.bitmaps[Math.round(p)], ix, iy, iw, ih);
  }
  g.restore();
  $('hud').textContent = `frame ${Math.round(p) + 1} / ${c.frames}   ·   ${S.display.toFixed(3)} s`;
}

// jog slider ----
const JOG_PAD = 18;
function drawJog() {
  const cv = $('jogCanvas'); const { w, h, d } = fitCanvas(cv);
  const g = cv.getContext('2d');
  const grd = g.createLinearGradient(0, 0, 0, h); grd.addColorStop(0, '#172330'); grd.addColorStop(1, '#0c131a');
  g.fillStyle = grd; g.fillRect(0, 0, w, h);
  g.strokeStyle = COL.edge; g.lineWidth = d; g.strokeRect(0.5 * d, 0.5 * d, w - d, h - d);
  if (!S.clip) return;
  const pad = JOG_PAD * d, tw = w - 2 * pad;
  const { a, b } = S.range, span = b - a;
  const xOf = v => pad + (v - a) / span * tw;
  // frame ticks
  const fps = S.clip.fps;
  const nFrames = span * fps;
  const stepF = nFrames <= 150 ? 1 : nFrames <= 600 ? 5 : Math.ceil(nFrames / 150);
  g.fillStyle = COL.faint;
  for (let f = Math.ceil(a * fps / stepF) * stepF; f <= b * fps + 1e-6; f += stepF) {
    const x = xOf(f / fps);
    const big = f % Math.round(fps) === 0;
    g.fillRect(Math.round(x), h - (big ? 18 : 10) * d, d, (big ? 18 : 10) * d);
  }
  // greyed out where moves aren't allowed
  const L = lockSpan();
  if (L) {
    g.fillStyle = 'rgba(5,9,13,.78)';
    const la = clamp(xOf(L.a), pad, w - pad), lb = clamp(xOf(L.b), pad, w - pad);
    g.fillRect(0, 0, la, h); g.fillRect(lb, 0, w - lb, h);
    // stops: the one you're heading for is bright
    for (const sv of activeStops()) {
      const x = xOf(sv); if (x < pad || x > w - pad) continue;
      const next = (reach.max != null && Math.abs(reach.max - sv) < 1e-6) || (reach.min != null && Math.abs(reach.min - sv) < 1e-6);
      g.fillStyle = next ? COL.gold : 'rgba(242,193,78,.45)';
      g.fillRect(Math.round(x) - d, 4 * d, (next ? 3 : 2) * d, h - 8 * d);
    }
    const capOut = reach.max != null && Math.abs(reach.max - L.b) < 1e-6;
    if (capOut) { g.fillStyle = COL.rec; g.fillRect(clamp(xOf(L.b), pad, w - pad) - d, 4 * d, 3 * d, h - 8 * d); }
  }
  // track groove
  g.fillStyle = COL.badge; g.fillRect(pad, h / 2 - 3 * d, tw, 6 * d);
  // target ghost
  const writing = !!rec.cur;
  const vx = xOf(clamp(S.display, a, b));
  const tx = xOf(clamp(S.jogTarget, a, b));
  if (Math.abs(tx - vx) > 2 * d) { g.fillStyle = 'rgba(90,180,232,.35)'; g.fillRect(tx - d, 8 * d, 2 * d, h - 16 * d); }
  // handle
  const out = S.display < a - 1e-6 || S.display > b + 1e-6;
  const hw = 14 * d;
  g.fillStyle = writing ? COL.rec : out ? COL.faint : COL.blue;
  roundRect(g, vx - hw / 2, 6 * d, hw, h - 12 * d, 4 * d); g.fill();
  g.fillStyle = 'rgba(255,255,255,.5)'; g.fillRect(vx - d / 2, 12 * d, d, h - 24 * d);
  if (S.armed && !bounceOpen()) {
    g.font = `${13 * d}px Segoe UI, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'top'; g.fillStyle = COL.rec;
    const msg = rec.grab && rec.cur ? `● ${secs(heardTime() - rec.cur.t0)}   let go to stop` : !S.playing ? '● Ready: starts when you move the slider, stops when you let go' : '';
    if (msg) { const mw = g.measureText(msg).width + 20 * d; g.fillStyle = COL.badge; roundRect(g, w / 2 - mw / 2, 2 * d, mw, 20 * d, 5 * d); g.fill(); g.fillStyle = COL.rec; g.fillText(msg, w / 2, 4 * d); }
  }
  // labels
  g.font = `${11 * d}px Segoe UI, sans-serif`; g.fillStyle = COL.dim; g.textBaseline = 'top';
  g.textAlign = 'left'; g.fillText(a.toFixed(2) + ' s', pad, 4 * d);
  g.textAlign = 'right'; g.fillText(b.toFixed(2) + ' s', w - pad, 4 * d);
}
function roundRect(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }

function jogFromEvent(e) {
  const cv = $('jogCanvas'), r = cv.getBoundingClientRect();
  const pos = clamp((e.clientX - r.left - JOG_PAD) / (r.width - 2 * JOG_PAD), 0, 1);
  S.jogTarget = applyReach(lim(S.range.a + pos * (S.range.b - S.range.a)));
  onJogInput();
}
(() => {
  const cv = $('jogCanvas');
  cv.addEventListener('pointerdown', e => {
    if (!S.clip || e.button !== 0) return;
    cv.setPointerCapture(e.pointerId); input.pointerDown = true; input.x0 = e.clientX; input.ready = canGrab();
    jogFromEvent(e); // starts writing if recording
  });
  cv.addEventListener('pointermove', e => {
    if (!input.pointerDown) return;
    if (input.ready && Math.abs(e.clientX - input.x0) > 2) { input.ready = false; grabStart('mouse'); }
    jogFromEvent(e);
  });
  const up = e => {
    if (!input.pointerDown) return;
    input.pointerDown = false; input.ready = false;
    if (rec.grab) return grabEnd();
    if (S.playing && rec.cur && settings.writeMode === 'touch') disengage(heardTime());
  };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
})();

// clip strip with range box ----
function drawClipBar() {
  const cv = $('clipCanvas'); const { w, h, d } = fitCanvas(cv);
  const g = cv.getContext('2d');
  g.fillStyle = COL.badge; g.fillRect(0, 0, w, h);
  if (!S.clip) { $('rangeInfo').textContent = ''; return; }
  const c = S.clip, tw = h * c.aspect, n = Math.max(1, Math.ceil(w / tw));
  for (let i = 0; i < n; i++) {
    const fi = Math.round((i + 0.5) / n * (c.frames - 1));
    g.drawImage(c.bitmaps[clamp(fi, 0, c.frames - 1)], i * tw, 0, tw, h);
  }
  const xOf = v => v / c.dur * w;
  const xa = xOf(S.range.a), xb = xOf(S.range.b);
  g.fillStyle = 'rgba(5,9,13,.68)'; g.fillRect(0, 0, xa, h); g.fillRect(xb, 0, w - xb, h);
  const LS = lockSpan();
  if (LS) {
    g.fillStyle = 'rgba(5,9,13,.45)'; g.fillRect(0, 0, xOf(LS.a), h); g.fillRect(xOf(LS.b), 0, w - xOf(LS.b), h);
    g.save(); g.strokeStyle = 'rgba(239,106,94,.6)'; g.lineWidth = d;
    const hatch = (x0, x1) => { g.save(); g.beginPath(); g.rect(x0, 0, x1 - x0, h); g.clip(); for (let x = x0 - h; x < x1; x += 7 * d) { g.beginPath(); g.moveTo(x, h); g.lineTo(x + h, 0); g.stroke(); } g.restore(); };
    hatch(0, xOf(LS.a)); hatch(xOf(LS.b), w); g.restore();
  }
  g.strokeStyle = COL.gold; g.lineWidth = 2 * d; g.strokeRect(xa + d, d, Math.max(2 * d, xb - xa - 2 * d), h - 2 * d);
  g.fillStyle = COL.gold; g.fillRect(xa, 0, 4 * d, h); g.fillRect(xb - 4 * d, 0, 4 * d, h);
  const mark = (v, col, left) => {
    if (v == null) return; const mx = xOf(v);
    g.fillStyle = col; g.fillRect(mx - d, 0, 2 * d, h);
    g.beginPath(); g.moveTo(mx, 0); g.lineTo(mx + (left ? 9 : -9) * d, 0); g.lineTo(mx, 9 * d); g.closePath(); g.fill();
    g.beginPath(); g.moveTo(mx, h); g.lineTo(mx + (left ? 9 : -9) * d, h); g.lineTo(mx, h - 9 * d); g.closePath(); g.fill();
  };
  if (bounceOpen() && settings.bounce.drift.on) { // glow around each mark: where the drift can land
    const sp = C.driftSpread(settings.bounce.drift.max), zone = (v, col) => { const z0 = xOf(Math.max(0, v - sp.before / c.fps)), z1 = xOf(Math.min(c.dur, v + sp.after / c.fps)); g.fillStyle = col; g.fillRect(z0, 0, Math.max(d, z1 - z0), h); };
    zone(parseFloat($('bnA').value) || 0, 'rgba(125,220,138,.4)'); zone(parseFloat($('bnB').value) || 0, 'rgba(239,106,94,.4)');
    if ($('bnStops').checked) for (const sv of S.stops) zone(sv, 'rgba(242,193,78,.4)');
  }
  mark(S.inOut.in, '#7ddc8a', true); mark(S.inOut.out, COL.rec, false);
  for (const sv of S.stops) { const sx = xOf(sv); g.fillStyle = COL.gold; g.fillRect(sx - d, 0, 2 * d, h); g.beginPath(); g.moveTo(sx - 6 * d, 0); g.lineTo(sx + 6 * d, 0); g.lineTo(sx, 8 * d); g.closePath(); g.fill(); g.beginPath(); g.moveTo(sx - 6 * d, h); g.lineTo(sx + 6 * d, h); g.lineTo(sx, h - 8 * d); g.closePath(); g.fill(); }
  const x = xOf(S.display);
  g.fillStyle = COL.blue; g.fillRect(x - d, 0, 2 * d, h);
  const fr = Math.round((S.range.b - S.range.a) * c.fps);
  $('rangeInfo').textContent = `${S.range.a.toFixed(2)} – ${S.range.b.toFixed(2)} s  (${(S.range.b - S.range.a).toFixed(2)} s, ${fr} frames)`;
}
function setRange(a, b, mark = true) {
  if (!S.clip) return;
  const minSpan = 2 / S.clip.fps;
  if (b - a < minSpan) b = a + minSpan;
  if (a < 0) { b -= a; a = 0; }
  if (b > S.clip.dur) { a -= b - S.clip.dur; b = S.clip.dur; }
  S.range = { a: Math.max(0, a), b: Math.min(S.clip.dur, b) };
  if (mark) setDirty();
}
function rangePreset(r) {
  if (!S.clip) return;
  if (r === 'all') return setRange(0, S.clip.dur);
  const len = Math.min(+r, S.clip.dur), c = S.display;
  setRange(c - len / 2, c + len / 2);
}
document.querySelectorAll('.rangeBtns button[data-r]').forEach(b => b.addEventListener('click', () => { rangePreset(b.dataset.r); b.blur(); }));
(() => {
  const cv = $('clipCanvas'); let drag = null;
  const tOf = e => { const r = cv.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * S.clip.dur; };
  const pxToT = px => px / cv.getBoundingClientRect().width * S.clip.dur;
  cv.addEventListener('pointerdown', e => {
    if (!S.clip) return;
    cv.setPointerCapture(e.pointerId);
    const t = tOf(e), tol = pxToT(7);
    const hit = markHit(t, tol);
    if (hit) {
      pushUndo();
      if (e.button === 2 || e.detail === 2) { if (hit.stop != null) { S.stops.splice(hit.stop, 1); afterStopsChange(); } drag = null; return; }
      drag = { mode: 'mark', hit }; return;
    }
    if (Math.abs(t - S.range.a) < tol) drag = { mode: 'a' };
    else if (Math.abs(t - S.range.b) < tol) drag = { mode: 'b' };
    else if (t > S.range.a && t < S.range.b) drag = { mode: 'move', off: t - S.range.a };
    else { const len = S.range.b - S.range.a; setRange(t - len / 2, t + len / 2); drag = { mode: 'move', off: len / 2 }; }
  });
  cv.addEventListener('pointermove', e => {
    if (!S.clip) return;
    const t = tOf(e), tol = pxToT(7);
    if (drag && drag.mode === 'mark') {
      const v = snapFrame(t);
      if (drag.hit.stop != null) S.stops[drag.hit.stop] = v;
      else {
        S.inOut[drag.hit.which] = v;
        if (bounceOpen()) $(drag.hit.which === 'in' ? 'bnA' : 'bnB').value = v.toFixed(3); // the open Auto-bounce follows
      }
      S.jogTarget = S.liveVal = v;
      afterStopsChange(); return;
    }
    if (!drag && markHit(t, tol)) { cv.style.cursor = 'ew-resize'; return; }
    if (!drag) { cv.style.cursor = (Math.abs(t - S.range.a) < tol || Math.abs(t - S.range.b) < tol) ? 'ew-resize' : (t > S.range.a && t < S.range.b ? 'grab' : 'pointer'); return; }
    const len = S.range.b - S.range.a;
    if (drag.mode === 'a') setRange(Math.min(t, S.range.b - 2 / S.clip.fps), S.range.b);
    else if (drag.mode === 'b') setRange(S.range.a, Math.max(t, S.range.a + 2 / S.clip.fps));
    else setRange(t - drag.off, t - drag.off + len);
  });
  const up = () => { if (drag && drag.mode === 'mark') syncJogToCurve(); drag = null; };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('contextmenu', e => e.preventDefault());
})();

// timeline ----
const RULER = 22, WAVE = 64;
function fitView() {
  const cv = $('tlCanvas'); const w = cv.getBoundingClientRect().width || 1000;
  S.view.t0 = 0; S.view.pps = (w - 20) / songDur();
}
function drawTimeline(t) {
  const cv = $('tlCanvas'); const { w, h, d } = fitCanvas(cv);
  const g = cv.getContext('2d');
  const pps = S.view.pps * d, t0 = S.view.t0;
  const X = tt => (tt - t0) * pps;
  const rH = RULER * d, wH = WAVE * d, cTop = rH + wH, cH = h - cTop;
  g.fillStyle = COL.bg; g.fillRect(0, 0, w, h);
  g.fillStyle = '#0a1118'; g.fillRect(0, 0, w, rH);
  const dur = songDur();
  g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(X(dur), 0, w, h);

  // loop region
  if (S.loop.b > S.loop.a) {
    g.fillStyle = S.loop.on ? 'rgba(242,193,78,.12)' : 'rgba(242,193,78,.05)';
    g.fillRect(X(S.loop.a), 0, X(S.loop.b) - X(S.loop.a), h);
    g.fillStyle = S.loop.on ? COL.gold : 'rgba(242,193,78,.4)';
    g.fillRect(X(S.loop.a), 0, X(S.loop.b) - X(S.loop.a), 4 * d);
  }

  // the dance: this, and nothing else, is what gets exported
  const dn = rec.grab ? null : dance(); // while recording a new one, the old one steps aside
  if (dn) {
    const xa = X(dn.a), xb = X(dn.b);
    g.fillStyle = 'rgba(61,240,216,.10)'; g.fillRect(xa, rH, xb - xa, h - rH);
    g.fillStyle = '#3df0d8'; g.fillRect(xa, rH, xb - xa, 3 * d); g.fillRect(xa, rH, 2 * d, h - rH); g.fillRect(xb - 2 * d, rH, 2 * d, h - rH);
    if (dn.kind === 'bounce') { g.fillStyle = 'rgba(61,240,216,.35)'; for (let i = 1; i < dn.times; i++) g.fillRect(xa + (xb - xa) * i / dn.times, rH, d, h - rH); }
  }

  // beat grid
  const beat = 60 / S.bpm, bar = beat * S.beatsPerBar;
  const beatPx = beat * pps;
  let stepBeats = 1;
  if (beatPx < 7 * d) stepBeats = S.beatsPerBar;
  while (stepBeats * beatPx < 7 * d) stepBeats *= 2;
  const kStart = Math.floor((t0 - S.beatOffset) / beat / stepBeats) * stepBeats;
  g.font = `${10.5 * d}px Segoe UI, sans-serif`; g.textBaseline = 'middle'; g.textAlign = 'left';
  let lastLabel = -1e9;
  for (let k = kStart; ; k += stepBeats) {
    const bt = S.beatOffset + k * beat; const x = X(bt);
    if (x > w) break; if (x < -2) continue;
    const isBar = ((k % S.beatsPerBar) + S.beatsPerBar) % S.beatsPerBar === 0;
    g.fillStyle = isBar ? 'rgba(131,148,166,.28)' : 'rgba(131,148,166,.10)';
    g.fillRect(Math.round(x), rH, d, h - rH);
    if (isBar && x - lastLabel > 34 * d) {
      g.fillStyle = COL.dim; g.fillText(String(Math.floor(k / S.beatsPerBar) + 1), x + 3 * d, rH / 2 + d);
      g.fillRect(Math.round(x), rH - 7 * d, d, 7 * d);
      lastLabel = x;
    }
  }

  // waveform
  g.fillStyle = 'rgba(0,0,0,.2)'; g.fillRect(0, rH, w, wH);
  if (S.song) {
    const { mn, mx } = S.song.peaks; const mid = rH + wH / 2, amp = wH / 2 - 3 * d;
    g.fillStyle = 'rgba(90,180,232,.55)';
    for (let x = 0; x < w; x += d) {
      const ta = t0 + x / pps, tb = t0 + (x + d) / pps;
      let i0 = Math.floor(ta * PEAK_RATE), i1 = Math.max(i0 + 1, Math.floor(tb * PEAK_RATE));
      if (i0 >= mn.length) break; if (i1 <= 0) continue;
      let lo = 0, hi = 0;
      for (let i = Math.max(0, i0); i < Math.min(mn.length, i1); i++) { if (mn[i] < lo) lo = mn[i]; if (mx[i] > hi) hi = mx[i]; }
      g.fillRect(x, mid - hi * amp, d, Math.max(d, (hi - lo) * amp));
    }
  } else {
    g.fillStyle = COL.faint; g.textAlign = 'center'; g.fillText('No song loaded', w / 2, rH + wH / 2);
  }
  if (dn) {
    const label = dn.kind === 'hand' && dn.times > 1 ? `Your video · ${secs(dn.b - dn.a)} × ${dn.times}` : `Your video · ${secs(danceLen(dn))}`; g.font = `600 ${12 * d}px Segoe UI, sans-serif`;
    const lw = g.measureText(label).width + 12 * d, lx = clamp(X(dn.a) + 6 * d, 4 * d, Math.max(4 * d, w - lw - 4 * d));
    if (X(dn.b) > 0 && X(dn.a) < w) { g.fillStyle = '#3df0d8'; roundRect(g, lx, rH + 8 * d, lw, 19 * d, 4 * d); g.fill(); g.fillStyle = '#10202a'; g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillText(label, lx + 6 * d, rH + 18 * d); }
    g.font = `${10.5 * d}px Segoe UI, sans-serif`;
  }
  g.fillStyle = COL.edge; g.fillRect(0, cTop, w, d);

  // curve lane
  if (S.clip) {
    const cd = S.clip.dur;
    const yr = yRange();
    const Y = v => cTop + cH - 6 * d - ((v - yr.a) / (yr.b - yr.a)) * (cH - 12 * d);
    g.save(); g.beginPath(); g.rect(0, cTop + d, w, cH - d); g.clip();
    g.fillStyle = 'rgba(90,180,232,.07)';
    g.fillRect(0, Y(S.range.b), w, Y(S.range.a) - Y(S.range.b));
    // frame lines when zoomed in far enough to see them
    const frPx = (cH - 12 * d) / ((yr.b - yr.a) * S.clip.fps);
    if (frPx > 5 * d) {
      g.fillStyle = 'rgba(131,148,166,.10)';
      for (let f = Math.ceil(yr.a * S.clip.fps); f <= yr.b * S.clip.fps; f++) g.fillRect(0, Math.round(Y(f / S.clip.fps)), w, d);
    }
    // In / Out marks
    const markLine = (v, col) => { if (v == null) return; g.fillStyle = col; for (let x = 0; x < w; x += 10 * d) g.fillRect(x, Math.round(Y(v)), 5 * d, d); };
    markLine(S.inOut.in, '#7ddc8a'); markLine(S.inOut.out, COL.rec);
    for (const sv of S.stops) markLine(sv, COL.gold);
    const LK = lockSpan();
    if (LK) { g.fillStyle = 'rgba(5,9,13,.45)'; g.fillRect(0, Y(yr.b) - 2 * d, w, Y(LK.b) - Y(yr.b) + 2 * d); g.fillRect(0, Y(LK.a), w, Y(yr.a) - Y(LK.a) + 8 * d); }
    const curve = getCurve();
    if (rec.grab && !S.song) { /* only the new moves, drawn below */ }
    else if (curve) {
      g.strokeStyle = COL.blue; g.lineWidth = 1.6 * d; g.beginPath();
      let first = true;
      for (let x = 0; x <= w; x += d) {
        const tt = t0 + x / pps; if (tt > dur) break;
        // show the full swing inside each pixel so fast moves stay visible when zoomed out
        const v = C.sample(curve, tt);
        if (first) { g.moveTo(x, Y(v)); first = false; } else g.lineTo(x, Y(v));
        if (pps < 400) {
          const span = 1 / pps; let lo = v, hi = v;
          for (let s = 0.002; s < span; s += 0.004) { const u = C.sample(curve, tt + s); if (u < lo) lo = u; if (u > hi) hi = u; }
          if (hi - lo > 1e-4) { g.lineTo(x, Y(lo)); g.lineTo(x, Y(hi)); g.lineTo(x, Y(v)); }
        }
      }
      g.stroke();
    } else {
      g.fillStyle = COL.dim; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('No moves yet: press ● and wiggle the big slider. Or try ⇄ Auto-bounce.', w / 2, cTop + cH / 2);
    }
    // what is being recorded right now
    const segs = rec.segs.concat(rec.cur ? [rec.cur] : []);
    g.strokeStyle = COL.rec; g.lineWidth = 2 * d;
    for (const s of segs) {
      if (!s.keys.length) continue;
      g.beginPath(); g.moveTo(X(s.keys[0][0]), Y(s.keys[0][1]));
      for (let i = 1; i < s.keys.length; i++) { g.lineTo(X(s.keys[i][0]), Y(s.keys[i - 1][1])); g.lineTo(X(s.keys[i][0]), Y(s.keys[i][1])); }
      const end = s.t1 != null ? s.t1 : t;
      g.lineTo(X(end), Y(s.keys[s.keys.length - 1][1]));
      g.stroke();
    }
    // where the big slider is right now: a line at that frame's height, with a dot at the playhead
    const sy = Math.round(Y(S.display)), spx = X(t);
    g.fillStyle = 'rgba(90,180,232,.55)';
    for (let x = 0; x < w; x += 6 * d) g.fillRect(x, sy, 3 * d, d);
    g.fillStyle = rec.cur ? COL.rec : COL.blue;
    g.beginPath(); g.arc(spx, sy, 5 * d, 0, Math.PI * 2); g.fill();
    g.strokeStyle = '#fff'; g.lineWidth = 1.5 * d; g.stroke();
    g.textAlign = 'right'; g.textBaseline = 'bottom'; g.fillStyle = COL.blue;
    g.fillText('slider · frame ' + (Math.round(S.display * S.clip.fps) + 1), w - 6 * d, sy - 3 * d);
    g.restore();
    g.fillStyle = COL.dim; g.textAlign = 'left'; g.textBaseline = 'top';
    g.fillText(yr.b.toFixed(3) + ' s', 5 * d, cTop + 4 * d);
    g.textBaseline = 'bottom'; g.fillText(yr.a.toFixed(3) + ' s', 5 * d, h - 3 * d);
  }

  // playhead
  const px = X(t);
  g.fillStyle = S.playing && rec.active ? COL.rec : '#fff';
  g.fillRect(Math.round(px) - d / 2, 0, d * 1.5, h);
  g.beginPath(); g.moveTo(px - 6 * d, 0); g.lineTo(px + 6 * d, 0); g.lineTo(px, 8 * d); g.closePath(); g.fill();
}

(() => {
  const cv = $('tlCanvas'); let drag = null;
  const pos = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height }; };
  const tAt = x => S.view.t0 + x / S.view.pps;
  const snapBeat = t => { const beat = 60 / S.bpm; return S.beatOffset + Math.round((t - S.beatOffset) / beat) * beat; };
  const vRaw = (y, h) => { const cTop = RULER + WAVE, cH = h - cTop, yr = yRange(); return clamp(yr.a + (cTop + cH - 6 - y) / (cH - 12) * (yr.b - yr.a), 0, S.clip.dur); };
  const yOf = (v, h) => { const cTop = RULER + WAVE, cH = h - cTop, yr = yRange(); return cTop + cH - 6 - (v - yr.a) / (yr.b - yr.a) * (cH - 12); };
  // which In/Out line (if any) is under the mouse in the curve lane
  const markAt = (y, h) => {
    if (!S.clip || y < RULER + WAVE) return null;
    let best = null, bd = 6;
    for (const which of ['in', 'out']) {
      const v = S.inOut[which]; if (v == null) continue;
      const dd = Math.abs(yOf(v, h) - y); if (dd < bd) { bd = dd; best = which; }
    }
    S.stops.forEach((v, i) => { const dd = Math.abs(yOf(v, h) - y); if (dd < bd) { bd = dd; best = 'stop' + i; } });
    return best;
  };
  const vAt = (y, h) => { const cTop = RULER + WAVE, cH = h - cTop, yr = yRange(); return lim(clamp(yr.a + (cTop + cH - 6 - y) / (cH - 12) * (yr.b - yr.a), 0, S.clip.dur)); };

  cv.addEventListener('pointerdown', e => {
    const p = pos(e); cv.setPointerCapture(e.pointerId);
    const t = clamp(tAt(p.x), 0, songDur());
    if (e.button === 1) { drag = { mode: 'pan', x: p.x, t0: S.view.t0 }; return; }
    if (p.y < RULER) { drag = { mode: 'ruler', x: p.x, t, alt: e.altKey }; return; }
    if (p.y < RULER + WAVE || !S.clip) { drag = { mode: 'scrub' }; seek(t); return; }
    // dragging an In/Out line: moves the mark and stretches the moves with it
    const mk = !S.playing && markAt(p.y, p.h);
    if (mk && mk.startsWith('stop')) { pushUndo(); drag = { mode: 'stopline', i: +mk.slice(4) }; return; }
    if (mk) {
      pushUndo();
      const L = S.loop.on && S.loop.b > S.loop.a ? { a: S.loop.a, b: S.loop.b } : null;
      drag = { mode: 'mark', which: mk, other: mk === 'in' ? 'out' : 'in', start: S.inOut[mk], keys0: activeTake().keys, span: L };
      return;
    }
    // curve lane: draw / erase
    if (S.playing) { drag = { mode: 'scrub' }; seek(t); return; }
    pushUndo();
    drag = { mode: settings.tool, lastT: t, lastV: vAt(p.y, p.h) };
    S.playhead = t;
    if (settings.tool === 'draw') S.jogTarget = S.liveVal = drag.lastV;
    if (settings.tool === 'draw') setKeys(C.replaceRange(activeTake().keys, t, t, [[t, drag.lastV]]));
  });
  cv.addEventListener('pointermove', e => {
    const p = pos(e);
    if (!drag) {
      if (markAt(p.y, p.h)) { cv.style.cursor = 'ns-resize'; return; }
      cv.style.cursor = p.y < RULER ? 'col-resize' : p.y < RULER + WAVE ? 'text' : (settings.tool === 'draw' ? 'crosshair' : 'cell');
      return;
    }
    const t = clamp(tAt(p.x), 0, songDur());
    if (drag.mode === 'pan') { S.view.t0 = Math.max(0, drag.t0 - (p.x - drag.x) / S.view.pps); return; }
    if (drag.mode === 'scrub') { if (!S.playing) seek(t); return; }
    if (drag.mode === 'stopline') {
      S.stops[drag.i] = snapFrame(vRaw(p.y, p.h)); S.jogTarget = S.liveVal = S.stops[drag.i];
      afterStopsChange(); return;
    }
    if (drag.mode === 'mark') {
      const nv = snapFrame(vRaw(p.y, p.h));
      S.inOut[drag.which] = nv;
      const o = S.inOut[drag.other];
      if (bounceOpen()) {
        // the bounce panel is open: just move its A/B and rebuild the bounce
        $(drag.which === 'in' ? 'bnA' : 'bnB').value = nv.toFixed(3);
        applyBouncePreview();
      } else if (o != null && Math.abs(drag.start - o) > 1e-6) {
        // stretch: the other line stays put, everything scales around it
        const f = (nv - o) / (drag.start - o);
        const sp = drag.span;
        setKeys(drag.keys0.map(k => (sp && (k[0] < sp.a || k[0] > sp.b)) ? k : [k[0], clamp(o + (k[1] - o) * f, 0, S.clip.dur)]));
      }
      S.jogTarget = S.liveVal = nv;
      refreshInOut(); setDirty();
      return;
    }
    if (drag.mode === 'ruler') {
      if (Math.abs(p.x - drag.x) > 4) {
        let a = Math.min(drag.t, t), b = Math.max(drag.t, t);
        if (!e.altKey) { a = snapBeat(a); b = snapBeat(b); }
        if (b - a > 0.05) { S.loop.a = Math.max(0, a); S.loop.b = Math.min(songDur(), b); S.loop.on = true; drag.moved = true; updateTransportUI(); setDirty(); }
      }
      return;
    }
    const v = vAt(p.y, p.h);
    const ta = Math.min(drag.lastT, t), tb = Math.max(drag.lastT, t);
    if (drag.mode === 'draw') {
      const keys = [], steps = Math.max(1, Math.ceil((tb - ta) / 0.005));
      const va = drag.lastT <= t ? drag.lastV : v, vb = drag.lastT <= t ? v : drag.lastV;
      for (let i = 0; i <= steps; i++) keys.push([ta + (tb - ta) * i / steps, va + (vb - va) * i / steps]);
      setKeys(C.replaceRange(activeTake().keys, ta, tb, keys));
    } else {
      setKeys(C.eraseRange(activeTake().keys, ta, tb));
    }
    drag.lastT = t; drag.lastV = v;
    S.playhead = t;
    if (drag.mode === 'draw') S.jogTarget = S.liveVal = v; else syncJogToCurve();
  });
  const up = e => {
    if (drag && (drag.mode === 'mark' || drag.mode === 'stopline')) { S.stops.sort((a, b) => a - b); syncJogToCurve(); }
    if (drag && drag.mode === 'ruler' && !drag.moved) seek(clamp(tAt(pos(e).x), 0, songDur()));
    drag = null;
  };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('wheel', e => {
    e.preventDefault();
    const p = pos(e);
    if (e.shiftKey && S.clip && p.y > RULER + WAVE) {
      const yr = yRange(), v = vAt(p.y, p.h);
      const f = Math.exp(e.deltaY * 0.0015);
      let span = clamp((yr.b - yr.a) * f, 3 / S.clip.fps, S.clip.dur);
      let a = v - (v - yr.a) / (yr.b - yr.a) * span;
      a = clamp(a, 0, S.clip.dur - span);
      S.yView = { a, b: a + span };
      return;
    }
    if (e.ctrlKey) {
      const t = tAt(p.x);
      const f = Math.exp(-e.deltaY * 0.0015);
      S.view.pps = clamp(S.view.pps * f, (p.w - 20) / Math.max(10, songDur()) * 0.5, 3000);
      S.view.t0 = Math.max(0, t - p.x / S.view.pps);
    } else {
      const dlt = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      S.view.t0 = clamp(S.view.t0 + dlt / S.view.pps, 0, Math.max(0, songDur() - 1));
    }
  }, { passive: false });
})();

// ---------------------------------------------------------------- main loop
let lastFrame = performance.now();
function tick(now) {
  const dt = Math.min(0.1, (now - lastFrame) / 1000); lastFrame = now;
  let t = S.playhead;
  if (S.playing) {
    t = heardTime();
    recTick(t);
    if (!A.looping && t >= songDur()) { stop(); t = S.playhead; }
    else S.playhead = t;
    scheduleClicks();
  }
  // live smoothing of the slider (what you see while performing)
  const tau = S.smoothingMs / 3000;
  S.liveVal = tau > 0 ? S.liveVal + (S.jogTarget - S.liveVal) * (1 - Math.exp(-dt / tau)) : S.jogTarget;
  const curve = getCurve();
  if (S.playing && curve && !rec.cur && !touching()) {
    S.display = limPlay(C.sample(curve, t));
    S.jogTarget = S.liveVal = S.display;
  } else {
    S.display = S.liveVal;
  }
  if (S.clip) S.display = limPlay(clamp(S.display, 0, S.clip.dur));

  // keep the playhead in view while playing
  if (S.playing) {
    const vis = $('tlCanvas').clientWidth / S.view.pps;
    if (t > S.view.t0 + vis * 0.92 || t < S.view.t0) S.view.t0 = Math.max(0, t - vis * 0.08);
  }
  drawPreview(); drawJog(); drawClipBar(); drawTimeline(t);
  $('timeDisp').textContent = fmtTime(t);
  const beat = 60 / S.bpm, bi = Math.floor((t - S.beatOffset) / beat + 1e-6);
  $('barDisp').textContent = `bar ${Math.floor(bi / S.beatsPerBar) + 1} · beat ${((bi % S.beatsPerBar) + S.beatsPerBar) % S.beatsPerBar + 1}`;
  $('recBadge').classList.toggle('writing', !!rec.cur);
  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- In / Out marks, big editor
function snapFrame(v) { return S.clip ? clamp(Math.round(v * S.clip.fps) / S.clip.fps, 0, S.clip.dur) : v; }
function refreshInOut() {
  $('bLock').classList.toggle('on', S.lock);
  $('bStop').textContent = S.stops.length ? `◆ Stops: ${S.stops.length}` : '◆ Add stop';
  $('stopOpts').classList.toggle('hidden', !S.stops.length);
  $('stopsBack').checked = S.stopsBack;
  [...$('stopOrderSel').querySelectorAll('button')].forEach(b => b.classList.toggle('on', b.dataset.v === S.stopOrder));
  [...$('bnOrderSel').querySelectorAll('button')].forEach(b => b.classList.toggle('on', b.dataset.v === S.stopOrder));
  $('bnBack').checked = S.stopsBack;
  $('bnShuffle').classList.toggle('hidden', S.stopOrder !== 'random');
  const f = v => v == null ? '—' : `${v.toFixed(3)} s (frame ${Math.round(v * S.clip.fps) + 1})`;
  $('inOutInfo').textContent = S.clip && (S.inOut.in != null || S.inOut.out != null) ? `In ${f(S.inOut.in)} · Out ${f(S.inOut.out)}` : '';
}
function markIn() {
  if (!S.clip) return;
  S.inOut.in = snapFrame(S.display); setDirty(); refreshInOut();
  if (bounceOpen()) { $('bnA').value = S.inOut.in.toFixed(3); applyBouncePreview(); }
}
function markOut() {
  if (!S.clip) return;
  S.inOut.out = snapFrame(S.display); setDirty(); refreshInOut();
  if (bounceOpen()) { $('bnB').value = S.inOut.out.toFixed(3); applyBouncePreview(); }
}
$('bMarkIn').onclick = e => { e.target.blur(); markIn(); };
$('bMarkOut').onclick = e => { e.target.blur(); markOut(); };
$('bClearInOut').onclick = e => { e.target.blur(); pushUndo(); S.inOut = { in: null, out: null }; S.stops = []; S.lock = false; S.spill = null; afterStopsChange(); };
// which In/Out/stop marker is at clip time t (within tol)
function markHit(t, tol) {
  let best = null, bd = tol;
  S.stops.forEach((v, i) => { const dd = Math.abs(v - t); if (dd < bd) { bd = dd; best = { stop: i }; } });
  for (const which of ['in', 'out']) { const v = S.inOut[which]; if (v != null && Math.abs(v - t) < bd) { bd = Math.abs(v - t); best = { which }; } }
  return best;
}
function afterStopsChange() { resetReach(); refreshInOut(); setDirty(); if (bounceOpen()) { refreshBounceStops(); applyBouncePreview(); } }
// The Stops part of the Auto-bounce panel. The first stop you add is used right away, also while the panel is open.
let bounceHadStops = false;
function refreshBounceStops(opening = false) {
  const has = S.stops.length > 0;
  $('bnStopsRow').classList.toggle('hidden', !has); $('bnStopsLabel').classList.toggle('hidden', !has);
  if (opening || has !== bounceHadStops) $('bnStops').checked = has;
  bounceHadStops = has;
}
function toggleStop() {
  if (!S.clip) return;
  const v = snapFrame(S.display), tol = 0.5 / S.clip.fps;
  const i = S.stops.findIndex(x => Math.abs(x - v) < tol);
  pushUndo();
  if (i >= 0) { S.stops.splice(i, 1); toast('Stop removed'); }
  else {
    if (S.stops.length >= 3) { S.undo.pop(); return toast('Up to 3 stops. Remove one first (press S on it, or double-click it on the clip strip).'); }
    S.stops.push(v); S.stops.sort((a, b) => a - b);
    toast(S.lock ? 'Stop added' : 'Stop added. Turn on 🔒 Keep within In/Out to use it while dragging.');
  }
  afterStopsChange();
}
$('bStop').onclick = e => { e.target.blur(); toggleStop(); };
segInit('stopOrderSel', S.stopOrder, v => { S.stopOrder = v; afterStopsChange(); });
$('stopsBack').onchange = e => { S.stopsBack = e.target.checked; e.target.blur(); afterStopsChange(); };
function toggleLock() {
  if (!S.lock && (S.inOut.in == null || S.inOut.out == null)) return toast('Mark an In and an Out first (I and O)');
  S.lock = !S.lock; resetReach(); setDirty(); refreshInOut();
  if (S.lock) { S.jogTarget = S.liveVal = lim(S.jogTarget); toast('Moves stay between In and Out (also in playback and export)'); }
}
$('bLock').onclick = e => { e.target.blur(); toggleLock(); };
$('bLoopFromRange').onclick = e => {
  e.target.blur();
  if (!S.clip) return;
  const len = S.range.b - S.range.a;
  const a = clamp(S.playhead, 0, Math.max(0, songDur() - len));
  S.loop = { on: true, a, b: a + len };
  if (S.playing) seek(heardTime());
  updateTransportUI(); setDirty();
  toast(`Loop: ${len.toFixed(2)} s from ${fmtTime(a, 2)}`);
};
$('bInOutRange').onclick = e => {
  e.target.blur();
  if (S.inOut.in == null || S.inOut.out == null) return toast('Mark an In and an Out first (I and O)');
  setRange(Math.min(S.inOut.in, S.inOut.out), Math.max(S.inOut.in, S.inOut.out));
};
function toggleBig() {
  document.body.classList.toggle('big');
  toast(document.body.classList.contains('big') ? 'Big editor: Shift + wheel zooms up/down, Ctrl + wheel zooms left/right. F to go back.' : 'Normal view', 2200);
}
$('bBig').onclick = e => { e.target.blur(); toggleBig(); };
const setYFitUI = segInit('yFitSel', settings.yFit, v => { settings.yFit = v; S.yView = null; saveSettings(); });

// ---------------------------------------------------------------- reset
// Back to a clean start with the same clip (and song): no moves, no loop, no marks.
function resetEverything() {
  if (!S.clip && !activeTake().keys.length) return;
  if (bounceOpen()) closeBounce(false);
  if (S.playing) stop();
  pushUndo();
  S.takes = [{ name: 'Take 1', keys: [] }]; S.active = 0;
  S.loop = { on: false, a: 0, b: 0 };
  S.inOut = { in: null, out: null }; S.lock = false; S.stops = []; S.spill = null; resetReach();
  if (S.clip) S.range = { a: 0, b: S.clip.dur };
  S.yView = null;
  S.playhead = 0; S.jogTarget = S.liveVal = 0;
  S.armed = false;
  refreshTakes(); refreshInOut(); updateTransportUI(); fitView(); setDirty();
  toast('Reset: same clip, clean slate. Ctrl+Z brings it all back.');
}
$('bReset').onclick = e => { e.target.blur(); resetEverything(); };

// ---------------------------------------------------------------- takes
function refreshTakes() {
  const sel = $('takeSel'); sel.innerHTML = '';
  S.takes.forEach((tk, i) => { const o = document.createElement('option'); o.value = i; o.textContent = tk.name + (tk.keys.length ? '' : '  (empty)'); sel.appendChild(o); });
  sel.value = S.active;
  refreshDance();
}
// the bar above the timeline: what the video will be
function refreshDance() {
  const d = dance();
  $('danceBar').classList.toggle('empty', !d);
  $('danceInfo').textContent = rec.grab ? 'Recording… let go of the slider to stop.' : !d ? 'Your video: nothing yet. Press ● and wiggle the big slider, or use ⇄ Auto-bounce.'
    : d.kind === 'bounce' ? `Your video: ${d.times === 1 ? '1 time' : d.times + ' times'} = ${secs(danceLen(d))}` : `Your video: ${secs(danceLen(d))}`;
  $('danceTimes').classList.toggle('hidden', !d || d.kind !== 'hand');
  $('danceN').textContent = d ? d.times : 1;
  $('bDanceExport').textContent = d ? `Export ${secs(danceLen(d))}…` : 'Export…';
}
function setDanceTimes(n) {
  const d = dance(); if (!d) return;
  pushUndo(); activeTake().dance = { ...d, times: clamp(n, 1, 99) }; setDirty(); refreshDance();
}
$('danceLess').onclick = e => { e.target.blur(); setDanceTimes(dance().times - 1); };
$('danceMore').onclick = e => { e.target.blur(); setDanceTimes(dance().times + 1); };
$('bWatch').onclick = e => { e.target.blur(); watchDance(); };
$('bDanceExport').onclick = e => { e.target.blur(); openExport(); };
// zoom the timeline so the dance is easy to see
function showDance() {
  const d = dance(); if (!d) return;
  const w = $('tlCanvas').clientWidth || 1000, vis = w / S.view.pps, len = d.b + d.back - d.a;
  if (d.a >= S.view.t0 && d.b + d.back <= S.view.t0 + vis && len > vis * 0.25) return;
  S.view.pps = w / (len * 1.12); S.view.t0 = Math.max(0, d.a - len * 0.04);
}
$('takeSel').addEventListener('change', e => { finishIfRecording(); S.active = +e.target.value; refreshDance(); setDirty(); syncJogToCurve(); e.target.blur(); });
function finishIfRecording() { if (S.playing) stop(); }
function nextTakeName() { let n = S.takes.length + 1; while (S.takes.some(t => t.name === 'Take ' + n)) n++; return 'Take ' + n; }
$('bTakeNew').onclick = () => { finishIfRecording(); pushUndo(); S.takes.push({ name: nextTakeName(), keys: [] }); S.active = S.takes.length - 1; refreshTakes(); setDirty(); };
$('bTakeDup').onclick = () => { finishIfRecording(); pushUndo(); const tk = activeTake(); S.takes.push({ ...copyTake(tk), name: tk.name + ' copy' }); S.active = S.takes.length - 1; refreshTakes(); setDirty(); };
$('bTakeDel').onclick = async () => {
  finishIfRecording();
  if (activeTake().keys.length) {
    const r = await nm.ask({ message: `Delete "${activeTake().name}"?`, detail: 'You can undo this with Ctrl+Z.', buttons: ['Delete', 'Cancel'] });
    if (r !== 0) return;
  }
  pushUndo();
  S.takes.splice(S.active, 1);
  if (!S.takes.length) S.takes.push({ name: 'Take 1', keys: [] });
  S.active = clamp(S.active, 0, S.takes.length - 1); refreshTakes(); setDirty();
};
$('bTakeRen').onclick = () => {
  $('nameInput').value = activeTake().name; show('dlgName'); $('nameInput').focus(); $('nameInput').select();
};
function closeName(ok) {
  if (ok) { const v = $('nameInput').value.trim(); if (v) { pushUndo(); activeTake().name = v; refreshTakes(); setDirty(); } }
  hide('dlgName');
}
$('bNameOk').onclick = () => closeName(true);
$('bNameCancel').onclick = () => closeName(false);
$('nameInput').addEventListener('keydown', e => { if (e.key === 'Enter') closeName(true); if (e.key === 'Escape') closeName(false); });

// ---------------------------------------------------------------- side panel controls
function refreshControls() {
  $('smooth').value = S.smoothingMs; $('smoothVal').textContent = S.smoothingMs + ' ms';
  $('bpm').value = S.bpm;
  $('stopReturn').checked = settings.stopReturn;
  $('click').checked = settings.click;
  $('blendPrev').checked = settings.blendPrev;
  $('mirror').checked = S.mirror;
}
$('smooth').addEventListener('input', e => { S.smoothingMs = +e.target.value; $('smoothVal').textContent = S.smoothingMs + ' ms'; settings.smoothingMs = S.smoothingMs; saveSettings(); setDirty(); });
$('smooth').addEventListener('change', e => e.target.blur());
segInit('writeMode', settings.writeMode, v => { settings.writeMode = v; saveSettings(); });
segInit('speedSel', String(settings.speed), v => { settings.speed = +v; saveSettings(); if (S.playing) seek(heardTime()); });
segInit('toolSel', settings.tool, v => { settings.tool = v; saveSettings(); });
$('stopReturn').onchange = e => { settings.stopReturn = e.target.checked; saveSettings(); e.target.blur(); };
$('click').onchange = e => { settings.click = e.target.checked; saveSettings(); e.target.blur(); };
$('blendPrev').onchange = e => { settings.blendPrev = e.target.checked; saveSettings(); e.target.blur(); };
$('mirror').onchange = e => { S.mirror = e.target.checked; setDirty(); e.target.blur(); };
$('bpm').addEventListener('change', e => { const v = parseFloat(e.target.value); if (v >= 30 && v <= 300) { S.bpm = v; setDirty(); applyBouncePreview(); } else e.target.value = S.bpm; });
const taps = [];
function tap() {
  const now = performance.now();
  if (taps.length && now - taps[taps.length - 1] > 2000) taps.length = 0;
  taps.push(now); if (taps.length > 9) taps.shift();
  if (taps.length >= 3) {
    const avg = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
    S.bpm = Math.round(60000 / avg * 10) / 10; $('bpm').value = S.bpm; setDirty();
  }
  toast(taps.length < 3 ? 'Keep tapping…' : `${S.bpm} BPM`, 900);
}
$('bTap').onclick = e => { tap(); e.target.blur(); };
$('bBeatHere').onclick = e => {
  const bar = 60 / S.bpm * S.beatsPerBar;
  S.beatOffset = ((S.playhead % bar) + bar) % bar; setDirty(); e.target.blur();
  toast('Bars now line up with the playhead');
};

// transport buttons
$('bPlay').onclick = e => { togglePlay(); e.target.blur(); };
$('bRec').onclick = e => { toggleArm(); e.target.blur(); };
$('bLoop').onclick = e => { toggleLoop(); e.target.blur(); };
$('bHome').onclick = e => { seek(S.loop.on ? S.loop.a : 0); S.view.t0 = 0; e.target.blur(); };
$('bUndo').onclick = e => { undo(); e.target.blur(); };
$('bRedo').onclick = e => { redo(); e.target.blur(); };
$('bFit').onclick = e => { fitView(); e.target.blur(); };
function toggleLoop() {
  if (!(S.loop.b > S.loop.a)) {
    // no region yet: loop 4 bars from the playhead
    const bar = 60 / S.bpm * S.beatsPerBar;
    const a = S.beatOffset + Math.floor((S.playhead - S.beatOffset) / bar) * bar;
    S.loop = { on: true, a: Math.max(0, a), b: Math.min(songDur(), a + 4 * bar) };
    toast('Looping 4 bars. Drag on the ruler to change it.');
  } else S.loop.on = !S.loop.on;
  if (S.playing) seek(heardTime());
  updateTransportUI(); setDirty();
}

// ---------------------------------------------------------------- MIDI
const midi = { access: null, learning: null };
function midiDesc(m) {
  if (!m) return '—';
  if (m.type === 'pb') return `Pitch bend · ch ${m.ch + 1} (14-bit)`;
  if (m.type === 'cc') return `CC ${m.num} · ch ${m.ch + 1}`;
  return `Note ${m.num} · ch ${m.ch + 1}`;
}
function refreshMidiUI() {
  const m = settings.midi;
  $('mJog').textContent = midiDesc(m.jog); $('mPlay').textContent = midiDesc(m.play); $('mRec').textContent = midiDesc(m.rec);
  ['mJog', 'mPlay', 'mRec'].forEach((id, i) => $(id).classList.toggle('learning', midi.learning === ['jog', 'play', 'rec'][i]));
  $('mSens').value = m.sens; $('mSensVal').textContent = m.sens.toFixed(1) + '×';
  let names = [];
  if (midi.access) midi.access.inputs.forEach(i => names.push(i.name));
  $('midiStatus').textContent = !midi.access ? 'MIDI is not available.' : names.length ? 'Connected: ' + names.join(', ') : 'No MIDI devices found. Plug one in; it shows up automatically.';
}
const setJogModeUI = segInit('mJogMode', settings.midi.jogMode, v => { settings.midi.jogMode = v; saveSettings(); });
$('mSens').addEventListener('input', e => { settings.midi.sens = +e.target.value; saveSettings(); refreshMidiUI(); });
document.querySelectorAll('[data-learn]').forEach(b => b.onclick = () => { midi.learning = midi.learning === b.dataset.learn ? null : b.dataset.learn; refreshMidiUI(); b.blur(); });
document.querySelectorAll('[data-clear]').forEach(b => b.onclick = () => { settings.midi[b.dataset.clear] = null; saveSettings(); refreshMidiUI(); b.blur(); });
const same = (m, d) => m && m.type === d.type && m.ch === d.ch && (m.type === 'pb' || m.num === d.num);
function onMidi(ev) {
  const [st, d1 = 0, d2 = 0] = ev.data; const type = st & 0xF0, ch = st & 0x0F;
  let d = null, value = 0, press = false;
  if (type === 0xB0) { d = { type: 'cc', ch, num: d1 }; value = d2 / 127; press = d2 > 63; }
  else if (type === 0xE0) { d = { type: 'pb', ch }; value = ((d2 << 7) | d1) / 16383; }
  else if (type === 0x90 && d2 > 0) { d = { type: 'note', ch, num: d1 }; press = true; }
  else return;
  if (!$('dlgMidi').classList.contains('hidden')) $('mLast').textContent = midiDesc(d) + (d.type === 'note' ? '' : `  = ${d.type === 'pb' ? ((d2 << 7) | d1) : d2}`);
  if (midi.learning) {
    const L = midi.learning;
    if (L === 'jog' && d.type === 'note') return;
    settings.midi[L] = d; midi.learning = null; saveSettings(); refreshMidiUI();
    return;
  }
  const m = settings.midi;
  if (same(m.jog, d) && S.clip) {
    const { a, b } = S.range;
    if (m.jogMode === 'rel' && d.type === 'cc') {
      const delta = d2 < 64 ? d2 : d2 - 128;
      S.jogTarget = applyReach(lim(clamp((reach.raw ?? S.jogTarget) + delta * m.sens * (b - a) / 200, a, b)));
    } else {
      S.jogTarget = applyReach(lim(a + value * (b - a)));
    }
    input.lastMidi = performance.now();
    if (canGrab()) grabStart('midi');
    onJogInput();
    return;
  }
  if (press && same(m.play, d)) togglePlay();
  else if (press && same(m.rec, d)) toggleArm();
}
async function initMidi() {
  if (!navigator.requestMIDIAccess) return;
  try {
    midi.access = await navigator.requestMIDIAccess({ sysex: false });
    const hook = () => { midi.access.inputs.forEach(i => { i.onmidimessage = onMidi; }); refreshMidiUI(); };
    hook(); midi.access.onstatechange = hook;
  } catch (_) { midi.access = null; }
}
$('bMidi').onclick = e => { e.target.blur(); refreshMidiUI(); $('mLast').textContent = '—'; show('dlgMidi'); };
$('bMidiClose').onclick = () => { midi.learning = null; hide('dlgMidi'); };

// ---------------------------------------------------------------- auto-bounce
segInit('bnEvery', String(settings.bounce.every), v => { settings.bounce.every = +v; saveSettings(); });
segInit('bnShape', settings.bounce.shape, v => { settings.bounce.shape = v; saveSettings(); });
segInit('bnStart', settings.bounce.start, v => { settings.bounce.start = v; saveSettings(); });
const bounceOpen = () => !$('dlgBounce').classList.contains('hidden');
let bounceBase = null; // the take as it was before the bounce panel opened
// The bounce starts at the playhead (on the nearest beat when there is a song) and is exactly as long as its rounds.
function applyBouncePreview() {
  if (!bounceOpen() || !S.clip) return;
  const Apos = lim(clamp(parseFloat($('bnA').value) || 0, 0, S.clip.dur)), Bpos = lim(clamp(parseFloat($('bnB').value) || 0, 0, S.clip.dur));
  const lo = Math.min(Apos, Bpos), hi = Math.max(Apos, Bpos), bn = settings.bounce, beat = 60 / S.bpm, step = beat * bn.every;
  const inner = $('bnStops').checked ? S.stops.filter(v => v > lo + 1e-6 && v < hi - 1e-6) : [];
  const { seq, perRound } = C.rounds({ lo, hi, stops: inner, random: S.stopOrder === 'random', back: S.stopsBack, seed: S.bounceSeed, times: bn.times, startHigh: (bn.start === 'B') !== (Apos > Bpos) });
  let points = seq;
  const dr = bn.drift;
  S.spill = bounceBase.spill;
  if (dr.on) {
    points = C.drift(j => seq[j], seq.length, { max: dr.max, seed: dr.seed, fps: S.clip.fps, dur: S.clip.dur, marks: [lo, hi, ...inner], exact: perRound });
    points[points.length - 1] = seq[seq.length - 1]; // ends exactly where it started, so it can go round again
    const sp = C.driftSpread(dr.max), old = S.spill || { a: 0, b: 0 };
    S.spill = { a: Math.max(old.a, sp.before / S.clip.fps), b: Math.max(old.b, sp.after / S.clip.fps) };
  }
  let t0 = 0;
  if (S.song) { t0 = S.beatOffset + Math.round((bounceBase.playhead - S.beatOffset) / beat) * beat; while (t0 < -1e-9) t0 += beat; t0 = Math.max(0, t0); }
  const t1 = t0 + step * (seq.length - 1);
  const keys = C.bounce({ t0, t1: t1 - 1e-6, bpm: S.bpm, offset: t0, beats: bn.every, shape: bn.shape, points: j => points[Math.min(j, points.length - 1)] });
  keys.push([t1, points[points.length - 1]]);
  setKeys(C.replaceRange(withoutOld(bounceBase.keys, bounceBase.dance, t0, t1), t0, t1, keys));
  activeTake().dance = { a: t0, b: t1, back: 0, kind: 'bounce', times: bn.times };
  $('bnTimesN').textContent = bn.times;
  $('bnTimesInfo').textContent = `${bn.times === 1 ? '1 time' : bn.times + ' times'} = ${secs(t1 - t0)}`;
  $('bBnExport').textContent = `Export ${secs(t1 - t0)}…`;
  refreshDance(); showDance();
}
function openBounce() {
  if (!S.clip) return toast('Load a video clip first');
  if (bounceOpen()) return;
  if (S.playing) stop();
  const a = S.inOut.in != null ? S.inOut.in : S.range.a;
  const b = S.inOut.out != null ? S.inOut.out : S.range.b;
  $('bnA').value = a.toFixed(3); $('bnB').value = b.toFixed(3);
  pushUndo();
  bounceBase = { keys: activeTake().keys, take: S.active, playhead: S.playhead, spill: S.spill, dance: activeTake().dance || null };
  S.armed = false; updateTransportUI();
  refreshBounceStops(true);
  show('dlgBounce');
  applyBouncePreview();
}
function closeBounce(keep) {
  if (!bounceOpen()) return;
  if (S.playing) stop();
  if (!keep) {
    if (S.active === bounceBase.take) { setKeys(bounceBase.keys); activeTake().dance = bounceBase.dance; refreshDance(); }
    S.spill = bounceBase.spill;
    S.undo.pop();
  } else toast('Kept. Record over any part to change it; Ctrl+Z undoes the bounce.');
  hide('dlgBounce');
  bounceBase = null;
  syncJogToCurve();
}
function previewBounce() {
  if (S.playing) return stop();
  watchDance();
}
$('bBounce').onclick = e => { e.target.blur(); openBounce(); };
$('bnAcur').onclick = e => { e.target.blur(); $('bnA').value = S.display.toFixed(3); applyBouncePreview(); };
$('bnBcur').onclick = e => { e.target.blur(); $('bnB').value = S.display.toFixed(3); applyBouncePreview(); };
['bnA', 'bnB'].forEach(id => $(id).addEventListener('input', applyBouncePreview));
['bnEvery', 'bnShape', 'bnStart'].forEach(id => $(id).addEventListener('click', () => setTimeout(applyBouncePreview, 0)));
$('bnStops').onchange = () => applyBouncePreview();
segInit('bnOrderSel', S.stopOrder, v => { S.stopOrder = v; afterStopsChange(); });
$('bnBack').onchange = e => { S.stopsBack = e.target.checked; e.target.blur(); afterStopsChange(); };
$('bnShuffle').onclick = e => { e.target.blur(); S.bounceSeed = (Math.random() * 1e9) | 0 || 1; setDirty(); applyBouncePreview(); };
function refreshDrift() {
  const dr = settings.bounce.drift, sp = C.driftSpread(dr.max);
  $('bnDrift').checked = dr.on; $('bnDriftMax').value = dr.max; $('bnDriftMax').disabled = $('bnDriftDice').disabled = !dr.on;
  $('bnDriftVal').textContent = `${dr.max} frames`;
  $('bnDriftHint').textContent = dr.on ? `The first pass lands exactly on every mark. After that, each landing misses by up to ${sp.before} frame${sp.before > 1 ? 's' : ''} before it or ${sp.after} after it.` : 'Every pass lands exactly on the marks.';
}
const driftChanged = () => { saveSettings(); refreshDrift(); applyBouncePreview(); };
$('bnDrift').onchange = e => { settings.bounce.drift.on = e.target.checked; e.target.blur(); driftChanged(); };
$('bnDriftMax').oninput = e => { settings.bounce.drift.max = +e.target.value; driftChanged(); };
$('bnDriftMax').onchange = e => e.target.blur();
function setBounceTimes(n) { settings.bounce.times = clamp(n, 1, 99); saveSettings(); applyBouncePreview(); }
$('bnLess').onclick = e => { e.target.blur(); setBounceTimes(settings.bounce.times - 1); };
$('bnMore').onclick = e => { e.target.blur(); setBounceTimes(settings.bounce.times + 1); };
$('bBnExport').onclick = e => { e.target.blur(); closeBounce(true); openExport(); };
$('bnDriftDice').onclick = e => { e.target.blur(); settings.bounce.drift.seed = 1 + Math.floor(Math.random() * 1e9); driftChanged(); };
refreshDrift();
$('bBnPlay').onclick = e => { e.target.blur(); previewBounce(); };
$('bBnCancel').onclick = () => closeBounce(false);
$('bBnGo').onclick = () => closeBounce(true);

// ---------------------------------------------------------------- export
const setExRange = segInit('exRange', settings.export.range, v => { settings.export.range = v; saveSettings(); exportSummary(); });
segInit('exFrames', settings.export.frames, v => { settings.export.frames = v; saveSettings(); exportSummary(); });
segInit('exFit', settings.export.fit, v => { settings.export.fit = v; saveSettings(); });
segInit('exFmt', settings.export.fmt, v => { settings.export.fmt = v; saveSettings(); exportSummary(); });
$('exAudio').onchange = e => { settings.export.audio = e.target.checked; saveSettings(); };
const FRAME_HINTS = {
  none: 'Shows the nearest real frame. Sharpest, but slow moves can look steppy.',
  blend: 'Mixes the two nearest frames on slow moves. Smoother, a little soft. Quick to render.',
  flow2: 'Creates new in-between frames from the motion (like a 2× slow-mo clip), then picks from those. Smoothest; slower to render.',
  flow3: 'Same as 2× with even more in-between frames (like a 3× slow-mo clip). Slowest to render; can warp on fast or messy motion.'
};
function exportPlan() {
  const fr = S.clip.info.fpsRational, fd = fr.den / fr.num, keys = activeTake().keys, d = dance();
  let t0 = 0, t1 = songDur(), len = 0, at = i => t0 + i * fd;
  if (settings.export.range === 'dance' && d) {
    t0 = d.a; len = danceLen(d); t1 = t0 + len;
    const period = d.b - d.a + d.back;
    if (d.kind === 'hand' && d.times > 1) at = i => t0 + (i * fd) % period;
  } else if (settings.export.range === 'loop' && S.loop.b > S.loop.a) { t0 = S.loop.a; t1 = S.loop.b; }
  else if (keys.length) {
    // from the first move to the end of the last one (plus its smoothing glide)
    t0 = Math.max(0, Math.floor(keys[0][0] / fd) * fd);
    t1 = Math.min(songDur(), keys[keys.length - 1][0] + S.smoothingMs / 2000 + fd);
    if (t1 - t0 < fd) t1 = t0 + fd;
  }
  const n = Math.max(1, len ? Math.round(len / fd) : Math.floor((t1 - t0) / fd + 1e-6));
  const curve = getCurve();
  const times = new Array(n);
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = limPlay(curve ? C.sample(curve, at(i)) : S.jogTarget);
    times[i] = v; if (v < mn) mn = v; if (v > mx) mx = v;
  }
  const k = settings.export.frames === 'flow3' ? 3 : settings.export.frames === 'flow2' ? 2 : 1;
  const segFrames = Math.ceil(mx * S.clip.fps) - Math.floor(mn * S.clip.fps) + 1;
  return { t0, t1, n, times, cacheGB: segFrames * k * 3110400 / 1e9, hasMoves: !!curve };
}
function exportSummary() {
  $('exFramesHint').textContent = FRAME_HINTS[settings.export.frames];
  const hasLoop = S.loop.b > S.loop.a, hasKeys = activeTake().keys.length > 0;
  const d = dance(), btn = v => $('exRange').querySelector(`[data-v=${v}]`);
  btn('dance').disabled = !d; btn('dance').textContent = d ? `Your video (${secs(danceLen(d))})` : 'Your video';
  btn('loop').classList.toggle('hidden', !hasLoop); btn('moves').disabled = !hasKeys;
  if ((settings.export.range === 'dance' && !d) || (settings.export.range === 'loop' && !hasLoop) || !btn(settings.export.range)) { settings.export.range = d ? 'dance' : 'moves'; setExRange(settings.export.range); }
  $('exRangeHint').textContent = settings.export.range === 'dance' ? 'Exactly what is marked on the timeline.' : settings.export.range === 'moves' ? 'From the first move on the timeline to the last one.' : 'The loop marked on the ruler.';
  const p = exportPlan();
  const fps = S.clip.fps;
  $('exSummary').innerHTML =
    `<b>1920 × 1080</b> · <b>${+fps.toFixed(3)} fps</b> (same as the clip) · <b>${fmtTime(p.t1 - p.t0, 2)}</b> long (${p.n} frames)<br>` +
    (S.song ? `Starts at song time <b>${fmtTime(p.t0, 3)}</b>` + (p.t0 > 0 ? ' (place it there in Premiere)' : ' (lines up with the start of the song)') + '<br>' : '') +
    `Temporary disk space while rendering: about ${p.cacheGB < 0.1 ? '0.1' : p.cacheGB.toFixed(1)} GB` +
    (!S.song && p.t1 - p.t0 > 180 ? '<br><span class="warn">That is a long video. Check that it is really the part you want.</span>' : '') +
    (p.hasMoves ? '' : '<br><span class="warn">This take has no moves yet, so the video will be a still frame.</span>');
}
function openExport() {
  if (!S.clip) return toast('Load a video clip first');
  if (S.playing) stop();
  if (bounceOpen()) closeBounce(true);
  if (!activeTake().keys.length) return toast('Nothing to export yet. Press ● and wiggle the slider, or use ⇄ Auto-bounce.');
  $('exAudio').checked = settings.export.audio;
  $('exAudio').disabled = !S.song;
  settings.export.range = dance() ? 'dance' : 'moves'; setExRange(settings.export.range); // always starts on what you just made
  exportSummary();
  show('dlgExport');
}
$('bExport').onclick = e => { e.target.blur(); openExport(); };
$('bExCancel').onclick = () => hide('dlgExport');
$('bExGo').onclick = async () => {
  const p = exportPlan();
  const ext = settings.export.fmt === 'prores' ? 'mov' : 'mp4';
  const from = S.song && p.t0 > 0 ? `_from_${Math.floor(p.t0 / 60)}m${(p.t0 % 60).toFixed(2).replace('.', '-')}s` : '';
  const take = activeTake().name.replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '-');
  const def = dirOf(S.clip.path) + sep(S.clip.path) + `${stem(S.clip.path)}_NiceMoves_${take}${from}.${ext}`;
  const out = await nm.saveDialog(ext, def);
  if (!out) return;
  hide('dlgExport');
  showBusy('Starting…', 0, true);
  const t0 = performance.now();
  try {
    await nm.runExport({
      clipPath: S.clip.path, info: S.clip.info, clipFrames: S.clip.frames, clipTimes: p.times,
      smoothFrames: settings.export.frames, fit: settings.export.fit, format: settings.export.fmt,
      mirror: S.mirror, outPath: out,
      audio: settings.export.audio && S.song ? { path: S.song.path, start: p.t0, duration: p.n * S.clip.info.fpsRational.den / S.clip.info.fpsRational.num } : null
    });
    hideBusy();
    const secs = Math.round((performance.now() - t0) / 1000);
    const r = await nm.ask({ type: 'info', message: 'Export finished.', detail: `${baseName(out)}\n${p.n} frames in ${secs} s`, buttons: ['Show in folder', 'OK'], cancelId: 1 });
    if (r === 0) nm.showItem(out);
  } catch (e) {
    hideBusy();
    const msg = String(e.message || e);
    if (!/Cancelled/.test(msg)) nm.ask({ type: 'error', message: 'Export failed.', detail: msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '').slice(0, 1200), buttons: ['OK'] });
  }
};
nm.on('export:progress', p => setBusy(p.stage, p.value));
$('bBusyCancel').onclick = () => { nm.cancelExport(); setBusy('Cancelling…', null); };

// ---------------------------------------------------------------- project files
function projectData() {
  const r4 = v => Math.round(v * 10000) / 10000;
  return {
    app: 'NiceMoves', version: 1,
    clipPath: S.clip ? S.clip.path : null, songPath: S.song ? S.song.path : null,
    bpm: S.bpm, beatOffset: S.beatOffset, beatsPerBar: S.beatsPerBar,
    smoothingMs: S.smoothingMs, range: S.range, loop: S.loop, mirror: S.mirror, inOut: S.inOut, lock: S.lock, stops: S.stops, stopOrder: S.stopOrder, stopsBack: S.stopsBack, bounceSeed: S.bounceSeed, spill: S.spill,
    active: S.active,
    takes: S.takes.map(t => ({ name: t.name, keys: t.keys.map(k => [r4(k[0]), r4(k[1])]), dance: t.dance || null }))
  };
}
async function saveProject(as = false) {
  if (S.playing) stop();
  let p = S.projectPath;
  if (as || !p) {
    const base = S.clip ? dirOf(S.clip.path) + sep(S.clip.path) + stem(S.clip.path) : (settings.lastDir ? settings.lastDir + '/' : '') + 'Untitled';
    p = await nm.saveDialog('project', (S.projectPath || base) .replace(/\.nicemoves$/i, '') + '.nicemoves');
    if (!p) return false;
  }
  try {
    await nm.writeText(p, JSON.stringify(projectData(), null, 1));
    S.projectPath = p; setDirty(false); toast('Saved');
    return true;
  } catch (e) {
    nm.ask({ type: 'error', message: 'Could not save the project.', detail: String(e.message || e), buttons: ['OK'] });
    return false;
  }
}
async function confirmDiscard() {
  if (!S.dirty) return true;
  const r = await nm.ask({ message: 'Save changes to this project first?', buttons: ['Save', "Don't save", 'Cancel'], cancelId: 2 });
  if (r === 2) return false;
  if (r === 0) return await saveProject();
  return true;
}
async function locate(p, kind) {
  if (p && await nm.exists(p)) return p;
  const r = await nm.ask({ type: 'warning', message: `The ${kind === 'video' ? 'clip' : 'song'} for this project was not found.`, detail: p || '', buttons: ['Find it…', 'Skip'] });
  if (r !== 0) return null;
  return await nm.openDialog(kind, dirOf(p));
}
async function openProject(p) {
  if (S.playing) stop();
  if (!(await confirmDiscard())) return;
  if (!p) { p = await nm.openDialog('project', settings.lastDir); if (!p) return; }
  let d;
  try { d = JSON.parse(await nm.readText(p)); if (d.app !== 'NiceMoves') throw new Error('Not a NiceMoves project.'); }
  catch (e) { return nm.ask({ type: 'error', message: 'Could not open this project.', detail: String(e.message || e), buttons: ['OK'] }); }
  S.takes = (d.takes && d.takes.length ? d.takes : [{ name: 'Take 1', keys: [] }]).map(t => ({ name: t.name, keys: t.keys || [], dance: t.dance && t.dance.b > t.dance.a ? t.dance : null }));
  S.active = clamp(d.active || 0, 0, S.takes.length - 1);
  S.bpm = d.bpm || 128; S.beatOffset = d.beatOffset || 0; S.beatsPerBar = d.beatsPerBar || 4;
  S.smoothingMs = d.smoothingMs ?? 60; S.loop = d.loop || { on: false, a: 0, b: 0 }; S.mirror = !!d.mirror; S.inOut = d.inOut || { in: null, out: null }; S.lock = !!d.lock; S.stops = Array.isArray(d.stops) ? d.stops.slice(0, 3) : []; S.stopOrder = d.stopOrder === 'random' ? 'random' : 'seq'; S.stopsBack = !!d.stopsBack; S.bounceSeed = d.bounceSeed || 1; S.spill = d.spill || null; resetReach(); S.yView = null;
  S.undo = []; S.redo = []; S.playhead = 0;
  const range = d.range;
  const clip = await locate(d.clipPath, 'video');
  if (clip) { if (range) { S.range = range; S._keepRange = true; } await loadClip(clip); }
  const song = await locate(d.songPath, 'audio');
  if (song) await loadSong(song); else { S.song = null; updateInfo(); }
  S.projectPath = p;
  settings.lastDir = dirOf(p); saveSettings();
  refreshTakes(); refreshControls(); updateTransportUI(); fitView(); syncJogToCurve(); refreshInOut();
  setDirty(!!(clip !== d.clipPath || song !== d.songPath));
}
$('bOpen').onclick = e => { e.target.blur(); openProject(); };
$('bSave').onclick = e => { e.target.blur(); saveProject(); };
$('bSaveAs').onclick = e => { e.target.blur(); saveProject(true); };
$('bOpenClip').onclick = async e => { e.target.blur(); const p = await nm.openDialog('video', settings.lastDir); if (p && await loadClip(p)) setDirty(); };
$('bOpenSong').onclick = async e => { e.target.blur(); const p = await nm.openDialog('audio', settings.lastDir); if (p && await loadSong(p)) setDirty(); };
nm.on('app:open-project', p => openProject(p));
nm.on('app:close-requested', async () => { if (S.playing) stop(); if (await confirmDiscard()) nm.reallyClose(); });

// help
$('bHelp').onclick = e => { e.target.blur(); show('dlgHelp'); };
$('bHelpClose').onclick = () => hide('dlgHelp');
nm.version().then(v => { $('verText').textContent = 'NiceMoves ' + v; });

// ---------------------------------------------------------------- drag & drop
const VIDEO_RE = /\.(mp4|mov|m4v|mkv|avi|mts|m2ts|webm|insv|lrv)$/i, AUDIO_RE = /\.(wav|mp3|flac|ogg|m4a|aac|aiff?|opus)$/i;
window.addEventListener('dragover', e => { e.preventDefault(); $('previewWrap').classList.add('dragover'); });
window.addEventListener('dragleave', e => { if (!e.relatedTarget) $('previewWrap').classList.remove('dragover'); });
window.addEventListener('drop', async e => {
  e.preventDefault(); $('previewWrap').classList.remove('dragover');
  const paths = [...e.dataTransfer.files].map(f => nm.pathForFile(f)).filter(Boolean);
  const proj = paths.find(p => /\.nicemoves$/i.test(p));
  if (proj) return openProject(proj);
  const v = paths.find(p => VIDEO_RE.test(p)), a = paths.find(p => AUDIO_RE.test(p));
  if (v && await loadClip(v)) setDirty();
  if (a && await loadSong(a)) setDirty();
  if (!v && !a) toast('Drop a video clip, a song, or a .nicemoves project');
});

// ---------------------------------------------------------------- keyboard
window.addEventListener('keydown', e => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  if (tag === 'select') return;
  if (e.key === 'Escape') { if (bounceOpen()) return closeBounce(false); document.querySelectorAll('.overlay').forEach(o => { if (o.id !== 'busy') o.classList.add('hidden'); }); midi.learning = null; return; }
  if (anyDialogOpen()) return;
  const k = e.key.toLowerCase();
  if (bounceOpen() && (e.ctrlKey || k === 'r' || k === 'b')) return;
  if (e.ctrlKey) {
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
    else if (k === 's') { e.preventDefault(); saveProject(e.shiftKey); }
    else if (k === 'o') { e.preventDefault(); openProject(); }
    else if (k === 'e') { e.preventDefault(); openExport(); }
    return;
  }
  if (e.code === 'Space') { e.preventDefault(); bounceOpen() ? previewBounce() : togglePlay(); }
  else if (k === 'r') toggleArm();
  else if (k === 'l') toggleLoop();
  else if (k === 'w') watchDance();
  else if (k === 't') tap();
  else if (k === 'b') openBounce();
  else if (k === 'i') markIn();
  else if (k === 'o') markOut();
  else if (k === 'f') toggleBig();
  else if (k === 'k') toggleLock();
  else if (k === 's') toggleStop();
  else if (e.key === 'Home') { e.preventDefault(); seek(S.loop.on ? S.loop.a : 0); S.view.t0 = 0; }
  else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && S.clip) {
    e.preventDefault();
    const step = (e.key === 'ArrowLeft' ? -1 : 1) / S.clip.fps;
    S.jogTarget = S.liveVal = lim(clamp(Math.round((S.jogTarget + step) * S.clip.fps) / S.clip.fps, 0, S.clip.dur));
    onJogInput();
  }
  else if (/^[1-5]$/.test(e.key)) rangePreset(['all', '4', '2', '1', '0.5'][+e.key - 1]);
});

// ---------------------------------------------------------------- start
refreshTakes(); refreshControls(); updateTransportUI(); setDirty(false);
requestAnimationFrame(() => { fitView(); requestAnimationFrame(tick); });
initMidi();
