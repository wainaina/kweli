// 3D models of a development: an architect's .glb is checked, stored (or optimized by the worker when too big),
// placed on the map, its parts mapped to units, published on the project, and walked through by buyers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-uploads-'));
process.env.MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-media-'));

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, buildGlb, models, own, sales, savOwner, apt, plots, id;

const upload = (host, token, capId, buf, type = 'model/gltf-binary') => h.request(host, 'PUT', `/api/admin/captures/${capId}/uploads/m${Math.random().toString(36).slice(2, 20).padEnd(18, '0')}`, {
  token, raw: buf, headers: { 'Content-Type': type, 'Content-Range': `bytes 0-${buf.length - 1}/${buf.length}`, 'Content-Length': buf.length } });
const create = async (token = sales, body = {}) => (await h.request(MLI, 'POST', '/api/admin/captures', { token, body: { kind: 'model', title: 'Block A model (test)', projectId: apt.id, capturedBy: 'Atelier Test (test)', ...body } })).body;
const patch = (capId, body, token = sales) => h.request(MLI, 'PATCH', `/api/admin/captures/${capId}`, { token, body });
const box = (name, x) => ({ name, min: [x, 0, 0], max: [x + 7, 3, 10] });

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  ({ buildGlb } = await import('../src/glb-boxes.js'));
  models = await import('../src/models.js');
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  apt = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'apartments');
  apt = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body;
  plots = apt.plots;
});
after(() => h.close());

test('the GLB checks say what to change in the export', () => {
  const ok = buildGlb([box('Unit A1', 0), box('Unit A2', 8)]);
  assert.deepEqual(models.checkGlb(ok).nodes, ['Unit A1', 'Unit A2']);
  const wrongMagic = Buffer.from(ok);
  wrongMagic.write('nope', 0, 'latin1');
  assert.throws(() => models.checkGlb(wrongMagic), /isn't a \.glb/);
  const v1 = Buffer.from(ok);
  v1.writeUInt32LE(1, 4);
  assert.throws(() => models.checkGlb(v1), /version 1/);
  assert.throws(() => models.checkGlb(ok.subarray(0, ok.length - 4)), /cut short/);
  assert.throws(() => models.checkGlb(buildGlb([box('A', 0)], { extraJson: { images: [{ uri: 'textures/wall.png' }] } })), /points to other files/);
  assert.throws(() => models.checkGlb(buildGlb([box('A', 0)], { extensionsUsed: ['ADOBE_materials_thin_transparency'] })), /ADOBE_materials_thin_transparency/);
  assert.doesNotThrow(() => models.checkGlb(buildGlb([box('A', 0)], { extensionsUsed: ['KHR_materials_emissive_strength', 'EXT_meshopt_compression'] })));
});

test('upload: a small model is stored as it is; wrong files are refused', async () => {
  const made = await create();
  assert.equal(made.capture.kind, 'model');
  id = made.capture.id;
  assert.match((await upload(MLI, sales, id, Buffer.from('ISO-10303-21;\nHEADER;'), 'application/octet-stream')).body.error, /IFC/);
  assert.match((await upload(MLI, sales, id, Buffer.from('not a model at all, sorry'), 'application/octet-stream')).body.error, /isn't a \.glb/);
  assert.match((await upload(MLI, sales, id, buildGlb([box('A', 0)]), 'image/jpeg')).body.error, /\.glb/);
  const names = plots.slice(0, 3).map((p, i) => `Flat ${p.number}`);
  const r = await upload(MLI, sales, id, buildGlb(names.map((n, i) => box(n, i * 8)).concat([box('Lobby', 40)])));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.queued, false);
  assert.equal(r.body.nodes, 4);
  const c = (await h.request(MLI, 'GET', `/api/admin/captures/${id}`, { token: sales })).body;
  assert.equal(c.capture.status, 'ready_for_review');
  assert.match(c.manifest.file, /^\/media\/mlima\/[0-9a-f]{32}\.glb$/);
  assert.deepEqual(c.manifest.nodes, [...names, 'Lobby']);
  assert.equal((await h.request(MLI, 'GET', c.manifest.file)).status, 200);
  // A model can't be slipped in through the media library.
  const lib = await h.request(MLI, 'POST', '/api/admin/media', { token: own, raw: buildGlb([box('A', 0)]), headers: { 'Content-Type': 'model/gltf-binary' } });
  assert.equal(lib.status, 400);
});

test('placement: on the site, sane height, scale and units', async () => {
  assert.match((await h.request(MLI, 'POST', `/api/admin/captures/${id}/publish`, { token: sales, body: { noFacesOrPlates: true, occupantsAgreed: true } })).body.error, /Place the model/);
  const far = await patch(id, { placement: { lon: apt.center_lon + 0.05, lat: apt.center_lat, heading: 10 } });
  assert.match(far.body.error, /more than 2 km/);
  assert.match((await patch(id, { placement: { lon: apt.center_lon, lat: apt.center_lat, scale: 5000 } })).body.error, /scale/);
  assert.match((await patch(id, { placement: { lon: apt.center_lon, lat: apt.center_lat, scale: 0 } })).body.error, /scale/);
  const ok = await patch(id, { placement: { lon: apt.center_lon + 0.0001, lat: apt.center_lat, heading: -30, units: 'cm', scale: 1 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.manifest.placement.heading, 330);
  assert.equal(ok.body.manifest.placement.units, 'cm');
  assert.equal(ok.body.manifest.placement.height, apt.elevation, 'the project\'s ground height by default');
});

test('parts: each part once, to a unit of this project, each unit once', async () => {
  const [a, b] = plots;
  assert.match((await patch(id, { parts: { 'Not in the model': a.id } })).body.error, /no part called/);
  const other = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.id !== apt.id);
  const foreign = (await h.request(MLI, 'GET', `/api/projects/${other.id}`)).body.plots[0];
  assert.match((await patch(id, { parts: { [`Flat ${a.number}`]: foreign.id } })).body.error, /isn't in this project/);
  assert.match((await patch(id, { parts: { [`Flat ${a.number}`]: a.id, [`Flat ${b.number}`]: a.id } })).body.error, /mapped to two parts/);
  const ok = await patch(id, { parts: { [`Flat ${a.number}`]: a.id, [`Flat ${b.number}`]: b.id } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.manifest.parts, { [`Flat ${a.number}`]: a.id, [`Flat ${b.number}`]: b.id });
  assert.match((await patch(id, { modelStations: [{ name: 'Lobby', pos: [1, 1.6, 2], look: [9999, 0, 0] }] })).body.error, /no position/);
  assert.equal((await patch(id, { modelStations: [{ name: 'Lobby', pos: [41, 1.6, 5], look: [44, 1.6, 5] }, { name: 'Flat A', pos: [3, 1.6, 5], look: [5, 1.6, 5] }] })).status, 200);
});

test('publishing shows it on the project; buyers get the model, not staff-only fields; archiving takes it off', async () => {
  assert.equal((await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.siteModel, null);
  const pub = await h.request(MLI, 'POST', `/api/admin/captures/${id}/publish`, { token: sales, body: { noFacesOrPlates: true, occupantsAgreed: true } });
  assert.equal(pub.body.capture.status, 'published', JSON.stringify(pub.body));
  const p = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body;
  assert.equal(p.model, undefined);
  assert.equal(p.siteModel.id, id);
  assert.equal(p.siteModel.full, true);
  assert.match(p.siteModel.file, /\.glb$/);
  assert.equal(p.siteModel.placement.units, 'cm');
  assert.equal(Object.keys(p.siteModel.parts).length, 2);
  const tour = (await h.request(MLI, 'GET', `/api/tours/${id}`)).body;
  assert.equal(tour.kind, 'model');
  assert.equal(tour.stations.length, 2);
  assert.equal(tour.nodes, undefined, 'part list is for staff');
  assert.equal(tour.upload, undefined);
  assert.match(tour.capture, /architect/);
  // Gated: no model file for a signed-out buyer (there is no light copy), the map keeps its blocks.
  process.env.KWELI_DEMO_CODES = '1';
  await h.request(MLI, 'PUT', '/api/admin/settings/tours', { token: own, body: { gate: 'full' } });
  const gated = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.siteModel;
  assert.equal(gated.full, false);
  assert.equal(gated.file, '');
  const t2 = (await h.request(MLI, 'GET', `/api/tours/${id}`)).body;
  assert.deepEqual(t2.locked, ['Flat A']);
  assert.equal(t2.file, undefined);
  await h.request(MLI, 'PUT', '/api/admin/settings/tours', { token: own, body: { gate: 'off' } });
  // Another company sees nothing of it.
  assert.equal((await h.request(SAV, 'GET', `/api/tours/${id}`)).status, 404);
  assert.equal((await h.request(SAV, 'GET', `/api/admin/captures/${id}`, { token: savOwner })).status, 404);
  // Archived: off the project.
  assert.equal((await h.request(MLI, 'POST', `/api/admin/captures/${id}/archive`, { token: sales })).status, 200);
  assert.equal((await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.siteModel, null);
});

test('a model too big for phones goes to the worker; its result is checked and stored', async () => {
  const c = (await create(sales, { title: 'Big block (test)' })).capture.id;
  // A real GLB padded past the 40 MB a buyer downloads (padding inside an unused buffer view is still valid).
  const big = buildGlb([box('Flat X', 0)], { extraJson: {} });
  const pad = Buffer.alloc(models.PUBLISHED_MAX_BYTES + 1024);
  const padded = Buffer.concat([big.subarray(0, 8), Buffer.alloc(4), big.subarray(12), pad]);
  // Fix the header length and grow the binary chunk to hold the padding.
  padded.writeUInt32LE(padded.length, 8);
  const jsonLen = padded.readUInt32LE(12);
  const binAt = 20 + jsonLen;
  padded.writeUInt32LE(padded.readUInt32LE(binAt) + pad.length, binAt);
  const parts = [];
  for (let at = 0; at < padded.length; at += 4 * 1024 * 1024 - 1024) parts.push([at, Math.min(at + 4 * 1024 * 1024 - 1024, padded.length) - 1]);
  let r;
  const uid = 'bigmodel0000000001';
  for (const [s, e] of parts) {
    r = await h.request(MLI, 'PUT', `/api/admin/captures/${c}/uploads/${uid}`, { token: sales, raw: padded.subarray(s, e + 1),
      headers: { 'Content-Type': 'model/gltf-binary', 'Content-Range': `bytes ${s}-${e}/${padded.length}`, 'Content-Length': e - s + 1 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  assert.equal(r.body.queued, true);
  const job = await h.db.get("SELECT * FROM capture_jobs WHERE capture_id = ? AND kind = 'model'", [c]);
  assert.ok(job, 'a model job is queued');
  // The fake worker: claims model jobs, uploads an optimized model, and finishes.
  const jobs = await import('../src/capture-jobs.js');
  const w = await jobs.addWorker('Test worker (test)');
  const worker = await jobs.workerFromKey(`Bearer ${w.key}`);
  assert.equal((await jobs.claim(worker, { kinds: ['splat'] })).job, null, 'a scan-only worker doesn\'t take it');
  const claimed = await jobs.claim(worker, { kinds: ['model'] });
  assert.equal(claimed.job.kind, 'model');
  const optimized = buildGlb([box('Flat X', 0)]);
  await jobs.putOutput(worker, claimed.job.id, 'model.glb', optimized, { start: 0, end: optimized.length - 1, total: optimized.length });
  assert.equal((await jobs.done(worker, claimed.job.id, { stats: {} })).ok, true);
  const after = (await h.request(MLI, 'GET', `/api/admin/captures/${c}`, { token: sales })).body;
  assert.equal(after.capture.status, 'ready_for_review');
  assert.match(after.manifest.file, /\.glb$/);
  assert.deepEqual(after.manifest.nodes, ['Flat X']);
});

test('the demo model script makes a box per flat, named so "Match by name" finds the unit', async () => {
  const { boxesFor } = await import('../scripts/demo-model.js');
  const project = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body;
  const { nodes } = models.checkGlb(buildGlb(boxesFor(project)));
  const flats = project.plots.filter((u) => u.floor != null);
  for (const u of flats) assert.ok(nodes.includes(`Flat ${u.number}`), u.number);
  assert.equal(nodes.length, flats.length + 3);
});

test('damaged model descriptions are refused with a message, not a crash; odd part names are left out', () => {
  for (const extraJson of [{ nodes: {} }, { buffers: 5 }, { extensionsUsed: 'abc' }, { meshes: 'x' }]) {
    assert.throws(() => models.checkGlb(buildGlb([box('A', 0)], { extraJson })), /damaged|glTF 2\.0/, JSON.stringify(extraJson));
  }
  const c = models.checkGlb(buildGlb([box('__proto__', 0), box('constructor', 8), box('Flat 1', 16)]));
  assert.deepEqual(c.nodes, ['Flat 1']);
  assert.equal(c.tree.name.filter(Boolean).length, 1);
  assert.equal(c.tree.parent.length, c.json.nodes.length);
});

test('a part upload can\'t grow past the size its first part declared, or past the limit', async () => {
  const c = (await create()).capture.id;
  const glb = buildGlb([box('A', 0)]);
  const url = `/api/admin/captures/${c}/uploads/sizecheck0000000001`;
  const part = (buf, start, total) => h.request(MLI, 'PUT', url, { token: sales, raw: buf,
    headers: { 'Content-Type': 'model/gltf-binary', 'Content-Range': `bytes ${start}-${start + buf.length - 1}/${total}`, 'Content-Length': buf.length } });
  const head = glb.subarray(0, 100);
  assert.equal((await part(head, 0, glb.length)).status, 200);
  assert.match((await part(glb.subarray(100, 200), 100, glb.length * 1000)).body.error, /disagree/);
  assert.match((await part(glb.subarray(100, 200), 100, models.GLB_MAX_BYTES + 1)).body.error, /up to/);
  const done = await part(glb.subarray(100), 100, glb.length);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.done, true);
});

test('one published model per project; a moved model loses the old project\'s position and units', async () => {
  const pub = async (glbNames) => {
    const c = (await create()).capture.id;
    assert.equal((await upload(MLI, sales, c, buildGlb(glbNames.map((n, i) => box(n, i * 8))))).status, 200);
    assert.equal((await patch(c, { placement: { lat: apt.center_lat, lon: apt.center_lon } })).status, 200);
    const r = await h.request(MLI, 'POST', `/api/admin/captures/${c}/publish`, { token: own, body: { noFacesOrPlates: true, occupantsAgreed: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return c;
  };
  const a = await pub(['Old A']);
  const b = await pub(['New B']);
  const get = async (c) => (await h.request(MLI, 'GET', `/api/admin/captures/${c}`, { token: sales })).body;
  assert.equal((await get(a)).capture.status, 'ready_for_review');
  assert.equal((await get(b)).capture.status, 'published');
  assert.equal((await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.siteModel.id, b);
  // Moving a published model is refused; a model in review moves without its placement and units.
  const other = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.id !== apt.id);
  assert.match((await patch(b, { projectId: other.id })).body.error, /back to review/);
  const moved = await patch(a, { projectId: other.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.manifest.placement, undefined);
  await h.request(MLI, 'POST', `/api/admin/captures/${b}/unpublish`, { token: own });
});
