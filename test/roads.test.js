// Roads keep what was drawn (centre line, width, name, reserve, building line). Plots must stay out of the road
// reserves, a plot's frontage names the road it faces, the site entrance sits on the boundary, and owners can
// change roads after setup without moving any plot.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, savOwner, pr, projectId;
const site = { name: 'Road Test Acres (test)', location: 'Kangundo Road', county: 'Machakos', lat: -1.31, lon: 37.11 };
const sq = (x, y, w = 15, d = 30) => [[x, y], [x + w, y], [x + w, y + d], [x, y + d]].map((p) => pr.toLL(p));
const line = (...pts) => pts.map((p) => pr.toLL(p));
const road = (extra = {}) => ({ line: line([-5, 35], [65, 35]), width: 9, name: 'Acacia Close (test)', buildingLine: 3, ...extra });
const boundary = () => line([-10, -10], [70, -10], [70, 50], [-10, 50]);
const plots = () => [0, 1, 2, 3].map((i) => ({ number: `RT00${i + 1}`, polygon: sq(i * 15, 0), price: 800000 }));
const body = (extra = {}) => ({ ...site, kind: 'land', source: 'draw', plots: plots(), roads: [road()], boundary: boundary(), entrance: pr.toLL([30, 50.6]), ...extra });

before(async () => {
  h = await (await import('./helpers.js')).start();
  ({ projector: pr } = await import('../public/shapes.js'));
  pr = pr(site.lat, site.lon);
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
});
after(() => h.close());

test('drawn roads keep their names; plots facing a named road say so; the entrance snaps onto the boundary', async () => {
  const r = await h.request(MLI, 'POST', '/api/admin/projects', { token: own, body: body() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  projectId = r.body.id;
  const p = (await h.request(MLI, 'GET', `/api/projects/${projectId}`)).body;
  assert.equal(p.roadLines.length, 1);
  assert.deepEqual({ ...p.roadLines[0], line: undefined }, { line: undefined, width: 9, name: 'Acacia Close (test)', reserve: 9, buildingLine: 3 });
  assert.equal(p.roads.length, 1, 'the road surface for the maps');
  assert.ok(p.plots.every((x) => x.frontage === 'Fronts Acacia Close (test)'), JSON.stringify(p.plots.map((x) => x.frontage)));
  const [ex, ey] = pr.toXY(p.entrance);
  assert.ok(Math.abs(ey - 50) < 0.05 && Math.abs(ex - 30) < 0.05, `entrance at ${ex}, ${ey}`);
  assert.equal(p.road_lines, undefined, 'only the cleaned roads go out');
});

test('plots may not reach into a road reserve, and the entrance must be on the boundary', async () => {
  const wide = await h.request(MLI, 'POST', '/api/admin/projects', { token: own, body: body({ roads: [road({ reserve: 12 })], name: 'Wide (test)' }) });
  assert.equal(wide.status, 400);
  assert.match(wide.body.error, /reach into a road reserve: RT001 \(Acacia Close \(test\)\), RT002/);
  assert.match((await h.request(MLI, 'POST', '/api/admin/projects', { token: own, body: body({ roads: [road({ reserve: 5 })] }) })).body.error, /at least its width/);
  assert.match((await h.request(MLI, 'POST', '/api/admin/projects', { token: own, body: body({ entrance: pr.toLL([30, 120]) }) })).body.error, /on the site boundary/);
  // With no boundary drawn, the gate must still be on the box around the estate.
  assert.match((await h.request(MLI, 'POST', '/api/admin/projects', { token: own, body: body({ boundary: [], entrance: pr.toLL([30, 900]) }) })).body.error, /on the site boundary/);
});

test('owners change roads after setup; plots stay put, frontage follows the road names', async () => {
  const put = (b, token = own, host = MLI) => h.request(host, 'PUT', `/api/admin/projects/${projectId}/roads`, { token, body: b });
  assert.equal((await put({ roads: [road({ name: 'Mvule Lane (test)' })] }, sales)).status, 403);
  assert.equal((await put({ roads: [road()] }, savOwner, SAV)).status, 404, 'another company can\'t touch it');
  // A road through the plots is refused, naming them.
  const through = await put({ roads: [road({ line: line([-5, 10], [65, 10]) })] });
  assert.equal(through.status, 400);
  assert.match(through.body.error, /RT001/);
  const renamed = await put({ roads: [road({ name: 'Mvule Lane (test)' }), { line: line([-5, -20], [65, -20]), width: 6 }] });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.deepEqual([renamed.body.roads, renamed.body.named, renamed.body.frontages], [2, 1, 4]);
  const p = (await h.request(MLI, 'GET', `/api/projects/${projectId}`)).body;
  assert.ok(p.plots.every((x) => x.frontage === 'Fronts Mvule Lane (test)'));
  assert.equal(p.roads.length, 2);
  assert.ok(p.entrance, 'the entrance stays');
  // A frontage staff wrote themselves is left alone, even one that starts "Fronts".
  await h.db.run("UPDATE plots SET frontage = 'Corner plot, 15 m frontage' WHERE tenant_id = 'mlima' AND project_id = ? AND number = 'RT001'", [projectId]);
  await h.db.run("UPDATE plots SET frontage = 'Fronts the tarmac' WHERE tenant_id = 'mlima' AND project_id = ? AND number = 'RT003'", [projectId]);
  await put({ roads: [road({ name: 'Mkuyu Road (test)' })] });
  const after = (await h.request(MLI, 'GET', `/api/projects/${projectId}`)).body.plots;
  assert.equal(after.find((x) => x.number === 'RT001').frontage, 'Corner plot, 15 m frontage');
  assert.equal(after.find((x) => x.number === 'RT003').frontage, 'Fronts the tarmac');
  // A boundary that crosses itself or is far away, roads far away, and too many road points are refused.
  assert.match((await put({ boundary: line([-10, -10], [70, 50], [70, -10], [-10, 50]) })).body.error, /crosses itself/);
  assert.match((await put({ boundary: line([30000, 0], [30100, 0], [30100, 100]) })).body.error, /20 km/);
  assert.match((await put({ roads: [road({ line: line([-5, 35], [65, 35], [25000, 35]) })] })).body.error, /20 km/);
  const many = Array.from({ length: 11 }, (_, k) => road({ line: Array.from({ length: 200 }, (_, i) => pr.toLL([-5 + i * 0.3, 36 + k])) }));
  assert.match((await put({ roads: many })).body.error, /road points/);
  // Roads zigzagging over a big estate: refused before the check would stall the server.
  const zig = Array.from({ length: 10 }, (_, k) => road({ line: Array.from({ length: 199 }, (_, i) => pr.toLL([-5 + i * 0.35, i % 2 ? 36 + k : 37 + k])) }));
  const t0 = Date.now();
  const r = await h.request('kweli.localhost', 'POST', '/api/platform/preview', { body: body({ roads: zig, plots: Array.from({ length: 800 }, (_, i) => ({ number: `Z${i}`, polygon: sq((i % 30) * 15, 60 + Math.floor(i / 30) * 31), price: 800000 })) }) });
  assert.match(String(r.body.error), /Too many plot corners/);
  assert.ok(Date.now() - t0 < 3000, 'quick');
  assert.equal(after.find((x) => x.number === 'RT002').frontage, 'Fronts Mkuyu Road (test)');
  // A changed boundary keeps an entrance still on it; clearing it works; the change is audited.
  assert.equal((await put({ entrance: null })).status, 200);
  assert.equal((await h.request(MLI, 'GET', `/api/projects/${projectId}`)).body.entrance, null);
  const audit = await h.db.get("SELECT * FROM audit_log WHERE tenant_id = 'mlima' AND action = 'project.roads' ORDER BY id DESC LIMIT 1");
  assert.ok(audit, 'audited');
});
