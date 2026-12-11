// Walk-throughs (captures): the demo tours become captures, and a 360° photo tour goes end to end:
// upload in parts (with resume), rooms and links, the publish checks, listings, and company isolation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-uploads-'));
process.env.MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-media-'));

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, view, savOwner, apt;

before(async () => {
  const { start } = await import('./helpers.js');
  h = await start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  const projects = (await h.request(MLI, 'GET', '/api/projects')).body;
  apt = projects.find((p) => p.kind === 'apartments');
  assert.ok(apt, 'Mlima has an apartment project');
});
after(() => h.close());

/** A JPEG-shaped buffer: SOI, a frame header with the size, filler, EOI (enough for the checks; never decoded). */
function fakeJpeg(width, height, bytes = 300000) {
  const buf = Buffer.alloc(bytes, 0x11);
  Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]).copy(buf, 0);
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[bytes - 2] = 0xff;
  buf[bytes - 1] = 0xd9;
  return buf;
}

async function upload(host, token, capId, buf, { part = 120000, uploadId = 'u' + Math.random().toString(36).slice(2, 20).padEnd(18, '0') } = {}) {
  let out;
  for (let at = 0; at < buf.length; at += part) {
    const end = Math.min(at + part, buf.length) - 1;
    out = await h.request(host, 'PUT', `/api/admin/captures/${capId}/uploads/${uploadId}`, {
      token, raw: buf.subarray(at, end + 1), headers: { 'Content-Type': 'image/jpeg', 'Content-Range': `bytes ${at}-${end}/${buf.length}`, 'Content-Length': end - at + 1 },
    });
    if (out.status !== 200) return out;
  }
  return out;
}

test('the demo tours become published captures, and listings say which viewer they open', async () => {
  const list = (await h.request(MLI, 'GET', '/api/admin/captures', { token: own })).body;
  const two = list.find((c) => c.id === 'two-bed');
  const three = [...list, ...(await h.request(SAV, 'GET', '/api/admin/captures', { token: savOwner })).body].find((c) => c.id === 'three-bed');
  assert.equal(two.source, 'builtin');
  assert.equal(two.status, 'published');
  assert.equal(two.kind, 'splat');
  assert.equal(three.kind, 'pano');
  assert.ok(two.usedBy.length > 0, 'listings use the demo scan');
  const pub = await h.request(MLI, 'GET', '/api/tours/two-bed');
  assert.equal(pub.status, 200);
  assert.equal(pub.body.file, '/tours/apartment.sog');
  const proj = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body;
  assert.ok(proj.plots.some((u) => u.tour === 'two-bed' && u.tour_kind === 'splat'));
  // A demo tour can be used but not changed.
  const edit = await h.request(MLI, 'PATCH', '/api/admin/captures/two-bed', { token: own, body: { title: 'Mine now' } });
  assert.equal(edit.status, 400);
  assert.match(edit.body.error, /can be used but not changed/);
});

test('a 360° photo tour: upload in parts, rooms and links, checks, publish, listings', async () => {
  const made = await h.request(MLI, 'POST', '/api/admin/captures', { token: sales, body: { kind: 'pano', title: '2-bedroom show flat (test)', projectId: apt.id, capturedBy: 'Njeri Mwangi (test)' } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.capture.id;
  assert.equal(made.body.capture.status, 'uploading');
  assert.equal((await h.request(MLI, 'GET', `/api/tours/${id}`)).status, 404, 'buyers cannot see it yet');

  // Parts must arrive in order; the server says where to carry on.
  const photo = fakeJpeg(4096, 2048);
  const uid = 'resume0000000000001';
  const first = await h.request(MLI, 'PUT', `/api/admin/captures/${id}/uploads/${uid}`, { token: sales, raw: photo.subarray(0, 100000),
    headers: { 'Content-Type': 'image/jpeg', 'Content-Range': `bytes 0-99999/${photo.length}`, 'Content-Length': 100000 } });
  assert.deepEqual(first.body, { done: false, received: 100000 });
  const skip = await h.request(MLI, 'PUT', `/api/admin/captures/${id}/uploads/${uid}`, { token: sales, raw: photo.subarray(200000, 250000),
    headers: { 'Content-Type': 'image/jpeg', 'Content-Range': `bytes 200000-249999/${photo.length}`, 'Content-Length': 50000 } });
  assert.equal(skip.status, 409);
  assert.equal((await h.request(MLI, 'GET', `/api/admin/captures/${id}/uploads/${uid}`, { token: sales })).body.received, 100000);
  const rest = await h.request(MLI, 'PUT', `/api/admin/captures/${id}/uploads/${uid}`, { token: sales, raw: photo.subarray(100000),
    headers: { 'Content-Type': 'image/jpeg', 'Content-Range': `bytes 100000-${photo.length - 1}/${photo.length}`, 'Content-Length': photo.length - 100000 } });
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.done, true);
  assert.match(rest.body.url, /^\/media\/mlima\/[0-9a-f]{32}\.jpg$/);
  const lounge = rest.body.url;

  // Only real 2:1 JPEGs of a useful size.
  assert.match((await upload(MLI, sales, id, fakeJpeg(4000, 3000))).body.error, /twice as wide/);
  assert.match((await upload(MLI, sales, id, fakeJpeg(1600, 800))).body.error, /too small/);
  const png = await h.request(MLI, 'PUT', `/api/admin/captures/${id}/uploads/pngpngpngpngpngpng`, { token: sales, raw: Buffer.alloc(10),
    headers: { 'Content-Type': 'image/png', 'Content-Range': 'bytes 0-9/10', 'Content-Length': 10 } });
  assert.match(png.body.error, /JPEG/);
  const bedroom = (await upload(MLI, sales, id, fakeJpeg(5760, 2880, 400000))).body.url;

  // Rooms: only this company's uploads; links only between its rooms.
  const foreign = await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: sales, body: { rooms: [{ name: 'Lounge', file: 'https://example.com/x.jpg' }] } });
  assert.equal(foreign.status, 400);
  const badLink = await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: sales,
    body: { rooms: [{ name: 'Lounge', file: lounge, hotspots: [{ to: 'Kitchen', yaw: 10, pitch: -5 }] }] } });
  assert.match(badLink.body.error, /isn't in this walk-through/);
  const dup = await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: sales, body: { rooms: [{ name: 'Lounge', file: lounge }, { name: 'lounge', file: bedroom }] } });
  assert.match(dup.body.error, /Two rooms are called/);
  const rooms = [
    { name: 'Lounge', file: lounge, startYaw: 30, hotspots: [{ to: 'Bedroom', yaw: 120.44, pitch: -8 }] },
    { name: 'Bedroom', file: bedroom, hotspots: [{ to: 'Lounge', label: 'Back to the lounge', yaw: -150, pitch: -6 }] },
  ];
  const saved = await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: sales, body: { rooms } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.capture.status, 'ready_for_review');
  assert.equal(saved.body.manifest.rooms[0].hotspots[0].yaw, 120.4);
  assert.equal(saved.body.manifest.rooms[0].hotspots[0].label, 'Bedroom');
  assert.equal(saved.body.manifest.kind, 'pano');
  assert.match(saved.body.manifest.credit, /Njeri Mwangi \(test\)/);

  // Staff can preview before publishing; viewers can look but not change.
  assert.equal((await h.request(MLI, 'GET', `/api/admin/captures/${id}`, { token: view })).status, 200);
  assert.equal((await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: view, body: { title: 'x' } })).status, 403);

  // Publishing needs both checks; listings need a published capture.
  const unit = saved.body.units.find((u) => u.unit_type === '2 bedroom');
  assert.equal((await h.request(MLI, 'PUT', `/api/admin/captures/${id}/units`, { token: sales, body: { plotIds: [unit.id] } })).status, 400);
  const noChecks = await h.request(MLI, 'POST', `/api/admin/captures/${id}/publish`, { token: sales, body: { noFacesOrPlates: true } });
  assert.match(noChecks.body.error, /anyone living there agreed/);
  const pub = await h.request(MLI, 'POST', `/api/admin/captures/${id}/publish`, { token: sales, body: { noFacesOrPlates: true, occupantsAgreed: true } });
  assert.equal(pub.body.capture.status, 'published');
  assert.equal(pub.body.capture.checks.by, 'sales@mlima.test');
  const tour = await h.request(MLI, 'GET', `/api/tours/${id}`);
  assert.equal(tour.status, 200);
  assert.equal(tour.body.rooms.length, 2);

  const assigned = await h.request(MLI, 'PUT', `/api/admin/captures/${id}/units`, { token: sales, body: { plotIds: [unit.id] } });
  assert.deepEqual(assigned.body.capture.usedBy.map((u) => u.id), [unit.id]);
  const shown = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.plots.find((u) => u.id === unit.id);
  assert.equal(shown.tour, id);
  assert.equal(shown.tour_kind, 'pano');
  const notOurs = await h.request(MLI, 'PUT', `/api/admin/captures/${id}/units`, { token: sales, body: { plotIds: ['nope'] } });
  assert.match(notOurs.body.error, /not in this project/);

  // Can't take it back while a listing shows it; can after.
  assert.match((await h.request(MLI, 'POST', `/api/admin/captures/${id}/unpublish`, { token: sales })).body.error, /take it off/);
  await h.request(MLI, 'PUT', `/api/admin/captures/${id}/units`, { token: sales, body: { plotIds: [] } });
  assert.equal((await h.request(MLI, 'POST', `/api/admin/captures/${id}/unpublish`, { token: sales })).body.capture.status, 'ready_for_review');
  assert.equal((await h.request(MLI, 'GET', `/api/tours/${id}`)).status, 404);

  // Another company sees none of it and can't borrow the photos.
  assert.equal((await h.request(SAV, 'GET', `/api/admin/captures/${id}`, { token: savOwner })).status, 404);
  assert.equal((await h.request(SAV, 'GET', `/api/tours/${id}`)).status, 404);
  assert.equal((await upload(SAV, savOwner, id, fakeJpeg(4096, 2048))).status, 404);
  const sav = (await h.request(SAV, 'POST', '/api/admin/captures', { token: savOwner, body: { title: 'Borrowed (test)' } })).body.capture.id;
  const borrow = await h.request(SAV, 'PATCH', `/api/admin/captures/${sav}`, { token: savOwner, body: { rooms: [{ name: 'Lounge', file: lounge }] } });
  assert.match(borrow.body.error, /must be one uploaded here/);

  // Every step is in the activity log.
  const log = (await h.request(MLI, 'GET', '/api/admin/audit?action=capture', { token: own })).body;
  const actions = new Set((log.items || log).map((e) => e.action));
  for (const a of ['capture.create', 'capture.upload', 'capture.publish', 'capture.assign', 'capture.unpublish']) assert.ok(actions.has(a), a);
});

test('unfinished uploads are capped per company', async () => {
  const id = (await h.request(MLI, 'POST', '/api/admin/captures', { token: own, body: { title: 'Cap test (test)' } })).body.capture.id;
  const part = (uid) => h.request(MLI, 'PUT', `/api/admin/captures/${id}/uploads/${uid}`, { token: own, raw: Buffer.alloc(10, 1),
    headers: { 'Content-Type': 'image/jpeg', 'Content-Range': 'bytes 0-9/1000', 'Content-Length': 10 } });
  let last;
  for (let i = 0; i < 21; i++) last = await part(`open${String(i).padStart(14, '0')}`);
  assert.equal(last.status, 429);
});

test('drone sites are not open yet; viewers cannot make walk-throughs', async () => {
  const r = await h.request(MLI, 'POST', '/api/admin/captures', { token: own, body: { kind: 'drone_site', title: 'Site (test)' } });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Drone captures are not open yet/);
  assert.equal((await h.request(MLI, 'POST', '/api/admin/captures', { token: view, body: { title: 'x' } })).status, 403);
});
