// Lettings: a tenancy lets a unit, rent is charged each month, payments recorded, arrears, repairs, the
// tenant's own view, ending the tenancy. One company's tenancies only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as lettings from '../src/lettings.js';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, view, savOwner, unit, ten;
const PHONE = '0712001101';
const monthsAgo = (n) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); };

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  // Give one available unit a monthly rent
  const u = await h.db.get("SELECT id, number FROM plots WHERE tenant_id = 'mlima' AND status = 'available' ORDER BY number LIMIT 1");
  await h.db.run('UPDATE plots SET rent_monthly = 25000 WHERE tenant_id = ? AND id = ?', ['mlima', u.id]);
  unit = u;
});
after(() => h.close());

test('a tenancy lets the unit; rent is charged for each month so far; payments bring the balance down', async () => {
  const lt = (await h.request(MLI, 'GET', '/api/admin/lettings', { token: view })).body.lettable;
  assert.ok(lt.some((x) => x.id === unit.id));
  assert.equal((await h.request(MLI, 'POST', '/api/admin/lettings', { token: view, body: {} })).status, 403);
  const r = await h.request(MLI, 'POST', '/api/admin/lettings', { token: sales, body: { plotId: unit.id, name: 'Rent Payer (test)', phone: PHONE, start: monthsAgo(2), dueDay: 5, deposit: 25000 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.ref, /^TN/);
  ten = r.body;
  assert.equal((await h.db.get('SELECT status FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', unit.id])).status, 'let');
  let l = (await h.request(MLI, 'GET', `/api/admin/lettings/${ten.id}`, { token: view })).body;
  assert.equal(l.charged, 75000, 'three months: two ago, last, this one');
  assert.equal(l.lines.filter((x) => x.charge).length, 3);
  await lettings.chargeAll();
  l = (await h.request(MLI, 'GET', `/api/admin/lettings/${ten.id}`, { token: view })).body;
  assert.equal(l.charged, 75000, 'charging again adds nothing');
  const pay = await h.request(MLI, 'POST', `/api/admin/lettings/${ten.id}/payments`, { token: sales, body: { amount: 50000, method: 'bank', receipt: 'RENT-1' } });
  assert.equal(pay.status, 200, JSON.stringify(pay.body));
  assert.equal((await h.request(MLI, 'POST', `/api/admin/lettings/${ten.id}/payments`, { token: sales, body: { amount: 1, method: 'bank', receipt: 'RENT-1' } })).status, 400);
  l = (await h.request(MLI, 'GET', `/api/admin/lettings/${ten.id}`, { token: view })).body;
  assert.equal(l.balance, 25000);
  assert.equal(l.lines.at(-1).balance, l.balance, 'the running balance ends at the balance');
  assert.ok(l.arrears <= 25000);
  // The unit can't be let twice, or sold, while let
  assert.equal((await h.request(MLI, 'POST', '/api/admin/lettings', { token: sales, body: { plotId: unit.id, name: 'Other (test)', phone: '0712001102', start: monthsAgo(0) } })).status, 400);
  assert.equal((await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: unit.id, months: 0, name: 'Buyer (test)', phone: '0712001103' } })).status >= 400, true);
  // Another company sees nothing
  assert.equal((await h.request(SAV, 'GET', `/api/admin/lettings/${ten.id}`, { token: savOwner })).status, 404);
  assert.ok(!(await h.request(SAV, 'GET', '/api/admin/lettings', { token: savOwner })).body.tenancies.some((x) => x.id === ten.id));
});

test('the tenant sees their ledger and reports a repair; staff move it along; ending frees the unit', async () => {
  assert.equal((await h.request(MLI, 'POST', '/api/tenancy', { body: { ref: ten.ref, phone: '0712999999' } })).status, 404);
  const mine = await h.request(MLI, 'POST', '/api/tenancy', { body: { ref: ten.ref, phone: PHONE } });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.balance, 25000);
  assert.ok(!('_id' in mine.body));
  const rep = await h.request(MLI, 'POST', '/api/tenancy/repairs', { body: { ref: ten.ref, phone: PHONE, title: 'Kitchen tap leaking', details: 'Since Monday', priority: 'urgent' } });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  const all = (await h.request(MLI, 'GET', '/api/admin/lettings', { token: view })).body.repairs;
  const r = all.find((x) => x.id === rep.body.id);
  assert.equal(r.reported_by, 'tenant');
  assert.equal(r.priority, 'urgent');
  assert.equal((await h.request(MLI, 'PATCH', `/api/admin/repairs/${r.id}`, { token: sales, body: { status: 'done', note: 'Washer replaced' } })).status, 200);
  assert.equal((await h.request(SAV, 'PATCH', `/api/admin/repairs/${r.id}`, { token: savOwner, body: { status: 'open' } })).status, 404);
  assert.equal((await h.request(MLI, 'POST', '/api/tenancy', { body: { ref: ten.ref, phone: PHONE } })).body.repairs[0].status, 'done');
  const e = await h.request(MLI, 'POST', `/api/admin/lettings/${ten.id}/end`, { token: own, body: {} });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  assert.equal((await h.db.get('SELECT status FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', unit.id])).status, 'available');
  assert.equal((await h.request(MLI, 'POST', `/api/admin/lettings/${ten.id}/end`, { token: own, body: {} })).status, 400);
});
