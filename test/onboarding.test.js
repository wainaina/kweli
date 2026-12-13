// The onboarding wizard's API creates a third, working tenant.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers.js';

const P = 'kweli.localhost';
let h;
before(async () => (h = await start()));
after(() => h.close());

const owner = { name: 'Amina (test)', email: 'amina@baraka.test', password: 'baraka-pass-123' };

test('slug check suggests and refuses taken or reserved addresses', async () => {
  assert.equal((await h.request(P, 'GET', '/api/platform/slug?name=Baraka%20Land%20(test)')).body.slug, 'baraka-land');
  assert.equal((await h.request(P, 'GET', '/api/platform/slug?slug=savanna')).body.available, false);
  assert.equal((await h.request(P, 'GET', '/api/platform/slug?slug=admin')).body.available, false);
});

test('preview: plot layout, land CSV, stacking plan and apartment CSV', async () => {
  const site = { name: 'Baraka Gardens', location: 'Isinya', county: 'Kajiado', lat: -1.67, lon: 36.84 };
  const layout = await h.request(P, 'POST', '/api/platform/preview', { body: { ...site, kind: 'land', rows: 2, perRow: 6, price: 900000 } });
  assert.equal(layout.status, 200);
  assert.equal(layout.body.plots.length, 12);
  const csv = await h.request(P, 'POST', '/api/platform/preview', { body: { ...site, kind: 'land', source: 'csv',
    csv: 'number,size_label,area_m2,price,polygon\nB1,1/8 acre,465,900000,36.84 -1.67; 36.8402 -1.67; 36.8402 -1.6698; 36.84 -1.6698\nB2,1/8 acre,465,900000,' } });
  assert.equal(csv.status, 200, JSON.stringify(csv.body));
  assert.deepEqual(csv.body.plots[0].polygon[1], [36.8402, -1.67]);
  const bad = await h.request(P, 'POST', '/api/platform/preview', { body: { ...site, kind: 'land', source: 'csv', csv: 'number,area_m2,price\nB1,465,\n' } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /row 2/);
  const stack = await h.request(P, 'POST', '/api/platform/preview', { body: { ...site, kind: 'apartments', floors: 5,
    units: [{ type: '1 bedroom', area: 55, price: 5000000 }, { type: '2 bedroom', area: 85, price: 7500000, rent: 40000 }] } });
  assert.equal(stack.body.plots.length, 10);
  const apt = await h.request(P, 'POST', '/api/platform/preview', { body: { ...site, kind: 'apartments', source: 'csv',
    csv: 'floor,unit,type,area_m2,price,rent_monthly\n1,A,2 bedroom,95,9500000,\n1,B,3 bedroom,130,14000000,\n2,A,2 bedroom,95,9600000,60000' } });
  assert.equal(apt.status, 200, JSON.stringify(apt.body));
  assert.deepEqual(apt.body.plots.map((p) => p.floor), [1, 1, 2]);
});

test('sign-up creates a working tenant, signed in through a one-use handoff', async () => {
  const r = await h.request(P, 'POST', '/api/platform/signup', { body: {
    company: { name: 'Baraka Land (test)', slug: 'baraka', phone: '+254 700 000 222', email: 'sales@baraka.test' },
    owner,
    brand: { primaryColor: '#7a1f5c', accentColor: '#ffcc00', tagline: 'Plots in Isinya (test)' },
    project: { kind: 'land', name: 'Baraka Gardens', location: 'Isinya', county: 'Kajiado', lat: -1.67, lon: 36.84, rows: 2, perRow: 8, price: 900000 },
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.listings, 16);
  const code = r.body.admin.split('#handoff=')[1];
  const host = 'baraka.localhost';

  const brand = (await h.request(host, 'GET', '/api/brand')).body;
  assert.equal(brand.companyName, 'Baraka Land (test)');
  assert.equal(brand.primaryColor, '#7a1f5c');
  assert.equal(brand.email, 'sales@baraka.test');
  const projects = (await h.request(host, 'GET', '/api/projects')).body;
  assert.deepEqual(projects.map((p) => p.id), ['baraka-gardens']);
  assert.equal(projects[0].available, 16);

  // The handoff code works once, only on the new tenant's host.
  assert.equal((await h.request('savanna.localhost', 'POST', '/api/admin/handoff', { body: { code } })).status, 401);
  const s = await h.request(host, 'POST', '/api/admin/handoff', { body: { code } });
  assert.equal(s.status, 200);
  assert.equal(s.body.user.role, 'owner');
  assert.equal((await h.request(host, 'POST', '/api/admin/handoff', { body: { code } })).status, 401);
  assert.equal((await h.request(host, 'GET', '/api/admin/pipeline', { token: s.body.token })).status, 200);
  // And email + password work too.
  assert.ok(await h.login(host, owner.email, owner.password));

  // A buyer can reserve on the new site, and the deal stays there.
  const plot = (await h.request(host, 'GET', '/api/projects/baraka-gardens')).body.plots[3];
  const res = await h.request(host, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 0, name: 'Buyer (test)', phone: '0712000003' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const savOwner = await h.login('savanna.localhost', 'owner@savanna.test');
  const savRefs = (await h.request('savanna.localhost', 'GET', '/api/admin/pipeline', { token: savOwner })).body.deals.map((d) => d.ref);
  assert.ok(!savRefs.includes(res.body.ref));

  // It shows up in the super-admin console.
  const { SUPER } = await import('./helpers.js');
  const list = (await h.request(P, 'GET', '/api/super/tenants', { token: SUPER })).body;
  const row = list.find((t) => t.id === 'baraka');
  assert.equal(row.listings, 16);
  assert.equal(row.deals, 1);
  assert.match(row.hosts, /baraka\.localhost/);
});

test('sign-up refuses a taken address and weak passwords, and saves nothing', async () => {
  const body = (over) => ({ company: { name: 'Copy (test)', slug: 'savanna' }, owner, project: null, ...over });
  assert.equal((await h.request(P, 'POST', '/api/platform/signup', { body: body() })).status, 409);
  const weak = await h.request(P, 'POST', '/api/platform/signup', { body: body({ company: { name: 'Weak (test)', slug: 'weakco' }, owner: { ...owner, password: 'short' } }) });
  assert.equal(weak.status, 400);
  assert.equal((await h.request('weakco.localhost', 'GET', '/api/brand')).status, 404);
  const badLogo = await h.request(P, 'POST', '/api/platform/signup', { body: body({ company: { name: 'Logo (test)', slug: 'logoco' }, brand: { logoUrl: 'javascript:alert(1)' } }) });
  assert.equal(badLogo.status, 400);
});

// ---------------- plots drawn by hand on the map ----------------
test('shapes: overlap, crossing and road widths in local metres', async () => {
  const s = await import('../public/shapes.js');
  const sq = (x, y, w = 10) => [[x, y], [x + w, y], [x + w, y + w], [x, y + w]];
  assert.equal(s.area(sq(0, 0)), 100);
  assert.equal(s.overlaps(sq(0, 0), sq(10, 0)), false); // sharing a side is fine
  assert.equal(s.overlaps(sq(0, 0), sq(10, 10)), false); // sharing a corner is fine
  assert.equal(s.overlaps(sq(0, 0), sq(5, 5)), true);
  assert.equal(s.overlaps(sq(0, 0, 20), sq(5, 5, 2)), true); // one inside the other
  assert.equal(s.overlaps(sq(0, 0), sq(5, 0)), true); // half on top, sides in line
  assert.equal(s.overlaps(sq(0, 0), sq(0, 0)), true); // the same plot twice
  assert.equal(s.overlaps(sq(0, 0), [[10.008, 0], [20, 0], [20, 10], [9.995, 10]]), false); // snapped, a centimetre off
  assert.equal(s.selfIntersects([[0, 0], [10, 0], [10, 10], [5, 0.005], [0, 10]]), true); // a corner pinched onto a side
  assert.equal(s.selfIntersects([[0, 0], [10, 10], [10, 0], [0, 10]]), true); // a bow tie
  assert.equal(s.selfIntersects(sq(0, 0)), false);
  assert.deepEqual(s.findOverlaps([sq(0, 0), sq(10, 0), sq(5, 5), sq(40, 40)]), [[0, 2], [1, 2]]);
  const [road] = s.bufferLine([[0, 0], [100, 0]], 8);
  assert.equal(s.area(road), 100 * 8); // a road's own ends stay square at its end points
  const bend = s.bufferLine([[0, 0], [100, 0], [100, 50]], 8);
  assert.equal(s.area(bend[0]), 104 * 8, 'pieces stretch where they meet, so the bend has no gap');
});

test('draw: outlines drawn on the map are measured and checked by the server, then saved', async () => {
  const { projector } = await import('../public/shapes.js');
  const site = { name: 'Drawn Acres', location: 'Kangundo Road', county: 'Machakos', lat: -1.3, lon: 37.1 };
  const pr = projector(site.lat, site.lon);
  const sq = (x, y, w = 15, d = 30) => [[x, y], [x + w, y], [x + w, y + d], [x, y + d]].map(pr.toLL);
  const plots = [0, 1, 2, 3].map((i) => ({ number: `DA00${i + 1}`, polygon: sq(i * 15, 0), price: 800000 }));
  const body = { ...site, kind: 'land', source: 'draw', plots, roads: [{ line: [[-5, 35], [65, 35]].map(pr.toLL), width: 9 }] };
  const ok = await h.request(P, 'POST', '/api/platform/preview', { body });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.plots.length, 4);
  assert.equal(ok.body.project.roads.length, 1);

  const overlap = await h.request(P, 'POST', '/api/platform/preview', { body: { ...body, plots: [...plots, { number: 'DA009', polygon: sq(20, 10), price: 800000 }] } });
  assert.equal(overlap.status, 400);
  assert.match(overlap.body.error, /These plots overlap: DA002 and DA009, DA003 and DA009/);
  const bow = await h.request(P, 'POST', '/api/platform/preview', { body: { ...body, plots: [{ number: 'B1', polygon: [[0, 0], [10, 10], [10, 0], [0, 10]].map(pr.toLL), price: 900000 }] } });
  assert.match(bow.body.error, /crosses itself/);
  const twice = await h.request(P, 'POST', '/api/platform/preview', { body: { ...body, plots: [plots[0], { ...plots[1], number: 'DA001' }] } });
  assert.match(twice.body.error, /used twice/);
  const far = await h.request(P, 'POST', '/api/platform/preview', { body: { ...body, plots: [{ number: 'F1', polygon: sq(30000, 0), price: 900000 }] } });
  assert.match(far.body.error, /20 km/);
  assert.equal((await h.request(P, 'POST', '/api/platform/preview', { body: { ...body, plots: [] } })).status, 400);

  const r = await h.request(P, 'POST', '/api/platform/signup', { body: {
    company: { name: 'Drawn Acres Ltd (test)', slug: 'drawn-acres' }, owner: { name: 'D (test)', email: 'owner@drawn-acres.test', password: 'drawn-pass-123' }, brand: {}, project: body } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const proj = (await h.request('drawn-acres.localhost', 'GET', '/api/projects/drawn-acres')).body;
  assert.deepEqual(proj.plots.map((x) => x.number), ['DA001', 'DA002', 'DA003', 'DA004']);
  assert.ok(Math.abs(proj.plots[0].area_m2 - 450) < 1, String(proj.plots[0].area_m2)); // 15 × 30 m, measured on the server
  assert.equal(proj.plots[0].size_label, '450 m²');
});
