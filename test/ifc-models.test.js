// IFC files (Revit, ArchiCAD…): uploaded like a .glb, kept privately, turned into a model by the worker with
// web-ifc (no paid converter), then mapped and published like any model. The conversion test runs when the
// worker's packages are installed (cd worker && npm install) and is skipped otherwise.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-uploads-'));
process.env.MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-media-'));

const MLI = 'mlima.localhost';
let h, models, jobs, own, sales, apt;

/** A tiny IFC4 file: one storey with a wall and a room (a flat) in millimetres. */
function makeIfc({ space = 'A3' } = {}) {
  const L = [];
  let n = 0;
  const add = (s) => (L.push(`#${++n}=${s};`), `#${n}`);
  const g = () => `${n}`.padStart(22, '0');
  const o = add('IFCCARTESIANPOINT((0.,0.,0.))');
  const z = add('IFCDIRECTION((0.,0.,1.))'), x = add('IFCDIRECTION((1.,0.,0.))');
  const ax = add(`IFCAXIS2PLACEMENT3D(${o},${z},${x})`);
  const ctx = add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,${ax},$)`);
  const body = add(`IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${ctx},$,.MODEL_VIEW.,$)`);
  const units = add(`IFCUNITASSIGNMENT((${add('IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)')}))`);
  const proj = add(`IFCPROJECT('${g()}',$,'Test (test)',$,$,$,$,(${ctx}),${units})`);
  const sitePl = add(`IFCLOCALPLACEMENT($,${ax})`);
  const site = add(`IFCSITE('${g()}',$,'Site',$,$,${sitePl},$,$,.ELEMENT.,$,$,$,$,$)`);
  const st = add(`IFCBUILDINGSTOREY('${g()}',$,'Level 1',$,$,${add(`IFCLOCALPLACEMENT(${sitePl},${ax})`)},$,$,.ELEMENT.,0.)`);
  add(`IFCRELAGGREGATES('${g()}',$,$,$,${proj},(${site}))`);
  add(`IFCRELAGGREGATES('${g()}',$,$,$,${site},(${st}))`);
  const box = (name, cls, w, d, ht, at, extra) => {
    const prof = add(`IFCRECTANGLEPROFILEDEF(.AREA.,$,${add(`IFCAXIS2PLACEMENT2D(${add('IFCCARTESIANPOINT((0.,0.))')},$)`)},${w}.,${d}.)`);
    const rep = add(`IFCSHAPEREPRESENTATION(${body},'Body','SweptSolid',(${add(`IFCEXTRUDEDAREASOLID(${prof},${ax},${z},${ht}.)`)}))`);
    const pl = add(`IFCLOCALPLACEMENT(${sitePl},${add(`IFCAXIS2PLACEMENT3D(${add(`IFCCARTESIANPOINT((${at[0]}.,${at[1]}.,0.))`)},${z},${x})`)})`);
    return add(`${cls}('${g()}',$,'${name}',$,$,${pl},${add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${rep}))`)},$${extra})`);
  };
  const wall = box('Wall 1', 'IFCWALL', 4000, 200, 3000, [2000, -100], ',.STANDARD.');
  const room = box(space, 'IFCSPACE', 4000, 3000, 2800, [2000, 1500], ',.ELEMENT.,.SPACE.,$');
  add(`IFCRELCONTAINEDINSPATIALSTRUCTURE('${g()}',$,$,$,(${wall}),${st})`);
  add(`IFCRELAGGREGATES('${g()}',$,$,$,${st},(${room}))`);
  return Buffer.from(`ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('t.ifc','2026-12-13T00:00:00',(''),(''),'','','');\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\n${L.join('\n')}\nENDSEC;\nEND-ISO-10303-21;\n`);
}

const upload = (capId, buf, type = 'application/x-step') => h.request(MLI, 'PUT', `/api/admin/captures/${capId}/uploads/i${Math.random().toString(36).slice(2, 20).padEnd(18, '0')}`, {
  token: sales, raw: buf, headers: { 'Content-Type': type, 'Content-Range': `bytes 0-${buf.length - 1}/${buf.length}`, 'Content-Length': buf.length } });
const create = async () => (await h.request(MLI, 'POST', '/api/admin/captures', { token: sales, body: { kind: 'model', title: 'IFC block (test)', projectId: apt.id, capturedBy: 'Atelier Test (test)' } })).body.capture.id;

before(async () => {
  h = await (await import('./helpers.js')).start();
  models = await import('../src/models.js');
  jobs = await import('../src/capture-jobs.js');
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  const list = (await h.request(MLI, 'GET', '/api/projects')).body;
  apt = (await h.request(MLI, 'GET', `/api/projects/${list.find((p) => p.kind === 'apartments').id}`)).body;
});
after(() => h.close());

test('an IFC upload is kept privately and queued for the worker; only an IFC-capable worker takes it', async () => {
  const c = await create();
  const r = await upload(c, makeIfc());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.format, 'ifc');
  const cap = (await h.request(MLI, 'GET', `/api/admin/captures/${c}`, { token: sales })).body;
  assert.equal(cap.capture.status, 'queued');
  assert.equal(cap.manifest.upload.format, 'ifc');
  assert.equal(cap.manifest.file, undefined, 'nothing buyers could open yet');
  const w = await jobs.addWorker('IFC worker (test)');
  const worker = await jobs.workerFromKey(`Bearer ${w.key}`);
  assert.equal((await jobs.claim(worker, { kinds: ['splat', 'model'] })).job, null);
  const claimed = await jobs.claim(worker, { kinds: ['ifc'] });
  assert.equal(claimed.job.kind, 'ifc');
  assert.ok(fs.readFileSync(await jobs.input(worker, claimed.job.id), 'latin1').startsWith('ISO-10303-21;'));
  await jobs.fail(worker, claimed.job.id, { error: 'Stopped by the test' });
});

test('IFC size limits: 300 MB, and a .glb still 150 MB', async () => {
  const c = await create();
  const head = makeIfc().subarray(0, 64);
  const part = (total, type) => h.request(MLI, 'PUT', `/api/admin/captures/${c}/uploads/limits0000000000001`, { token: sales, raw: head,
    headers: { 'Content-Type': type, 'Content-Range': `bytes 0-63/${total}`, 'Content-Length': 64 } });
  assert.match((await part(models.IFC_MAX_BYTES + 1, 'application/x-step')).body.error, /300 MB as IFC/);
  assert.equal((await part(models.GLB_MAX_BYTES + 1, 'application/x-step')).status, 200, 'a 151 MB IFC is fine');
});

test('the worker turns an IFC file into a model with named parts and rooms, which then maps and publishes', async (t) => {
  const { ifcLibs, convertIfc, ifcText } = await import('../worker/ifc.mjs');
  assert.equal(ifcText('Caf\\X2\\00E9\\X0\\ A3'), 'Café A3');
  assert.ok(ifcText(`\\X2\\${'0041'.repeat(200000)}\\X0\\`).length <= 120, 'a huge escape is cut, not a crash');
  assert.equal(models.isIfc(Buffer.from('\uFEFFISO-10303-21;\nHEADER;')), true, 'a UTF-8 BOM first is fine');
  const { modelLibs, optimizeModel } = await import('../worker/models.mjs');
  if (!(await ifcLibs()) || !(await modelLibs())) return t.skip('the worker packages are not installed (cd worker && npm install)');
  const flat = apt.plots.find((p) => p.floor != null);
  const c = await create();
  assert.equal((await upload(c, makeIfc({ space: `Flat ${flat.number}` }))).status, 200);
  const w = await jobs.addWorker('IFC worker 2 (test)');
  const worker = await jobs.workerFromKey(`Bearer ${w.key}`);
  const claimed = await jobs.claim(worker, { kinds: ['ifc'] });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-ifc-'));
  const ifc = path.join(work, 'input.ifc');
  fs.copyFileSync(await jobs.input(worker, claimed.job.id), ifc);
  const converted = await convertIfc({ input: ifc, output: path.join(work, 'input.glb') });
  assert.deepEqual([converted.parts, converted.spaces], [2, 1]);
  const r = await optimizeModel({ input: path.join(work, 'input.glb'), work });
  const glb = fs.readFileSync(r.model);
  const checked = models.checkGlb(glb);
  // Rooms come first, so they are always among the parts staff can map.
  assert.deepEqual(checked.nodes, [`Flat ${flat.number}`, 'Wall 1']);
  // Standing on the ground (y = 0 is its lowest point), walls 3 m tall, centred across: the same way every time.
  const raw = models.checkGlb(fs.readFileSync(path.join(work, 'input.glb'))).json;
  const pos = raw.meshes.flatMap((m) => m.primitives.map((q) => raw.accessors[q.attributes.POSITION]));
  const lo = [0, 1, 2].map((k) => Math.min(...pos.map((a) => a.min[k]))), hi = [0, 1, 2].map((k) => Math.max(...pos.map((a) => a.max[k])));
  assert.ok(Math.abs(lo[1]) < 1e-3 && Math.abs(hi[1] - 3) < 1e-3, `height ${lo[1]}..${hi[1]}`);
  assert.ok(Math.abs(lo[0] + hi[0]) < 1e-3 && Math.abs(lo[2] + hi[2]) < 1e-3, 'centred');
  await jobs.putOutput(worker, claimed.job.id, 'model.glb', glb, { start: 0, end: glb.length - 1, total: glb.length });
  assert.equal((await jobs.done(worker, claimed.job.id, { stats: r.stats })).ok, true);
  const cap = (await h.request(MLI, 'GET', `/api/admin/captures/${c}`, { token: sales })).body;
  assert.equal(cap.capture.status, 'ready_for_review');
  const p = (x) => h.request(MLI, 'PATCH', `/api/admin/captures/${c}`, { token: sales, body: x });
  assert.equal((await p({ placement: { lat: apt.center_lat, lon: apt.center_lon }, parts: { [`Flat ${flat.number}`]: flat.id } })).status, 200);
  const pub = await h.request(MLI, 'POST', `/api/admin/captures/${c}/publish`, { token: own, body: { noFacesOrPlates: true, occupantsAgreed: true } });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  assert.equal(fs.existsSync(jobs.rawVideo('mlima', c)), false, 'the IFC file is deleted on publishing');
  const site = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.siteModel;
  assert.equal(site.parts[`Flat ${flat.number}`], flat.id);
});
