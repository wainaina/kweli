// Processing jobs for captures (phone video -> 3D scan), and the workers that run them.
// See docs/capture-pipeline-plan.md, phase 3. The web server never processes video itself: a worker
// (worker/capture-worker.mjs) on the company's own computer or on a rented cloud GPU pulls jobs here.
//
//   job:  queued -> running (leased to one worker, renewed by progress) -> done | failed | cancelled
//         a worker that goes quiet loses its lease and the job is queued again, up to 3 tries.
//   capture status follows: queued -> processing -> ready_for_review | failed
//
// Workers authenticate with their own key (shown once, stored hashed) and can reach only this API:
// claim a job, download its video, report progress, upload the result, finish. No tenant secrets.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { SalesError } from './sales.js';
import * as media from './media.js';
import * as models from './models.js';

export const LEASE_SECONDS = 10 * 60;
export const MAX_ATTEMPTS = 3;
export const SCAN_MAX_BYTES = 400 * 1024 * 1024;      // a compressed scan; typical 20 to 150 MB
export const ONLINE_SECONDS = 120;                    // a worker seen this recently is "online"
const STAGES = ['frames', 'cameras', 'train', 'compress', 'convert', 'optimize', 'upload'];
// lite.sog: the same scan without view-dependent colour (spherical harmonics), for the free preview of a gated tour.
// model.glb / lod.glb: a 3D model optimized by the worker (jobs "model" and "ifc"), and its light copy.
const OUTPUTS = { 'scan.sog': 'application/x-sog', 'lite.sog': 'application/x-sog', 'preview.jpg': 'image/jpeg', 'model.glb': 'model/gltf-binary', 'lod.glb': 'model/gltf-binary' };

const uploadDir = () => path.resolve(process.env.UPLOAD_DIR || path.join(media.localDir(), '..', 'uploads'));
/** The raw video of a capture: private, never served publicly; deleted after publishing (later: 30 days). */
export const rawVideo = (tenantId, captureId) => path.join(uploadDir(), tenantId, 'raw', `${captureId}.video`);
const jobFile = (jobId, name) => path.join(uploadDir(), '_jobs', `${jobId}-${name}`);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const text = (v, max) => String(v ?? '').trim().slice(0, max);

// ---------------- staff side ----------------
/** Queue a capture for processing (after its video arrived, or "try again"). Earlier open jobs are cancelled. */
export async function enqueue(tenantId, captureId, kind) {
  await cancelOpen(tenantId, captureId);
  const id = 'job_' + crypto.randomBytes(8).toString('hex');
  await db.run('INSERT INTO capture_jobs (id, tenant_id, capture_id, kind) VALUES (?, ?, ?, ?)', [id, tenantId, captureId, kind]);
  await db.run("UPDATE captures SET status = 'queued', updated_at = now() WHERE tenant_id = ? AND id = ?", [tenantId, captureId]);
  return id;
}

export async function cancelOpen(tenantId, captureId) {
  const gone = await db.all("UPDATE capture_jobs SET status = 'cancelled', finished_at = now() WHERE tenant_id = ? AND capture_id = ? AND status IN ('queued', 'running') RETURNING id",
    [tenantId, captureId]);
  for (const g of gone) await clearOutputs(g.id);
}

/** Drop a job's half-uploaded results: a new attempt starts its uploads from byte 0. */
async function clearOutputs(jobId) {
  for (const n of Object.keys(OUTPUTS)) await fs.promises.rm(jobFile(jobId, n), { force: true });
}

/** The latest job of a capture, for the staff page: where it is, in plain terms. */
export async function latest(tenantId, captureId) {
  const j = await db.get('SELECT * FROM capture_jobs WHERE tenant_id = ? AND capture_id = ? ORDER BY created_at DESC LIMIT 1', [tenantId, captureId]);
  if (!j) return null;
  const ahead = j.status === 'queued'
    ? (await db.get("SELECT count(*)::int AS n FROM capture_jobs WHERE status = 'queued' AND kind = ? AND created_at < ?", [j.kind, j.created_at])).n : 0;
  // Only computers that can do this kind of job count (a worker that never said is a scan worker).
  const online = (await db.get(`SELECT count(*)::int AS n FROM capture_workers WHERE state IN ('active', 'running', 'starting')
    AND (state = 'starting' OR last_seen_at > now() - interval '${ONLINE_SECONDS} seconds')
    AND jsonb_exists(COALESCE(NULLIF(info, '')::jsonb -> 'kinds', '["splat"]'::jsonb), ?)`, [j.kind])).n;
  return {
    id: j.id, status: j.status, stage: j.stage, progress: j.progress, attempts: j.attempts, error: j.error,
    createdAt: j.created_at, startedAt: j.started_at, finishedAt: j.finished_at, ahead, workersOnline: online,
  };
}

// ---------------- workers: keys ----------------
export async function addWorker(name, kind = 'own', extra = {}) {
  const key = 'kw_' + crypto.randomBytes(24).toString('base64url');
  const id = 'wk_' + crypto.randomBytes(6).toString('hex');
  await db.run('INSERT INTO capture_workers (id, name, kind, token_hash, state, provider_id, hourly_usd) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, text(name, 80) || 'Worker', kind, sha256(key), kind === 'cloud' ? 'starting' : 'active', extra.providerId || '', extra.hourlyUsd ?? null]);
  return { id, key };
}

export async function revokeWorker(id) {
  const w = await db.get("UPDATE capture_workers SET state = CASE WHEN kind = 'cloud' THEN 'stopped' ELSE 'revoked' END, stopped_at = now() WHERE id = ? RETURNING *", [String(id)]);
  if (!w) throw new SalesError('Not found', 404);
  // Its running job goes back to the queue straight away (or fails, if that was its last try).
  const j = await db.get("SELECT * FROM capture_jobs WHERE worker_id = ? AND status = 'running'", [w.id]);
  if (j) await giveBack(j, 'The processing computer stopped part-way');
  return w;
}

/** A job its worker let go of: queued again for another try, or failed after the last one. */
async function giveBack(j, error, detail = '') {
  await clearOutputs(j.id);
  if (j.attempts >= MAX_ATTEMPTS) return finishFailed(j, `${error}, three times. Try again, or film a shorter video.`, detail);
  await db.run("UPDATE capture_jobs SET status = 'queued', worker_id = '', claimed_until = NULL, error = ?, detail = ? WHERE id = ?", [error, detail, j.id]);
  await db.run("UPDATE captures SET status = 'queued', updated_at = now() WHERE tenant_id = ? AND id = ? AND status = 'processing'", [j.tenant_id, j.capture_id]);
}

/** The worker a request comes from, from its key. */
export async function workerFromKey(header) {
  const [scheme, key] = String(header || '').split(' ');
  if (scheme !== 'Bearer' || !/^kw_[A-Za-z0-9_-]{20,60}$/.test(key || '')) return null;
  return db.get("SELECT * FROM capture_workers WHERE token_hash = ? AND state IN ('active', 'starting', 'running')", [sha256(key)]);
}

export async function workers() {
  return (await db.all("SELECT * FROM capture_workers WHERE state <> 'revoked' AND (stopped_at IS NULL OR stopped_at > now() - interval '7 days') ORDER BY created_at DESC")).map((w) => ({
    id: w.id, name: w.name, kind: w.kind, state: w.state, providerId: w.provider_id, hourlyUsd: w.hourly_usd, info: JSON.parse(w.info || '{}'),
    currentJob: w.current_job, lastSeenAt: w.last_seen_at, lastJobAt: w.last_job_at, createdAt: w.created_at, stoppedAt: w.stopped_at,
    online: Boolean(w.last_seen_at && Date.now() - new Date(w.last_seen_at).getTime() < ONLINE_SECONDS * 1000),
  }));
}

export async function queue() {
  const rows = await db.all(`SELECT status, count(*)::int AS n FROM capture_jobs WHERE status IN ('queued', 'running')
    OR (finished_at > now() - interval '7 days') GROUP BY status`);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

// ---------------- workers: the job API ----------------
/** Fail jobs whose lease ran out too often; hand back the rest. */
export async function sweep() {
  const dead = await db.all(`UPDATE capture_jobs SET status = 'failed', finished_at = now(),
      error = CASE WHEN error = '' THEN 'Processing stopped part-way three times. Try again, or film a shorter video.' ELSE error END
    WHERE ((status = 'running' AND claimed_until < now()) OR status = 'queued') AND attempts >= ? RETURNING id, tenant_id, capture_id`, [MAX_ATTEMPTS]);
  for (const d of dead) {
    await clearOutputs(d.id);
    await db.run("UPDATE captures SET status = 'failed', updated_at = now() WHERE tenant_id = ? AND id = ?", [d.tenant_id, d.capture_id]);
  }
  // A lease that ran out with tries left: back in the queue, and the staff page says so.
  const back = await db.all(`UPDATE capture_jobs SET status = 'queued', worker_id = '', claimed_until = NULL
    WHERE status = 'running' AND claimed_until < now() AND attempts < ? RETURNING id, tenant_id, capture_id`, [MAX_ATTEMPTS]);
  for (const b of back) {
    await clearOutputs(b.id);
    await db.run("UPDATE captures SET status = 'queued', updated_at = now() WHERE tenant_id = ? AND id = ? AND status = 'processing'", [b.tenant_id, b.capture_id]);
  }
}

/** A worker asks for work. Returns { job } or { job: null }. Also its heartbeat. */
export async function claim(worker, body) {
  const info = JSON.stringify(body?.info && typeof body.info === 'object' ? body.info : {}).slice(0, 4000);
  await db.run(`UPDATE capture_workers SET last_seen_at = now(), online_at = COALESCE(online_at, now()), info = ?, state = CASE WHEN state = 'starting' THEN 'running' ELSE state END,
    current_job = '' WHERE id = ?`, [info, worker.id]);
  await sweep();
  const kinds = (Array.isArray(body?.kinds) ? body.kinds : ['splat']).map(String).slice(0, 5);
  const j = await db.get(`UPDATE capture_jobs SET status = 'running', worker_id = ?, attempts = attempts + 1, stage = '', progress = 0,
      claimed_until = now() + interval '${LEASE_SECONDS} seconds', started_at = COALESCE(started_at, now())
    WHERE id = (SELECT id FROM capture_jobs WHERE kind IN (${kinds.map(() => '?').join(', ')})
      AND status = 'queued' AND attempts < ?
      ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING *`, [worker.id, ...kinds, MAX_ATTEMPTS]);
  if (!j) return { job: null, wait: 15 };
  await clearOutputs(j.id);
  await db.run("UPDATE capture_workers SET current_job = ?, last_job_at = now() WHERE id = ?", [j.id, worker.id]);
  await db.run("UPDATE captures SET status = 'processing', updated_at = now() WHERE tenant_id = ? AND id = ?", [j.tenant_id, j.capture_id]);
  const st = await fs.promises.stat(rawVideo(j.tenant_id, j.capture_id)).catch(() => null);
  if (!st) {
    await finishFailed(j, j.kind === 'splat' ? 'The uploaded video is missing: upload it again' : 'The uploaded model is missing: upload it again', 'raw input not found');
    return { job: null, wait: 1 };
  }
  return { job: { id: j.id, kind: j.kind, attempt: j.attempts, inputBytes: st.size } };
}

/** The job, if this worker holds it and it is still wanted. */
async function held(worker, jobId) {
  const j = await db.get('SELECT * FROM capture_jobs WHERE id = ?', [String(jobId)]);
  if (!j || j.worker_id !== worker.id) throw new SalesError('Not your job', 404);
  if (j.status === 'cancelled') throw new SalesError('cancelled', 410);
  if (j.status !== 'running') throw new SalesError(`The job is ${j.status}`, 409);
  return j;
}

export async function progress(worker, jobId, body) {
  const j = await held(worker, jobId);
  const stage = STAGES.includes(body?.stage) ? body.stage : j.stage;
  const f = Math.max(0, Math.min(1, Number(body?.fraction) || 0));
  await db.run(`UPDATE capture_jobs SET stage = ?, progress = ?, claimed_until = now() + interval '${LEASE_SECONDS} seconds' WHERE id = ?`, [stage, f, j.id]);
  await db.run('UPDATE capture_workers SET last_seen_at = now() WHERE id = ?', [worker.id]);
  return { ok: true };
}

/** Path of the job's video, for streaming to the worker. */
export async function input(worker, jobId) {
  const j = await held(worker, jobId);
  return rawVideo(j.tenant_id, j.capture_id);
}

/** The worker uploads a result file in parts (scan.sog, preview.jpg). */
export async function putOutput(worker, jobId, name, buf, range) {
  const j = await held(worker, jobId);
  if (!OUTPUTS[name]) throw new SalesError('Unknown output');
  const { start, end, total } = range || {};
  if (![start, end, total].every(Number.isInteger) || start < 0 || end < start || end >= total) throw new SalesError('Send a Content-Range header: bytes start-end/total');
  if (total > SCAN_MAX_BYTES) throw new SalesError(`A scan can be up to ${SCAN_MAX_BYTES / 1048576} MB`);
  if (buf.length !== end - start + 1) throw new SalesError('The part is not the size its range says');
  const file = jobFile(j.id, name);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const have = (await fs.promises.stat(file).catch(() => null))?.size || 0;
  if (start !== have) throw Object.assign(new SalesError(`Expected the part starting at byte ${have}`, 409), { received: have });
  await fs.promises.appendFile(file, buf);
  await db.run(`UPDATE capture_jobs SET claimed_until = now() + interval '${LEASE_SECONDS} seconds' WHERE id = ?`, [j.id]);
  return { received: end + 1, done: end + 1 === total };
}

export async function outputReceived(worker, jobId, name) {
  const j = await held(worker, jobId);
  if (!OUTPUTS[name]) throw new SalesError('Unknown output');
  return { received: (await fs.promises.stat(jobFile(j.id, name)).catch(() => null))?.size || 0 };
}

const finite = (v) => Number.isFinite(Number(v));
const vec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(finite);

/** Check a scan's viewer settings: from the worker, or edited by staff. */
export function checkScanManifest(m, { forStaff = false } = {}) {
  const b = m?.bounds;
  if (!b || !vec3(b.min) || !vec3(b.max)) throw new SalesError('The scan has no walkable area');
  const span = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]);
  if (!(span > 0.5 && span < 500)) throw new SalesError('The scan came out the wrong size');
  const eye = Number(m.eyeHeight);
  if (!(eye > 0.3 && eye < 3)) throw new SalesError('The eye height must be between 0.3 and 3 metres');
  if (!Array.isArray(m.stations) || !m.stations.length) throw new SalesError(forStaff ? 'Keep at least one spot to start from' : 'The scan has no starting spot');
  if (m.stations.length > 12) throw new SalesError('Up to 12 spots');
  const near = (p) => p[0] >= b.min[0] - 1 && p[0] <= b.max[0] + 1 && p[2] >= b.min[2] - 1 && p[2] <= b.max[2] + 1;
  const names = new Set();
  const stations = m.stations.map((s, i) => {
    const name = text(s?.name, 60);
    if (!name) throw new SalesError(`Spot ${i + 1} needs a name`);
    if (names.has(name.toLowerCase())) throw new SalesError(`Two spots are called "${name}"`);
    names.add(name.toLowerCase());
    if (!vec3(s.pos) || !vec3(s.look)) throw new SalesError(`Spot "${name}" has no position`);
    if (!near(s.pos)) throw new SalesError(`Spot "${name}" is outside the scan`);
    const r = (v) => Math.round(Number(v) * 100) / 100;
    return { name, pos: s.pos.map(r), look: s.look.map(r) };
  });
  const rot = vec3(m.rotation) ? m.rotation.map(Number) : [0, 0, 0];
  return { rotation: rot, eyeHeight: Math.round(eye * 100) / 100, bounds: { min: b.min.map(Number), max: b.max.map(Number) }, stations };
}

/** The worker is done: store the scan with the company's media and put the capture up for review. */
export async function done(worker, jobId, body) {
  const j = await held(worker, jobId);
  if (j.kind === 'model' || j.kind === 'ifc') return doneModel(worker, j, body);
  const view = checkScanManifest(body?.manifest);
  const sogFile = jobFile(j.id, 'scan.sog');
  const sog = await fs.promises.readFile(sogFile).catch(() => null);
  if (!sog) throw new SalesError('Upload scan.sog first');
  const prev = await fs.promises.readFile(jobFile(j.id, 'preview.jpg')).catch(() => null);
  const by = `worker:${worker.name}`;
  // With private tours on, the full scan is kept private; the light copy and the picture stay public.
  const scan = await media.put(j.tenant_id, sog, 'application/x-sog', by, { maxBytes: SCAN_MAX_BYTES, private: media.privateTours() });
  const preview = prev ? (await media.put(j.tenant_id, prev, 'image/jpeg', by, { maxBytes: 10 * 1024 * 1024 })).url : '';
  const liteBuf = await fs.promises.readFile(jobFile(j.id, 'lite.sog')).catch(() => null);
  const lite = liteBuf && liteBuf.length < sog.length ? await media.put(j.tenant_id, liteBuf, 'application/x-sog', by, { maxBytes: SCAN_MAX_BYTES }) : null;
  const c = await db.get('SELECT manifest FROM captures WHERE tenant_id = ? AND id = ?', [j.tenant_id, j.capture_id]);
  // A new scan replaces the old light copy too (none, if this run made none).
  const { lite: _oldLite, liteBytes: _oldLiteBytes, ...before } = JSON.parse(c?.manifest || '{}');
  const m = { ...before, ...view, file: scan.url, preview, scanBytes: sog.length, ...(lite && { lite: lite.url, liteBytes: liteBuf.length }) };
  await db.run("UPDATE captures SET manifest = ?, status = 'ready_for_review', updated_at = now() WHERE tenant_id = ? AND id = ?",
    [JSON.stringify(m), j.tenant_id, j.capture_id]);
  await db.run("UPDATE capture_jobs SET status = 'done', stage = 'upload', progress = 1, finished_at = now(), stats = ? WHERE id = ?",
    [JSON.stringify(body?.stats && typeof body.stats === 'object' ? body.stats : {}).slice(0, 4000), j.id]);
  await db.run("UPDATE capture_workers SET current_job = '', last_seen_at = now(), last_job_at = now() WHERE id = ?", [worker.id]);
  for (const n of Object.keys(OUTPUTS)) await fs.promises.rm(jobFile(j.id, n), { force: true });
  return { ok: true, tenantId: j.tenant_id, captureId: j.capture_id };
}

/** A model the worker optimized (or converted from IFC): checked again, stored, up for placing and review. */
async function doneModel(worker, j, body) {
  const glb = await fs.promises.readFile(jobFile(j.id, 'model.glb')).catch(() => null);
  if (!glb) throw new SalesError('Upload model.glb first');
  let checked;
  try {
    checked = models.checkGlb(glb);
  } catch (e) {
    return refuseModel(worker, j, `The optimized model failed its checks: ${e.message}`);
  }
  if (glb.length > models.PUBLISHED_MAX_BYTES) {
    return refuseModel(worker, j, `Even optimized, the model is ${Math.round(glb.length / 1048576)} MB (the most is ${models.PUBLISHED_MAX_BYTES / 1048576} MB): export it with fewer details or smaller textures, then upload it again`);
  }
  const by = `worker:${worker.name}`;
  const file = await media.put(j.tenant_id, glb, 'model/gltf-binary', by, { maxBytes: models.PUBLISHED_MAX_BYTES, private: media.privateTours() });
  const lodBuf = await fs.promises.readFile(jobFile(j.id, 'lod.glb')).catch(() => null);
  let lod = null, lodTree = null;
  if (lodBuf && lodBuf.length < glb.length) {
    try {
      lodTree = models.checkGlb(lodBuf).tree;
      lod = await media.put(j.tenant_id, lodBuf, 'model/gltf-binary', by, { maxBytes: models.PUBLISHED_MAX_BYTES });
    } catch { lod = null; }
  }
  const c = await db.get('SELECT manifest FROM captures WHERE tenant_id = ? AND id = ?', [j.tenant_id, j.capture_id]);
  const { lod: oldLod, lodTree: _oldTree, parts: oldParts, ...before } = JSON.parse(c?.manifest || '{}');
  const oldFile = before.file;
  // Mapped parts stay where the optimized model kept the same names.
  const parts = Object.fromEntries(Object.entries(oldParts || {}).filter(([n]) => checked.nodes.includes(n)));
  const m = { ...before, file: file.url, fileBytes: glb.length, nodes: checked.nodes, tree: checked.tree, ...(Object.keys(parts).length && { parts }), ...(lod && { lod: lod.url, lodTree }) };
  await db.run("UPDATE captures SET manifest = ?, status = 'ready_for_review', updated_at = now() WHERE tenant_id = ? AND id = ?", [JSON.stringify(m), j.tenant_id, j.capture_id]);
  await db.run("UPDATE capture_jobs SET status = 'done', stage = 'upload', progress = 1, finished_at = now(), stats = ? WHERE id = ?",
    [JSON.stringify(body?.stats && typeof body.stats === 'object' ? body.stats : {}).slice(0, 4000), j.id]);
  await db.run("UPDATE capture_workers SET current_job = '', last_seen_at = now(), last_job_at = now() WHERE id = ?", [worker.id]);
  for (const n of Object.keys(OUTPUTS)) await fs.promises.rm(jobFile(j.id, n), { force: true });
  // The model this replaces isn't needed any more.
  for (const u of [oldFile, oldLod]) if (u && u !== file.url && u !== lod?.url) await media.removeByUrl(j.tenant_id, u);
  return { ok: true, tenantId: j.tenant_id, captureId: j.capture_id };
}

/** The worker's model can't be used: the job fails (another try would give the same), and the worker is free. */
async function refuseModel(worker, j, error) {
  await finishFailed(j, error);
  await db.run("UPDATE capture_workers SET current_job = '', last_seen_at = now() WHERE id = ?", [worker.id]);
  return { ok: false, refused: true, error };
}

async function finishFailed(j, error, detail = '') {
  await db.run("UPDATE capture_jobs SET status = 'failed', error = ?, detail = ?, finished_at = now() WHERE id = ?", [error, detail, j.id]);
  await db.run("UPDATE captures SET status = 'failed', updated_at = now() WHERE tenant_id = ? AND id = ?", [j.tenant_id, j.capture_id]);
  for (const n of Object.keys(OUTPUTS)) await fs.promises.rm(jobFile(j.id, n), { force: true });
}

/** The worker gave up. retry: the computer had a problem (another try may work); else the video itself is the problem. */
export async function fail(worker, jobId, body) {
  const j = await held(worker, jobId);
  const error = text(body?.error, 300) || 'Processing failed';
  const detail = text(body?.detail, 4000);
  await db.run("UPDATE capture_workers SET current_job = '', last_seen_at = now() WHERE id = ?", [worker.id]);
  if (body?.retry === true && j.attempts < MAX_ATTEMPTS) {
    await giveBack(j, error, detail);
    return { ok: true, requeued: true };
  }
  await finishFailed(j, error, detail);
  return { ok: true, tenantId: j.tenant_id, captureId: j.capture_id };
}
