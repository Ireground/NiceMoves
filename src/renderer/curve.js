// NiceMoves move curves.
// A take is a list of keys [songTime, clipTime] (seconds), sorted by songTime.
// Between keys the clip position holds (the animal freezes until you move again).
// Smoothing turns every jump into a glide of `ms` milliseconds, centred on the jump,
// so moves stay on the beat instead of lagging behind it.
(function (root) {
  'use strict';
  const RATE = 1000; // smoothed curve samples per second

  // index of the last key with t <= time, or -1
  function findIdx(keys, time) {
    let lo = 0, hi = keys.length - 1, r = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (keys[m][0] <= time) { r = m; lo = m + 1; } else hi = m - 1;
    }
    return r;
  }

  function holdAt(keys, time) {
    if (!keys.length) return null;
    const i = findIdx(keys, time);
    return i < 0 ? keys[0][1] : keys[i][1];
  }

  // Replace everything between t0 and t1 with newKeys. After t1 the old moves carry on.
  function replaceRange(keys, t0, t1, newKeys) {
    const hadOld = keys.length > 0;
    const resume = hadOld ? holdAt(keys, t1) : null;
    const hasOldAfter = hadOld && keys[keys.length - 1][0] > t1;
    const before = keys.filter(k => k[0] < t0);
    const after = keys.filter(k => k[0] > t1);
    const mid = newKeys.filter(k => k[0] >= t0 && k[0] <= t1).sort((a, b) => a[0] - b[0]);
    const out = before.concat(mid);
    if (hasOldAfter && resume !== null && (!after.length || after[0][0] > t1 + 0.002)) out.push([t1 + 0.001, resume]);
    return out.concat(after);
  }

  function eraseRange(keys, t0, t1) {
    return keys.filter(k => k[0] < t0 || k[0] > t1);
  }

  function boxPass(src, h) {
    const n = src.length;
    if (h < 1 || n < 2) return src;
    const pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + src[i];
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - h), b = Math.min(n - 1, i + h);
      // pad the edges with the edge values so the ends don't drift
      const left = (i - h < 0) ? (h - i) * src[0] : 0;
      const right = (i + h > n - 1) ? (i + h - (n - 1)) * src[n - 1] : 0;
      out[i] = (pre[b + 1] - pre[a] + left + right) / (2 * h + 1);
    }
    return out;
  }

  // Smoothed curve sampled RATE times per second, from 0 to duration.
  function smooth(keys, duration, ms) {
    if (!keys.length) return null;
    const n = Math.max(2, Math.ceil(duration * RATE) + 2);
    let arr = new Float32Array(n);
    let ki = 0, v = keys[0][1];
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      while (ki < keys.length && keys[ki][0] <= t) { v = keys[ki][1]; ki++; }
      arr[i] = v;
    }
    const h = Math.round((ms / 4) * RATE / 1000); // two boxes of ms/2 each => glide of about ms
    if (h >= 1) { arr = boxPass(arr, h); arr = boxPass(arr, h); }
    return arr;
  }

  function sample(arr, t) {
    if (!arr) return null;
    const x = Math.max(0, t * RATE);
    const i = Math.floor(x);
    if (i >= arr.length - 1) return arr[arr.length - 1];
    const f = x - i;
    return arr[i] + (arr[i + 1] - arr[i]) * f;
  }

  const ease = {
    smooth: f => 0.5 - 0.5 * Math.cos(Math.PI * f),
    linear: f => f,
    punchy: f => 1 - Math.pow(1 - f, 3) // fast start, soft landing
  };

  // Forward/back dance locked to the beat grid.
  // Default: A -> B -> A -> B ... (or starting at B).
  // With o.points(j): step j goes from points(j) to points(j+1) (used for stops).
  function bounce(o) {
    const step = (60 / o.bpm) * o.beats;
    if (!(step > 0.005) || !(o.t1 > o.t0)) return [];
    const keys = [];
    const k0 = Math.floor((o.t0 - o.offset) / step + 1e-9);
    let s = o.offset + k0 * step;
    const startB = o.startWith === 'B';
    let pt = o.points || (j => ((((k0 + j) % 2) + 2) % 2 === 0) !== startB ? o.A : o.B);
    if (o.drift) { const seq = drift(pt, Math.ceil((o.t1 - s) / step) + 2, o.drift); pt = j => seq[Math.min(j, seq.length - 1)]; }
    if (o.shape === 'snap') keys.push([o.t0, s < o.t0 - 1e-9 ? pt(1) : pt(0)]);
    const dt = 0.01;
    for (let j = 0; s < o.t1; j++, s += step) {
      const P = pt(j), Q = pt(j + 1);
      if (o.shape === 'snap') {
        keys.push([s, Q]);
      } else {
        const fn = ease[o.shape] || ease.smooth;
        for (let t = 0; t <= step + 1e-9; t += dt) {
          const tt = s + t; if (tt > o.t1) break;
          if (tt >= o.t0) keys.push([tt, P + (Q - P) * fn(Math.min(1, t / step))]);
        }
      }
    }
    return keys.filter(k2 => k2[0] >= o.t0 && k2[0] <= o.t1).sort((a, b) => a[0] - b[0]);
  }

  // Seeded random numbers, so a "random" bounce looks the same every time until you reshuffle.
  function rng(seed) {
    let x = (seed >>> 0) || 1;
    return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  }

  // How far a drift of "max" frames reaches: a bit less before the mark, a bit more after it (10 = 4 before, 6 after).
  function driftSpread(max) { const before = Math.round(max * 0.37); return { before, after: max - before }; }

  // Makes a dance less robotic. The first pass lands exactly on every mark; after that each landing misses by a
  // random number of whole frames. d = { max (frames), fps, dur (clip length), marks (all positions), exact (moves in the first pass), seed }
  function drift(pt, count, d) {
    const r = rng(d.seed), sp = driftSpread(d.max), last = new Map(), out = [];
    const marks = [...new Set(d.marks)].sort((a, b) => a - b);
    for (let j = 0; j < count; j++) {
      const p = pt(j), u = r(), u2 = r();
      if (j < d.exact) { out.push(p); continue; }
      // never drift so far that two neighbouring marks swap places, or past the ends of the clip
      const below = marks.filter(m => m < p - 1e-6).pop(), above = marks.find(m => m > p + 1e-6);
      const room = gap => Math.floor(gap * d.fps * 0.45 + 1e-6);
      const lo = Math.min(sp.before, below == null ? Infinity : room(p - below), Math.floor(p * d.fps + 1e-3));
      const hi = Math.min(sp.after, above == null ? Infinity : room(above - p), Math.floor((d.dur - p) * d.fps + 1e-3));
      const opts = [];
      for (let k = -lo; k <= hi; k++) if (k !== 0 && k !== last.get(p)) opts.push(k); // always a real change from last time
      const k = opts.length ? opts[Math.min(opts.length - 1, Math.floor(u * opts.length))] : (u2 < 0.5 && lo > 0 ? -lo : hi > 0 ? hi : 0);
      last.set(p, k);
      out.push(p + k / d.fps);
    }
    return out;
  }

  // A dance made of whole rounds. One round = In, then every stop and Out in turn (going back to In, or to a stop,
  // in between), and back to In. So rounds join up without a jump. Returns { seq, perRound }.
  // o = { lo, hi, stops, random, back, seed, times, startHigh }
  function rounds(o) {
    const r = rng(o.seed || 1), stops = o.stops.slice().sort((a, b) => a - b);
    const seq = [o.startHigh ? o.hi : o.lo], perRound = 2 * (stops.length + 1);
    let lowI = 0;
    for (let n = 0; n < o.times; n++) {
      const highs = stops.slice();
      if (o.random) for (let i = highs.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [highs[i], highs[j]] = [highs[j], highs[i]]; }
      if (o.startHigh || !o.random) highs.push(o.hi); else highs.splice(Math.floor(r() * (highs.length + 1)), 0, o.hi);
      for (let i = 0; i < highs.length; i++) {
        const next = o.startHigh ? highs[i] : highs[i + 1], prev = o.startHigh ? seq[seq.length - 1] : highs[i];
        let low = o.lo;
        if (o.back && next != null) {
          const ok = stops.slice().reverse().concat([o.lo]).filter(v => v < Math.min(prev, next) - 1e-6);
          if (ok.length) low = o.random ? ok[Math.floor(r() * ok.length)] : ok[lowI++ % ok.length];
        }
        if (o.startHigh) seq.push(low, highs[i]); else seq.push(highs[i], low);
      }
    }
    return { seq, perRound };
  }

  const api = { RATE, findIdx, holdAt, replaceRange, eraseRange, smooth, sample, bounce, drift, driftSpread, rounds, rng };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Curve = api;
})(typeof self !== 'undefined' ? self : this);
