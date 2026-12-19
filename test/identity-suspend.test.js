// Identity decisions ID-2 and ID-5: Clik suspends a person's access (a frozen account) and restores it. Their
// sessions here end, their link is undone, and nobody signs in as them until Clik restores access.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, MLI } from './identity-helpers.js';

let x, clik, h, own, biz, drain, cookieOf, me, signIn, staffSignIn, cusOf, deliver;
before(async () => {
  x = await setup();
  ({ clik, h, own, biz, drain, cookieOf, me, signIn, staffSignIn, cusOf, deliver } = x);
});
after(() => x.close());

test('customer.access_suspended: buyer and staff sessions end, nobody signs in until customer.access_restored', async () => {
  await h.db.run("UPDATE staff_users SET email = 'otieno@example.test' WHERE tenant_id = 'mlima' AND email = 'sales@mlima.test'");
  const staff = await staffSignIn('p2');
  assert.ok(staff.token, staff.error);
  const password = await h.login(MLI, 'otieno@example.test'); // their password session too
  const cookie = cookieOf(await signIn('buyer', 'p2'));
  assert.equal((await me(cookie)).status, 200);
  const cus = cusOf('p2').id;
  assert.equal((await h.db.get("SELECT clik_sub FROM staff_users WHERE tenant_id = 'mlima' AND email = 'otieno@example.test'")).clik_sub, cus);

  clik.suspendPerson('p2');
  await drain();
  assert.equal((await me(cookie)).status, 401, 'buyer session ended');
  for (const tok of [staff.token, password]) assert.equal((await h.request(MLI, 'GET', '/api/admin/me', { token: tok })).status, 401, 'staff session ended');
  const pwLogin = await h.request(MLI, 'POST', '/api/admin/login', { body: { email: 'otieno@example.test', password: (await import('./helpers.js')).PASSWORD } });
  assert.equal(pwLogin.status, 403, 'no password sign-in while held');
  assert.match(pwLogin.body.error, /on hold/);
  const su = await h.db.get("SELECT clik_sub, clik_hold FROM staff_users WHERE tenant_id = 'mlima' AND email = 'otieno@example.test'");
  assert.equal(su.clik_sub, '', 'staff link undone');
  assert.equal(su.clik_hold, cus, 'held');
  assert.equal((await h.db.get("SELECT state FROM clik_access WHERE tenant_id = 'mlima' AND customer = ?", [cus])).state, 'suspended');

  // Clik refuses the sign-in itself (ID-2). Kweli refuses too, should Clik let one through.
  assert.match(decodeURIComponent((await signIn('buyer', 'p2')).headers.location), /cancelled/);
  clik.state.suspended.delete('p2');
  const held = await signIn('buyer', 'p2');
  assert.match(decodeURIComponent(held.headers.location), /Sign-in with this Clik account is paused/);
  assert.equal(cookieOf(held), undefined);
  assert.match((await staffSignIn('p2')).error, /paused/);
  // A session made some other way while suspended doesn't work either.
  await h.db.run("INSERT INTO buyer_sessions (token_hash, tenant_id, customer_id, clik_customer, expires_at) VALUES (?, 'mlima', 1, ?, now() + interval '1 day')",
    [(await import('../src/buyer-auth.js')).sha('sneaky-token'), cus]);
  assert.equal((await me('kweli_buyer=sneaky-token')).status, 401);

  clik.state.suspended.add('p2');
  clik.restorePerson('p2');
  await drain();
  assert.equal((await h.db.get("SELECT state FROM clik_access WHERE tenant_id = 'mlima' AND customer = ?", [cus])).state, 'restored');
  assert.ok(await h.login(MLI, 'otieno@example.test'), 'password works again');
  const back = cookieOf(await signIn('buyer', 'p2'));
  assert.equal((await me(back)).status, 200, 'signs in again');
  assert.ok((await staffSignIn('p2')).token, 'staff link again by verified email');

  // A late suspend that happened before the restore changes nothing.
  await deliver('customer.access_suspended', cus, new Date(Date.now() - 3600e3).toISOString());
  assert.equal((await h.db.get("SELECT state FROM clik_access WHERE tenant_id = 'mlima' AND customer = ?", [cus])).state, 'restored');
  assert.equal((await me(back)).status, 200, 'the session made after the restore lives on');
});

test('a suspension still ends sessions when the company\'s Clik key is gone', async () => {
  const cookie = cookieOf(await signIn('buyer', 'p4'));
  const cus = cusOf('p4').id;
  const key = (await h.db.get("SELECT clik_key_enc FROM tenants WHERE id = 'mlima'")).clik_key_enc;
  await h.db.run("UPDATE tenants SET clik_key_enc = '' WHERE id = 'mlima'");
  try {
    // Clik dates it an hour back: a suspension still ends sessions made since (unlike a revoke).
    await deliver('customer.access_suspended', cus, new Date(Date.now() - 3600e3).toISOString());
    assert.equal((await me(cookie)).status, 401);
  } finally {
    await h.db.run("UPDATE tenants SET clik_key_enc = ? WHERE id = 'mlima'", [key]);
  }
  await deliver('customer.access_restored', cus, new Date().toISOString());
});

test('a held staff member: no session, handoff or password works; an owner can lift the hold', async () => {
  const { issueToken } = await import('../src/tenants.js');
  const tok = await h.login(MLI, 'viewer@mlima.test');
  const u = await h.db.get("SELECT id FROM staff_users WHERE tenant_id = 'mlima' AND email = 'viewer@mlima.test'");
  const cus = 'cus_' + '9'.repeat(24);
  await h.db.run("INSERT INTO clik_access (tenant_id, customer, state, changed_at) VALUES ('mlima', ?, 'suspended', now())", [cus]);
  await h.db.run('UPDATE staff_users SET clik_hold = ? WHERE id = ?', [cus, u.id]);
  assert.equal((await h.request(MLI, 'GET', '/api/admin/me', { token: tok })).status, 401, 'a session that survived is refused');
  const handoff = await issueToken(h.db, 'mlima', u.id, 'handoff');
  assert.equal((await h.request(MLI, 'POST', '/api/admin/handoff', { body: { code: handoff } })).status, 403);
  const team = (await h.request(MLI, 'GET', '/api/admin/settings', { token: own })).body.staff;
  assert.equal(team.find((x) => x.id === u.id).held, true, 'the owner sees the hold');
  assert.equal((await h.request(MLI, 'POST', `/api/admin/staff/${u.id}/lift-hold`, { token: own, body: {} })).status, 200);
  assert.equal((await h.request(MLI, 'GET', '/api/admin/me', { token: tok })).status, 200);
  assert.ok(await h.db.get("SELECT 1 FROM audit_log WHERE tenant_id = 'mlima' AND action = 'staff.hold_lifted'"));
});
