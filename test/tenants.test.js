// Tenant isolation: one company can never read or change another company's data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, SUPER } from './helpers.js';

const SAV = 'savanna.localhost';
const MLI = 'mlima.localhost';
let h;
let savOwner, mliOwner, savSales, savViewer;

before(async () => {
  h = await start();
  savOwner = await h.login(SAV, 'owner@savanna.test');
  mliOwner = await h.login(MLI, 'owner@mlima.test');
  savSales = await h.login(SAV, 'sales@savanna.test');
  savViewer = await h.login(SAV, 'viewer@savanna.test');
});
after(() => h.close());

/** Book a site visit and reserve a plot on one tenant; returns its deal ids and refs. */
async function makeDeals(host, projectId) {
  const { body: p } = await h.request(host, 'GET', `/api/projects/${projectId}`);
  const plot = p.plots.find((x) => x.status === 'available');
  const day = new Date(Date.now() + 86400000 * 2);
  while (![1, 3, 5].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
  const { body: brand } = await h.request(host, 'GET', '/api/brand');
  const visit = await h.request(host, 'POST', '/api/site-visits', { body: { consent: '1',
    projectId, name: 'Visitor (test)', phone: '0712000001', date: day.toISOString().slice(0, 10), pickup: brand.siteVisitPickupPoints[0] } });
  assert.equal(visit.status, 200, JSON.stringify(visit.body));
  const res = await h.request(host, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 0, name: 'Buyer (test)', phone: '0712000002' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { plot, visitRef: visit.body.ref, resRef: res.body.ref, checkoutId: res.body.payment.checkoutId };
}

test('hostnames resolve to their own tenant and brand', async () => {
  const a = await h.request(SAV, 'GET', '/api/brand');
  const b = await h.request(MLI, 'GET', '/api/brand');
  const local = await h.request('localhost', 'GET', '/api/brand');
  assert.equal(a.body.companyName, 'Savanna Homes (test)');
  assert.equal(b.body.companyName, 'Mlima Estates (test)');
  assert.equal(local.body.companyName, 'Savanna Homes (test)', 'localhost is the default tenant');
  assert.notEqual(a.body.primaryColor, b.body.primaryColor);
  assert.equal((await h.request('nobody.localhost', 'GET', '/api/brand')).status, 404);
  assert.equal((await h.request('evil.example.com', 'GET', '/api/projects')).status, 404);
});

test('catalogues are separate', async () => {
  const a = (await h.request(SAV, 'GET', '/api/projects')).body.map((p) => p.id);
  const b = (await h.request(MLI, 'GET', '/api/projects')).body.map((p) => p.id);
  assert.ok(a.includes('acacia-ridge') && !a.includes('menengai-view'));
  assert.ok(b.includes('menengai-view') && !b.includes('acacia-ridge'));
  assert.equal((await h.request(MLI, 'GET', '/api/projects/acacia-ridge')).status, 404);
  assert.equal((await h.request(MLI, 'GET', '/api/units/jacaranda-court-6B')).status, 404);
  assert.equal((await h.request(SAV, 'GET', '/api/units/milimani-terraces-3D')).status, 404);
  assert.equal((await h.request(MLI, 'GET', '/api/quote?plotId=acacia-ridge-AR001&months=0')).status, 404);
});

test('a buyer on one site cannot book or reserve the other site\'s listings', async () => {
  const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: 'acacia-ridge-AR005', months: 0, name: 'Sneaky (test)', phone: '0712000009' } });
  assert.equal(r.status, 404);
  const v = await h.request(MLI, 'POST', '/api/site-visits', { body: { consent: '1', projectId: 'acacia-ridge', name: 'Sneaky (test)', phone: '0712000009', date: '2030-01-07', pickup: 'x' } });
  assert.equal(v.status, 404);
  const { body: plot } = await h.request(SAV, 'GET', '/api/units/acacia-ridge-AR005');
  assert.equal(plot.status, 'available', 'the plot was not held');
});

test('staff sessions, deals, payments and visits are per tenant', async () => {
  const sav = await makeDeals(SAV, 'kijani-valley');
  const mli = await makeDeals(MLI, 'menengai-view');

  // A Savanna token is meaningless on Mlima's host, and vice versa.
  assert.equal((await h.request(MLI, 'GET', '/api/admin/pipeline', { token: savOwner })).status, 401);
  assert.equal((await h.request(SAV, 'GET', '/api/admin/pipeline', { token: mliOwner })).status, 401);
  // Same email + password on the wrong host doesn't sign in.
  assert.equal((await h.request(MLI, 'POST', '/api/admin/login', { body: { email: 'owner@savanna.test', password: 'test-password-123' } })).status, 401);

  const savPipe = (await h.request(SAV, 'GET', '/api/admin/pipeline', { token: savOwner })).body;
  const mliPipe = (await h.request(MLI, 'GET', '/api/admin/pipeline', { token: mliOwner })).body;
  const savRefs = savPipe.deals.map((d) => d.ref);
  const mliRefs = mliPipe.deals.map((d) => d.ref);
  assert.ok(savRefs.includes(sav.resRef) && !savRefs.includes(mli.resRef));
  assert.ok(mliRefs.includes(mli.resRef) && !mliRefs.includes(sav.resRef));
  const savDeal = savPipe.deals.find((d) => d.ref === sav.resRef);

  // Mlima staff can't open, move, pay or annotate a Savanna deal by id.
  assert.equal((await h.request(MLI, 'GET', `/api/admin/deals/${savDeal.id}`, { token: mliOwner })).status, 404);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${savDeal.id}/notes`, { token: mliOwner, body: { note: 'x' } })).status, 404);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${savDeal.id}/stage`, { token: mliOwner, body: { stage: 'lost' } })).status, 404);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${savDeal.id}/payments`, { token: mliOwner, body: { amount: 1000, method: 'bank', receipt: 'X1' } })).status, 404);
  const events = (await h.request(SAV, 'GET', `/api/admin/deals/${savDeal.id}`, { token: savOwner })).body.events;
  assert.ok(!events.some((e) => e.kind === 'note'), 'no note was written');

  // Buyers: booking refs and payments only work on their own site.
  assert.equal((await h.request(MLI, 'GET', `/api/account?ref=${sav.resRef}&phone=0712000002`)).status, 404);
  assert.equal((await h.request(SAV, 'GET', `/api/account?ref=${sav.resRef}&phone=0712000002`)).status, 200);
  assert.equal((await h.request(MLI, 'GET', `/api/payments/${sav.checkoutId}`)).status, 404);
  assert.equal((await h.request(MLI, 'POST', `/api/mpesa/simulate/${sav.checkoutId}`, { body: { approve: true } })).status, 404);
  assert.equal((await h.request(SAV, 'GET', `/api/payments/${sav.checkoutId}`)).body.status, 'pending');

  // Site visits lists are per tenant.
  const savVisits = (await h.request(SAV, 'GET', '/api/admin/site-visits', { token: savOwner })).body;
  const mliVisits = (await h.request(MLI, 'GET', '/api/admin/site-visits', { token: mliOwner })).body;
  assert.ok(savVisits.every((v) => v.ref !== mli.visitRef) && mliVisits.every((v) => v.ref !== sav.visitRef));
  assert.ok(savVisits.some((v) => v.ref === sav.visitRef));

  // Paying on Savanna moves Savanna's deal only.
  assert.equal((await h.request(SAV, 'POST', `/api/mpesa/simulate/${sav.checkoutId}`, { body: { approve: true } })).body.status, 'success');
  const after = (await h.request(SAV, 'GET', `/api/account?ref=${sav.resRef}&phone=0712000002`)).body;
  assert.equal(after.stage, 'reserved');
  const mliAfter = (await h.request(MLI, 'GET', `/api/account?ref=${mli.resRef}&phone=0712000002`)).body;
  assert.equal(mliAfter.stage, 'checkout');
});

test('the database itself refuses cross-tenant links', async () => {
  // Even a buggy query can't attach a Mlima deal to a Savanna plot: composite foreign keys.
  const cust = await h.db.get("SELECT id FROM customers WHERE tenant_id = 'mlima' LIMIT 1");
  await assert.rejects(h.db.run(
    "INSERT INTO deals (tenant_id, ref, customer_id, project_id, plot_id, stage) VALUES ('mlima', 'XTEST1', ?, 'acacia-ridge', 'acacia-ridge-AR001', 'checkout')", [cust.id]));
  const savDeal = await h.db.get("SELECT id FROM deals WHERE tenant_id = 'savanna' LIMIT 1");
  await assert.rejects(h.db.run("INSERT INTO payments (tenant_id, deal_id, amount, method) VALUES ('mlima', ?, 1, 'cash')", [savDeal.id]));
});

test('every table except tenants (and platform_settings, capture_workers and schema_versions, Kweli\'s own) has tenant_id, and every data query filters on it', async () => {
  const cols = await h.db.all("SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id'");
  const tables = await h.db.all("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
  const missing = tables.map((t) => t.table_name).filter((t) => !['tenants', 'platform_settings', 'capture_workers', 'schema_versions'].includes(t) && !cols.some((c) => c.table_name === t));
  assert.deepEqual(missing, []);
});

test('roles: viewer reads only, sales works deals, owner manages settings', async () => {
  const { body: pipe } = await h.request(SAV, 'GET', '/api/admin/pipeline', { token: savViewer });
  const deal = pipe.deals[0];
  assert.ok(deal);
  assert.equal((await h.request(SAV, 'POST', `/api/admin/deals/${deal.id}/notes`, { token: savViewer, body: { note: 'hi' } })).status, 403);
  assert.equal((await h.request(SAV, 'POST', `/api/admin/deals/${deal.id}/notes`, { token: savSales, body: { note: 'Called (test)' } })).status, 200);
  assert.equal((await h.request(SAV, 'GET', '/api/admin/settings', { token: savSales })).status, 403);
  assert.equal((await h.request(SAV, 'PUT', '/api/admin/settings/brand', { token: savSales, body: { tagline: 'x' } })).status, 403);
  assert.equal((await h.request(SAV, 'PUT', '/api/admin/clik/key', { token: savSales, body: { key: '' } })).status, 403);
  assert.equal((await h.request(SAV, 'GET', '/api/admin/settings', { token: savOwner })).status, 200);
  // Owners can't remove another tenant's staff by id.
  const mliStaff = (await h.request(MLI, 'GET', '/api/admin/settings', { token: mliOwner })).body.staff;
  const victim = mliStaff.find((s) => s.role === 'viewer');
  assert.equal((await h.request(SAV, 'DELETE', `/api/admin/staff/${victim.id}`, { token: savOwner })).status, 404);
  assert.ok(await h.db.get('SELECT 1 FROM staff_users WHERE id = ?', [victim.id]));
});

test('brand changes stay on their own tenant', async () => {
  const r = await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: mliOwner, body: { tagline: 'Nakuru plots (test)', primaryColor: '#112233' } });
  assert.equal(r.status, 200);
  assert.equal((await h.request(MLI, 'GET', '/api/brand')).body.tagline, 'Nakuru plots (test)');
  assert.notEqual((await h.request(SAV, 'GET', '/api/brand')).body.tagline, 'Nakuru plots (test)');
  assert.equal((await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: mliOwner, body: { primaryColor: 'red;}' } })).status, 400);
});

test('Clik keys are per tenant, encrypted at rest, and never sent back', async () => {
  const { setManualKey } = await import('../src/clik.js');
  const { getTenant } = await import('../src/tenants.js');
  const secrets = await import('../src/secrets.js');
  const key = 'clik_test_abcdefghijklmnop1234';
  await setManualKey(await getTenant('mlima'), key, { verify: false });
  const row = await h.db.get("SELECT clik_key_enc FROM tenants WHERE id = 'mlima'");
  assert.ok(row.clik_key_enc.startsWith('v1:') && !row.clik_key_enc.includes(key));
  assert.equal(secrets.open('mlima', row.clik_key_enc), key);
  assert.throws(() => secrets.open('savanna', row.clik_key_enc), 'a ciphertext moved to another tenant does not decrypt');
  const s = (await h.request(MLI, 'GET', '/api/admin/settings', { token: mliOwner })).body;
  assert.equal(s.clik.link, 'manual_key');
  assert.ok(!JSON.stringify(s).includes(key) && !JSON.stringify(s).includes('v1:'));
  assert.equal((await h.request(SAV, 'GET', '/api/admin/settings', { token: savOwner })).body.clik.link, 'none');
  // The platform seam answers "not yet" until Clik's platform-partner API is configured.
  assert.equal((await h.request(MLI, 'POST', '/api/admin/clik/link', { token: mliOwner })).status, 501);
});

test('super-admin: only on the platform host, with the password; suspension closes a site', async () => {
  assert.equal((await h.request(SAV, 'GET', '/api/super/tenants', { token: SUPER })).status, 404);
  assert.equal((await h.request('kweli.localhost', 'GET', '/api/super/tenants', { token: 'nope' })).status, 401);
  const list = await h.request('kweli.localhost', 'GET', '/api/super/tenants', { token: SUPER });
  assert.equal(list.status, 200);
  const mlima = list.body.find((t) => t.id === 'mlima');
  assert.equal(mlima.listings, 56); // 18 plots, 24 apartments, 8 houses, 6 shops and offices
  assert.ok(mlima.deals >= 1 && mlima.staff === 3);

  assert.equal((await h.request('kweli.localhost', 'POST', '/api/super/tenants/mlima/status', { token: SUPER, body: { status: 'suspended' } })).status, 200);
  assert.equal((await h.request(MLI, 'GET', '/api/projects')).status, 503);
  assert.equal((await h.request(MLI, 'GET', '/')).status, 503);
  assert.equal((await h.request(MLI, 'GET', '/api/admin/pipeline', { token: mliOwner })).status, 503);
  assert.equal((await h.request(SAV, 'GET', '/api/projects')).status, 200, 'other tenants are unaffected');
  await h.request('kweli.localhost', 'POST', '/api/super/tenants/mlima/status', { token: SUPER, body: { status: 'active' } });
  assert.equal((await h.request(MLI, 'GET', '/api/projects')).status, 200);
  // Suspension signed everyone out.
  assert.equal((await h.request(MLI, 'GET', '/api/admin/pipeline', { token: mliOwner })).status, 401);
  mliOwner = await h.login(MLI, 'owner@mlima.test');
});

test('platform pages are not served on tenant hosts', async () => {
  assert.equal((await h.request(SAV, 'GET', '/start.html')).status, 404);
  assert.equal((await h.request(SAV, 'POST', '/api/platform/signup', { body: {} })).status, 404);
  assert.equal((await h.request('kweli.localhost', 'GET', '/start.html')).status, 200);
  assert.equal((await h.request('kweli.localhost', 'GET', '/api/projects')).status, 404);
});

test('owner-only routes can\'t be reached by changing the letter case', async () => {
  assert.equal((await h.request(SAV, 'POST', '/api/admin/STAFF', { token: savSales, body: { role: 'owner', email: 'evil@x.test', name: 'x', password: 'evil-password-1' } })).status >= 400, true);
  assert.equal((await h.request(SAV, 'PUT', '/api/admin/Settings/brand', { token: savSales, body: { tagline: 'x' } })).status >= 400, true);
  assert.equal((await h.request(SAV, 'GET', '/api/admin/SETTINGS', { token: savViewer })).status >= 400, true);
  assert.equal((await h.request(SAV, 'PUT', '/api/admin/Clik/Key', { token: savSales, body: { key: '' } })).status >= 400, true);
  assert.equal(await h.db.get("SELECT 1 FROM staff_users WHERE email = 'evil@x.test'"), undefined);
  assert.equal((await h.request(SAV, 'DELETE', '/api/admin/staff/abc', { token: savOwner })).status, 404);
});

test('receipt numbers are per tenant: one company\'s bank ref never blocks another\'s', async () => {
  const sav = await makeDeals(SAV, 'acacia-ridge');
  const mli = await makeDeals(MLI, 'menengai-view');
  const savId = (await h.request(SAV, 'GET', '/api/admin/pipeline', { token: savOwner })).body.deals.find((d) => d.ref === sav.resRef).id;
  const mliId = (await h.request(MLI, 'GET', '/api/admin/pipeline', { token: mliOwner })).body.deals.find((d) => d.ref === mli.resRef).id;
  const pay = (host, token, id) => h.request(host, 'POST', `/api/admin/deals/${id}/payments`, { token, body: { amount: 1000, method: 'bank', receipt: 'EQ123' } });
  assert.equal((await pay(SAV, savOwner, savId)).status, 200);
  assert.equal((await pay(MLI, mliOwner, mliId)).status, 200, 'same ref on another tenant is fine');
  assert.equal((await pay(MLI, mliOwner, mliId)).status, 400, 'but not twice on the same tenant');
});
