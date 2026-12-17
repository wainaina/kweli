// The demo companies show every feature: named roads and a site entrance on their estates, and a single listing
// with unit photos and a 3D model buyers see on the map and walk through. All fictional, marked "(test)".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const SAV = 'savanna.localhost';
const MLI = 'mlima.localhost';
let h;
before(async () => { h = await (await import('./helpers.js')).start(); });
after(() => h.close());

test('demo estates have named roads with reserves and an entrance on the boundary, and they pass the reserve check', async () => {
  const { projector } = await import('../public/shapes.js');
  const roads = await import('../src/roads.js');
  for (const [host, id] of [[SAV, 'acacia-ridge'], [SAV, 'mugumo-heights'], [SAV, 'kijani-valley'], [MLI, 'menengai-view'], [MLI, 'lanet-gardens']]) {
    const p = (await h.request(host, 'GET', `/api/projects/${id}`)).body;
    assert.ok(p.roadLines.length >= 1, id);
    assert.ok(p.roadLines.every((r) => r.name.endsWith('(test)') && r.reserve >= r.width), id);
    const pr = projector(p.center_lat, p.center_lon);
    assert.ok(p.entrance, `${id} has an entrance`);
    const snapped = pr.toXY(roads.cleanEntrance(p.entrance, p.boundary, pr));
    const [ex, ey] = pr.toXY(p.entrance);
    assert.ok(Math.hypot(snapped[0] - ex, snapped[1] - ey) < 0.1, `${id}: the entrance is on the boundary`);
    roads.checkReserves(p.plots.filter((x) => x.floor == null), roads.cleanRoads(p.roadLines, pr), pr);
  }
});

test('the single listing has photos, a published 3D model placed on its site, and a walk-through', async () => {
  const p = (await h.request(SAV, 'GET', '/api/projects/kitengela-bungalow')).body;
  assert.equal(p.single, true);
  assert.match(p.name, /\(test\)$/);
  const [u] = p.plots;
  assert.equal(u.photos.length, 4);
  for (const x of u.photos) {
    assert.match(x.caption, /3D render/);
    const r = await h.request(SAV, 'GET', x.url);
    assert.equal(r.status, 200, x.url);
  }
  assert.equal(u.tour, 'demo-house');
  assert.equal(u.tour_kind, 'model');
  const models = await import('../src/models.js');
  assert.equal(models.checkPlacement(p.siteModel.placement, p).lat, p.center_lat, 'the model sits on the listing');
  assert.equal((await h.request(SAV, 'GET', p.siteModel.file)).status, 200);
  // Mlima has no single listing: the model belongs to Savanna's listing only.
  assert.equal((await h.request(MLI, 'GET', '/api/projects/kitengela-bungalow')).status, 404);
});

test('seeding again keeps an owner\'s road edits and does not add the listing twice', async () => {
  const { seed } = await import('../src/seed.js');
  await h.db.run("UPDATE projects SET road_lines = '[]', geometry_edited = true WHERE tenant_id = 'savanna' AND id = 'kijani-valley'");
  await seed();
  assert.equal((await h.db.get("SELECT road_lines FROM projects WHERE tenant_id = 'savanna' AND id = 'kijani-valley'")).road_lines, '[]');
  assert.equal((await h.db.get("SELECT COUNT(*)::int AS n FROM projects WHERE tenant_id = 'savanna' AND id = 'kitengela-bungalow'")).n, 1);
  assert.equal((await h.db.get("SELECT COUNT(*)::int AS n FROM captures WHERE tenant_id = 'savanna' AND id = 'demo-house'")).n, 1);
});

test('staff can reorder and recaption the demo listing\'s shipped pictures, but not add outside ones', async () => {
  const own = await h.login(SAV, 'owner@savanna.test');
  const id = 'kitengela-bungalow-1';
  const { photos } = (await h.request(SAV, 'GET', '/api/projects/kitengela-bungalow')).body.plots[0];
  const next = [photos[2], photos[0], { ...photos[1], caption: 'Garden (3D render)' }];
  const ok = await h.request(SAV, 'PATCH', `/api/admin/units/${id}`, { token: own, body: { photos: next } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const bad = await h.request(SAV, 'PATCH', `/api/admin/units/${id}`, { token: own, body: { photos: [...next, { url: '/tours/demo-house-bedroom.jpg' }, { url: 'https://example.com/x.jpg' }] } });
  assert.equal(bad.status, 400);
});

test('a model the owner publishes over the demo one: the house keeps its walk-through, and taking the new one down brings the demo back', async () => {
  const fs = await import('node:fs');
  const own = await h.login(SAV, 'owner@savanna.test');
  const c = (await h.request(SAV, 'POST', '/api/admin/captures', { token: own, body: { kind: 'model', title: 'Owner model (test)', projectId: 'kitengela-bungalow', capturedBy: 'Architect (test)' } })).body.capture.id;
  const buf = fs.readFileSync(new URL('../public/tours/demo-house.glb', import.meta.url));
  const up = await h.request(SAV, 'PUT', `/api/admin/captures/${c}/uploads/m${'1'.repeat(18)}`, { token: own, raw: buf,
    headers: { 'Content-Type': 'model/gltf-binary', 'Content-Range': `bytes 0-${buf.length - 1}/${buf.length}`, 'Content-Length': buf.length } });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal((await h.request(SAV, 'PATCH', `/api/admin/captures/${c}`, { token: own, body: { placement: { lat: -1.5262, lon: 36.9578 } } })).status, 200);
  const pub = await h.request(SAV, 'POST', `/api/admin/captures/${c}/publish`, { token: own, body: { noFacesOrPlates: true, occupantsAgreed: true } });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  const project = async () => (await h.request(SAV, 'GET', '/api/projects/kitengela-bungalow')).body;
  assert.equal((await project()).siteModel.id, c, 'the newest model is on the map');
  const [u] = (await project()).plots;
  assert.equal(u.tour, 'demo-house');
  assert.equal(u.tour_kind, 'model', 'the house still walks through the demo model');
  const back = await h.request(SAV, 'POST', `/api/admin/captures/${c}/unpublish`, { token: own });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal((await project()).siteModel.id, 'demo-house', 'the demo model is back on the map');
});

test('an owner who takes the demo model off the listing keeps it off after the next boot', async () => {
  await h.db.run("UPDATE projects SET model = '' WHERE tenant_id = 'savanna' AND id = 'kitengela-bungalow'");
  await h.db.run("UPDATE plots SET tour = '' WHERE tenant_id = 'savanna' AND id = 'kitengela-bungalow-1'");
  await (await import('../src/seed.js')).seed();
  assert.equal((await h.db.get("SELECT model FROM projects WHERE tenant_id = 'savanna' AND id = 'kitengela-bungalow'")).model, '');
  assert.equal((await h.db.get("SELECT tour FROM plots WHERE tenant_id = 'savanna' AND id = 'kitengela-bungalow-1'")).tour, '');
});
