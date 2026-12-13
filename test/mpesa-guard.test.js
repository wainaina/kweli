// Decision SC-1: in production buyers reserve and pay through Clik only. Kweli's own M-Pesa (sandbox or live)
// is switched off there: new payments get 410 "Reserve with Clik", Paybill payments are rejected at
// validation, and results of money already taken are still recorded. The simulator (a demo) keeps working.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';

/** Run the app in a child process with these settings, make a few requests, return what they gave. */
function probe(env) {
  const script = `
    const h0 = await import(${JSON.stringify(new URL('./helpers.js', import.meta.url).href)});
    Object.assign(process.env, ${JSON.stringify(env)});
    const h = await h0.start();
    const MLI = 'mlima.localhost';
    const mpesa = await import(${JSON.stringify(new URL('../src/mpesa.js', import.meta.url).href)});
    const land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 0);
    const plots = (await h.request(MLI, 'GET', '/api/projects/' + land.id)).body.plots;
    const plot = plots.find((p) => p.status === 'available');
    const out = { allowed: mpesa.LIVE_ALLOWED };
    const brand = (await h.request(MLI, 'GET', '/api/brand')).body;
    out.brand = brand.mpesaDemo;
    out.pays = brand.mpesaPay;
    out.paybill = brand.paybill;
    const deals0 = (await h.db.get("SELECT count(*)::int AS n FROM deals WHERE tenant_id = 'mlima'")).n;
    const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 0, name: 'Guard Buyer (test)', phone: '0712009901', consent: true } });
    out.reserve = [r.status, r.body.error || '', r.body.payment?.checkoutId || ''];
    out.newDeals = (await h.db.get("SELECT count(*)::int AS n FROM deals WHERE tenant_id = 'mlima'")).n - deals0;
    out.simRoute = (await h.request(MLI, 'POST', '/api/mpesa/simulate/nope', { body: { approve: true } })).status;
    out.pay = (await h.request(MLI, 'POST', '/api/account/pay', { body: { ref: 'NOPE', phone: '0712009901', amount: 10 } })).status;
    const s = mpesa.CALLBACK_SECRET;
    out.validation = (await h.request('localhost', 'POST', '/api/mpesa/c2b/validation/' + s, { body: { BillRefNumber: 'X' } })).body.ResultDesc;
    // A receipt-style document for a buyer: no Paybill where buyers pay through Clik.
    const docs = await import(${JSON.stringify(new URL('../src/documents.js', import.meta.url).href)});
    const { getTenant } = await import(${JSON.stringify(new URL('../src/tenants.js', import.meta.url).href)});
    const other = plots.filter((p) => p.status === 'available')[1];
    const cus = await h.db.get("INSERT INTO customers (tenant_id, name, phone) VALUES ('mlima', 'Doc Buyer (test)', '254712009988') RETURNING id");
    const deal = await h.db.get("INSERT INTO deals (tenant_id, ref, customer_id, project_id, plot_id, price, stage) VALUES ('mlima', 'DOCTEST1', ?, ?, ?, ?, 'reserved') RETURNING *", [cus.id, land.id, other.id, other.price]);
    out.docPaybill = deal ? /Paybill/.test(await docs.render(await getTenant('mlima'), deal, 'statement', { base: 'http://x' })) : null;
    if (r.body.payment?.checkoutId) out.sim = (await h.request(MLI, 'POST', '/api/mpesa/simulate/' + r.body.payment.checkoutId, { body: { approve: true } })).body.status;
    console.log('RESULT' + JSON.stringify(out));
    await h.close();
    process.exit(0);`;
  return new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 90000, env: { ...process.env, NODE_ENV: '' } }, (err, stdout, stderr) => {
    const line = stdout.split('\n').find((l) => l.startsWith('RESULT'));
    if (!line) return reject(new Error(`no result: ${err?.message}\n${stderr.slice(-2000)}`));
    resolve(JSON.parse(line.slice(6)));
  }));
}
const key = crypto.randomBytes(32).toString('hex');

test('production with live (or sandbox) M-Pesa set: no new money through Kweli, Reserve with Clik', async () => {
  for (const mode of ['production', 'sandbox']) {
    const r = await probe({ NODE_ENV: 'production', MPESA_MODE: mode, KWELI_SECRET_KEY: key });
    assert.equal(r.allowed, false, mode);
    assert.equal(r.brand, false, 'the buyer page shows no M-Pesa button');
    assert.equal(r.reserve[0], 410, mode);
    assert.match(r.reserve[1], /Reserve with Clik/);
    assert.equal(r.pay, 410);
    assert.equal(r.newDeals, 0, 'a refused reservation leaves no deal or hold behind');
    assert.equal(r.paybill, '', 'buyers are not told to pay a Paybill');
    assert.equal(r.docPaybill, false, 'nor on statements and receipts');
    assert.match(r.validation, /Rejected: pay through Clik/, 'Paybill payments are turned away before money is taken');
  }
});

test('in production the simulator is only for Kweli\'s own demo companies', async () => {
  const r = await probe({ NODE_ENV: 'production', MPESA_MODE: 'simulate', KWELI_SECRET_KEY: key, KWELI_DEMO_TENANTS: 'savanna' });
  assert.equal(r.pays, false);
  assert.equal(r.brand, false);
  assert.equal(r.reserve[0], 410, 'a real company: no pretend payments that hold real stock');
  assert.equal(r.docPaybill, false);
  assert.equal(r.simRoute, 410);
  assert.equal(r.newDeals, 0);
});

test('development with Daraja sandbox: M-Pesa shows, not as a demo', async () => {
  const r = await probe({ MPESA_MODE: 'sandbox' });
  assert.equal(r.pays, true);
  assert.equal(r.brand, false);
});

test('the simulator still works end to end for demo companies, in production too (no money moves)', async () => {
  const r = await probe({ NODE_ENV: 'production', MPESA_MODE: 'simulate', KWELI_SECRET_KEY: key });
  assert.equal(r.allowed, true);
  assert.equal(r.brand, true, 'the demo button shows, labelled demo');
  assert.equal(r.reserve[0], 200, r.reserve[1]);
  assert.equal(r.sim, 'success');
  assert.equal(r.docPaybill, true, 'demo companies keep their Paybill');
  assert.notEqual(r.pay, 410);
});
