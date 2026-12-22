// NiceMoves engine: everything that touches video files goes through ffmpeg here.
// - probe():          reads size, frame rate and length of a clip
// - extractPreview(): decodes the clip once into small JPEG frames for the live preview
// - exportVideo():    renders the final 1920x1080 video, frame by frame, from the recorded moves
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT_W = 1920;
const OUT_H = 1080;
const FRAME_BYTES = OUT_W * OUT_H * 3 / 2; // yuv420p

function ffmpegPath() {
  if (process.env.NICEMOVES_FFMPEG) return process.env.NICEMOVES_FFMPEG;
  let p = require('ffmpeg-static');
  // Inside the installed app, ffmpeg.exe lives outside the asar archive.
  return p.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
}

// Runs ffmpeg. onLine gets each stdout line (we ask ffmpeg to print progress there).
function run(args, { onLine, signal } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath(), args, { windowsHide: true });
    let err = '';
    let buf = '';
    proc.stdout.on('data', d => {
      if (!onLine) return;
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    proc.stderr.on('data', d => { err += d.toString(); if (err.length > 200000) err = err.slice(-100000); });
    const onAbort = () => { try { proc.kill('SIGKILL'); } catch (_) {} };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    proc.on('error', reject);
    proc.on('close', code => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) return reject(new Error('Cancelled'));
      resolve({ code, stderr: err });
    });
  });
}

// Common frame rates written as exact fractions (29.97 is really 30000/1001).
function fpsToRational(fps) {
  const ntsc = [[23.976, 24000], [29.97, 30000], [47.952, 48000], [59.94, 60000], [119.88, 120000], [239.76, 240000]];
  for (const [f, num] of ntsc) if (Math.abs(fps - f) < 0.006) return { num, den: 1001 };
  if (Math.abs(fps - Math.round(fps)) < 0.001) return { num: Math.round(fps), den: 1 };
  return { num: Math.round(fps * 1000), den: 1000 };
}

async function probe(file) {
  const { stderr } = await run(['-hide_banner', '-i', file]);
  const vLine = stderr.split('\n').find(l => /Stream #.*Video:/.test(l));
  if (!vLine) throw new Error('No video found in this file.');
  const dur = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const size = /, (\d{2,5})x(\d{2,5})[ ,\[]/.exec(vLine);
  const fpsM = /, (\d+(?:\.\d+)?) fps/.exec(vLine) || /, (\d+(?:\.\d+)?) tbr/.exec(vLine);
  if (!fpsM) throw new Error('Could not read the frame rate of this video.');
  const rot = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(stderr);
  let width = size ? +size[1] : 1920, height = size ? +size[2] : 1080;
  if (rot && Math.abs(Math.abs(parseFloat(rot[1])) - 90) < 1) [width, height] = [height, width];
  const fps = parseFloat(fpsM[1]);
  return {
    width, height, fps,
    fpsRational: fpsToRational(fps),
    duration: dur ? (+dur[1]) * 3600 + (+dur[2]) * 60 + parseFloat(dur[3]) : 0,
    codec: (/Video: (\w+)/.exec(vLine) || [])[1] || '?'
  };
}

// Size the preview frames so they fit comfortably in memory.
function previewWidth(estFrames, srcW, srcH) {
  const budget = 1.1e9; // bytes of decoded preview frames
  const aspect = srcH / srcW;
  let w = Math.sqrt(budget / Math.max(1, estFrames) / 4 / aspect);
  w = Math.max(256, Math.min(960, w, srcW));
  return Math.floor(w / 2) * 2;
}

async function extractPreview(file, info, outDir, { onProgress, signal } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const est = Math.max(1, Math.round(info.duration * info.fps));
  const w = previewWidth(est, info.width, info.height);
  const args = ['-hide_banner', '-nostats', '-progress', 'pipe:1', '-i', file, '-an',
    '-fps_mode', 'passthrough', '-vf', `scale=${w}:-2:flags=bilinear`, '-q:v', '4',
    path.join(outDir, 'f%06d.jpg')];
  const r = await run(args, {
    signal,
    onLine: l => { const m = /^frame=(\d+)/.exec(l); if (m && onProgress) onProgress(Math.min(1, +m[1] / est)); }
  });
  const files = fs.readdirSync(outDir).filter(f => /^f\d+\.jpg$/.test(f)).sort();
  if (!files.length) throw new Error('Could not decode this video.\n' + r.stderr.slice(-600));
  return { dir: outDir, count: files.length, files: files.map(f => path.join(outDir, f)), width: w };
}

function freeBytes(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch (_) { return Infinity; }
}

// Picks a temp folder with room for the frame cache (system temp first, then next to the output).
function pickTempDir(needBytes, outPath) {
  const cands = [path.join(os.tmpdir(), 'NiceMoves'), path.join(path.dirname(outPath), '.NiceMoves-temp')];
  for (const c of cands) {
    try { fs.mkdirSync(c, { recursive: true }); } catch (_) { continue; }
    if (freeBytes(c) > needBytes * 1.05 + 500e6) return c;
  }
  throw new Error(`Not enough free disk space for the render cache (needs about ${(needBytes / 1e9).toFixed(1)} GB).`);
}

/**
 * opts:
 *  clipPath, info (from probe), clipFrames (frame count from preview)
 *  clipTimes: array of clip positions (seconds) for every output frame
 *  smoothFrames: 'none' | 'blend' | 'flow2' | 'flow3'
 *  fit: 'fit' | 'fill'
 *  format: 'mp4' | 'prores'
 *  mirror: flip left/right
 *  outPath
 *  audio: null | { path, start, duration }
 */
async function exportVideo(opts, { onProgress = () => {}, signal } = {}) {
  const { info, clipTimes } = opts;
  const fps = info.fpsRational;
  const fpsF = fps.num / fps.den;
  const last = Math.max(0, opts.clipFrames - 1);
  const k = opts.smoothFrames === 'flow3' ? 3 : opts.smoothFrames === 'flow2' ? 2 : 1;
  const blend = opts.smoothFrames !== 'none';
  const prep = k > 1 ? 0.5 : 0.1; // share of the progress bar for the first step

  // Source frame position (fractional) for every output frame.
  const pos = new Float64Array(clipTimes.length);
  let pMin = Infinity, pMax = -Infinity;
  for (let i = 0; i < clipTimes.length; i++) {
    const p = Math.min(last, Math.max(0, clipTimes[i] * fpsF));
    pos[i] = p; if (p < pMin) pMin = p; if (p > pMax) pMax = p;
  }
  const a = Math.max(0, Math.floor(pMin));
  const b = Math.min(last, Math.ceil(pMax));
  const segFrames = b - a + 1;
  const need = segFrames * k * FRAME_BYTES;

  const tempDir = pickTempDir(need, opts.outPath);
  const cachePath = path.join(tempDir, `cache-${process.pid}-${Date.now()}.yuv`);
  const cleanup = () => { try { fs.unlinkSync(cachePath); } catch (_) {} };

  try {
    // 1) Decode just the part of the clip that is used, scaled to 1080p, into a raw frame file.
    const scale = opts.fit === 'fill'
      ? `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${OUT_W}:${OUT_H}`
      : `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${OUT_W}:${OUT_H}:(ow-iw)/2:(oh-ih)/2:black`;
    let vf = `trim=start_frame=${a}:end_frame=${b + 1},setpts=PTS-STARTPTS,${scale},setsar=1`;
    if (opts.mirror) vf += ',hflip';
    if (k > 1) vf += `,minterpolate=fps=${fps.num * k}/${fps.den}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`;
    vf += ',format=yuv420p';
    const expect = segFrames * k;
    onProgress({ stage: k > 1 ? 'Creating in-between frames (optical flow)…' : 'Preparing frames…', value: 0 });
    const r1 = await run(['-hide_banner', '-nostats', '-progress', 'pipe:1', '-y', '-i', opts.clipPath, '-an',
      '-fps_mode', 'passthrough', '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', cachePath], {
      signal,
      onLine: l => { const m = /^frame=(\d+)/.exec(l); if (m) onProgress({ stage: null, value: Math.min(1, +m[1] / expect) * prep }); }
    });
    let cacheFrames = 0;
    try { cacheFrames = Math.floor(fs.statSync(cachePath).size / FRAME_BYTES); } catch (_) {}
    if (r1.code !== 0 || cacheFrames < 1) throw new Error('Could not decode the clip.\n' + r1.stderr.slice(-800));

    // 2) Build each output frame and stream it to the encoder.
    const outArgs = ['-hide_banner', '-nostats', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${OUT_W}x${OUT_H}`, '-framerate', `${fps.num}/${fps.den}`, '-i', 'pipe:0'];
    if (opts.audio) outArgs.push('-ss', String(opts.audio.start), '-t', String(opts.audio.duration), '-i', opts.audio.path);
    outArgs.push('-map', '0:v');
    if (opts.audio) outArgs.push('-map', '1:a');
    if (opts.format === 'prores') {
      outArgs.push('-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le');
      if (opts.audio) outArgs.push('-c:a', 'pcm_s16le');
    } else {
      outArgs.push('-c:v', 'libx264', '-preset', 'superfast', '-crf', '14', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
      if (opts.audio) outArgs.push('-c:a', 'aac', '-b:a', '320k');
    }
    outArgs.push('-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-r', `${fps.num}/${fps.den}`);
    outArgs.push(opts.outPath);

    const enc = spawn(ffmpegPath(), outArgs, { windowsHide: true });
    let encErr = '';
    enc.stderr.on('data', d => { encErr += d.toString(); if (encErr.length > 200000) encErr = encErr.slice(-100000); });
    const encDone = new Promise(res => enc.on('close', code => res(code)));
    let encFailed = false;
    enc.stdin.on('error', () => { encFailed = true; });
    const onAbort = () => { try { enc.kill('SIGKILL'); } catch (_) {} };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const fd = fs.openSync(cachePath, 'r');
    const slots = new Map(); // tiny cache of recently read frames
    const readFrame = idx => {
      let f = slots.get(idx);
      if (f) return f;
      f = Buffer.allocUnsafe(FRAME_BYTES);
      fs.readSync(fd, f, 0, FRAME_BYTES, idx * FRAME_BYTES);
      slots.set(idx, f);
      if (slots.size > 4) slots.delete(slots.keys().next().value);
      return f;
    };
    try {
      const lastC = cacheFrames - 1, tRender = Date.now();
      for (let i = 0; i < pos.length; i++) {
        if (signal && signal.aborted) throw new Error('Cancelled');
        if (encFailed) break;
        const q = Math.min(lastC, Math.max(0, (pos[i] - a) * k));
        const i0 = Math.floor(q), i1 = Math.min(lastC, i0 + 1);
        const w = q - i0;
        let out;
        // Frame buffers from readFrame are never changed after reading, so they can go straight to the encoder.
        if (!blend) out = readFrame(Math.min(lastC, Math.round(q)));
        else if (w < 0.02 || i1 === i0) out = readFrame(i0);
        else if (w > 0.98) out = readFrame(i1);
        else {
          const A = readFrame(i0), B = readFrame(i1);
          out = Buffer.allocUnsafe(FRAME_BYTES);
          const wb = Math.round(w * 256), wa = 256 - wb;
          for (let j = 0; j < FRAME_BYTES; j++) out[j] = (A[j] * wa + B[j] * wb + 128) >> 8;
        }
        if (!enc.stdin.write(out)) await new Promise(res => {
          const done = () => { enc.stdin.off('drain', done); enc.off('close', done); res(); };
          enc.stdin.on('drain', done); enc.on('close', done);
        });
        if ((i & 15) === 0) {
          const s = (Date.now() - tRender) / 1000, left = s * (pos.length - i) / Math.max(1, i);
          const eta = s < 3 ? '' : left < 60 ? ` · about ${Math.max(1, Math.round(left))} s left` : ` · about ${Math.round(left / 60)} min left`;
          onProgress({ stage: `Rendering frame ${(i + 1).toLocaleString('en-US')} of ${pos.length.toLocaleString('en-US')}${eta}`, value: prep + (1 - prep) * i / pos.length });
        }
      }
    } finally {
      fs.closeSync(fd);
      try { enc.stdin.end(); } catch (_) {}
    }
    const code = await encDone;
    if (signal) signal.removeEventListener('abort', onAbort);
    if (signal && signal.aborted) throw new Error('Cancelled');
    if (code !== 0) throw new Error('The encoder stopped with an error.\n' + encErr.slice(-800));
    onProgress({ stage: 'Done', value: 1 });
    return { frames: pos.length, outPath: opts.outPath };
  } finally {
    cleanup();
  }
}

module.exports = { probe, extractPreview, exportVideo, fpsToRational, FRAME_BYTES, OUT_W, OUT_H };
