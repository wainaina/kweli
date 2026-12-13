// Private tour files (KWELI_PRIVATE_TOURS=1): full-quality room photos are stored with no public
// address and reach a browser only as a link that works for 30 minutes. Off by default.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-uploads-'));
process.env.MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-media-'));
process.env.KWELI_DEMO_CODES = '1';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, media, own, sales, savOwner, apt, id, rooms;

function fakeJpeg(width, height, bytes = 300000, fill = 0x11) {
  const buf = Buffer.alloc(bytes, fill);
  Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]).copy(buf, 0);
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[bytes - 2] = 0xff;
  buf[bytes - 1] = 0xd9;
  return buf;
}
const upload = (host, token, capId, buf) => h.request(host, 'PUT', `/api/admin/captures/${capId}/uploads/u${Math.random().toString(36).slice(2, 20).padEnd(18, '0')}`, {
  token, raw: buf, headers: { 'Content-Type': 'image/jpeg', 'Content-Range': `bytes 0-${buf.length - 1}/${buf.length}`, 'Content-Length': buf.length } });
const get = (url, host = MLI) => h.request(host, 'GET', url);

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  media = await import('../src/media.js');
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  apt = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'apartments');
});
after(() => {
  delete process.env.KWELI_PRIVATE_TOURS;
  return h.close();
});

test('the S3 presigned link matches AWS\'s published example', () => {
  const q = media.presign({ host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', expires: 86400, now: new Date('2013-05-24T00:00:00Z') });
  assert.match(q, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
});

test('off by default: room photos are public media, as before', async () => {
  const c = (await h.request(MLI, 'POST', '/api/admin/captures', { token: sales, body: { kind: 'pano', title: 'Public flat (test)', projectId: apt.id } })).body.capture.id;
  const r = await upload(MLI, sales, c, fakeJpeg(4096, 2048, 300000, 0x21));
  assert.match(r.body.url, /^\/media\/mlima\/[0-9a-f]{32}\.jpg$/);
});

test('on: room photos are private; staff and buyers get signed links; saving keeps the private file', async () => {
  process.env.KWELI_PRIVATE_TOURS = '1';
  id = (await h.request(MLI, 'POST', '/api/admin/captures', { token: sales, body: { kind: 'pano', title: 'Private flat (test)', projectId: apt.id } })).body.capture.id;
  const a = (await upload(MLI, sales, id, fakeJpeg(4096, 2048, 300000, 0x31))).body.url;
  const b = (await upload(MLI, sales, id, fakeJpeg(4096, 2048, 300000, 0x32))).body.url;
  assert.match(a, /^\/media\/private\/mlima\/[0-9a-f]{32}\.jpg\?exp=\d+&sig=/);
  // No public address: the plain media path doesn't serve it.
  const name = a.split('?')[0].split('/').pop();
  assert.equal((await get(`/media/mlima/${name}`)).status, 404);
  assert.equal((await get(a)).status, 200);
  // The editor saves what it was shown (signed links): stored as the private file, not the link.
  rooms = [{ name: 'Lounge', file: a, hotspots: [{ to: 'Bedroom', yaw: 10, pitch: -5 }] }, { name: 'Bedroom', file: b }];
  const saved = await h.request(MLI, 'PATCH', `/api/admin/captures/${id}`, { token: sales, body: { rooms } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const stored = JSON.parse((await h.db.get('SELECT manifest FROM captures WHERE id = ?', [id])).manifest);
  assert.deepEqual(stored.rooms.map((r) => r.file), [`private:mlima/${name}`, `private:mlima/${b.split('?')[0].split('/').pop()}`]);
  assert.match(saved.body.manifest.rooms[0].file, /^\/media\/private\/mlima\/.+\?exp=/);
  const pub = await h.request(MLI, 'POST', `/api/admin/captures/${id}/publish`, { token: sales, body: { noFacesOrPlates: true, occupantsAgreed: true } });
  assert.equal(pub.body.capture.status, 'published');
  const t = (await get(`/api/tours/${id}`)).body;
  assert.equal(t.rooms.length, 2);
  for (const r of t.rooms) assert.equal((await get(r.file)).status, 200);
  assert.ok(!JSON.stringify(t).includes('private:'), 'no private reference reaches a browser');
});

test('a link stops working when it expires, if it is changed, or on another company\'s site', async () => {
  const ref = JSON.parse((await h.db.get('SELECT manifest FROM captures WHERE id = ?', [id])).manifest).rooms[0].file;
  const old = media.signedUrl(ref, { tenantId: 'mlima', now: Date.now() - 3 * 3600 * 1000 });
  assert.equal((await get(old)).status, 403);
  const good = media.signedUrl(ref, { tenantId: 'mlima' });
  assert.equal((await get(good.replace(/sig=./, (m) => (m.endsWith('A') ? 'sig=B' : 'sig=A')))).status, 403);
  assert.equal((await get(good.replace(/exp=(\d+)/, (_, e) => `exp=${Number(e) + 60}`))).status, 403);
  assert.equal((await get(good, SAV)).status, 403);
  // Too far ahead is refused, even if signed.
  assert.equal((await get(media.signedUrl(ref, { tenantId: 'mlima', seconds: 3 * 24 * 3600 }))).status, 403);
  // Never signed for another company.
  assert.equal(media.signedUrl(ref, { tenantId: 'savanna' }), '');
});

test('a private reference typed into a title is dropped, not signed', async () => {
  const ref = JSON.parse((await h.db.get('SELECT manifest FROM captures WHERE id = ?', [id])).manifest).rooms[0].file;
  const sav = (await h.request(SAV, 'POST', '/api/admin/captures', { token: savOwner, body: { title: ref } })).body.capture.id;
  const got = (await h.request(SAV, 'GET', `/api/admin/captures/${sav}`, { token: savOwner })).body;
  assert.ok(!JSON.stringify(got.manifest).includes('/media/private/'), 'no link to the other company\'s file');
  const mine = (await h.request(MLI, 'POST', '/api/admin/captures', { token: sales, body: { title: ref } })).body.capture.id;
  assert.equal((await h.request(MLI, 'GET', `/api/admin/captures/${mine}`, { token: sales })).body.manifest.title, '');
});

test('owners see and can delete private files in the media library', async () => {
  const lib = (await h.request(MLI, 'GET', '/api/admin/media', { token: own })).body;
  const priv = lib.filter((m) => m.private);
  assert.ok(priv.length >= 2);
  assert.ok(priv.every((m) => m.url.startsWith('/media/private/mlima/')));
  const spare = (await upload(MLI, sales, id, fakeJpeg(4096, 2048, 300000, 0x33))).body.url;
  const file = spare.split('?')[0].split('/').pop();
  assert.equal((await h.request(MLI, 'DELETE', `/api/admin/media/${file}?private=1`, { token: own })).status, 200);
  assert.equal((await get(spare)).status, 404);
});

test('another company can\'t use the private photos; they are not a page picture or unit photo', async () => {
  const sav = (await h.request(SAV, 'POST', '/api/admin/captures', { token: savOwner, body: { title: 'Borrowed (test)' } })).body.capture.id;
  const borrow = await h.request(SAV, 'PATCH', `/api/admin/captures/${sav}`, { token: savOwner, body: { rooms: [{ name: 'Lounge', file: rooms[0].file }] } });
  assert.match(borrow.body.error, /must be one uploaded here/);
  const ref = JSON.parse((await h.db.get('SELECT manifest FROM captures WHERE id = ?', [id])).manifest).rooms[0].file;
  assert.equal(media.ownsPhoto('mlima', ref), false);
  assert.equal(media.ownsUrl('mlima', ref), false);
  assert.equal(media.ownsUrl('mlima', ref, { allowPrivate: true }), true);
  const unit = (await h.request(MLI, 'GET', '/api/admin/stock', { token: own })).body.flatMap((p) => p.units).find((u) => u.status === 'available');
  assert.equal((await h.request(MLI, 'PATCH', `/api/admin/units/${unit.id}`, { token: own, body: { photos: [{ url: ref }] } })).status, 400);
});

test('with the gate on, the preview signs only the first room', async () => {
  await h.request(MLI, 'PUT', '/api/admin/settings/tours', { token: own, body: { gate: 'full' } });
  const t = (await get(`/api/tours/${id}`)).body;
  assert.equal(t.full, false);
  assert.equal(t.rooms.length, 1);
  assert.equal((await get(t.rooms[0].file)).status, 200);
  assert.deepEqual(t.locked, ['Bedroom']);
  await h.request(MLI, 'PUT', '/api/admin/settings/tours', { token: own, body: { gate: 'off' } });
});
