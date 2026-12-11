// Where 3D scans are processed: a switch the Kweli operator sets in the super-admin console.
//
//   own:   your own computer(s) run worker/capture-worker.mjs and pull jobs (today: a Mac).
//   cloud: Kweli also rents GPU machines when jobs are waiting, and stops them when the queue is empty.
//          Every machine gets its own worker key, a hard stop time (stopAt) and terminates when its
//          worker exits, so a forgotten machine can't keep billing. Limits: machines at once, hours each.
//
// Cloud provider: RunPod (REST v2, https://api.runpod.io/v2). Needs RUNPOD_API_KEY and a worker image
// (worker/Dockerfile) pushed to a registry. Until both are set the cloud option says it isn't set up.
import { db } from './db.js';
import { SalesError } from './sales.js';
import * as jobs from './capture-jobs.js';

const ROW = 'capture_compute';
const DEFAULTS = { mode: 'own', cloud: { gpu: 'NVIDIA GeForce RTX 4090', maxMachines: 1, maxHours: 3, image: '', cloudType: 'SECURE', idleMinutes: 5 } };
const RUNPOD = 'https://api.runpod.io/v2';

export async function settings() {
  const r = await db.get('SELECT value, updated_at FROM platform_settings WHERE key = ?', [ROW]);
  const v = r ? JSON.parse(r.value) : {};
  return { ...DEFAULTS, ...v, cloud: { ...DEFAULTS.cloud, ...(v.cloud || {}) }, updatedAt: r?.updated_at || null };
}

/** What the console shows: the switch, whether the cloud can be used, the computers and the queue. */
export async function status() {
  const s = await settings();
  return {
    ...s,
    cloudReady: cloudProblems(s).length === 0,
    cloudProblems: cloudProblems(s),
    workers: await jobs.workers(),
    queue: await jobs.queue(),
  };
}

function cloudProblems(s) {
  const out = [];
  if (!process.env.RUNPOD_API_KEY) out.push('RUNPOD_API_KEY is not set on the server');
  if (!s.cloud.image) out.push('No worker image: build worker/Dockerfile, push it, and enter its name');
  if (!process.env.KWELI_PUBLIC_URL) out.push('KWELI_PUBLIC_URL is not set: rented machines need an address to reach Kweli');
  return out;
}

export async function save(body) {
  const cur = await settings();
  const mode = body?.mode === undefined ? cur.mode : body.mode;
  if (!['own', 'cloud'].includes(mode)) throw new SalesError('mode is own or cloud');
  const c = { ...cur.cloud, ...(body?.cloud || {}) };
  const int = (v, lo, hi, name) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new SalesError(`${name} must be a whole number from ${lo} to ${hi}`);
    return n;
  };
  const cloud = {
    gpu: String(c.gpu || '').trim().slice(0, 80) || DEFAULTS.cloud.gpu,
    maxMachines: int(c.maxMachines, 1, 4, 'Machines at once'),
    maxHours: int(c.maxHours, 1, 12, 'Hours per machine'),
    idleMinutes: int(c.idleMinutes, 1, 60, 'Idle minutes'),
    image: String(c.image || '').trim().slice(0, 200),
    cloudType: c.cloudType === 'COMMUNITY' ? 'COMMUNITY' : 'SECURE',
  };
  if (cloud.image && !/^[a-z0-9][a-z0-9._\-/:@]+$/i.test(cloud.image)) throw new SalesError("That doesn't look like a container image name");
  const next = { mode, cloud };
  if (mode === 'cloud' && cloudProblems(next).length) throw new SalesError(`Cloud GPUs aren't set up yet: ${cloudProblems(next).join('; ')}`);
  await db.run('INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
    [ROW, JSON.stringify(next)]);
  return status();
}

// ---------------- RunPod ----------------
async function runpod(method, pathname, body, fetchImpl = fetch) {
  const res = await fetchImpl(`${RUNPOD}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${process.env.RUNPOD_API_KEY}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 204) return {};
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`RunPod ${method} ${pathname}: ${res.status} ${out.error || out.message || ''}`.trim()), { status: res.status });
  return out;
}

/** Rent one machine running the worker. It stops by itself at maxHours and is deleted when its worker exits. */
async function startMachine(s, fetchImpl) {
  const { id, key } = await jobs.addWorker('Cloud GPU (starting)', 'cloud');
  try {
    const pod = await runpod('POST', '/pods', {
      name: `kweli-capture-${id}`,
      image: s.cloud.image,
      gpu: { id: s.cloud.gpu, count: 1 },
      cloud: s.cloud.cloudType,
      disk: 60,
      env: { KWELI_URL: process.env.KWELI_PUBLIC_URL, KWELI_WORKER_KEY: key, WORKER_NAME: `cloud-${id}`, EXIT_WHEN_IDLE: String(s.cloud.idleMinutes * 60) },
      restarts: { policy: 'NEVER', terminateOnExit: true },
      stopAt: new Date(Date.now() + s.cloud.maxHours * 3600e3).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    }, fetchImpl);
    await db.run('UPDATE capture_workers SET name = ?, provider_id = ?, hourly_usd = ? WHERE id = ?',
      [`Cloud GPU ${s.cloud.gpu.replace(/^NVIDIA (GeForce )?/, '')}`, String(pod.id || ''), Number.isFinite(pod.cost) ? pod.cost : null, id]);
    return { id, providerId: pod.id };
  } catch (e) {
    await jobs.revokeWorker(id);
    throw e;
  }
}

async function stopMachine(w, why, fetchImpl) {
  // Its key goes first: even if the delete fails, the machine can't take work and its worker exits
  // (401), which deletes the machine (terminateOnExit). The delete is tried again on the next pass.
  await jobs.revokeWorker(w.id);
  if (w.provider_id) {
    await runpod('DELETE', `/pods/${encodeURIComponent(w.provider_id)}`, null, fetchImpl).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    await db.run("UPDATE capture_workers SET provider_id = '' WHERE id = ?", [w.id]);
  }
  console.log(`capture compute: stopped ${w.name} (${w.provider_id}): ${why}`);
}

/**
 * One pass of the dispatcher (every 30 s while cloud mode is on, and to clean up after it is off):
 * start machines for waiting jobs, stop machines that are idle, too old, or never came up.
 */
let ticking = false;
export async function tick(opts = {}) {
  if (ticking) return { started: 0, stopped: 0, skipped: true };   // a slow RunPod call must not overlap the next pass
  ticking = true;
  try {
    return await tickOnce(opts);
  } finally {
    ticking = false;
  }
}

async function tickOnce({ fetchImpl = fetch, now = Date.now() } = {}) {
  await jobs.sweep();
  const s = await settings();
  // Stopped machines whose delete failed are retried (they keep provider_id until RunPod confirms).
  for (const w of await db.all("SELECT * FROM capture_workers WHERE kind = 'cloud' AND state = 'stopped' AND provider_id <> '' AND stopped_at > now() - interval '1 day'")) {
    await runpod('DELETE', `/pods/${encodeURIComponent(w.provider_id)}`, null, fetchImpl)
      .then(() => db.run("UPDATE capture_workers SET provider_id = '' WHERE id = ?", [w.id]))
      .catch((e) => (e.status === 404 ? db.run("UPDATE capture_workers SET provider_id = '' WHERE id = ?", [w.id]) : console.error('capture compute: delete', e.message)));
  }
  const machines = await db.all("SELECT * FROM capture_workers WHERE kind = 'cloud' AND state IN ('starting', 'running')");
  const out = { started: 0, stopped: 0 };
  for (const w of machines) {
    const age = (now - new Date(w.created_at).getTime()) / 60000;
    const quiet = w.last_seen_at ? (now - new Date(w.last_seen_at).getTime()) / 60000 : age;
    // Idle counts only once it is up (pulling a big image can take a while): from its last job, or from when it came online.
    const since = w.last_job_at || w.online_at;
    const idle = w.state === 'running' && !w.current_job && since ? (now - new Date(since).getTime()) / 60000 : 0;
    let why = '';
    if (age > s.cloud.maxHours * 60 + 5) why = 'reached its time limit';
    else if (w.state === 'starting' && age > 20) why = 'never came online';
    else if (w.state === 'running' && quiet > 5) why = 'stopped answering';
    else if (idle > s.cloud.idleMinutes + 2) why = 'idle';
    else if (s.mode !== 'cloud' && !w.current_job) why = 'cloud processing switched off';
    if (why) {
      try {
        await stopMachine(w, why, fetchImpl);
      } catch (e) {
        console.error(`capture compute: stopping ${w.provider_id}:`, e.message);
      }
      out.stopped++;
    }
  }
  if (s.mode !== 'cloud' || cloudProblems(s).length) return out;
  const waiting = (await db.get("SELECT count(*)::int AS n FROM capture_jobs WHERE status = 'queued' AND attempts < ?", [jobs.MAX_ATTEMPTS])).n;
  const active = (await db.get("SELECT count(*)::int AS n FROM capture_workers WHERE kind = 'cloud' AND state IN ('starting', 'running')")).n;
  // Machines already up and free will take jobs; only rent for what they can't cover.
  const free = (await db.get("SELECT count(*)::int AS n FROM capture_workers WHERE state IN ('starting', 'running', 'active') AND current_job = '' AND (state = 'starting' OR last_seen_at > now() - interval '2 minutes')")).n;
  const want = Math.min(waiting - free, s.cloud.maxMachines - active);
  for (let i = 0; i < want; i++) {
    try {
      await startMachine(s, fetchImpl);
      out.started++;
    } catch (e) {
      console.error('capture compute: could not start a machine:', e.message);
      break;
    }
  }
  return out;
}

export function startDispatcher() {
  const t = setInterval(() => tick().catch((e) => console.error('capture compute:', e.message)), 30000);
  t.unref();
  return t;
}
