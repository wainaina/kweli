// Reports by property type: the split adds up, the filter narrows every report, money expected and
// overdue agree with each sale's and tenancy's own figures, and the monthly summary prints.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as salesMod from '../src/sales.js';

const MLI = 'mlima.localhost';
let h, own, sales, view, projects;
const ago = (days) => new Date(Date.now() - days * 864e5).toISOString();
const get = (q = '', token = own) => h.request(MLI, 'GET', `/api/admin/reports/overview${q}`, { token });

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  projects = (await h.request(MLI, 'GET', '/api/projects')).body;
  let n = 0;
  for (const p of projects) {
    const units = (await h.request(MLI, 'GET', `/api/projects/${p.id}`)).body.plots.filter((x) => x.status === 'available' && x.rent_monthly == null && x.nightly_rate == null);
    for (let i = 0; i < 2 && i < units.length; i++) {
      n++;
      const r = await salesMod.startReservation('mlima', { plotId: units[i].id, months: p.plans.at(-1), name: `Typed Buyer ${n} (test)`, phone: `07120095${String(n).padStart(2, '0')}`, campaign: { source: n % 2 ? 'facebook' : 'google' } });
      const d = await h.db.get('SELECT * FROM deals WHERE ref = ?', [r.ref]);
      await h.request(MLI, 'POST', `/api/admin/deals/${d.id}/payments`, { token: own, body: { amount: d.booking_fee, method: 'bank', receipt: `TY-${n}` } });
      // Half of them reserved two months ago and never paid the deposit: overdue.
      if (i === 1) await h.db.run('UPDATE deals SET created_at = ?, reserved_at = ?, reserved_until = ? WHERE id = ?', [ago(65), ago(60), ago(-30), d.id]);
    }
  }
  // A tenant three months in who paid once
  const apt = projects.find((p) => p.kind === 'apartments');
  const u = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.plots.filter((x) => x.status === 'available').at(-1);
  await h.db.run("UPDATE plots SET rent_monthly = 40000 WHERE tenant_id = 'mlima' AND id = ?", [u.id]);
  const start = new Date(); start.setUTCDate(1); start.setUTCMonth(start.getUTCMonth() - 3);
  const t = await h.request(MLI, 'POST', '/api/admin/lettings', { token: sales, body: { plotId: u.id, name: 'Typed Tenant (test)', phone: '0712009590', start: start.toISOString().slice(0, 10), dueDay: 1 } });
  await h.request(MLI, 'POST', `/api/admin/lettings/${t.body.id}/payments`, { token: sales, body: { amount: 40000, method: 'bank', receipt: 'TY-RENT-1', paidOn: start.toISOString().slice(0, 10) } });
});
after(() => h.close());

test('the split by type adds up to the whole, and each type filter narrows every report', async () => {
  const all = (await get()).body;
  assert.ok(all.types.length >= 2, 'the demo company has several property types');
  for (const f of ['leads', 'sales', 'sold', 'collected', 'rent']) {
    assert.equal(all.byType.reduce((s, x) => s + x[f], 0), all.totals[f], f);
  }
  let parts = { leads: 0, sales: 0, collected: 0, overdue: 0 };
  for (const t of all.types) {
    const o = (await get(`?type=${t.id}`)).body;
    assert.ok(o.stock.every((s) => s.type === t.id), `stock only ${t.id}`);
    assert.ok(o.projects.every((p) => p.type === t.id));
    assert.deepEqual(o.byType.map((x) => x.type), [t.id]);
    parts = { leads: parts.leads + o.totals.leads, sales: parts.sales + o.totals.sales, collected: parts.collected + o.totals.collected, overdue: parts.overdue + o.expected.overdue };
  }
  assert.deepEqual(parts, { leads: all.totals.leads, sales: all.totals.sales, collected: all.totals.collected, overdue: all.expected.overdue });
  assert.equal((await get('?type=castles')).status, 400);
});

test('overdue agrees with each sale and tenancy; tenants and buyers are both counted', async () => {
  const o = (await get()).body;
  const deals = await h.db.all("SELECT * FROM deals WHERE tenant_id = 'mlima' AND stage IN ('reserved','deposit_paid','paid_in_full','title_processing','title_issued')");
  let arrears = 0;
  for (const d of deals) arrears += (await salesMod.dealSummary(d)).arrears;
  assert.equal(o.expected.aging.reduce((s, a) => s + a.sales, 0), arrears);
  const lets = (await h.request(MLI, 'GET', '/api/admin/lettings', { token: own })).body;
  const rentOwed = (lets.tenancies || lets).reduce((s, x) => s + (x.arrears || 0), 0);
  assert.equal(o.expected.aging.reduce((s, a) => s + a.rent, 0), rentOwed);
  assert.ok(rentOwed >= 80000, 'two or three months unpaid');
  assert.ok(o.owing.some((w) => w.kind === 'rent') && o.owing.some((w) => w.kind === 'sale'));
  assert.ok(o.expected.months.every((m) => m.rent === 40000 || m.month === o.expected.months[0].month), 'the rent falls due every month ahead');
  assert.ok(o.lettings.units >= 1 && o.lettings.let >= 1);
  // The overdue reservations are 31–90 days late (by the deposit date)
  assert.ok(o.expected.aging[1].sales + o.expected.aging[2].sales > 0);
});

test('lead sources and stock', async () => {
  const o = (await get()).body;
  const fb = o.sources.find((s) => s.source === 'Facebook');
  assert.ok(fb && fb.leads >= 1 && fb.reserved >= 1);
  for (const s of o.stock) assert.equal(s.available + s.held + s.sold + s.off <= s.units, true);
  assert.ok(o.stock.some((s) => s.salesPerMonth > 0));
});

test('team and summary follow the type; viewers can read reports but not download', async () => {
  const land = (await h.request(MLI, 'GET', '/api/admin/reports/agents?type=land', { token: own })).body;
  const all = (await h.request(MLI, 'GET', '/api/admin/reports/agents', { token: own })).body;
  assert.ok(land.unassigned.leads <= all.unassigned.leads);
  const page = await h.request(MLI, 'GET', '/api/admin/reports/summary?type=land', { token: own });
  assert.equal(page.status, 200);
  assert.match(page.body, /Monthly summary: /);
  assert.match(page.body, /Land · the month just ended/);
  assert.equal((await get('', view)).status, 200);
  assert.equal((await h.request(MLI, 'GET', '/api/admin/exports/deals.csv', { token: view })).status, 403);
});

test('review fixes: long deposit window, future tenancy, rent paid ahead, unknown type', async () => {
  // A deposit due after the first installment: overdue figures all agree, nothing counted twice.
  const land = projects.find((p) => p.kind === 'land');
  const unit = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const r = await salesMod.startReservation('mlima', { plotId: unit.id, months: land.plans.at(-1), name: 'Long Window (test)', phone: '0712009580' });
  const d = await h.db.get('SELECT * FROM deals WHERE ref = ?', [r.ref]);
  await h.request(MLI, 'POST', `/api/admin/deals/${d.id}/payments`, { token: own, body: { amount: d.booking_fee, method: 'bank', receipt: 'TY-LW' } });
  await h.db.run('UPDATE deals SET deposit_days = 60, plan_start = ?, reserved_at = ? WHERE id = ?', [ago(40).slice(0, 10), ago(40), d.id]);
  const o = (await get()).body;
  assert.equal(o.byType.reduce((s, x) => s + x.overdue, 0), o.expected.overdue, 'by-type overdue adds up to the headline');
  const fresh = await h.db.get('SELECT * FROM deals WHERE id = ?', [d.id]);
  const s = await salesMod.dealSummary(fresh);
  assert.equal(o.owing.find((w) => w.ref === d.ref)?.amount || 0, s.arrears, 'the owing row matches the deal');
  assert.ok(s.schedule.every((row, i) => i === 0 || Date.parse(row.due) >= Date.parse(s.schedule[i - 1].due)), 'schedule in date order');
  // A tenancy starting in three months adds nothing before then; rent paid ahead is taken off.
  const apt = projects.find((p) => p.kind === 'apartments');
  const units = (await h.request(MLI, 'GET', `/api/projects/${apt.id}`)).body.plots.filter((x) => x.status === 'available');
  for (const u of units.slice(0, 2)) await h.db.run("UPDATE plots SET rent_monthly = 10000 WHERE tenant_id = 'mlima' AND id = ?", [u.id]);
  const before = (await get(`?type=apartments`)).body.expected.months.map((m) => m.rent);
  const later = new Date(); later.setUTCDate(1); later.setUTCMonth(later.getUTCMonth() + 3);
  await h.request(MLI, 'POST', '/api/admin/lettings', { token: sales, body: { plotId: units[0].id, name: 'Later Tenant (test)', phone: '0712009581', start: later.toISOString().slice(0, 10), dueDay: 1 } });
  let after = (await get(`?type=apartments`)).body.expected.months.map((m) => m.rent);
  assert.deepEqual(after.slice(0, 3), before.slice(0, 3), 'nothing before the tenancy starts');
  assert.equal(after[3] - before[3], 10000);
  const t = await h.request(MLI, 'POST', '/api/admin/lettings', { token: sales, body: { plotId: units[1].id, name: 'Paid Ahead (test)', phone: '0712009582', start: new Date().toISOString().slice(0, 10), dueDay: 28 } });
  await h.request(MLI, 'POST', `/api/admin/lettings/${t.body.id}/payments`, { token: sales, body: { amount: 60000, method: 'bank', receipt: 'TY-AHEAD' } });
  const ahead = (await get(`?type=apartments`)).body.expected.months.map((m) => m.rent);
  assert.deepEqual(ahead, after, 'six months paid ahead: nothing more expected from them');
  assert.equal((await h.request(MLI, 'GET', '/api/admin/reports/agents?type=castles', { token: own })).status, 400);
});
