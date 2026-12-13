#!/usr/bin/env node
// Kweli capture worker: pulls 3D-scan jobs from Kweli and processes them on this computer.
// Runs on your own machine (a Mac with Apple silicon is fine) or in the cloud image (worker/Dockerfile).
//
//   KWELI_URL=https://<platform host>  KWELI_WORKER_KEY=kw_...  node worker/capture-worker.mjs
//
// The key comes from the super-admin console (3D processing -> Add a computer). It only lets this
// worker take jobs, download their videos and upload the results; nothing else in Kweli.
// Options: WORKER_NAME (default: this computer's name), WORK_DIR, EXIT_WHEN_IDLE=<seconds> (cloud),
// SPLAT_STEPS (training steps, default 20000), and tool paths (see pipeline.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeScan, tools, missingTools, ScanError } from './pipeline.mjs';
import { convertIfc, ifcLibs } from './ifc.mjs';
import { modelLibs, optimizeModel } from './models.mjs';

const BASE = String(process.env.KWELI_URL || '').replace(/\/$/, '');
const KEY = process.env.KWELI_WORKER_KEY || '';
const NAME = process.env.WORKER_NAME || os.hostname();
const WORK = process.env.WORK_DIR || path.join(os.tmpdir(), 'kweli-worker');
const EXIT_WHEN_IDLE = Number(process.env.EXIT_WHEN_IDLE || 0) * 1000;
const PART = 4 * 1024 * 1024 - 1024;
const once = process.argv.includes('--once');

if (!BASE || !KEY) {
  console.error('Set KWELI_URL and KWELI_WORKER_KEY (from the super-admin console: 3D processing -> Add a computer).');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function call(method, p, { json, body, headers = {}, raw = false } = {}) {
  for (let tries = 1; ; tries++) {
    try {
      const res = await fetch(BASE + p, {
        method,
        headers: { Authorization: `Bearer ${KEY}`, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: json ? JSON.stringify(json) : body,
        signal: AbortSignal.timeout(raw ? 3600e3 : 120e3),
      });
      if (raw) {
        if (!res.ok) throw Object.assign(new Error(`${res.status}`), { status: res.status, fatal: res.status < 500 });
        return res;
      }
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(out.error || `${res.status}`), { status: res.status, fatal: res.status < 500 });
      return out;
    } catch (e) {
      if (e.fatal || tries >= 6) throw e;
      await sleep(1000 * 2 ** tries);
    }
  }
}

/** Download the job's video, carrying on from where a dropped connection left off. */
async function download(job, file) {
  for (let tries = 1; ; tries++) {
    const have = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (have >= job.inputBytes) return;
    try {
      const res = await call('GET', `/api/worker/jobs/${job.id}/input`, { raw: true, headers: have ? { Range: `bytes=${have}-` } : {} });
      if (have && res.status !== 206) fs.rmSync(file, { force: true });
      const out = fs.createWriteStream(file, { flags: have && res.status === 206 ? 'a' : 'w' });
      for await (const chunk of res.body) if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    } catch (e) {
      if (e.fatal || tries >= 6) throw e;
      await sleep(2000 * tries);
    }
  }
}

/** Upload a result in parts; after a failure ask how much arrived and carry on. */
async function upload(job, name, file) {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  try {
    let at = (await call('GET', `/api/worker/jobs/${job.id}/files/${name}`)).received;
    while (at < size) {
      const n = Math.min(PART, size - at);
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, at);
      try {
        const r = await call('PUT', `/api/worker/jobs/${job.id}/files/${name}`, { body: buf,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${at}-${at + n - 1}/${size}` } });
        at = r.received;
      } catch (e) {
        if (e.status !== 409) throw e;
        at = (await call('GET', `/api/worker/jobs/${job.id}/files/${name}`)).received;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function runJob(job) {
  const dir = path.join(WORK, job.id);
  fs.mkdirSync(dir, { recursive: true });
  const video = path.join(dir, 'input.video');
  const ac = new AbortController();
  let last = 0;
  let cancelled = false;
  const report = async (stage, fraction = 0, force = false) => {
    if (!force && Date.now() - last < 15000) return;
    last = Date.now();
    try {
      await call('POST', `/api/worker/jobs/${job.id}/progress`, { json: { stage, fraction } });
    } catch (e) {
      if (e.status === 410 || e.status === 409 || e.status === 404) { cancelled = true; ac.abort(); }
    }
  };
  // Keep the lease alive even through a long silent step.
  let current = ['frames', 0];
  const beat = setInterval(() => report(...current, true), 60000);
  try {
    log(`job ${job.id}: downloading ${(job.inputBytes / 1048576).toFixed(0)} MB`);
    await report({ splat: 'frames', ifc: 'convert' }[job.kind] || 'optimize', 0, true);
    await download(job, video);
    const t0 = Date.now();
    if (job.kind === 'model' || job.kind === 'ifc') {
      // An architect's model: an IFC file is converted first; then it is optimized like any .glb.
      const stage = (s, f) => { current = [s, f || 0]; report(s, f || 0); };
      let input = path.join(dir, 'input.glb');
      let converted = null;
      if (job.kind === 'ifc') {
        const ifc = path.join(dir, 'input.ifc');
        fs.renameSync(video, ifc);
        converted = await convertIfc({ input: ifc, output: input, stage });
        fs.rmSync(ifc, { force: true });
        log(`job ${job.id}: IFC converted: ${converted.parts} parts, ${converted.spaces} rooms, ${converted.triangles} triangles`);
      } else fs.renameSync(video, input);
      const r = await optimizeModel({ input, work: dir, stage });
      if (converted) r.stats = { ...r.stats, ifcParts: converted.parts, ifcSpaces: converted.spaces, ifcTriangles: converted.triangles };
      current = ['upload', 0];
      await report('upload', 0, true);
      await upload(job, 'model.glb', r.model);
      if (r.lod) await upload(job, 'lod.glb', r.lod).catch((e) => log(`job ${job.id}: light copy not taken: ${e.message}`));
      const res = await call('POST', `/api/worker/jobs/${job.id}/done`, { json: { stats: { ...r.stats, minutes: (Date.now() - t0) / 60000, worker: NAME } } });
      log(res?.refused ? `job ${job.id}: Kweli refused the model: ${res.error}` : `job ${job.id}: model done`);
      return;
    }
    if (job.kind !== 'splat') throw new ScanError(`This computer doesn't know how to do "${job.kind}" jobs: update the worker`, { retry: true });
    const r = await makeScan({
      video, work: dir, signal: ac.signal,
      stage: (s, f) => { current = [s, f || 0]; report(s, f || 0); },
    });
    log(`job ${job.id}: scan built in ${((Date.now() - t0) / 60000).toFixed(1)} min, uploading`);
    current = ['upload', 0];
    await report('upload', 0, true);
    await upload(job, 'scan.sog', r.sog);
    if (fs.existsSync(r.preview)) await upload(job, 'preview.jpg', r.preview);
    // An older Kweli doesn't take the light copy: the scan still goes through without it.
    if (r.lite && fs.existsSync(r.lite)) await upload(job, 'lite.sog', r.lite).catch((e) => log(`job ${job.id}: light copy not taken: ${e.message}`));
    await call('POST', `/api/worker/jobs/${job.id}/done`, { json: { manifest: r.manifest, stats: { ...r.stats, minutes: (Date.now() - t0) / 60000, worker: NAME } } });
    log(`job ${job.id}: done`);
  } catch (e) {
    if (cancelled) return log(`job ${job.id}: cancelled`);
    const scan = e instanceof ScanError;
    log(`job ${job.id}: failed: ${e.message}`, scan ? e.detail?.slice(-500) : e.stack);
    await call('POST', `/api/worker/jobs/${job.id}/fail`, { json: {
      error: scan ? e.message : e.fatal && e.status < 500 ? `Kweli refused the result: ${e.message}` : 'The processing computer had a problem',
      detail: String(scan ? e.detail : e.stack || e.message).slice(-4000),
      retry: scan ? e.retry : !(e.fatal && e.status < 500),   // a 4xx from Kweli (bad result, storage full) won't change on a rerun
    } }).catch((err) => log('could not report the failure:', err.message));
  } finally {
    clearInterval(beat);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const t = tools();
const missing = missingTools(t);
const canModels = Boolean(await modelLibs());
const canIfc = canModels && Boolean(await ifcLibs());
// What this computer can do: 3D scans (all the scan tools), models and IFC (the packages in worker/package.json).
const kinds = [...(missing.length ? [] : ['splat']), ...(canModels ? ['model'] : []), ...(canIfc ? ['ifc'] : [])];
const info = { os: `${os.platform()} ${os.arch()}`, cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 1073741824), tools: { ...Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Boolean(v)])), models: canModels, ifc: canIfc }, kinds };
if (!kinds.length) {
  console.error(`Missing tools: ${missing.join(', ')}, and the model packages (cd worker && npm install). See worker/README.md.`);
  process.exit(2);
}
if (missing.length) log(`3D scans skipped (missing ${missing.join(', ')}); taking model jobs only`);
log(`Kweli capture worker "${NAME}" -> ${BASE}`);
let idleSince = Date.now();
let stop = false;
process.on('SIGINT', () => { if (stop) process.exit(1); stop = true; log('stopping after the current job (Ctrl-C again to quit now)'); });
process.on('SIGTERM', () => { stop = true; });
while (!stop) {
  let r;
  try {
    r = await call('POST', '/api/worker/claim', { json: { kinds, info: { ...info, name: NAME } } });
  } catch (e) {
    if (e.status === 401) { console.error('Kweli does not know this worker key (revoked?)'); process.exit(3); }
    log('cannot reach Kweli:', e.message);
    await sleep(30000);
    continue;
  }
  if (r.job) {
    await runJob(r.job);
    idleSince = Date.now();
    if (once) break;
    continue;
  }
  if (once) break;
  if (EXIT_WHEN_IDLE && Date.now() - idleSince > EXIT_WHEN_IDLE) { log('idle: exiting'); break; }
  await sleep((r.wait || 15) * 1000);
}
