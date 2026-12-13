// The licence trial (decision SC-6): free for one project until the first sale on Clik or 90 days, for
// companies Clik has verified. Before verification a company can set up but isn't on trial, isn't billed and
// can't go live; companies that existed before keep going; only listings on offer count against the plan.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const P = 'kweli.localhost';
const DAY = 86400000;
let h, billing;
const owner = { name: 'Trial Owner (test)', password: 'trial-pass-123' };
const signUp = (slug) => h.request(P, 'POST', '/api/platform/signup', { body: {
  company: { name: `Trial ${slug} (test)`, slug }, owner: { ...owner, email: `owner@${slug}.test` }, brand: {},
  project: { kind: 'land', name: 'Trial Gardens (test)', location: 'Isinya', county: 'Kajiado', lat: -1.67, lon: 36.84, rows: 2, perRow: 5, price: 900000 } } });
const state = (id) => h.db.get('SELECT billing_state, kyb_verified, trial_started_at, trial_ends_at, trial_end_reason, subdomain_live FROM tenants WHERE id = ?', [id]);

before(async () => {
  h = await (await import('./helpers.js')).start();
  billing = await import('../src/billing.js');
});
after(() => h.close());

test('the sign-up page shows the trial and the plans\' prices', async () => {
  const r = await h.request(P, 'GET', '/api/platform/plans');
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.trial.days, r.body.trial.projects], [90, 1]);
  assert.match(r.body.trial.note, /first sale on Clik or 90 days/);
  assert.deepEqual(r.body.plans.map((p) => [p.id, p.price_monthly > 0]), [['starter', true], ['growth', true], ['scale', true]]);
});

test('an unverified company gets no trial, no bill and no going live; verification starts the 90 days', async () => {
  assert.equal((await signUp('trial-unv')).status, 200);
  let t = await state('trial-unv');
  assert.deepEqual([t.billing_state, t.kyb_verified, t.trial_started_at], ['pending', false, null]);
  // Not billed however long it waits.
  assert.deepEqual((await billing.run(new Date(Date.now() + 400 * DAY))).invoiced, []);
  // Can't go live on its own address yet.
  const tenants = await import('../src/tenants.js');
  await assert.rejects(tenants.setSubdomainLive('trial-unv', true), /not verified/);
  // A second project is refused (one project until it is on a plan).
  const tok = await h.login('trial-unv.localhost', 'owner@trial-unv.test', owner.password);
  const two = await h.request('trial-unv.localhost', 'POST', '/api/admin/projects', { token: tok, body: { kind: 'land', name: 'Second (test)', location: 'Isinya', county: 'Kajiado', lat: -1.68, lon: 36.85, rows: 1, perRow: 3, price: 900000 } });
  assert.equal(two.status, 402);
  assert.match(two.body.error, /free trial is for 1 project/);

  const now = new Date();
  assert.equal(await billing.markVerified('trial-unv', now), true);
  assert.equal(await billing.markVerified('trial-unv', now), false, 'once');
  t = await state('trial-unv');
  assert.equal(t.billing_state, 'trial');
  assert.equal(Math.round((new Date(t.trial_ends_at) - now) / DAY), 90);
  assert.equal((await tenants.setSubdomainLive('trial-unv', true)).subdomain_live, true);
  // Day 90 ends it: one invoice, the reason recorded.
  assert.deepEqual((await billing.run(new Date(now.getTime() + 89 * DAY))).invoiced, []);
  const r = await billing.run(new Date(now.getTime() + 90 * DAY + 1000));
  assert.equal(r.invoiced.length, 1);
  t = await state('trial-unv');
  assert.deepEqual([t.billing_state, t.trial_end_reason], ['active', 'trial_days']);
});

test('the first sale on Clik (a deposit held) ends the trial that day', async () => {
  assert.equal((await signUp('trial-sale')).status, 200);
  const start = new Date();
  await billing.markVerified('trial-sale', start);
  const day10 = new Date(start.getTime() + 10 * DAY);
  await h.db.tx((q) => billing.endTrial(q, 'trial-sale', 'first_sale', day10, day10));
  const t = await state('trial-sale');
  assert.deepEqual([t.billing_state, t.trial_end_reason], ['active', 'first_sale']);
  assert.equal(new Date(t.trial_ends_at).getTime(), day10.getTime());
  const inv = await h.db.get("SELECT * FROM invoices WHERE tenant_id = 'trial-sale'");
  assert.equal(new Date(inv.period_start).getTime(), day10.getTime(), 'billed from the day of the sale');
  // Later sales change nothing.
  assert.equal(await h.db.tx((q) => billing.endTrial(q, 'trial-sale', 'first_sale', new Date(), new Date())), null);
});

test('a Clik deal whose deposit is held ends the trial (through the webhook\'s deal sync)', async () => {
  assert.equal((await signUp('trial-hook')).status, 200);
  await billing.markVerified('trial-hook');
  const { syncDeal } = await import('../src/clik-webhooks.js');
  const { getTenant } = await import('../src/tenants.js');
  const plot = await h.db.get("SELECT id FROM plots WHERE tenant_id = 'trial-hook' ORDER BY number LIMIT 1");
  const secrets = await import('../src/secrets.js');
  const deal = (status, n = 7) => ({ id: `deal_0123456789abcdef0123456${n}`, state: 'active', listing_external_id: plot.id, payments: [{ key: 'deposit', kind: 'deposit', status }] });
  const useKey = (k) => h.db.run("UPDATE tenants SET clik_key_enc = ?, clik_link = 'manual_key' WHERE id = 'trial-hook'", [secrets.seal('trial-hook', k)]);
  // In Clik's sandbox (a test key) a held deposit is a rehearsal: the trial goes on.
  await useKey(`clik_test_${'a'.repeat(32)}`);
  assert.equal(await syncDeal(await getTenant('trial-hook'), deal('held', 1)), true);
  assert.equal((await state('trial-hook')).billing_state, 'trial', 'a test deal changes nothing');
  await useKey(`clik_live_${'a'.repeat(32)}`);
  const tenant = await getTenant('trial-hook');
  assert.equal(await syncDeal(tenant, deal('due')), true);
  assert.equal((await state('trial-hook')).billing_state, 'trial', 'a deposit only due changes nothing');
  assert.equal(await syncDeal(tenant, deal('held')), true);
  const t = await state('trial-hook');
  assert.deepEqual([t.billing_state, t.trial_end_reason], ['active', 'first_sale']);
});

test('companies from before the trial rules keep going; only listings on offer count', async () => {
  // Demo companies (made before) are verified and never billed.
  const m = await state('mlima');
  assert.equal(m.kyb_verified, true);
  assert.equal(m.billing_state, 'comp');
  // Sold, let and off-sale units don't count against the plan.
  assert.equal((await signUp('trial-use')).status, 200);
  const before = (await billing.usage('trial-use')).listings;
  await h.db.run("UPDATE plots SET status = 'sold' WHERE tenant_id = 'trial-use' AND number IN (SELECT number FROM plots WHERE tenant_id = 'trial-use' ORDER BY number LIMIT 1)");
  await h.db.run("UPDATE plots SET status = 'let' WHERE tenant_id = 'trial-use' AND id IN (SELECT id FROM plots WHERE tenant_id = 'trial-use' AND status = 'available' ORDER BY number LIMIT 1)");
  await h.db.run("UPDATE plots SET status = 'not_for_sale' WHERE tenant_id = 'trial-use' AND id IN (SELECT id FROM plots WHERE tenant_id = 'trial-use' AND status = 'available' ORDER BY number LIMIT 1)");
  await h.db.run("UPDATE plots SET status = 'reserved' WHERE tenant_id = 'trial-use' AND id IN (SELECT id FROM plots WHERE tenant_id = 'trial-use' AND status = 'available' ORDER BY number LIMIT 1)");
  assert.equal((await billing.usage('trial-use')).listings, before - 3);
});

test('before verification: a pasted live key is refused, and Sync says why instead of looking done', async () => {
  assert.equal((await signUp('trial-key')).status, 200);
  const clik = await import('../src/clik.js');
  const { getTenant } = await import('../src/tenants.js');
  await assert.rejects(clik.setManualKey(await getTenant('trial-key'), `clik_live_${'b'.repeat(32)}`, { verify: false }), /Connect with Clik/);
  // (A live key reached some other way.) The listings wait, with the reason.
  const secrets = await import('../src/secrets.js');
  await h.db.run("UPDATE tenants SET clik_key_enc = ?, clik_link = 'manual_key' WHERE id = 'trial-key'", [secrets.seal('trial-key', `clik_live_${'b'.repeat(32)}`)]);
  await assert.rejects(clik.syncListings(await getTenant('trial-key')), /Waiting for Clik to verify/);
});

test('trials started before these rules keep the plan\'s project limit and run their days', async () => {
  await h.db.run("UPDATE tenants SET billing_state = 'trial', kyb_verified = true, trial_started_at = NULL WHERE id = 'trial-key'");
  await billing.check('trial-key', 'projects', 1);   // a second project: within Growth's limit
  assert.equal(await h.db.tx((q) => billing.endTrial(q, 'trial-key', 'first_sale')), null, 'a first sale does not end an old trial');
});

test('extending an old trial keeps it old (no project cap, a sale does not end it)', async () => {
  await h.db.run("UPDATE tenants SET billing_state = 'trial', kyb_verified = true, trial_started_at = NULL WHERE id = 'trial-key'");
  await billing.setState('trial-key', { state: 'trial', trialDays: 30 }, { kind: 'super', name: 'super-admin' });
  assert.equal((await state('trial-key')).trial_started_at, null);
});
