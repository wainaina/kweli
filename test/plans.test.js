// Changes to a sale: sales staff ask, owners approve; each change re-checked and applied once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, view, savOwner, land, dealId, deal;

async function reserve(phone, months = 12) {
  const plot = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: plot.id, months, name: 'Plan Buyer (test)', phone } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = await h.db.get('SELECT * FROM deals WHERE ref = ?', [r.body.ref]);
  const fee = await h.request(MLI, 'POST', `/api/admin/deals/${d.id}/payments`, { token: own, body: { amount: d.booking_fee, method: 'bank', receipt: `BNK-${phone}` } });
  assert.equal(fee.status, 200, JSON.stringify(fee.body));
  return h.db.get('SELECT * FROM deals WHERE id = ?', [d.id]);
}
const summary = async (id) => (await h.request(MLI, 'GET', `/api/admin/deals/${id}`, { token: view })).body;
const ask = (id, body, token = sales) => h.request(MLI, 'POST', `/api/admin/deals/${id}/changes`, { token, body });

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 2);
  deal = await reserve('0712000901');
  dealId = deal.id;
});
after(() => h.close());

test('a discount asked by sales waits for an owner, then lowers the price; turned-down changes do nothing', async () => {
  const r = await ask(dealId, { kind: 'discount', amount: 100000, note: 'Loyal buyer' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'pending');
  assert.equal((await summary(dealId)).price, deal.price, 'nothing changes yet');
  assert.equal((await h.request(MLI, 'POST', `/api/admin/changes/${r.body.id}/approve`, { token: sales })).status, 403);
  assert.equal((await h.request(SAV, 'POST', `/api/admin/changes/${r.body.id}/approve`, { token: savOwner })).status, 404);
  const ok = await h.request(MLI, 'POST', `/api/admin/changes/${r.body.id}/approve`, { token: own });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await summary(dealId)).price, deal.price - 100000);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/changes/${r.body.id}/approve`, { token: own })).status, 404, 'applied once');
  const r2 = await ask(dealId, { kind: 'discount', amount: 5000 });
  await h.request(MLI, 'POST', `/api/admin/changes/${r2.body.id}/reject`, { token: own, body: { reason: 'Not this time' } });
  assert.equal((await summary(dealId)).price, deal.price - 100000);
  const list = (await h.request(MLI, 'GET', `/api/admin/changes?deal=${dealId}`, { token: view })).body;
  assert.deepEqual(list.map((x) => x.status).sort(), ['approved', 'rejected']);
  assert.equal((await ask(dealId, { kind: 'discount', amount: 1 }, view)).status, 403);
  assert.match((await ask(dealId, { kind: 'discount', amount: 999_999_999 }, own)).body.error, /more than what is left/);
});

test('owners: a late-payment charge joins the schedule and the total; a new plan reschedules the balance', async () => {
  const before = await summary(dealId);
  const c = await ask(dealId, { kind: 'charge', amount: 2500 }, own);
  assert.equal(c.body.status, 'approved');
  const s = await summary(dealId);
  assert.equal(s.total, before.total + 2500);
  assert.ok(s.schedule.some((r) => r.label === 'Late-payment charge' && r.amount === 2500));
  assert.equal(s.schedule.at(-1).cumulative, s.total, 'the schedule still adds up to the total');
  const start = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const p = await ask(dealId, { kind: 'plan', months: 24, start }, own);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const s2 = await summary(dealId);
  assert.equal(s2.planMonths, 24);
  assert.equal(s2.schedule.filter((r) => r.label.startsWith('Installment')).length, 24);
  assert.equal(s2.schedule.at(-1).cumulative, s2.total);
  assert.match((await ask(dealId, { kind: 'plan', months: 6, start: '2026-02-31' }, own)).body.error, /date/);
});

test('move to another unit or buyer; refunds are recorded, never more than was paid, and are not receipts', async () => {
  const d = await reserve('0712000902');
  const old = await h.db.get('SELECT * FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', d.plot_id]);
  const target = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const m = await ask(d.id, { kind: 'move_unit', plotId: target.id, price: d.price + 50000 }, own);
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal((await h.db.get('SELECT status FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', old.id])).status, 'available');
  assert.equal((await h.db.get('SELECT status FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', target.id])).status, old.status);
  const after1 = await h.db.get('SELECT plot_id, price FROM deals WHERE id = ?', [d.id]);
  assert.equal(after1.plot_id, target.id);
  assert.equal(after1.price, d.price + 50000);
  assert.match((await ask(d.id, { kind: 'move_unit', plotId: deal.plot_id }, own)).body.error, /not available|sale under way/);

  const b = await ask(d.id, { kind: 'move_buyer', name: 'New Owner (test)', phone: '0712000903' }, own);
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal((await summary(d.id)).customer.name, 'New Owner (test)');

  const paid = (await summary(d.id)).paid;
  assert.match((await ask(d.id, { kind: 'refund', amount: paid + 1, receipt: 'RF-1' }, own)).body.error, /can't be more/);
  assert.match((await ask(d.id, { kind: 'refund', amount: 1000 }, own)).body.error, /reference/);
  const rf = await ask(d.id, { kind: 'refund', amount: 1000, receipt: 'RF-OUT-1' }, own);
  assert.equal(rf.status, 200, JSON.stringify(rf.body));
  assert.equal((await summary(d.id)).paid, paid - 1000);
  const docs = (await h.request(MLI, 'GET', `/api/admin/deals/${d.id}/documents`, { token: view })).body;
  assert.ok(docs.receipts.every((x) => x.amount > 0), 'a refund is not a receipt');
  // Leads and Clik-run deals can't be changed here
  const lead = await h.db.get("SELECT id FROM deals WHERE tenant_id = 'mlima' AND stage IN ('enquiry','visit_booked','visited') LIMIT 1");
  if (lead) assert.match((await ask(lead.id, { kind: 'discount', amount: 10 }, own)).body.error, /reserved or sold/);
});
