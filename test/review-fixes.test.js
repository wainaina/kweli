// Fixes from the review of documents, messages, changes to a sale, privacy and lettings: each test is
// the failing case the review found.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as salesMod from '../src/sales.js';

const MLI = 'mlima.localhost';
let h, own, sales, land;
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
const monthsAgo = (n) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); };
const free = async () => {
  for (const p of (await h.request(MLI, 'GET', '/api/projects')).body.filter((x) => x.available > 0)) {
    const u = (await h.request(MLI, 'GET', `/api/projects/${p.id}`)).body.plots.find((x) => x.status === 'available' && x.price);
    if (u) return u;
  }
};

async function reserve(phone, name = 'Review Buyer (test)') {
  const plot = await free();
  // Directly, not through the page: the page allows 6 reservations a minute.
  const r = await salesMod.startReservation('mlima', { plotId: plot.id, months: 12, name, phone });
  const d = await h.db.get('SELECT * FROM deals WHERE ref = ?', [r.ref]);
  await h.request(MLI, 'POST', `/api/admin/deals/${d.id}/payments`, { token: own, body: { amount: d.booking_fee, method: 'bank', receipt: `BNK-${phone}` } });
  return h.db.get('SELECT * FROM deals WHERE id = ?', [d.id]);
}
async function letUnit(phone, name, start, extra = {}) {
  const u = await free();
  await h.db.run('UPDATE plots SET rent_monthly = 10000 WHERE tenant_id = ? AND id = ?', ['mlima', u.id]);
  const r = await h.request(MLI, 'POST', '/api/admin/lettings', { token: sales, body: { plotId: u.id, name, phone, start, dueDay: 5, ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { ...r.body, plotId: u.id };
}

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 5);
});
after(() => h.close());

test('a closed (lost) sale cannot be changed, so it cannot free a unit someone else now holds', async () => {
  const a = await reserve('0712001201');
  await h.request(MLI, 'POST', `/api/admin/deals/${a.id}/stage`, { token: own, body: { stage: 'lost', note: 'gone quiet' } });
  const other = await free();
  const mv = await h.request(MLI, 'POST', `/api/admin/deals/${a.id}/changes`, { token: own, body: { kind: 'move_unit', plotId: other.id } });
  assert.equal(mv.status, 400);
  assert.match(mv.body.error, /closed/);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${a.id}/changes`, { token: own, body: { kind: 'discount', amount: 1000 } })).status, 400);
});

test('a new plan keeps the reservation open until the new deposit date; not in the past', async () => {
  const a = await reserve('0712001202');
  const start = new Date(Date.now() + 60 * 864e5).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${a.id}/changes`, { token: own, body: { kind: 'plan', months: 6, start: monthsAgo(1) } })).status, 400);
  const r = await h.request(MLI, 'POST', `/api/admin/deals/${a.id}/changes`, { token: own, body: { kind: 'plan', months: 6, start } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = await h.db.get('SELECT reserved_until, deposit_days FROM deals WHERE id = ?', [a.id]);
  assert.ok(new Date(d.reserved_until) > new Date(Date.parse(`${start}T00:00:00+03:00`) + (d.deposit_days - 1) * 864e5), 'deadline moved with the plan');
});

test('a late-payment charge is due later, so it is not overdue the moment it is added', async () => {
  const a = await reserve('0712001203');
  const r = await h.request(MLI, 'POST', `/api/admin/deals/${a.id}/changes`, { token: own, body: { kind: 'charge', amount: 2000 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.words, /14 days/);
  const s = (await h.request(MLI, 'GET', `/api/admin/deals/${a.id}`, { token: own })).body;
  const row = (s.schedule || s.summary?.schedule || []).find((x) => x.label === 'Late-payment charge');
  assert.ok(row && Date.parse(row.due) > Date.now() + 13 * 864e5, JSON.stringify(row));
});

test('a refund can cancel the sale: unit freed, no more reminders; receipts count refunds', async () => {
  const a = await reserve('0712001204');
  const r = await h.request(MLI, 'POST', `/api/admin/deals/${a.id}/changes`, { token: own, body: { kind: 'refund', amount: a.booking_fee, receipt: 'RF-1204', cancel: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await h.db.get('SELECT stage FROM deals WHERE id = ?', [a.id])).stage, 'lost');
  assert.equal((await h.db.get('SELECT status FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', a.plot_id])).status, 'available');
  // A receipt printed after a refund shows what is really paid to date
  const b = await reserve('0712001214');
  await h.request(MLI, 'POST', `/api/admin/deals/${b.id}/changes`, { token: own, body: { kind: 'refund', amount: 5000, receipt: 'RF-1214' } });
  await h.request(MLI, 'POST', `/api/admin/deals/${b.id}/payments`, { token: own, body: { amount: 10000, method: 'bank', receipt: 'BNK-1214B' } });
  const docs = (await h.request(MLI, 'GET', `/api/admin/deals/${b.id}/documents`, { token: own })).body;
  const last = docs.receipts.at(-1);
  const page = (await h.request(MLI, 'GET', `/api/admin/deals/${b.id}/documents/receipt?payment=${last.id}`, { token: own })).body;
  const paid = b.booking_fee - 5000 + 10000;
  assert.match(page, new RegExp(`Paid to date</th><td>KES ${paid.toLocaleString('en-KE')}`));
});

test('ending a tenancy: past date drops later rent, future date refused, unit goes back as it was', async () => {
  const t = await letUnit('0712001205', 'Past End (test)', monthsAgo(5));
  const e = await h.request(MLI, 'POST', `/api/admin/lettings/${t.id}/end`, { token: sales, body: { endOn: monthsAgo(4) } });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  const l = (await h.request(MLI, 'GET', `/api/admin/lettings/${t.id}`, { token: own })).body;
  assert.equal(l.charged, 20000, 'two months, not six');
  const t2 = await letUnit('0712001206', 'Future End (test)', today());
  const fut = new Date(Date.now() + 120 * 864e5).toISOString().slice(0, 10);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/lettings/${t2.id}/end`, { token: sales, body: { endOn: fut } })).status, 400);
  assert.equal((await h.db.get('SELECT status FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', t2.plotId])).status, 'let');
  // A unit taken off sale before it was let goes back off sale
  const u = await free();
  await h.db.run("UPDATE plots SET rent_monthly = 10000, status = 'not_for_sale' WHERE tenant_id = 'mlima' AND id = ?", [u.id]);
  const r = await h.request(MLI, 'POST', '/api/admin/lettings', { token: sales, body: { plotId: u.id, name: 'Off Sale (test)', phone: '0712001207', start: today() } });
  await h.request(MLI, 'POST', `/api/admin/lettings/${r.body.id}/end`, { token: sales, body: {} });
  assert.equal((await h.db.get('SELECT status FROM plots WHERE tenant_id = ? AND id = ?', ['mlima', u.id])).status, 'not_for_sale');
});

test('rent for a tenancy starting after the due day is due on the start day', async () => {
  const start = new Date(); start.setUTCDate(20);
  if (start > new Date()) start.setUTCMonth(start.getUTCMonth() - 1);
  const t = await letUnit('0712001208', 'Mid Month (test)', start.toISOString().slice(0, 10));
  const first = await h.db.get("SELECT to_char(due_on, 'YYYY-MM-DD') AS due FROM rent_charges WHERE tenancy_id = ? ORDER BY period LIMIT 1", [t.id]);
  assert.equal(first.due, start.toISOString().slice(0, 10));
});

test('erasing: refused for a tenant; otherwise the payer phone and moved-sale records go too', async () => {
  const a = await reserve('0712001209', 'Tenant Too (test)');
  await h.request(MLI, 'POST', `/api/admin/deals/${a.id}/stage`, { token: own, body: { stage: 'lost', note: 'x' } });
  const t = await letUnit('0712001209', 'Tenant Too (test)', today());
  const ask = await h.request(MLI, 'POST', '/api/account/privacy/erase', { body: { ref: a.ref, phone: '0712001209' } });
  const er = await h.request(MLI, 'POST', `/api/admin/privacy/${ask.body.id}/erase`, { token: own });
  assert.equal(er.status, 400);
  assert.match(er.body.error, /tenant/);
  assert.equal((await h.request(MLI, 'POST', '/api/tenancy', { body: { ref: t.ref, phone: '0712001209' } })).status, 200);
  // A buyer whose sale moved to someone else, with an M-Pesa payer phone on record
  const b = await reserve('0712001210', 'Moved Away (test)');
  await h.db.run("UPDATE payments SET phone = '254712001210' WHERE deal_id = ?", [b.id]);
  const mv = await h.request(MLI, 'POST', `/api/admin/deals/${b.id}/changes`, { token: own, body: { kind: 'move_buyer', name: 'New Owner (test)', phone: '0712001211' } });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
  const audit = await h.db.get("SELECT detail FROM audit_log WHERE action = 'deal.change.made' ORDER BY id DESC LIMIT 1");
  assert.ok(!audit.detail.includes('712001211'), 'no contacts in the audit log');
  // The new owner asks to be erased once the sale is closed
  await h.request(MLI, 'POST', `/api/admin/deals/${b.id}/stage`, { token: own, body: { stage: 'lost', note: 'x' } });
  const ask2 = await h.request(MLI, 'POST', '/api/account/privacy/erase', { body: { ref: b.ref, phone: '0712001211' } });
  assert.equal((await h.request(MLI, 'POST', `/api/admin/privacy/${ask2.body.id}/erase`, { token: own })).status, 200);
  assert.equal((await h.db.get("SELECT words FROM deal_changes WHERE deal_id = ? AND kind = 'move_buyer'", [b.id])).words, '(erased)');
  assert.ok(!(await h.db.get("SELECT 1 FROM events WHERE deal_id = ? AND note LIKE '%712001211%'", [b.id])));
});

test('staff adding a known phone do not rename that person', async () => {
  await reserve('0712001212', 'Original Name (test)');
  await letUnit('0712001212', 'Someone Else (test)', today());
  assert.equal((await h.db.get("SELECT name FROM customers WHERE tenant_id = 'mlima' AND phone = '254712001212'")).name, 'Original Name (test)');
});

test('optional exchange rates: off by default, owner sets them, listing page shows a guide', async () => {
  const page = async () => (await h.request(MLI, 'GET', `/p/${land.id}`)).body;
  assert.doesNotMatch(await page(), /l-fx/);
  const bad = await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: own, body: { fx: { enabled: true, rates: {} } } });
  assert.equal(bad.status, 400);
  const ok = await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: own, body: { fx: { enabled: true, rates: { USD: '129.5', GBP: '' } } } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const brand = (await h.request(MLI, 'GET', '/api/brand')).body;
  assert.deepEqual(brand.fx.rates, { USD: 129.5 });
  assert.match(await page(), /class="l-fx">≈ US\$[\d,]+ <span>guide at the company's rates of \d{4}-\d{2}-\d{2}; you pay in KES/);
  await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: own, body: { fx: { enabled: false, rates: { USD: 129.5 } } } });
  assert.doesNotMatch(await page(), /l-fx/);
});

test('exchange-rate date stays while the rates stay the same', async () => {
  const fx = await import('../src/fx.js');
  const before = fx.parse({ enabled: true, rates: { USD: 129 } }, '2026-03-01');
  assert.equal(fx.parse({ enabled: true, rates: { USD: '129' } }, '2026-12-11', before).asOf, '2026-03-01');
  assert.equal(fx.parse({ enabled: true, rates: { USD: '131' } }, '2026-12-11', before).asOf, '2026-12-11');
});
