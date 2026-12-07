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

  // Forward/back dance: from A to B on one step, back to A on the next, locked to the beat grid.
  function bounce(o) {
    const step = (60 / o.bpm) * o.beats;
    if (!(step > 0.005) || !(o.t1 > o.t0)) return [];
    const keys = [];
    let k = Math.floor((o.t0 - o.offset) / step + 1e-9);
    let s = o.offset + k * step;
    // even steps go A->B (or B->A if starting at B)
    let parity = ((k % 2) + 2) % 2;
    const startB = o.startWith === 'B';
    const from = p => ((p === 0) !== startB) ? o.A : o.B;
    const to = p => ((p === 0) !== startB) ? o.B : o.A;
    if (o.shape === 'snap') keys.push([o.t0, s < o.t0 - 1e-9 ? to(parity) : from(parity)]);
    const dt = 0.01;
    while (s < o.t1) {
      const P = from(parity), Q = to(parity);
      if (o.shape === 'snap') {
        keys.push([s, Q]);
      } else {
        const fn = ease[o.shape] || ease.smooth;
        for (let t = 0; t <= step + 1e-9; t += dt) {
          const tt = s + t; if (tt > o.t1) break;
          if (tt >= o.t0) keys.push([tt, P + (Q - P) * fn(Math.min(1, t / step))]);
        }
      }
      s += step; parity ^= 1;
    }
    return keys.filter(k2 => k2[0] >= o.t0 && k2[0] <= o.t1).sort((a, b) => a[0] - b[0]);
  }

  const api = { RATE, findIdx, holdAt, replaceRange, eraseRange, smooth, sample, bounce };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Curve = api;
})(typeof self !== 'undefined' ? self : this);
