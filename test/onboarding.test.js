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
