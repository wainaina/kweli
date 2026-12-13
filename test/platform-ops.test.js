// Phase 2 operations that cost nothing to run: media storage (local disk and S3-compatible), custom
// domains with a TXT-record check, plans and limits with trials, invoices and suspension, and the audit log.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const DAY = 86400000;
const P = 'kweli.localhost';
const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');
let h, SUPER, mli, sav, mliSales, mliViewer;

before(async () => {
  process.env.MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-media-'));
  const helpers = await import('./helpers.js');
  SUPER = helpers.SUPER;
  h = await helpers.start();
  mli = await h.login(MLI, 'owner@mlima.test');
  sav = await h.login(SAV, 'owner@savanna.test');
  mliSales = await h.login(MLI, 'sales@mlima.test');
  mliViewer = await h.login(MLI, 'viewer@mlima.test');
});
after(async () => {
  await h.close();
  fs.rmSync(process.env.MEDIA_DIR, { recursive: true, force: true });
});

/** Raw request with a body that isn't JSON (uploads). */
const raw = (host, method, p, { body, type, token }) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: h.port, method, path: p, headers: {
      Host: `${host}:${h.port}`, ...(type && { 'Content-Type': type }), 'Content-Length': body.length, ...(token && { Authorization: `Bearer ${token}` }) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: json, raw: buf });
      });
    });
    req.on('error', reject);
    req.end(body);
  });

// ---------------- media ----------------
test('media: upload checks the bytes, serves only on the owner company host, and can be a logo', async () => {
  const up = await raw(MLI, 'POST', '/api/admin/media', { body: PNG, type: 'image/png', token: mliSales });
  assert.equal(up.status, 200, up.raw.toString());
  assert.match(up.body.url, /^\/media\/mlima\/[0-9a-f]{32}\.png$/);
  const again = await raw(MLI, 'POST', '/api/admin/media', { body: PNG, type: 'image/png', token: mli });
  assert.equal(again.body.url, up.body.url); // same bytes, stored once

  const got = await raw(MLI, 'GET', up.body.url, { body: Buffer.alloc(0) });
  assert.equal(got.status, 200);
  assert.equal(got.headers['content-type'], 'image/png');
  assert.match(got.headers['content-security-policy'], /sandbox/);
  assert.ok(got.raw.equals(PNG));
  assert.equal((await raw(SAV, 'GET', up.body.url, { body: Buffer.alloc(0) })).status, 404); // not on another company's host

  const lie = await raw(MLI, 'POST', '/api/admin/media', { body: Buffer.from('<script>alert(1)</script>'), type: 'image/png', token: mli });
  assert.equal(lie.status, 400);
  assert.equal((await raw(MLI, 'POST', '/api/admin/media', { body: Buffer.from('hello'), type: 'text/html', token: mli })).status, 400);
  assert.equal((await raw(MLI, 'POST', '/api/admin/media', { body: PNG, type: 'image/png', token: mliViewer })).status, 403);
  assert.equal((await raw(MLI, 'POST', '/api/admin/media', { body: PNG, type: 'image/png' })).status, 401);

  // A logo may point at the company's own media, never at another company's.
  assert.equal((await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: mli, body: { logoUrl: up.body.url } })).status, 200);
  assert.equal((await h.request(MLI, 'GET', '/api/brand')).body.logoUrl, up.body.url);
  assert.equal((await h.request(SAV, 'PUT', '/api/admin/settings/brand', { token: sav, body: { logoUrl: up.body.url } })).status, 400);
  assert.equal((await h.request(SAV, 'PUT', '/api/admin/settings/brand', { token: sav, body: { logoUrl: 'https://evil.example/media/savanna/' + 'a'.repeat(32) + '.png' } })).status, 400);

  const file = up.body.url.split('/').pop();
  assert.equal((await h.request(MLI, 'DELETE', `/api/admin/media/${file}`, { token: mliSales })).status, 403);
  assert.equal((await h.request(MLI, 'DELETE', `/api/admin/media/${file}`, { token: mli })).status, 200);
  assert.equal((await raw(MLI, 'GET', up.body.url, { body: Buffer.alloc(0) })).status, 404);
});

test('S3 signing matches the AWS Signature V4 reference example', async () => {
  const { sign } = await import('../src/media.js');
  // AWS SigV4 test suite, "get-vanilla".
  const out = sign({ method: 'GET', path: '/', headers: { host: 'example.amazonaws.com' }, payloadHash: crypto.createHash('sha256').update('').digest('hex'),
    region: 'us-east-1', service: 'service', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', now: new Date('2015-08-30T12:36:00Z') });
  assert.equal(out.Authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

test('media: MEDIA_STORE=s3 puts signed objects in an S3-compatible bucket', async () => {
  const got = [];
  const s3 = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      got.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200).end();
    });
  });
  await new Promise((r) => s3.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { MEDIA_STORE: 's3', S3_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, S3_BUCKET: 'kweli-test', S3_REGION: 'auto',
    S3_ACCESS_KEY_ID: 'test-access', S3_SECRET_ACCESS_KEY: 'test-secret-key', S3_PUBLIC_URL: 'https://media.kweli.example' });
  try {
    const PNG2 = Buffer.concat([PNG, Buffer.from([0])]);
    const up = await raw(MLI, 'POST', '/api/admin/media', { body: PNG2, type: 'image/png', token: mli });
    assert.equal(up.status, 200, up.raw.toString());
    assert.match(up.body.url, /^https:\/\/media\.kweli\.example\/mlima\/[0-9a-f]{32}\.png$/);
    const put = got[0];
    assert.equal(put.method, 'PUT');
    assert.equal(put.url, `/kweli-test/${up.body.key}`);
    assert.ok(put.body.equals(PNG2));
    assert.equal(put.headers['x-amz-content-sha256'], crypto.createHash('sha256').update(PNG2).digest('hex'));
    assert.match(put.headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-access\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    // The bucket's public URL is an acceptable logo for this company.
    assert.equal((await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: mli, body: { logoUrl: up.body.url } })).status, 200);
    assert.equal((await h.request(MLI, 'DELETE', `/api/admin/media/${up.body.key.split('/')[1]}`, { token: mli })).status, 200);
    assert.equal(got[1].method, 'DELETE');
  } finally {
    for (const k of ['MEDIA_STORE', 'S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_PUBLIC_URL']) delete process.env[k];
    await h.request(MLI, 'PUT', '/api/admin/settings/brand', { token: mli, body: { logoUrl: '' } });
    s3.close();
  }
});

// ---------------- custom domains ----------------
test('custom domains: routed only after the TXT record proves control', async () => {
  const domains = await import('../src/domains.js');
  const txt = new Map();
  domains.setResolver(async (name) => {
    if (!txt.has(name)) throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' });
    return [[txt.get(name)]];
  });
  const HOST = 'homes.mlima-test.example';
  for (const bad of ['savanna.localhost', 'x.kweli.localhost', 'localhost', 'not a domain', '10.0.0.1']) {
    assert.equal((await h.request(MLI, 'POST', '/api/admin/domains', { token: mli, body: { host: bad } })).status, 400, bad);
  }
  assert.equal((await h.request(MLI, 'POST', '/api/admin/domains', { token: mliSales, body: { host: HOST } })).status, 403);
  const add = await h.request(MLI, 'POST', '/api/admin/domains', { token: mli, body: { host: `https://${HOST.toUpperCase()}/` } });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  assert.equal(add.body.dns.txt.name, `_kweli-verify.${HOST}`);
  assert.equal(add.body.dns.cname.value, 'mlima.localhost');
  assert.equal((await h.request(SAV, 'POST', '/api/admin/domains', { token: sav, body: { host: HOST } })).status, 409);

  // Not routed yet; the TLS proxy may not issue a certificate.
  assert.equal((await h.request(HOST, 'GET', '/api/brand')).status, 404);
  assert.equal((await h.request(P, 'GET', `/api/platform/domain-check?domain=${HOST}`)).status, 404);

  let v = await h.request(MLI, 'POST', '/api/admin/domains/verify', { token: mli, body: { host: HOST } });
  assert.equal(v.body.verified, false);
  assert.match(v.body.error, /No TXT record/);
  txt.set(`_kweli-verify.${HOST}`, 'kweli-verify=wrong');
  v = await h.request(MLI, 'POST', '/api/admin/domains/verify', { token: mli, body: { host: HOST } });
  assert.match(v.body.error, /does not match/);
  txt.set(`_kweli-verify.${HOST}`, add.body.dns.txt.value);
  v = await h.request(MLI, 'POST', '/api/admin/domains/verify', { token: mli, body: { host: HOST } });
  assert.equal(v.body.verified, true);

  assert.equal((await h.request(HOST, 'GET', '/api/brand')).body.companyName, 'Mlima Estates (test)');
  assert.equal((await h.request(P, 'GET', `/api/platform/domain-check?domain=${HOST}`)).status, 200);
  assert.equal((await h.request(MLI, 'GET', '/api/platform/domain-check?domain=x')).status, 404); // platform host only

  const list = (await h.request(MLI, 'GET', '/api/admin/domains', { token: mli })).body;
  assert.deepEqual(list.map((d) => [d.host, d.kind, d.verified]), [['mlima.localhost', 'subdomain', true], [HOST, 'custom', true]]);
  assert.equal((await h.request(MLI, 'DELETE', '/api/admin/domains/mlima.localhost', { token: mli })).status, 400); // Kweli's own address stays
  assert.equal((await h.request(MLI, 'DELETE', `/api/admin/domains/${HOST}`, { token: mli })).status, 200);
  assert.equal((await h.request(HOST, 'GET', '/api/brand')).status, 404);

  // A claim never proven can't block the real owner: it lapses after 7 days, and the super-admin can remove one.
  const STALE = 'homes.savanna-test.example';
  assert.equal((await h.request(MLI, 'POST', '/api/admin/domains', { token: mli, body: { host: STALE } })).status, 200);
  assert.equal((await h.request(SAV, 'POST', '/api/admin/domains', { token: sav, body: { host: STALE } })).status, 409);
  await h.db.run("UPDATE tenant_hosts SET created_at = now() - interval '8 days' WHERE host = ?", [STALE]);
  assert.equal((await h.request(SAV, 'POST', '/api/admin/domains', { token: sav, body: { host: STALE } })).status, 200);
  assert.equal((await h.request(P, 'POST', '/api/super/domains/remove', { token: SUPER, body: { host: STALE } })).status, 200);
  assert.equal(await h.db.get('SELECT 1 FROM tenant_hosts WHERE host = ?', [STALE]), undefined);
});

// ---------------- billing ----------------
const owner = { name: 'Baraka Owner (test)', email: 'owner@baraka-bill.test', password: 'baraka-pass-123' };
async function signUp(slug, rows = 2, perRow = 5) {
  const r = await h.request(P, 'POST', '/api/platform/signup', { body: {
    company: { name: `Baraka ${slug} (test)`, slug }, owner: { ...owner, email: `owner@${slug}.test` }, brand: {},
    project: { kind: 'land', name: 'Baraka Gardens', location: 'Isinya', county: 'Kajiado', lat: -1.67, lon: 36.84, rows, perRow, price: 900000 } } });
  return r;
}

test('billing: trial, invoice, suspension for an overdue invoice, staff can still see it, paid lifts it', async () => {
  const billing = await import('../src/billing.js');
  assert.equal((await signUp('baraka-bill')).status, 200);
  const host = 'baraka-bill.localhost';
  const tok = await h.login(host, 'owner@baraka-bill.test', owner.password);
  // Not on trial (and not billed) until Clik verifies the business.
  assert.equal((await h.request(host, 'GET', '/api/admin/billing', { token: tok })).body.state, 'pending');
  assert.equal(await billing.markVerified('baraka-bill'), true);
  let b = (await h.request(host, 'GET', '/api/admin/billing', { token: tok })).body;
  assert.equal(b.state, 'trial');
  assert.equal(b.plan, 'growth');
  assert.equal(b.usage.listings, 10);
  assert.equal(b.invoices.length, 0);

  // Plan limits: down to Starter (3 staff), then a fourth team member is refused with a plain reason.
  assert.equal((await h.request(host, 'PUT', '/api/admin/billing/plan', { token: tok, body: { plan: 'starter' } })).status, 200);
  for (const n of [1, 2]) {
    const r = await h.request(host, 'POST', '/api/admin/staff', { token: tok, body: { email: `s${n}@baraka-bill.test`, name: 'S (test)', role: 'sales', password: 'sales-pass-123' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const over = await h.request(host, 'POST', '/api/admin/staff', { token: tok, body: { email: 's3@baraka-bill.test', name: 'S (test)', role: 'sales', password: 'sales-pass-123' } });
  assert.equal(over.status, 402);
  assert.match(over.body.error, /Starter plan allows 3 team members/);
  assert.equal((await h.request(host, 'GET', '/api/admin/billing', { token: await h.login(host, 's1@baraka-bill.test', 'sales-pass-123') })).status, 403);

  // Trial ends: one invoice for the first month, however often billing runs.
  const t0 = new Date((await h.db.get("SELECT trial_ends_at FROM tenants WHERE id = 'baraka-bill'")).trial_ends_at);
  const r1 = await billing.run(new Date(t0.getTime() + DAY));
  assert.equal(r1.invoiced.length, 1);
  assert.equal((await billing.run(new Date(t0.getTime() + DAY))).invoiced.length, 0);
  b = (await h.request(host, 'GET', '/api/admin/billing', { token: tok })).body;
  assert.equal(b.state, 'active');
  assert.equal(b.invoices[0].amount, 4900);
  assert.equal(b.invoices[0].status, 'open');
  assert.match(b.payTo, /invoice number/);

  // Past the grace period: suspended. The public site is paused, but the owner can sign in and see the invoice.
  const r2 = await billing.run(new Date(t0.getTime() + 9 * DAY));
  assert.deepEqual(r2.suspended, ['baraka-bill']);
  assert.equal((await h.request(host, 'GET', '/api/projects')).status, 503);
  const tok2 = await h.login(host, 'owner@baraka-bill.test', owner.password);
  assert.equal((await h.request(host, 'GET', '/api/admin/me', { token: tok2 })).body.suspended, 'billing');
  assert.equal((await h.request(host, 'GET', '/api/admin/billing', { token: tok2 })).status, 200);
  assert.equal((await h.request(host, 'GET', '/api/admin/pipeline', { token: tok2 })).status, 503);

  // Kweli records the payment (made outside Kweli): the site is back.
  const inv = (await h.request(P, 'GET', '/api/super/invoices?status=open', { token: SUPER })).body.find((i) => i.tenant_id === 'baraka-bill');
  const paid = await h.request(P, 'POST', `/api/super/invoices/${inv.id}/paid`, { token: SUPER, body: { ref: 'QWE123TEST', note: 'M-Pesa, by hand' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal((await h.request(host, 'GET', '/api/projects')).status, 200);
  assert.equal((await h.request(P, 'POST', `/api/super/invoices/${inv.id}/paid`, { token: SUPER, body: {} })).status, 404); // once

  // Next month: the next invoice.
  const r3 = await billing.run(new Date(new Date(inv.period_end).getTime() + 1000));
  assert.equal(r3.invoiced.length, 1);
  // A super-admin suspension is not lifted by a payment.
  await h.request(P, 'POST', '/api/super/tenants/baraka-bill/status', { token: SUPER, body: { status: 'suspended' } });
  const inv2 = (await h.request(P, 'GET', '/api/super/invoices?status=open', { token: SUPER })).body.find((i) => i.tenant_id === 'baraka-bill');
  await h.request(P, 'POST', `/api/super/invoices/${inv2.id}/paid`, { token: SUPER, body: { ref: 'X' } });
  assert.equal((await h.request(host, 'GET', '/api/projects')).status, 503);
  await h.request(P, 'POST', '/api/super/tenants/baraka-bill/status', { token: SUPER, body: { status: 'active' } });

  // Demo companies are complimentary: never invoiced.
  assert.equal((await h.db.get("SELECT COUNT(*) AS n FROM invoices WHERE tenant_id IN ('savanna', 'mlima')")).n, 0);
});

test('billing: made active by hand before any invoice is still billed; voiding the overdue invoice lifts the suspension', async () => {
  const billing = await import('../src/billing.js');
  assert.equal((await signUp('baraka-void')).status, 200);
  const actor = { kind: 'super', name: 'super-admin' };
  await assert.rejects(billing.setState('baraka-void', { state: 'active' }, actor), /not verified/, 'not before Clik verifies the business');
  await billing.markVerified('baraka-void');
  await billing.setState('baraka-void', { state: 'active' }, actor);
  const now = new Date();
  const r = await billing.run(now);
  assert.ok(r.invoiced.length >= 1);
  const inv = await h.db.get("SELECT * FROM invoices WHERE tenant_id = 'baraka-void' AND status = 'open'");
  assert.ok(inv);
  await billing.run(new Date(now.getTime() + 9 * DAY));
  assert.equal((await h.db.get("SELECT suspended_reason FROM tenants WHERE id = 'baraka-void'")).suspended_reason, 'billing');
  await billing.voidInvoice(inv.id, 'waived (test)', actor);
  const t = await h.db.get("SELECT status, suspended_reason FROM tenants WHERE id = 'baraka-void'");
  assert.deepEqual([t.status, t.suspended_reason], ['active', '']);
  // Numbers come from a sequence: all distinct.
  const nums = (await h.db.all('SELECT number FROM invoices')).map((x) => x.number);
  assert.equal(new Set(nums).size, nums.length);
});

test('billing: a first project bigger than the plan is refused at sign-up; plans can only shrink to fit', async () => {
  const r = await signUp('baraka-big', 20, 60); // 1,200 plots: fits Growth (1,500)
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const host = 'baraka-big.localhost';
  const tok = await h.login(host, 'owner@baraka-big.test', owner.password);
  const down = await h.request(host, 'PUT', '/api/admin/billing/plan', { token: tok, body: { plan: 'starter' } });
  assert.equal(down.status, 400);
  assert.match(down.body.error, /allows 2 projects|allows 150 listings/);
  const config = (await import('../src/billing.js')).config;
  const old = config.plans.growth.limits.listings;
  config.plans.growth.limits.listings = 5;
  try {
    const big = await signUp('baraka-huge', 2, 5);
    assert.equal(big.status, 402);
    assert.equal((await h.request(P, 'GET', '/api/platform/slug?slug=baraka-huge')).body.available, true); // nothing half-made
  } finally {
    config.plans.growth.limits.listings = old;
  }
  // Super-admin: extend the trial, or switch plan.
  await (await import('../src/billing.js')).markVerified('baraka-big');
  const s = await h.request(P, 'POST', '/api/super/tenants/baraka-big/billing', { token: SUPER, body: { plan: 'scale', state: 'trial', trialDays: 30 } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.plan, 'scale');
  assert.ok(new Date(s.body.trialEndsAt) > new Date(Date.now() + 29 * DAY));
});

// ---------------- audit log ----------------
test('audit log: staff and super-admin actions are recorded, without secrets, and each company sees only its own', async () => {
  assert.equal((await h.request(MLI, 'GET', '/api/admin/audit', { token: mliSales })).status, 403); // owners only
  await h.request(MLI, 'POST', '/api/admin/staff', { token: mli, body: { email: 'audit@mlima.test', name: 'A (test)', role: 'viewer', password: 'viewer-pass-123' } });
  await h.request(MLI, 'POST', '/api/admin/login', { body: { email: 'owner@mlima.test', password: 'wrong-password-1' } });
  await h.request(P, 'POST', '/api/super/tenants/mlima/status', { token: SUPER, body: { status: 'suspended' } });
  await h.request(P, 'POST', '/api/super/tenants/mlima/status', { token: SUPER, body: { status: 'active' } });
  await h.request(P, 'GET', '/api/super/tenants', { token: 'wrong' });
  mli = await h.login(MLI, 'owner@mlima.test'); // suspension signed everyone out

  const log = (await h.request(MLI, 'GET', '/api/admin/audit', { token: mli })).body;
  const has = (action, f = () => true) => log.some((e) => e.action === action && f(e));
  assert.ok(has('staff.add', (e) => e.actor === 'owner@mlima.test' && e.target === 'audit@mlima.test' && e.detail.role === 'viewer'));
  assert.ok(has('staff.login_failed', (e) => e.actor === 'owner@mlima.test'));
  assert.ok(has('tenant.suspend', (e) => e.actor_kind === 'super' && e.actor === 'super-admin'));
  assert.ok(has('domain.verified'));
  assert.ok(has('media.upload'));
  assert.ok(log.every((e) => e.tenant_id === 'mlima'));
  assert.ok(!JSON.stringify(log).includes('viewer-pass-123') && !JSON.stringify(log).includes('wrong-password-1'));

  const all = (await h.request(P, 'GET', '/api/super/audit', { token: SUPER })).body;
  assert.ok(all.some((e) => e.action === 'super.login_failed'));
  assert.ok(all.some((e) => e.tenant_id === 'baraka-bill' && e.action === 'billing.paid'));
  assert.ok(all.some((e) => e.action === 'tenant.create' && e.target === 'baraka-bill'));
  const only = (await h.request(P, 'GET', '/api/super/audit?tenant=savanna', { token: SUPER })).body;
  assert.ok(only.every((e) => e.tenant_id === 'savanna'));
});
