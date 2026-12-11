// Personal data: consent recorded, privacy notice, a copy for the buyer, stop messages, erase on request
// (only with no sale under way; payments kept without the name). Title numbers stay off the public API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
let h, own, sales, land;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 0);
});
after(() => h.close());

test('privacy notice: a first draft with the company filled in; the owner can replace it', async () => {
  const page = await h.request(MLI, 'GET', '/privacy');
  assert.equal(page.status, 200);
  assert.match(page.body, /How .+ uses your details/);
  assert.ok(!page.body.includes('{company}'));
  const r = await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: own, body: { privacyNotice: 'Our own notice for {company}.\n\nSecond paragraph <b>here</b>.' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const page2 = (await h.request(MLI, 'GET', '/privacy')).body;
  assert.match(page2, /Our own notice for/);
  assert.match(page2, /&lt;b&gt;here/);
});

test('consent is recorded; the buyer downloads their details, stops messages, asks to be deleted', async () => {
  const r = await h.request(MLI, 'POST', '/api/enquiries', { body: { projectId: land.id, name: 'Private Person (test)', phone: '0712001001', email: 'pp@example.test', message: 'Hi', consent: '1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = await h.db.get("SELECT * FROM customers WHERE tenant_id = 'mlima' AND phone = '254712001001'");
  assert.ok(c.consent_at);
  assert.equal(c.consent_where, 'question');
  const creds = { ref: r.body.ref, phone: '0712001001' };
  assert.equal((await h.request(MLI, 'POST', '/api/account/privacy/export', { body: { ...creds, phone: '0712999999' } })).status, 404);
  const ex = await h.request(MLI, 'POST', '/api/account/privacy/export', { body: creds });
  assert.equal(ex.status, 200);
  assert.match(ex.headers['content-disposition'], /my-details\.json/);
  assert.equal(ex.body.you.name, 'Private Person (test)');
  assert.equal(ex.body.bookings.length, 1);
  await h.request(MLI, 'POST', '/api/account/privacy/messages', { body: { ...creds, stop: true } });
  assert.equal((await h.db.get('SELECT no_messages FROM customers WHERE id = ?', [c.id])).no_messages, true);
  const ask = await h.request(MLI, 'POST', '/api/account/privacy/erase', { body: { ...creds, reason: 'Not buying' } });
  assert.equal(ask.status, 200);
  assert.equal((await h.request(MLI, 'POST', '/api/account/privacy/erase', { body: creds })).body.already, true);
  const list = (await h.request(MLI, 'GET', '/api/admin/privacy', { token: sales })).body;
  const req = list.find((x) => x.customer_id === c.id);
  assert.equal(req.status, 'open');
  assert.equal(req.live, 0);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/privacy/${req.id}/erase`, { token: sales })).status, 403);
  const er = await h.request(MLI, 'POST', `/api/admin/privacy/${req.id}/erase`, { token: own });
  assert.equal(er.status, 200, JSON.stringify(er.body));
  const gone = await h.db.get('SELECT * FROM customers WHERE id = ?', [c.id]);
  assert.equal(gone.name, 'Erased customer');
  assert.equal(gone.email, '');
  assert.match(gone.phone, /^erased:/);
  assert.equal((await h.db.get("SELECT note FROM events WHERE deal_id = (SELECT id FROM deals WHERE ref = ?) AND kind = 'enquiry'", [r.body.ref])).note, '(erased)');
});

test('no erasing while a sale is under way; title numbers are not public', async () => {
  const plot = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 0, name: 'Busy Buyer (test)', phone: '0712001002', consent: '1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await h.request(MLI, 'POST', '/api/account/privacy/erase', { body: { ref: r.body.ref, phone: '0712001002' } });
  const req = (await h.request(MLI, 'GET', '/api/admin/privacy', { token: own })).body.find((x) => x.customer === 'Busy Buyer (test)');
  assert.ok(req.live >= 1);
  assert.match((await h.request(MLI, 'POST', `/api/admin/privacy/${req.id}/erase`, { token: own })).body.error, /sale under way/);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/privacy/${req.id}/close`, { token: own, body: { outcome: 'Told them: after the title' } })).status, 200);
  const pub = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots;
  assert.ok(pub.every((x) => !('title_no' in x)));
  assert.ok(pub.some((x) => 'has_title' in x));
});
