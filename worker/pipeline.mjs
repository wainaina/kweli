// Phone video -> 3D scan (.sog) that tour.js plays. Runs on the processing computer, never on the
// Kweli web server: a Mac (Apple GPU) today, a rented cloud GPU when that is switched on.
//
//   1. frames   ffmpeg pulls ~3 frames a second (120 to 300 in all), long side 1600 px
//   2. cameras  COLMAP works out where the phone was for each frame (structure from motion)
//   3. train    Brush trains a gaussian splat on those frames (Metal on a Mac, Vulkan/CUDA in the cloud)
//   4. tidy     the scan is stood upright, floor at 0, roughly in metres (from the phone's height),
//               stray "floaters" removed, compressed to .sog with splat-transform
//
// Splats are for looking, not measuring: the scale is an estimate and Kweli never shows sizes from it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EYE = 1.45;          // a phone held at chest height, in metres
const HOME = path.join(os.homedir(), '.kweli-worker');

/** Where each tool is: an env var, else the worker's own folder, else PATH. */
export function tools(env = process.env) {
  const find = (name, envVar, extra = []) => {
    if (env[envVar]) return env[envVar];
    for (const p of extra) if (fs.existsSync(p)) return p;
    for (const dir of String(env.PATH || '').split(path.delimiter)) {
      const p = path.join(dir, name);
      if (dir && fs.existsSync(p)) return p;
    }
    return '';
  };
  return {
    ffmpeg: find('ffmpeg', 'FFMPEG'),
    ffprobe: find('ffprobe', 'FFPROBE'),
    colmap: find('colmap', 'COLMAP'),
    brush: find('brush_app', 'BRUSH', [path.join(HOME, 'bin', 'brush_app')]),
    splatTransform: find('splat-transform', 'SPLAT_TRANSFORM', [path.join(HOME, 'node_modules', '.bin', 'splat-transform')]),
  };
}

export function missingTools(t = tools()) {
  return Object.entries(t).filter(([, v]) => !v).map(([k]) => k);
}

/** A failure staff can act on: `message` is shown to them, `detail` goes to the job log. */
export class ScanError extends Error {
  constructor(message, { detail = '', retry = false } = {}) {
    super(message);
    this.detail = detail;
    this.retry = retry;
  }
}

/** Run a command; resolves with its output, rejects with the last lines of it. */
export function run(cmd, args, { cwd, signal, onLine, log } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const tail = [];
    let out = '';
    const take = (chunk) => {
      const s = chunk.toString();
      out += s.length + out.length < 2e6 ? s : '';
      for (const line of s.split(/\r?\n|\r/)) {
        if (!line.trim()) continue;
        tail.push(line);
        if (tail.length > 40) tail.shift();
        onLine?.(line);
        log?.(line);
      }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const abort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', (e) => reject(new ScanError('A processing tool could not start', { detail: `${cmd}: ${e.message}` })));
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(new ScanError('Stopped', { detail: 'cancelled' }));
      if (code === 0) resolve(out);
      else reject(Object.assign(new Error(`${path.basename(cmd)} exited with ${code}`), { tail: tail.join('\n') }));
    });
  });
}

// ---------------- 1. frames ----------------
export async function frames(t, video, dir, opts) {
  const probe = JSON.parse(await run(t.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', video], opts));
  const v = probe.streams?.find((s) => s.codec_type === 'video');
  const seconds = Number(probe.format?.duration || v?.duration || 0);
  if (!v || !seconds) throw new ScanError("That file doesn't look like a video");
  if (seconds < 15) throw new ScanError(`The video is only ${Math.round(seconds)} seconds: film for at least 30 seconds, walking slowly through every room`);
  if (seconds > 10 * 60) throw new ScanError('The video is longer than 10 minutes: film one home at a time, 1 to 4 minutes is plenty');
  const want = Math.max(120, Math.min(300, Math.round(seconds * 3)));
  const fps = (want / seconds).toFixed(4);
  fs.mkdirSync(dir, { recursive: true });
  await run(t.ffmpeg, ['-v', 'error', '-y', '-i', video, '-vf', `fps=${fps},scale='if(gt(iw,ih),min(1600,iw),-2)':'if(gt(iw,ih),-2,min(1600,ih))'`,
    '-q:v', '2', path.join(dir, 'f%05d.jpg')], opts);
  const n = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).length;
  if (n < 30) throw new ScanError('Too few usable frames came out of the video');
  return { seconds, frames: n, width: v.width, height: v.height };
}

// ---------------- 2. cameras ----------------
/** COLMAP: features, matching along the video, mapping, then undistorted images for training. */
export async function cameras(t, work, opts, step = () => {}) {
  const db = path.join(work, 'colmap.db');
  const images = path.join(work, 'frames');
  const sparse = path.join(work, 'sparse');
  fs.rmSync(db, { force: true });
  fs.rmSync(sparse, { recursive: true, force: true });
  fs.mkdirSync(sparse, { recursive: true });
  const gpu = process.env.COLMAP_GPU === '1' ? '1' : '0';
  step('features');
  await run(t.colmap, ['feature_extractor', '--database_path', db, '--image_path', images, '--ImageReader.single_camera', '1',
    '--ImageReader.camera_model', 'OPENCV', '--FeatureExtraction.use_gpu', gpu, '--FeatureExtraction.max_image_size', '1600',
    // On CPU, fewer features keep brute-force matching to a couple of minutes (see below).
    ...(gpu === '1' ? [] : ['--SiftExtraction.max_num_features', '2500'])], opts);
  step('matching');
  await run(t.colmap, ['sequential_matcher', '--database_path', db, '--SequentialMatching.overlap', '12', '--FeatureMatching.use_gpu', gpu,
    // The CPU matcher's faiss index crashes in some builds (Homebrew COLMAP 4.2.1, part-way through a video);
    // brute force on 2500 features a frame matches 120 frames in about 2 minutes on an M-series Mac.
    ...(gpu === '1' ? [] : ['--SiftMatching.cpu_brute_force_matcher', '1'])], opts);
  step('mapping');
  await run(t.colmap, [process.env.COLMAP_MAPPER === 'global' ? 'global_mapper' : 'mapper', '--database_path', db, '--image_path', images, '--output_path', sparse], opts);
  // Keep the biggest model if the video broke into pieces.
  const models = fs.readdirSync(sparse).filter((d) => fs.existsSync(path.join(sparse, d, 'images.bin')));
  if (!models.length) throw new ScanError("Couldn't work out the camera path. Film again: walk slowly, keep the lights on, and avoid pointing at blank walls");
  let best = null;
  for (const m of models) {
    const txt = path.join(work, `model-${m}`);
    fs.mkdirSync(txt, { recursive: true });
    await run(t.colmap, ['model_converter', '--input_path', path.join(sparse, m), '--output_path', txt, '--output_type', 'TXT'], opts);
    const n = readImages(path.join(txt, 'images.txt')).length;
    if (!best || n > best.n) best = { m, n };
  }
  const total = fs.readdirSync(images).filter((f) => f.endsWith('.jpg')).length;
  if (best.n < total * 0.5) {
    throw new ScanError(`Only ${Math.round((best.n / total) * 100)}% of the video could be placed. Film again more slowly, turning gently, with the lights on`);
  }
  step('undistort');
  const dense = path.join(work, 'dense');
  fs.rmSync(dense, { recursive: true, force: true });
  await run(t.colmap, ['image_undistorter', '--image_path', images, '--input_path', path.join(sparse, best.m), '--output_path', dense, '--output_type', 'COLMAP'], opts);
  const txt = path.join(work, 'model-dense');
  fs.mkdirSync(txt, { recursive: true });
  await run(t.colmap, ['model_converter', '--input_path', path.join(dense, 'sparse'), '--output_path', txt, '--output_type', 'TXT'], opts);
  return { dense, txt, placed: best.n, total };
}

/** images.txt: every other line after the header is "ID QW QX QY QZ TX TY TZ CAMERA_ID NAME". */
export function readImages(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  const out = [];
  for (let i = 0; i < lines.length; i += 2) {
    const p = lines[i].trim().split(/\s+/);
    if (p.length < 10) continue;
    out.push({ q: p.slice(1, 5).map(Number), t: p.slice(5, 8).map(Number), name: p.slice(9).join(' ') });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** points3D.txt: "ID X Y Z R G B ERROR TRACK..." */
export function readPoints(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.trim().split(/\s+/).slice(1, 4).map(Number));
}

// ---------------- small 3D maths ----------------
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => mul(a, 1 / (Math.hypot(...a) || 1));
const mat3 = (q) => {
  const [w, x, y, z] = norm4(q);
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
  ];
};
const norm4 = (q) => { const n = Math.hypot(...q) || 1; return q.map((v) => v / n); };
const apply = (M, v) => [dot(M[0], v), dot(M[1], v), dot(M[2], v)];
const transpose = (M) => [0, 1, 2].map((i) => [0, 1, 2].map((j) => M[j][i]));
const matmul = (A, B) => [0, 1, 2].map((i) => [0, 1, 2].map((j) => A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]));
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))]; };

/**
 * Stand the scan up from the camera path. COLMAP's world has no up and no scale; a phone filming a
 * home is held upright at roughly chest height, so: up = opposite of the cameras' average "down",
 * floor = the low band of the points seen, scale = chest height / camera height above that floor.
 * Returns the transform (p' = scale * M * (p - origin)) plus bounds and starting spots in that frame.
 */
export function align(images, points) {
  const cams = images.map((im) => {
    const R = mat3(im.q);                        // world -> camera
    const Rt = transpose(R);
    return { c: mul(apply(Rt, im.t), -1), down: apply(Rt, [0, 1, 0]), fwd: apply(Rt, [0, 0, 1]), name: im.name };
  });
  if (cams.length < 10) throw new ScanError('Too few frames could be placed to build a scan');
  const up = norm(mul(cams.reduce((s, k) => add(s, k.down), [0, 0, 0]), -1));
  // Horizontal axes: first look direction (flattened) becomes -Z, so the scan opens facing where the video starts.
  let f0 = sub(cams[0].fwd, mul(up, dot(cams[0].fwd, up)));
  if (Math.hypot(...f0) < 1e-3) f0 = Math.abs(up[0]) < 0.9 ? cross(up, [1, 0, 0]) : cross(up, [0, 1, 0]);
  const zAxis = norm(mul(f0, -1));
  const xAxis = norm(cross(up, zAxis));
  const M = [xAxis, up, zAxis];                  // rows: world -> aligned
  const h = cams.map((k) => dot(k.c, up));
  const centre = mul(cams.reduce((s, k) => add(s, k.c), [0, 0, 0]), 1 / cams.length);
  // Floor: points near the path, low band. Without points, assume the camera is at chest height.
  const spread = Math.max(...cams.map((k) => Math.hypot(...sub(k.c, centre))), 1e-6);
  const near = points.filter((p) => { const d = sub(p, centre); const v = dot(d, up); return Math.hypot(...sub(d, mul(up, v))) < spread * 1.5; });
  const camH = pct(h, 0.5);
  let floor = near.length > 50 ? pct(near.map((p) => dot(p, up)), 0.03) : NaN;
  let above = camH - floor;
  const guessed = !(above > spread * 0.05);
  if (guessed) above = spread * 0.3 || 1;  // no usable floor: a rough guess, staff can still walk it
  floor = camH - above;
  const scale = EYE / above;
  const origin = add(sub(centre, mul(up, dot(centre, up))), mul(up, floor));
  const to = (p) => mul(apply(M, sub(p, origin)), scale);
  const path = cams.map((k) => ({ ...k, p: to(k.c), f: apply(M, k.fwd) }));
  const xs = path.map((k) => k.p[0]), zs = path.map((k) => k.p[2]);
  const pad = 0.6;
  const bounds = { min: [Math.min(...xs) - pad, 0, Math.min(...zs) - pad], max: [Math.max(...xs) + pad, 0, Math.max(...zs) + pad] };
  // Starting spots: spread along the walk (farthest-point picks, at least 1.5 m apart), in filming order.
  const picks = [0];
  while (picks.length < 6) {
    let best = -1, bestD = 0;
    path.forEach((k, i) => {
      const d = Math.min(...picks.map((j) => Math.hypot(k.p[0] - path[j].p[0], k.p[2] - path[j].p[2])));
      if (d > bestD) { bestD = d; best = i; }
    });
    if (bestD < 1.5) break;
    picks.push(best);
  }
  picks.sort((a, b) => a - b);
  const r1 = (v) => Math.round(v * 100) / 100;
  const stations = picks.map((i, n) => {
    const k = path[i];
    const fl = norm([k.f[0], 0, k.f[2]]);
    const pos = [r1(k.p[0]), EYE, r1(k.p[2])];
    return { name: n === 0 ? 'Start' : `Spot ${n + 1}`, pos, look: [r1(pos[0] + fl[0] * 2), 1.2, r1(pos[2] + fl[2] * 2)] };
  });
  const box = [bounds.min[0] - 3, -0.6, bounds.min[2] - 3, bounds.max[0] + 3, 4.5, bounds.max[2] + 3];
  return { M, origin, scale, up, floorGuessed: guessed, bounds, eyeHeight: EYE, stations, box, previewFrame: path[Math.floor(path.length / 2)].name };
}

/** Euler angles (degrees) for splat-transform's -r: it rotates X, then Y, then Z. */
export function eulerXYZ(R) {
  const sy = -R[2][0];
  const y = Math.asin(Math.max(-1, Math.min(1, sy)));
  let x, z;
  if (Math.abs(sy) < 0.9999) {
    x = Math.atan2(R[2][1], R[2][2]);
    z = Math.atan2(R[1][0], R[0][0]);
  } else {
    x = Math.atan2(-R[1][2], R[1][1]);
    z = 0;
  }
  const d = (r) => Math.round((r * 180) / Math.PI * 1e6) / 1e6;
  return [d(x), d(y), d(z)];
}

/**
 * splat-transform works in a frame turned 180° about Z (PlayCanvas's), so for p' = s·M·(p - o):
 * rotate by F·M·F, translate by -F·o first, then scale.
 */
export function transformArgs(a) {
  const F = [[-1, 0, 0], [0, -1, 0], [0, 0, 1]];
  const R = matmul(matmul(F, a.M), F);
  const t = mul(apply(F, a.origin), -1);
  const box = a.box.map((v, i) => (i % 3 === 2 ? v : -v));   // the box is given in the same flipped frame
  const [x0, y0, z0, x1, y1, z1] = box;
  return ['-t', t.join(','), '-r', eulerXYZ(R).join(','), '-s', String(a.scale),
    '-N', '-F', '-B', [Math.min(x0, x1), Math.min(y0, y1), z0, Math.max(x0, x1), Math.max(y0, y1), z1].join(',')];
}

// ---------------- 3. train ----------------
export async function train(t, dense, out, { steps = Number(process.env.SPLAT_STEPS || 20000), signal, log, onProgress } = {}) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const every = Math.max(500, Math.round(steps / 20));
  const watch = setInterval(() => {
    const done = fs.readdirSync(out).map((f) => Number(f.match(/^splat_(\d+)\.ply$/)?.[1] || 0)).reduce((a, b) => Math.max(a, b), 0);
    onProgress?.(Math.min(0.99, done / steps));
  }, 5000);
  try {
    await run(t.brush, [dense, '--total-steps', String(steps), '--max-resolution', '1600', '--export-every', String(every),
      '--export-path', out, '--export-name', 'splat_{iter}.ply', '--eval-every', String(steps * 10)], { signal, log });
  } finally {
    clearInterval(watch);
  }
  const plys = fs.readdirSync(out).filter((f) => /^splat_\d+\.ply$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  if (!plys.length) throw new ScanError('Building the 3D scan failed', { detail: 'brush wrote no ply' });
  return path.join(out, plys.at(-1));
}

// ---------------- 4. tidy and compress ----------------
export async function compress(t, ply, a, sog, opts) {
  fs.rmSync(sog, { force: true });
  await run(t.splatTransform, ['-q', '-w', ply, ...transformArgs(a), sog], opts);
  if (!fs.existsSync(sog) || fs.statSync(sog).size < 1000) throw new ScanError('Compressing the scan failed');
  return sog;
}

/**
 * A light copy for the free preview of a gated tour: the same splats with view-dependent colour (spherical
 * harmonic bands) removed, roughly half the size. Not needed for the scan, so a failure only skips it.
 */
export async function compressLite(t, ply, a, lite, opts) {
  fs.rmSync(lite, { force: true });
  try {
    await run(t.splatTransform, ['-q', '-w', ply, ...transformArgs(a), '-H', '0', lite], opts);
    return fs.existsSync(lite) && fs.statSync(lite).size > 1000 ? lite : null;
  } catch (e) {
    opts.log?.(`light copy skipped: ${e.message}`);
    return null;
  }
}

/** The whole job. stage(name, fraction) reports progress. Returns the files and the manifest. */
export async function makeScan({ video, work, signal, log, stage = () => {}, steps }) {
  const t = tools();
  const missing = missingTools(t);
  if (missing.length) throw new ScanError('The processing computer is missing tools', { detail: `missing: ${missing.join(', ')}`, retry: true });
  const opts = { signal, log };
  const wrapStep = async (name, fn) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ScanError) throw e;
      throw new ScanError(name, { detail: e.tail || e.message, retry: false });
    }
  };
  stage('frames', 0);
  const info = await wrapStep('Pulling frames from the video failed', () => frames(t, video, path.join(work, 'frames'), opts));
  stage('cameras', 0);
  const cams = await wrapStep("Couldn't work out the camera path", () => cameras(t, work, opts, (s) => stage('cameras', { features: 0.05, matching: 0.3, mapping: 0.55, undistort: 0.95 }[s])));
  const a = align(readImages(path.join(cams.txt, 'images.txt')), readPoints(path.join(cams.txt, 'points3D.txt')));
  stage('train', 0);
  const ply = await wrapStep('Building the 3D scan failed', () => train(t, cams.dense, path.join(work, 'train'), { steps, signal, log, onProgress: (f) => stage('train', f) }));
  stage('compress', 0);
  const sog = await wrapStep('Compressing the scan failed', () => compress(t, ply, a, path.join(work, 'scan.sog'), opts));
  const lite = await compressLite(t, ply, a, path.join(work, 'lite.sog'), opts);
  const preview = path.join(work, 'frames', a.previewFrame);
  return {
    sog, lite, preview,
    manifest: { kind: 'splat', rotation: [0, 0, 0], eyeHeight: a.eyeHeight, bounds: a.bounds, stations: a.stations },
    stats: { seconds: info.seconds, frames: info.frames, placed: cams.placed, scale: a.scale, floorGuessed: a.floorGuessed },
  };
}

// Run by hand: node worker/pipeline.mjs <video> <work dir> [steps]
if (import.meta.url === `file://${process.argv[1]}`) {
  const [video, work, steps] = process.argv.slice(2);
  const t0 = Date.now();
  const toolLog = fs.createWriteStream(path.join(work, '..', 'tools.log'));
  fs.mkdirSync(work, { recursive: true });
  makeScan({ video, work, log: (l) => toolLog.write(l + '\n'), steps: steps ? Number(steps) : undefined, stage: (s, f) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${s} ${f === undefined ? '' : Math.round(f * 100) + '%'}`) })
    .then((r) => console.log(JSON.stringify({ ...r, seconds: (Date.now() - t0) / 1000 }, null, 1)))
    .catch((e) => { console.error('FAILED:', e.message, e.detail || ''); process.exit(1); });
}
