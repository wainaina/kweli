// Reports and exports: monthly leads, sales and collections that add up to the payments table, and CSV
// downloads for owners only, one company's data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, savOwner;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
});
after(() => h.close());

test('monthly figures add up to the payments and deals tables', async () => {
  const r = await h.request(MLI, 'GET', '/api/admin/reports?months=12', { token: sales });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.months.length, 12);
  assert.equal(r.body.months.at(-1), new Date().toISOString().slice(0, 7));
  const collected = r.body.total.reduce((s, x) => s + x.collected, 0);
  const want = Number((await h.db.get(`SELECT COALESCE(sum(amount),0) AS v FROM payments WHERE tenant_id = 'mlima' AND status = 'success'
    AND completed_at >= date_trunc('month', now()) - interval '11 months'`)).v);
  assert.equal(collected, want);
  const leads = r.body.total.reduce((s, x) => s + x.leads, 0);
  assert.equal(leads, Number((await h.db.get(`SELECT count(*) AS n FROM deals WHERE tenant_id = 'mlima' AND created_at >= date_trunc('month', now()) - interval '11 months'`)).n));
  // Per project rows sum to the total
  for (const [i, m] of r.body.months.entries()) {
    assert.equal(r.body.projects.reduce((s, p) => s + p.rows[i].collected, 0), r.body.total[i].collected, m);
  }
});

test('CSV exports: owners only, this company only, formulas made harmless', async () => {
  assert.equal((await h.request(MLI, 'GET', '/api/admin/exports/deals.csv', { token: sales })).status, 403);
  assert.equal((await h.request(MLI, 'GET', '/api/admin/exports/secrets.csv', { token: own })).status, 404);
  const land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.available > 0 && p.kind === 'land');
  const plot = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const res = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 0, name: 'Report Buyer (test)', phone: '0712000401' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await h.db.run("UPDATE customers SET name = '=cmd|calc' WHERE tenant_id = 'mlima' AND id = (SELECT min(id) FROM customers WHERE tenant_id = 'mlima')");
  for (const kind of ['deals', 'payments', 'arrears', 'customers', 'monthly']) {
    const r = await h.request(MLI, 'GET', `/api/admin/exports/${kind}.csv`, { token: own });
    assert.equal(r.status, 200, `${kind}: ${JSON.stringify(r.body)}`);
    assert.match(r.headers['content-type'], /text\/csv/);
    assert.match(r.headers['content-disposition'], new RegExp(`${kind}-\\d{4}-\\d{2}-\\d{2}\\.csv`));
    assert.ok(!/Savanna/.test(r.body), `${kind} has only this company's rows`);
  }
  const customers = (await h.request(MLI, 'GET', '/api/admin/exports/customers.csv', { token: own })).body;
  assert.match(customers, /^name,phone,email,since,deals,paid\r\n/);
  assert.match(customers, /'=cmd\|calc/);
  const pay = (await h.request(MLI, 'GET', '/api/admin/exports/payments.csv', { token: own })).body.trim().split('\r\n');
  assert.equal(pay.length - 1, Number((await h.db.get("SELECT count(*) AS n FROM payments WHERE tenant_id = 'mlima'")).n));
  const log = await h.db.get("SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = 'mlima' AND action = 'export.csv'");
  assert.ok(log.n >= 5, 'every download is in the audit log');
  assert.equal((await h.request(SAV, 'GET', '/api/admin/exports/deals.csv', { token: savOwner })).status, 200);
});
