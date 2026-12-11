// 3D scans (capture pipeline phase 3): video upload -> job queue -> a worker with its own key ->
// result for review -> spots -> publish. Plus leases, retries, cancelling, and the cloud/own switch.
// The worker here is the test itself (no GPU tools needed); worker/pipeline.mjs has its own checks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-uploads-'));
process.env.MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-media-'));

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
const P = 'kweli.localhost';
let h, SUPER, own, view, savOwner, apt, worker;

before(async () => {
  const helpers = await import('./helpers.js');
  SUPER = helpers.SUPER;
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  apt = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'apartments');
});
after(() => h.close());

const fakeVideo = (n = 300000) => { const b = Buffer.alloc(n, 7); b.write('ftypisom', 4, 'latin1'); return b; };
const fakeSog = (n = 50000) => { const b = Buffer.alloc(n, 3); Buffer.from([0x50, 0x4b, 0x03, 0x04]).copy(b); return b; };
const fakeJpeg = () => { const b = Buffer.alloc(2000, 1); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return b; };
const MANIFEST = { kind: 'splat', rotation: [0, 0, 0], eyeHeight: 1.45, bounds: { min: [-4, 0, -5], max: [4, 0, 5] },
  stations: [{ name: 'Start', pos: [0, 1.45, 3], look: [0, 1.2, 1] }, { name: 'Spot 2', pos: [1, 1.45, -2], look: [1, 1.2, -4] }] };

async function put(host, token, url, buf, { part = 100000, type = 'video/mp4' } = {}) {
  let r;
  for (let at = 0; at < buf.length; at += part) {
    const end = Math.min(at + part, buf.length) - 1;
    r = await h.request(host, 'PUT', url, { token, raw: buf.subarray(at, end + 1),
      headers: { 'Content-Type': type, 'Content-Range': `bytes ${at}-${end}/${buf.length}`, 'Content-Length': end - at + 1 } });
    if (r.status !== 200) return r;
  }
  return r;
}
const newScan = async (title = 'Show flat scan (test)') =>
  (await h.request(MLI, 'POST', '/api/admin/captures', { token: own, body: { kind: 'splat', title, projectId: apt.id, capturedBy: 'Wanjiru (test)' } })).body.capture.id;
const uploadVideo = (id, buf = fakeVideo()) => put(MLI, own, `/api/admin/captures/${id}/uploads/vid${Math.random().toString(36).slice(2, 18).padEnd(16, '0')}`, buf);
const W = (method, p, opts = {}) => h.request(P, method, p, { token: worker, ...opts });

test('the super-admin adds a computer; its key only works on the worker API of the platform host', async () => {
  assert.equal((await h.request(P, 'POST', '/api/super/compute/workers', { body: { name: 'x' } })).status, 401);
  const r = await h.request(P, 'POST', '/api/super/compute/workers', { token: SUPER, body: { name: "Samuel's Mac (test)" } });
  assert.equal(r.status, 200);
  assert.match(r.body.key, /^kw_/);
  worker = r.body.key;
  const st = (await h.request(P, 'GET', '/api/super/compute', { token: SUPER })).body;
  assert.equal(st.mode, 'own');
  assert.equal(st.cloudReady, false);
  assert.ok(st.workers.some((w) => w.name === "Samuel's Mac (test)" && !w.online));
  assert.ok(!JSON.stringify(st).includes(worker), 'the key is never shown again');
  assert.equal((await W('POST', '/api/worker/claim', { body: {} })).body.job, null);
  assert.ok((await h.request(P, 'GET', '/api/super/compute', { token: SUPER })).body.workers.find((w) => w.name.includes('Mac')).online);
  assert.equal((await h.request(MLI, 'POST', '/api/worker/claim', { token: worker, body: {} })).status, 404, 'not on a tenant site');
  assert.equal((await h.request(P, 'POST', '/api/worker/claim', { token: 'kw_' + 'x'.repeat(30), body: {} })).status, 401);
  assert.equal((await h.request(P, 'POST', '/api/worker/claim', { token: own, body: {} })).status, 401, 'a staff token is not a worker key');
});

test('a phone video goes from upload to review to a published listing', async () => {
  const id = await newScan();
  assert.match((await put(MLI, own, `/api/admin/captures/${id}/uploads/notavideo0000000001`, Buffer.alloc(100, 1))).body.error, /MP4 or MOV/);
  const notMp4 = await put(MLI, own, `/api/admin/captures/${id}/uploads/notavideo0000000002`, Buffer.alloc(1000, 1));
  assert.match(notMp4.body.error, /isn't an MP4 or MOV/);
  const up = await uploadVideo(id);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.queued, true);
  let cap = (await h.request(MLI, 'GET', `/api/admin/captures/${id}`, { token: own })).body;
  assert.equal(cap.capture.status, 'queued');
  assert.equal(cap.job.status, 'queued');
  assert.equal(cap.job.workersOnline, 1);
  assert.equal((await h.request(MLI, 'GET', `/api/tours/${id}`)).status, 404);

  const { job } = (await W('POST', '/api/worker/claim', { body: { kinds: ['splat'], info: { os: 'darwin arm64' } } })).body;
  assert.ok(job);
  assert.equal(job.inputBytes, 300000);
  assert.equal((await h.request(MLI, 'GET', `/api/admin/captures/${id}`, { token: own })).body.capture.status, 'processing');
  // The video, in ranges.
  const part = await W('GET', `/api/worker/jobs/${job.id}/input`, { headers: { Range: 'bytes=4-11' } });
  assert.equal(part.status, 206);
  assert.equal(String(part.body), 'ftypisom');
  assert.equal((await W('POST', `/api/worker/jobs/${job.id}/progress`, { body: { stage: 'train', fraction: 0.4 } })).status, 200);
  cap = (await h.request(MLI, 'GET', `/api/admin/captures/${id}`, { token: own })).body;
  assert.equal(cap.job.stage, 'train');
  assert.equal(cap.job.progress, 0.4);

  // Results in parts; done needs a sane manifest.
  assert.equal((await put(P, worker, `/api/worker/jobs/${job.id}/files/evil.sh`, Buffer.alloc(10), { type: 'application/octet-stream' })).status, 400);
  assert.match((await W('POST', `/api/worker/jobs/${job.id}/done`, { body: { manifest: MANIFEST } })).body.error, /Upload scan.sog first/);
  assert.equal((await put(P, worker, `/api/worker/jobs/${job.id}/files/scan.sog`, fakeSog(), { part: 20000, type: 'application/octet-stream' })).body.done, true);
  await put(P, worker, `/api/worker/jobs/${job.id}/files/preview.jpg`, fakeJpeg(), { type: 'application/octet-stream' });
  const bad = await W('POST', `/api/worker/jobs/${job.id}/done`, { body: { manifest: { ...MANIFEST, stations: [{ name: 'Far', pos: [90, 1, 90], look: [0, 0, 0] }] } } });
  assert.match(bad.body.error, /outside the scan/);
  assert.equal((await W('POST', `/api/worker/jobs/${job.id}/done`, { body: { manifest: MANIFEST, stats: { minutes: 31 } } })).status, 200);

  cap = (await h.request(MLI, 'GET', `/api/admin/captures/${id}`, { token: own })).body;
  assert.equal(cap.capture.status, 'ready_for_review');
  assert.equal(cap.job.status, 'done');
  assert.match(cap.manifest.file, /^\/media\/mlima\/[0-9a-f]{32}\.sog$/);
  assert.match(cap.capture.preview, /\.jpg$/);
  assert.equal(cap.manifest.stations.length, 2);
  assert.match(cap.manifest.credit, /Filmed by: Wanjiru/);
  const sog = await h.request(MLI, 'GET', cap.manifest.file);
  assert.equal(sog.status, 200);
  assert.equal(sog.headers['content-type'], 'application/x-sog');

  // Staff rename and reorder spots; bad spots are refused; viewers can't.
  const spots = [{ ...MANIFEST.stations[1], name: 'Kitchen' }, { ...MANIFEST.stations[0], name: 'Living room' }];
  assert.equal((await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: view, body: { stations: spots } })).status, 403);
  assert.match((await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: own, body: { stations: [] } })).body.error, /at least one spot/);
  const ok = await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: own, body: { stations: spots } });
  assert.deepEqual(ok.body.manifest.stations.map((s) => s.name), ['Kitchen', 'Living room']);

  const pub = await h.request(MLI, 'POST', `/api/admin/captures/${id}/publish`, { token: own, body: { noFacesOrPlates: true, occupantsAgreed: true } });
  assert.equal(pub.body.capture.status, 'published');
  const unit = pub.body.units.find((u) => u.unit_type === '2 bedroom');
  await h.request(MLI, 'PUT', `/api/admin/captures/${id}/units`, { token: own, body: { plotIds: [unit.id] } });
  const shown = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.plots.find((u) => u.id === unit.id);
  assert.equal(shown.tour_kind, 'splat');
  const tour = (await h.request(MLI, 'GET', `/api/tours/${id}`)).body;
  assert.equal(tour.kind, 'splat');
  assert.equal(tour.file, cap.manifest.file);
  assert.equal(tour.stations[0].name, 'Kitchen');

  // Another company sees nothing; staff can't upload a scan file themselves.
  assert.equal((await h.request(SAV, 'GET', `/api/admin/captures/${id}`, { token: savOwner })).status, 404);
  assert.equal((await h.request(MLI, 'POST', '/api/admin/media', { token: own, raw: fakeSog(), headers: { 'Content-Type': 'application/x-sog' } })).status, 400);
  const log = (await h.request(MLI, 'GET', '/api/admin/audit?action=capture', { token: own })).body;
  assert.ok((log.items || log).some((e) => e.action === 'capture.processed'));
});

test('a worker that goes quiet loses the job; failures are reported in plain words; staff can try again', async () => {
  const id = await newScan('Lease test (test)');
  await uploadVideo(id);
  const { job } = (await W('POST', '/api/worker/claim', { body: {} })).body;
  // Its lease runs out.
  await h.db.run("UPDATE capture_jobs SET claimed_until = now() - interval '1 minute' WHERE id = ?", [job.id]);
  const again = (await W('POST', '/api/worker/claim', { body: {} })).body.job;
  assert.equal(again.id, job.id);
  assert.equal(again.attempt, 2);
  // A tool crash on the computer: queued again for another try.
  const r = await W('POST', `/api/worker/jobs/${job.id}/fail`, { body: { error: 'The processing computer had a problem', retry: true } });
  assert.equal(r.body.requeued, true);
  const third = (await W('POST', '/api/worker/claim', { body: {} })).body.job;
  assert.equal(third.attempt, 3);
  // A bad video: no retry.
  await W('POST', `/api/worker/jobs/${job.id}/fail`, { body: { error: "Couldn't work out the camera path. Film again: walk slowly", detail: 'mapper: no model', retry: true } });
  let cap = (await h.request(MLI, 'GET', `/api/admin/captures/${id}`, { token: own })).body;
  assert.equal(cap.capture.status, 'failed');
  assert.match(cap.job.error, /camera path/);
  assert.ok(!JSON.stringify(cap).includes('mapper: no model'), 'tool output stays with Kweli');
  assert.equal((await W('POST', `/api/worker/jobs/${job.id}/progress`, { body: { stage: 'train' } })).status, 409);
  cap = (await h.request(MLI, 'POST', `/api/admin/captures/${id}/retry`, { token: own })).body;
  assert.equal(cap.capture.status, 'queued');
  assert.equal(cap.job.attempts, 0);
  // Archiving cancels it; the worker is told to stop.
  const j2 = (await W('POST', '/api/worker/claim', { body: {} })).body.job;
  await h.request(MLI, 'POST', `/api/admin/captures/${id}/archive`, { token: own });
  assert.equal((await W('POST', `/api/worker/jobs/${j2.id}/progress`, { body: { stage: 'train' } })).status, 410);
  assert.equal((await W('POST', '/api/worker/claim', { body: {} })).body.job, null);
});

test('a revoked key stops working and its job goes back to the queue', async () => {
  const k2 = (await h.request(P, 'POST', '/api/super/compute/workers', { token: SUPER, body: { name: 'Old laptop (test)' } })).body;
  const id = await newScan('Revoke test (test)');
  await uploadVideo(id);
  const { job } = (await h.request(P, 'POST', '/api/worker/claim', { token: k2.key, body: {} })).body;
  assert.ok(job);
  assert.equal((await h.request(P, 'DELETE', `/api/super/compute/workers/${k2.id}`, { token: SUPER })).status, 200);
  assert.equal((await h.request(P, 'POST', '/api/worker/claim', { token: k2.key, body: {} })).status, 401);
  assert.equal((await W('POST', '/api/worker/claim', { body: {} })).body.job.id, job.id);
  await W('POST', `/api/worker/jobs/${job.id}/fail`, { body: { error: 'x' } });
});

test('the cloud switch: refused until set up; then rents a machine for waiting jobs and stops it when idle', async () => {
  const refused = await h.request(P, 'POST', '/api/super/compute', { token: SUPER, body: { mode: 'cloud' } });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /RUNPOD_API_KEY/);
  process.env.RUNPOD_API_KEY = 'rp_test';
  process.env.KWELI_PUBLIC_URL = 'https://kweli.example.test';
  try {
    const on = await h.request(P, 'POST', '/api/super/compute', { token: SUPER, body: { mode: 'cloud', cloud: { image: 'ghcr.io/example/kweli-worker:1', maxMachines: 1, maxHours: 2 } } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.cloudReady, true);
    const calls = [];
    const fake = async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (init.method === 'POST') return new Response(JSON.stringify({ id: 'pod123', status: 'PROVISIONING', cost: 0.69 }), { status: 201 });
      return new Response(null, { status: 204 });
    };
    const compute = await import('../src/compute.js');
    // Nothing waiting (and the own Mac is idle and online): no machine.
    await h.db.run("UPDATE capture_jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
    assert.equal((await compute.tick({ fetchImpl: fake })).started, 0);
    // Two jobs waiting, the Mac offline: one machine (the limit).
    await h.db.run("UPDATE capture_workers SET last_seen_at = now() - interval '1 hour' WHERE kind = 'own'");
    await uploadVideo(await newScan('Cloud 1 (test)'));
    await uploadVideo(await newScan('Cloud 2 (test)'));
    assert.equal((await compute.tick({ fetchImpl: fake })).started, 1);
    const create = calls.find((c) => c.method === 'POST');
    assert.equal(create.url, 'https://api.runpod.io/v2/pods');
    assert.equal(create.body.image, 'ghcr.io/example/kweli-worker:1');
    assert.deepEqual(create.body.restarts, { policy: 'NEVER', terminateOnExit: true });
    assert.match(create.body.env.KWELI_WORKER_KEY, /^kw_/);
    assert.ok(new Date(create.body.stopAt) - Date.now() < 2 * 3600e3 + 60e3, 'a hard stop time');
    assert.equal((await compute.tick({ fetchImpl: fake })).started, 0, 'never more than the limit');
    // The machine's own key works; once idle past the limit it is deleted.
    const cloudKey = create.body.env.KWELI_WORKER_KEY;
    const j = (await h.request(P, 'POST', '/api/worker/claim', { token: cloudKey, body: {} })).body.job;
    await h.request(P, 'POST', `/api/worker/jobs/${j.id}/fail`, { token: cloudKey, body: { error: 'x' } });
    await h.db.run("UPDATE capture_jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
    await h.db.run("UPDATE capture_workers SET last_job_at = now() - interval '30 minutes' WHERE kind = 'cloud'");
    const r = await compute.tick({ fetchImpl: fake });
    assert.equal(r.stopped, 1);
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/pods/pod123')));
    assert.equal((await h.request(P, 'POST', '/api/worker/claim', { token: cloudKey, body: {} })).status, 401);
    // Back to own computers only.
    assert.equal((await h.request(P, 'POST', '/api/super/compute', { token: SUPER, body: { mode: 'own' } })).body.mode, 'own');
  } finally {
    delete process.env.RUNPOD_API_KEY;
    delete process.env.KWELI_PUBLIC_URL;
  }
});

test('review fixes: no re-filming a published scan, last-try revoke fails the job, a new try starts its uploads afresh', async () => {
  // A published scan can't be replaced by a new video until it is back in review.
  const pubId = (await h.db.get("SELECT id FROM captures WHERE tenant_id = 'mlima' AND kind = 'splat' AND status = 'published'")).id;
  assert.match((await uploadVideo(pubId)).body.error, /is published/);
  // Its raw video was deleted on publishing.
  const { rawVideo } = await import('../src/capture-jobs.js');
  assert.equal(fs.existsSync(rawVideo('mlima', pubId)), false);

  const id = await newScan('Fresh try (test)');
  await uploadVideo(id);
  const { job } = (await W('POST', '/api/worker/claim', { body: {} })).body;
  await put(P, worker, `/api/worker/jobs/${job.id}/files/scan.sog`, fakeSog(40000).subarray(0, 20000), { type: 'application/octet-stream' })
    .catch(() => {});
  // Half an upload arrived; then the lease runs out and the job is claimed again: it starts from byte 0.
  await h.db.run("UPDATE capture_jobs SET claimed_until = now() - interval '1 minute' WHERE id = ?", [job.id]);
  const again = (await W('POST', '/api/worker/claim', { body: {} })).body.job;
  assert.equal(again.id, job.id);
  assert.equal((await W('GET', `/api/worker/jobs/${job.id}/files/scan.sog`)).body.received, 0);
  // On its last try, removing the computer fails the job instead of queueing it for nobody.
  await h.db.run('UPDATE capture_jobs SET attempts = 3 WHERE id = ?', [job.id]);
  const k = (await h.request(P, 'POST', '/api/super/compute/workers', { token: SUPER, body: { name: 'Spare (test)' } })).body;
  await h.db.run('UPDATE capture_jobs SET worker_id = ? WHERE id = ?', [k.id, job.id]);
  await h.request(P, 'DELETE', `/api/super/compute/workers/${k.id}`, { token: SUPER });
  const cap = (await h.request(MLI, 'GET', `/api/admin/captures/${id}`, { token: own })).body;
  assert.equal(cap.capture.status, 'failed');
  assert.match(cap.job.error, /three times/);
  // Staff can't restart a scan that is already being processed.
  await h.request(MLI, 'POST', `/api/admin/captures/${id}/retry`, { token: own });
  assert.match((await h.request(MLI, 'POST', `/api/admin/captures/${id}/retry`, { token: own })).body.error, /already being processed/);
});

test('review fixes: a cloud machine still starting up is not stopped as idle', async () => {
  process.env.RUNPOD_API_KEY = 'rp_test';
  process.env.KWELI_PUBLIC_URL = 'https://kweli.example.test';
  try {
    await h.request(P, 'POST', '/api/super/compute', { token: SUPER, body: { mode: 'cloud', cloud: { image: 'ghcr.io/example/kweli-worker:1' } } });
    const compute = await import('../src/compute.js');
    const { addWorker } = await import('../src/capture-jobs.js');
    const m = await addWorker('Booting (test)', 'cloud', { providerId: 'podboot' });
    await h.db.run("UPDATE capture_workers SET created_at = now() - interval '12 minutes' WHERE id = ?", [m.id]);
    const calls = [];
    const fake = async (url, init) => { calls.push(init.method); return new Response(JSON.stringify({ id: 'x', cost: 1 }), { status: 201 }); };
    await compute.tick({ fetchImpl: fake });
    assert.ok(!calls.includes('DELETE'), '12 minutes into booting is not idle');
    await h.db.run("UPDATE capture_workers SET created_at = now() - interval '25 minutes' WHERE id = ?", [m.id]);
    await compute.tick({ fetchImpl: fake });
    assert.ok(calls.includes('DELETE'), 'but never coming online is stopped');
  } finally {
    await h.request(P, 'POST', '/api/super/compute', { token: SUPER, body: { mode: 'own' } });
    delete process.env.RUNPOD_API_KEY;
    delete process.env.KWELI_PUBLIC_URL;
  }
});
