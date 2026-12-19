// Identity decision ID-5 (one linking rule for every partner), end to end against the Clik sandbox simulator:
// a staff email match never overwrites a link, sign-in only for a company linked through Kweli, a
// pasted client id must belong to the linked business, session lengths, scopes, and no links by phone.
// Revoke is in identity-revoke.test.js, suspension in identity-suspend.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, MLI } from './identity-helpers.js';

let x, clik, h, own, biz, drain, cookieOf, me, signIn, staffSignIn, cusOf, deliver;
before(async () => {
  x = await setup();
  ({ clik, h, own, biz, drain, cookieOf, me, signIn, staffSignIn, cusOf, deliver } = x);
});
after(() => x.close());

test('scopes: buyers ask for openid profile phone; staff add email (matched by verified email)', async () => {
  const scope = async (f) => new URL((await h.request(MLI, 'GET', `/clik/auth/start?for=${f}`)).headers.location).searchParams.get('scope');
  assert.equal(await scope('buyer'), 'openid profile phone');
  assert.equal(await scope('staff'), 'openid profile phone email');
});

test('sessions: a buyer session lasts 7 days; staff 12 hours; Kweli keeps no Clik refresh token', async () => {
  const r = await signIn('buyer', 'p1');
  assert.match(r.headers['set-cookie'].find((c) => c.startsWith('kweli_buyer=')), /Max-Age=604800/);
  const s = await h.db.get("SELECT extract(epoch FROM expires_at - now())::int AS left FROM buyer_sessions WHERE tenant_id = 'mlima' ORDER BY expires_at DESC LIMIT 1");
  assert.ok(s.left > 7 * 86400 - 60 && s.left <= 7 * 86400, String(s.left));
  const t = await h.db.get("SELECT extract(epoch FROM expires_at - now())::int AS left FROM staff_sessions WHERE tenant_id = 'mlima' AND kind = 'session' ORDER BY expires_at DESC LIMIT 1");
  assert.ok(t.left <= 12 * 3600, String(t.left));
  const issued = [...clik.state.refreshTokens.values()];
  assert.ok(issued.length > 0 && issued.every((x) => x.revoked), 'every refresh token Clik issued was revoked at sign-in');
});


test('staff: a verified email links only a staff account with no Clik link yet; an existing link is never overwritten', async () => {
  const other = 'cus_' + 'f'.repeat(24);
  await h.db.run("UPDATE staff_users SET email = 'amina@example.test', clik_sub = ? WHERE tenant_id = 'mlima' AND email = 'viewer@mlima.test'", [other]);
  const r = await staffSignIn('p3');
  assert.match(r.error, /already linked to another Clik account/);
  assert.equal((await h.db.get("SELECT clik_sub FROM staff_users WHERE tenant_id = 'mlima' AND email = 'amina@example.test'")).clik_sub, other, 'unchanged');
  // Unlinked: the verified email links it, once.
  await h.db.run("UPDATE staff_users SET clik_sub = '' WHERE tenant_id = 'mlima' AND email = 'amina@example.test'");
  assert.ok((await staffSignIn('p3')).token);
  assert.equal((await h.db.get("SELECT clik_sub FROM staff_users WHERE tenant_id = 'mlima' AND email = 'amina@example.test'")).clik_sub, cusOf('p3').id);
  assert.ok(await h.db.get("SELECT 1 FROM audit_log WHERE tenant_id = 'mlima' AND action = 'staff.clik_linked'"));
});

test('a pasted client id is accepted only if it belongs to the linked Clik business', async () => {
  const mine = [...clik.state.clients.values()].find((c) => c.business === biz).client_id;
  const paste = (clientId, host = MLI, token = own) => h.request(host, 'POST', '/api/admin/clik/signin', { token, body: { clientId } });
  assert.equal((await paste('oc_test_' + 'a'.repeat(24))).status, 400, 'unknown on Clik');
  // A client of another business on Clik.
  const stranger = 'oc_test_' + 'b'.repeat(24);
  clik.state.clients.set(stranger, { client_id: stranger, business: 'biz_' + 'c'.repeat(24), status: 'active', redirect_uris: [], scopes: ['openid'] });
  const r = await paste(stranger);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /doesn't belong to the Clik business/);
  assert.equal((await h.db.get("SELECT oidc_client_id FROM tenants WHERE id = 'mlima'")).oidc_client_id, mine, 'kept');
  // One of its own that isn't active is refused too.
  clik.state.clients.get(mine).status = 'suspended';
  assert.equal((await paste(mine)).status, 400);
  clik.state.clients.get(mine).status = 'active';
  assert.equal((await paste(mine)).status, 200);
  // A company not linked through Kweli can't paste one at all.
  const sav = await h.login('savanna.localhost', 'owner@savanna.test');
  assert.equal((await paste(mine, 'savanna.localhost', sav)).status, 409);
});

test('phones: Clik\'s phone number never links a buyer to an existing customer, nor marks a phone verified', async () => {
  const phone = '254700000104'; // p4's number, as a customer who came in by phone
  const c = await h.db.get("INSERT INTO customers (tenant_id, name, phone, email) VALUES ('mlima', 'Phone buyer (test)', ?, '') RETURNING id", [phone]);
  const cookie = cookieOf(await signIn('buyer', 'p4'));
  assert.equal((await me(cookie)).status, 200);
  const row = await h.db.get("SELECT clik_customer, phone_verified_at FROM customers WHERE tenant_id = 'mlima' AND id = ?", [c.id]);
  assert.equal(row.clik_customer, '', 'not linked by phone');
  assert.equal(row.phone_verified_at, null);
  const mine = await h.db.get("SELECT phone, phone_verified_at FROM customers WHERE tenant_id = 'mlima' AND clik_customer = ?", [cusOf('p4').id]);
  assert.match(mine.phone, /^clik:cus_/);
  assert.equal(mine.phone_verified_at, null);
});

test('webhook endpoint: a Clik that doesn\'t know the suspension events yet still gets the rest', async () => {
  const ep = await import('../src/clik-endpoints.js');
  assert.ok(ep.EVENTS.includes('customer.access_suspended') && ep.EVENTS.includes('customer.access_restored'));
  process.env.PUBLIC_BASE_URL = 'https://kweli.example';
  clik.setPlatformScopes(['platform:manage', 'webhooks:manage', 'listings:read', 'deals:read', 'chat:read', 'customers:read']);
  clik.setUnknownEvents(ep.NEWER);
  try {
    const r = await ep.register();
    assert.deepEqual(r.leftOut, ep.NEWER);
    assert.ok(!r.endpoint.events.some((e) => ep.NEWER.includes(e)));
    assert.ok(r.endpoint.events.includes('customer.revoked'));
    await ep.remove(r.endpoint.id);
    clik.setUnknownEvents([]);
    const all = await ep.register();
    assert.deepEqual(all.leftOut, []);
    assert.ok(ep.NEWER.every((e) => all.endpoint.events.includes(e)));
    await ep.remove(all.endpoint.id);
  } finally {
    delete process.env.PUBLIC_BASE_URL;
    clik.setUnknownEvents([]);
    clik.setPlatformScopes(['platform:manage', 'webhooks:manage']);
  }
});

test('Sign in with Clik only for a company linked through Kweli: a client left from a link that is gone does nothing', async () => {
  await h.db.run("UPDATE tenants SET oidc_client_id = ?, oidc_redirects = '[]' WHERE id = 'savanna'", ['oc_test_' + 'd'.repeat(24)]);
  assert.equal((await h.request('savanna.localhost', 'GET', '/api/brand')).body.signInWithClik, false);
  const r = await h.request('savanna.localhost', 'GET', '/clik/auth/start?for=buyer');
  assert.match(decodeURIComponent(r.headers.location), /#error=Sign in with Clik is not set up/);
  // Moving Mlima to a pasted key drops its client too.
  const before = await h.db.get("SELECT * FROM tenants WHERE id = 'mlima'");
  const { setManualKey } = await import('../src/clik.js');
  await setManualKey(before, 'clik_test_' + 'k'.repeat(24), { verify: false });
  assert.equal((await h.db.get("SELECT oidc_client_id FROM tenants WHERE id = 'mlima'")).oidc_client_id, '');
  await h.db.run('UPDATE tenants SET clik_key_enc = ?, clik_link = ?, clik_business = ?, oidc_client_id = ?, oidc_redirects = ? WHERE id = ?',
    [before.clik_key_enc, before.clik_link, before.clik_business, before.oidc_client_id, before.oidc_redirects, 'mlima']);
});

test('webhook endpoint: an endpoint made before the identity events is told so, and resubscribing adds them', async () => {
  const ep = await import('../src/clik-endpoints.js');
  process.env.PUBLIC_BASE_URL = 'https://kweli.example';
  clik.setPlatformScopes(['platform:manage', 'webhooks:manage', 'listings:read', 'deals:read', 'chat:read', 'customers:read']);
  clik.setUnknownEvents(ep.NEWER);
  try {
    await ep.register();
    assert.deepEqual(ep.missing(), ep.NEWER);
    clik.setUnknownEvents([]); // Clik learns them
    const r = await ep.resubscribe();
    assert.deepEqual(r.leftOut, []);
    assert.deepEqual(ep.missing(), []);
    assert.equal(clik.endpoints().length, 1, 'the old endpoint is gone');
    await ep.remove(r.endpoint.id);
  } finally {
    delete process.env.PUBLIC_BASE_URL;
    clik.setUnknownEvents([]);
    clik.setPlatformScopes(['platform:manage', 'webhooks:manage']);
  }
});

test('a new endpoint secret stored by another process is picked up on the next delivery', async () => {
  const secrets = await import('../src/secrets.js');
  const { signWebhook } = await import('./mock-clik.js');
  const fresh = 'whsec_' + '7'.repeat(24);
  await h.db.run("INSERT INTO platform_settings (key, value, updated_at) VALUES ('clik_webhook_endpoint', ?, now())",
    [JSON.stringify({ id: 'we_' + '1'.repeat(16), url: 'https://kweli.example/api/clik/webhooks', events: ['platform.business.updated'], secret: secrets.seal('kweli-platform', fresh) })]);
  const raw = JSON.stringify({ id: 'evt_' + 'r'.repeat(20), type: 'customer.updated', livemode: false, business: biz, occurred_at: new Date().toISOString(), data: { object: 'customer', id: 'cus_' + '0'.repeat(24) } });
  const r = await h.request('kweli.localhost', 'POST', '/api/clik/webhooks', { raw, headers: { 'Clik-Signature': signWebhook(raw, fresh), 'Content-Type': 'application/json' } });
  assert.equal(r.status, 200);
  await h.db.run("DELETE FROM platform_settings WHERE key = 'clik_webhook_endpoint'");
  await (await import('../src/clik-endpoints.js')).loadSecrets();
});

test('revoking the company\'s link drops its Sign in with Clik client', async () => {
  const { setBusinessStatus } = await import('../src/clik-platform.js');
  await setBusinessStatus(await h.db.get("SELECT * FROM tenants WHERE id = 'mlima'"), 'revoke');
  assert.equal((await h.db.get("SELECT oidc_client_id FROM tenants WHERE id = 'mlima'")).oidc_client_id, '');
  assert.equal((await h.request(MLI, 'GET', '/api/brand')).body.signInWithClik, false);
});
