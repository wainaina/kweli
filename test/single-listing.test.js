// Single listings: one house, flat or plot on its own, as a project with one unit. The seller stays
// private, leads go to the listing's agent, the project page is the unit's page, and Clik gets the
// right action.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
let h, own, sales, view, team;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  team = (await h.request(MLI, 'GET', '/api/admin/team', { token: own })).body;
});
after(() => h.close());
const req = (method, path, body, token = own) => h.request(MLI, method, path, { token, body });
const base = { source: 'single', location: 'Kitengela (test)', county: 'Kajiado', lat: -1.474, lon: 36.961 };

test('the builder: kind from what it is, a square lot round the pin, or the traced outline', async () => {
  const { buildProject } = await import('../src/onboarding.js');
  const house = buildProject({ ...base, name: 'Three bed (test)', property_type: 'house', bedrooms: 3, price: 9500000, area_m2: 400 });
  assert.equal(house.project.kind, 'houses');
  assert.equal(house.project.single, true);
  assert.deepEqual(house.project.plans, [0]);
  assert.equal(house.plots.length, 1);
  assert.equal(house.plots[0].property_type, 'house');
  assert.equal(house.plots[0].unit_type, '3 bedroom house');
  assert.equal(house.plots[0].polygon.length, 4);
  assert.equal(house.approximate, true);

  const plot = buildProject({ ...base, name: 'Quarter acre (test)', property_type: 'plot', price: 2000000, rent_monthly: 5000 });
  assert.equal(plot.project.kind, 'land');
  assert.equal(plot.plots[0].rent_monthly, null, 'land is sold, not let');
  assert.equal(plot.project.building, null);

  const flat = buildProject({ ...base, name: 'Flat (test)', property_type: 'apartment', rent_monthly: 45000 });
  assert.equal(flat.project.kind, 'apartments');
  assert.equal(flat.plots[0].price, 0);
  assert.equal(flat.plots[0].rent_monthly, 45000);

  const d = 0.0001;
  const traced = buildProject({ ...base, name: 'Traced (test)', property_type: 'house', price: 5000000,
    footprint: [[36.961, -1.474], [36.961 + d, -1.474], [36.961 + d, -1.474 + d], [36.961, -1.474 + d]] });
  assert.equal(traced.approximate, false);
  assert.ok(traced.plots[0].area_m2 > 100 && traced.plots[0].area_m2 < 150, String(traced.plots[0].area_m2));

  assert.throws(() => buildProject({ ...base, name: 'No price (test)', property_type: 'house' }), /price, a rent/);
  assert.throws(() => buildProject({ ...base, name: 'Boat (test)', property_type: 'boat', price: 100000 }), /Pick what it is/);
  assert.throws(() => buildProject({ ...base, name: 'Crossed (test)', property_type: 'house', price: 5000000,
    footprint: [[36.961, -1.474], [36.961 + d, -1.474 + d], [36.961 + d, -1.474], [36.961, -1.474 + d]] }), /crosses itself/);
});

test('staff add a listing: seller private, leads to the agent, the project page is the unit', async () => {
  const agent = team.find((u) => u.email === 'sales@mlima.test');
  const body = { ...base, name: 'Acacia Close house (test)', property_type: 'house', bedrooms: 4, price: 14500000, area_m2: 500, title_no: 'KJD/TEST/1',
    agent_id: agent.id, seller: { name: 'Jane Seller (test)', phone: '0700000001', agreement: 'AG-1 (test)' } };
  assert.equal((await req('POST', '/api/admin/projects', body, sales)).status, 403, 'only owners add listings');
  assert.match((await req('POST', '/api/admin/projects', { ...body, agent_id: 999999 })).body.error, /agent/);
  const pv = await req('POST', '/api/admin/projects', { ...body, preview: true });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.equal(pv.body.units, 1);
  const r = await req('POST', '/api/admin/projects', body);
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const pub = (await h.request(MLI, 'GET', `/api/projects/${r.body.id}`)).body;
  assert.equal(pub.single, true);
  assert.equal(pub.seller, undefined, 'the seller never reaches the public API');
  assert.equal(pub.agent_id, undefined);
  assert.ok(!JSON.stringify(pub).includes('Jane Seller'));
  const list = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.id === r.body.id);
  assert.equal(list.single, true);
  assert.equal(list.from_price, 14500000);

  // Staff see the seller; view-only staff don't.
  const stock = (await req('GET', '/api/admin/stock', undefined, sales)).body.find((p) => p.id === r.body.id);
  assert.equal(stock.seller.name, 'Jane Seller (test)');
  assert.equal(stock.agent_id, agent.id);
  assert.equal((await req('GET', '/api/admin/stock', undefined, view)).body.find((p) => p.id === r.body.id).seller, undefined);
  // A sale online needs a booking fee: 1% of the price by default.
  assert.equal((await h.db.get('SELECT booking_fee FROM projects WHERE tenant_id = ? AND id = ?', ['mlima', r.body.id])).booking_fee, 145000);

  // The project page sends you to the unit's page, keeping the ad tags.
  const page = await h.request(MLI, 'GET', `/p/${r.body.id}?utm_source=test`);
  assert.equal(page.status, 302);
  assert.equal(page.headers.location, `/p/${r.body.id}/1?utm_source=test`);
  const unitPage = await h.request(MLI, 'GET', `/p/${r.body.id}/1`);
  assert.equal(unitPage.status, 200);
  assert.ok(!unitPage.body.includes('Jane Seller'));

  // An enquiry becomes a lead looked after by the listing's agent.
  const e = await h.request(MLI, 'POST', '/api/enquiries', { body: { projectId: r.body.id, plotId: pub.plots[0].id, name: 'Buyer (test)', phone: '0712000111', message: 'Is it still available? (test)', consent: true } });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  const deal = await h.db.get('SELECT assigned_to FROM deals WHERE tenant_id = ? AND ref = ?', ['mlima', e.body.ref]);
  assert.equal(Number(deal.assigned_to), Number(agent.id));

  // Editing the seller is audited without their details.
  const ch = await req('PATCH', `/api/admin/projects/${r.body.id}`, { seller: { name: 'John Seller (test)' }, agent_id: '' });
  assert.equal(ch.status, 200, JSON.stringify(ch.body));
  assert.deepEqual(ch.body.changed.seller, { from: '(private)', to: '(private)' });
  assert.equal(ch.body.changed.agent_id.to, null);
  const audit = JSON.stringify(await h.db.all("SELECT detail FROM audit_log WHERE tenant_id = 'mlima' AND action = 'project.update'"));
  assert.ok(!audit.includes('John Seller'), 'no seller details in the audit log');
});

test('a single listing counts as a listing, not a project, and Clik gets the right action', async () => {
  const before = (await req('GET', '/api/admin/stock')).body.length;
  const { usage } = await import('../src/billing.js');
  const used = (await usage('mlima')).projects;
  const r = await req('POST', '/api/admin/projects', { ...base, name: 'Flat to let (test)', property_type: 'apartment', bedrooms: 2, rent_monthly: 55000 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await req('GET', '/api/admin/stock')).body.length, before + 1);
  assert.equal((await usage('mlima')).projects, used, 'single listings are not counted as projects');
  const { feedItem, listingClass } = await import('../src/clik.js');
  const { getProject, getPlot } = await import('../src/sales.js');
  const p = await getProject(h.db, 'mlima', r.body.id);
  const u = await getPlot(h.db, 'mlima', `${r.body.id}-1`);
  assert.equal(listingClass(u, p), 'long_rental');
  const item = feedItem(u, p);
  assert.equal(item.attributes.property_type, 'apartment');
  assert.equal(item.price, 55000);
  // A rent-only listing can't be reserved for sale.
  const res = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: u.id, months: 0, name: 'Buyer (test)', phone: '0712000112' } });
  assert.match(res.body.error, /to let/);
});

test('signing up with one property: the owner is its agent', async () => {
  const r = await h.request('kweli.localhost', 'POST', '/api/platform/signup', { body: {
    company: { name: 'Solo Agent (test)', slug: 'solo-agent-test', phone: '0700000002' },
    owner: { name: 'Owner (test)', email: 'owner@solo-agent.test', password: 'a-long-test-password-1' },
    project: { ...base, name: 'Ngong bungalow (test)', property_type: 'house', price: 7000000, agent_id: 1 } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const p = await h.db.get('SELECT single, agent_id FROM projects WHERE tenant_id = ?', [r.body.tenant]);
  const u = await h.db.get("SELECT id FROM staff_users WHERE tenant_id = ? AND role = 'owner'", [r.body.tenant]);
  assert.equal(p.single, true);
  assert.equal(Number(p.agent_id), Number(u.id));
});

test('a for-sale listing with no booking fee is refused before the unit is taken', async () => {
  const r = await req('POST', '/api/admin/projects', { ...base, name: 'No fee (test)', property_type: 'house', price: 3000000, booking_fee: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = `${r.body.id}-1`;
  const res = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: id, months: 0, name: 'Buyer (test)', phone: '0712000113' } });
  assert.match(res.body.error, /talking to us/);
  assert.equal((await h.db.get('SELECT status FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', id])).status, 'available');
});
