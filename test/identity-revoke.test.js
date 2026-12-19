// Identity rule ID-5: customer.revoked (the person disconnected from the company on Clik) ends their buyer and
// staff sessions and undoes their Clik link; a late revoke can't end a session made after they connected again.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, MLI } from './identity-helpers.js';

let x, clik, h, own, biz, drain, cookieOf, me, signIn, staffSignIn, cusOf, deliver;
before(async () => {
  x = await setup();
  ({ clik, h, own, biz, drain, cookieOf, me, signIn, staffSignIn, cusOf, deliver } = x);
});
after(() => x.close());

test('customer.revoked: the buyer\'s sessions end and the link is undone; signing in again links them by their Clik id', async () => {
  const cookie = cookieOf(await signIn('buyer', 'p1'));
  assert.equal((await me(cookie)).status, 200);
  const cus = cusOf('p1').id;
  const row = await h.db.get("SELECT id FROM customers WHERE tenant_id = 'mlima' AND clik_customer = ?", [cus]);
  assert.ok(row);
  clik.revokeCustomer(cus);
  await drain();
  assert.equal((await me(cookie)).status, 401, 'the session ended');
  assert.equal((await h.db.get("SELECT count(*)::int AS n FROM buyer_sessions WHERE tenant_id = 'mlima' AND clik_customer = ?", [cus])).n, 0);
  assert.equal((await h.db.get("SELECT clik_customer FROM customers WHERE tenant_id = 'mlima' AND id = ?", [row.id])).clik_customer, '', 'unbound');
  assert.ok(await h.db.get("SELECT 1 FROM audit_log WHERE tenant_id = 'mlima' AND action = 'clik.customer_revoked' AND target = ?", [cus]));
  // They connect again on Clik (consent): the same Clik id, so the same customer and their deals.
  const again = cookieOf(await signIn('buyer', 'p1'));
  assert.equal((await me(again)).status, 200);
  assert.equal((await h.db.get("SELECT clik_customer FROM customers WHERE tenant_id = 'mlima' AND id = ?", [row.id])).clik_customer, cus);
});

test('customer.revoked for a staff member: their Clik link and sessions end; their password still works', async () => {
  await h.db.run("UPDATE staff_users SET email = 'otieno@example.test' WHERE tenant_id = 'mlima' AND email = 'sales@mlima.test'");
  const staff = await staffSignIn('p2');
  assert.ok(staff.token, staff.error);
  const pw = await h.login(MLI, 'otieno@example.test');
  clik.revokeCustomer(cusOf('p2').id);
  await drain();
  for (const tok of [staff.token, pw]) assert.equal((await h.request(MLI, 'GET', '/api/admin/me', { token: tok })).status, 401);
  assert.equal((await h.db.get("SELECT clik_sub, clik_hold FROM staff_users WHERE tenant_id = 'mlima' AND email = 'otieno@example.test'")).clik_sub, '');
  assert.ok(await h.login(MLI, 'otieno@example.test'), 'not held: a revoke is not a suspension');
});

test('a late customer.revoked ends only the sessions made before it', async () => {
  const cookie = cookieOf(await signIn('buyer', 'p4'));
  const cus = cusOf('p4').id;
  await deliver('customer.revoked', cus, new Date(Date.now() - 3600e3).toISOString());
  assert.equal((await me(cookie)).status, 200, 'made after the revoke: kept');
  assert.ok(await h.db.get("SELECT 1 FROM customers WHERE tenant_id = 'mlima' AND clik_customer = ?", [cus]), 'still linked');
  // No occurred_at: dated by when Kweli received it.
  await deliver('customer.revoked', cus, undefined);
  assert.equal((await me(cookie)).status, 401);
});
