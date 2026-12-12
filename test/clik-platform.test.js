// Kweli as a Clik platform partner, against a mock Clik with #686's shapes: linking a company,
// the one-time key (and rotate-key when it is lost), managing businesses, and signed webhooks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockClik, signWebhook } from './mock-clik.js';

const WEBHOOK_SECRET = 'whsec_test_' + 'a'.repeat(24);
let clik, h, mliOwner, savOwner;
const P = 'kweli.localhost';
const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';

before(async () => {
  clik = await startMockClik();
  process.env.CLIK_WEBHOOK_SECRET = WEBHOOK_SECRET;
  const { start } = await import('./helpers.js'); // clears CLIK_* first, so set ours after
  process.env.CLIK_URL = clik.url;
  process.env.CLIK_PLATFORM_KEY = clik.platformKey;
  process.env.CLIK_WEBHOOK_SECRET = WEBHOOK_SECRET;
  h = await start();
  mliOwner = await h.login(MLI, 'owner@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
});
after(async () => {
  await h.close();
  await clik.close();
});

const tenant = (id) => h.db.get('SELECT * FROM tenants WHERE id = ?', [id]);
const drain = async () => (await import('../src/clik-webhooks.js')).drain();

/** Link a tenant through the platform; `loseFirstRead` simulates losing the one-time key. */
async function link(host, token, slug, { loseFirstRead = false } = {}) {
  const r = await h.request(host, 'POST', '/api/admin/clik/link', { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sid = r.body.url.split('/').pop();
  const biz = clik.approve(sid);
  if (loseFirstRead) {
    // Someone read the session (and its key) but the answer never reached Kweli.
    const lost = await fetch(`${clik.url}/api/v1/platform/link-sessions/${sid}`, { headers: { Authorization: `Bearer ${clik.platformKey}` } }).then((x) => x.json());
    assert.ok(lost.api_key);
  }
  const back = await h.request(host, 'GET', `/clik/platform/return?session_id=${sid}&status=connected`);
  assert.equal(back.status, 303);
  return { sid, biz };
}

test('link: one-time key is stored encrypted; the link session is read, not the query string', async () => {
  const { biz } = await link(MLI, mliOwner, 'mlima');
  const t = await tenant('mlima');
  assert.equal(t.clik_link, 'platform');
  assert.equal(t.clik_business, biz);
  assert.equal(t.clik_link_session, '');
  const key = clik.state.businesses.get(biz).key;
  assert.ok(t.clik_key_enc.startsWith('v1:') && !t.clik_key_enc.includes(key));
  const s = (await h.request(MLI, 'GET', '/api/admin/settings', { token: mliOwner })).body.clik;
  assert.equal(s.link, 'platform');
  assert.equal(s.enabled, true);
  assert.ok(!JSON.stringify(s).includes(key));
  // A return with no open session changes nothing.
  assert.equal((await h.request(MLI, 'GET', '/clik/platform/return?session_id=pls_fake&status=connected')).status, 303);
  assert.equal((await tenant('mlima')).clik_business, biz);
});

test('link: if the one-time key read was lost, Kweli rotates the key', async () => {
  const { biz } = await link(SAV, savOwner, 'savanna', { loseFirstRead: true });
  assert.ok(clik.state.calls.includes(`POST /api/v1/platform/businesses/${biz}/rotate-key`));
  const t = await tenant('savanna');
  assert.equal(t.clik_link, 'platform');
  const { open } = await import('../src/secrets.js');
  assert.equal(open('savanna', t.clik_key_enc), clik.state.businesses.get(biz).key, 'the stored key is the rotated (current) one');
});

test('a cancelled link clears the session and keeps the old state', async () => {
  const r = await h.request('baraka.localhost', 'GET', '/api/brand');
  assert.equal(r.status, 404); // (no such tenant in this suite)
  const before = await tenant('mlima');
  // Like Clik, the sandbox refuses a second link for a business still linked: Kweli shows the existing
  // connection instead of opening another approval, and keeps the key it has.
  const again = await h.request(MLI, 'POST', '/api/admin/clik/link', { token: mliOwner });
  assert.equal(again.status, 200);
  assert.deepEqual([again.body.connected, again.body.url, again.body.recovered], [true, undefined, false]);
  assert.equal((await tenant('mlima')).clik_key_enc, before.clik_key_enc);
  assert.equal((await tenant('mlima')).clik_link_session, '');
  // Kweli lost its key for it (another copy of Kweli, a wiped database): Connect gets a fresh key from Clik.
  await h.db.run("UPDATE tenants SET clik_key_enc = '', clik_link = 'none', clik_business = '' WHERE id = 'mlima'");
  const rec = await h.request(MLI, 'POST', '/api/admin/clik/link', { token: mliOwner });
  assert.deepEqual([rec.body.connected, rec.body.recovered], [true, true]);
  const back = await tenant('mlima');
  assert.equal(back.clik_link, 'platform');
  assert.equal(back.clik_business, before.clik_business);
  const { open } = await import('../src/secrets.js');
  assert.equal(open('mlima', back.clik_key_enc), clik.state.businesses.get(before.clik_business).key, 'the rotated key is stored');
  // Once revoked on Clik, connecting again starts a session; cancelling it keeps Kweli as it was.
  clik.state.businesses.get(before.clik_business).status = 'revoked';
  const start = await h.request(MLI, 'POST', '/api/admin/clik/link', { token: mliOwner });
  const sid = start.body.url.split('/').pop();
  clik.state.sessions.get(sid).status = 'cancelled';
  await h.request(MLI, 'POST', '/api/admin/clik/link/check', { token: mliOwner });
  const t = await tenant('mlima');
  assert.equal(t.clik_link_session, '');
  assert.equal(t.clik_business, before.clik_business);
});

test('Clik errors come back in plain words (platform key without platform:manage)', async () => {
  clik.state.platformScopes = [];
  const r = await h.request(MLI, 'POST', '/api/admin/clik/link', { token: mliOwner });
  clik.state.platformScopes = ['platform:manage'];
  assert.equal(r.status, 400);
  assert.match(r.body.error, /platform:manage/);
  // Only owners may link.
  const sales = await h.login(MLI, 'sales@mlima.test');
  assert.equal((await h.request(MLI, 'POST', '/api/admin/clik/link', { token: sales })).status, 403);
});

test('super-admin: suspending a company suspends its Clik business too; the list pages through', async () => {
  const biz = (await tenant('mlima')).clik_business;
  const s = await h.request(P, 'POST', '/api/super/tenants/mlima/status', { token: (await import('./helpers.js')).SUPER, body: { status: 'suspended' } });
  assert.equal(s.body.clik, 'suspended');
  assert.equal(clik.state.businesses.get(biz).status, 'suspended');
  await h.request(P, 'POST', '/api/super/tenants/mlima/status', { token: (await import('./helpers.js')).SUPER, body: { status: 'active' } });
  assert.equal(clik.state.businesses.get(biz).status, 'active');
  mliOwner = await h.login(MLI, 'owner@mlima.test');
  const list = await h.request(P, 'GET', '/api/super/clik', { token: (await import('./helpers.js')).SUPER });
  assert.equal(list.body.businesses.length, 2);
  // Paging: 120 more businesses on Clik, Kweli must see them all (Clik caps a page at 100).
  for (let i = 0; i < 120; i++) clik.state.businesses.set(`biz_${String(i).padStart(24, '0')}`, { id: `biz_${String(i).padStart(24, '0')}`, external_id: `x${i}`, name: 'x', status: 'active', key: null });
  const { listBusinesses } = await import('../src/clik-platform.js');
  assert.equal((await listBusinesses()).length, 122);
  for (let i = 0; i < 120; i++) clik.state.businesses.delete(`biz_${String(i).padStart(24, '0')}`);
});

// ---------------- webhooks ----------------
const send = (event, { secret = WEBHOOK_SECRET, t, host = P, signature } = {}) => {
  const body = JSON.stringify(event);
  return new Promise((resolve, reject) => {
    import('node:http').then(({ default: http }) => {
      const req = http.request({ host: '127.0.0.1', port: h.port, method: 'POST', path: '/api/clik/webhooks', headers: {
        Host: `${host}:${h.port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        'Clik-Signature': signature ?? signWebhook(body, secret, t), 'X-Clik-Event': event.type } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b || '{}') }));
      });
      req.on('error', reject);
      req.end(body);
    });
  });
};
let n = 0;
const evt = (type, business, data) => ({ id: `evt_test${String(++n).padStart(8, '0')}`, type, livemode: false, business, occurred_at: new Date().toISOString(), data });

async function syncedPlot(tenantId, plotId) {
  const t = await (await import('../src/tenants.js')).getTenant(tenantId);
  await (await import('../src/clik.js')).syncListings(t);
  return clik.listingFor(t.clik_business, plotId);
}

test('webhooks: signature, timestamp window and duplicates', async () => {
  const biz = (await tenant('mlima')).clik_business;
  const e = evt('listing.updated', biz, { object: 'listing', id: 'lst_' + '0'.repeat(24) });
  assert.equal((await send(e, { secret: 'whsec_wrong_secret_0000000000' })).status, 400);
  assert.equal((await send(e, { t: Math.floor(Date.now() / 1000) - 600 })).body.error, 'timestamp_out_of_tolerance');
  assert.equal((await send(e, { signature: 'v1=abc' })).body.error, 'malformed_header');
  assert.equal((await send(e, { host: MLI })).status, 404, 'only on the platform host');
  const first = await send(e);
  assert.deepEqual(first.body, { received: true });
  const again = await send(e);
  assert.equal(again.body.duplicate, true, 'a retry or replay of the same event is a no-op');
  assert.equal((await h.db.all('SELECT * FROM clik_events WHERE id = ?', [e.id])).length, 1);
  // Unknown business: stored, ignored, never touches a tenant.
  const stray = evt('deal.created', 'biz_' + 'f'.repeat(24), { object: 'deal', id: 'deal_' + 'f'.repeat(24) });
  assert.equal((await send(stray)).status, 200);
  assert.equal((await h.db.get('SELECT status, tenant_id FROM clik_events WHERE id = ?', [stray.id])).status, 'ignored');
});

test('webhooks: a Clik deal moves the right company\'s pipeline and plot, forward only', async () => {
  const mlima = await tenant('mlima');
  const listing = await syncedPlot('mlima', 'menengai-view-MV007');
  assert.ok(listing?.id);
  const deal = clik.addDeal(mlima.clik_business, listing, { state: 'draft', customerName: 'Njeri Clik (test)' });
  await send(evt('deal.created', mlima.clik_business, { object: 'deal', id: deal.id, listing: listing.id }));
  await drain();
  let k = await h.db.get("SELECT * FROM deals WHERE tenant_id = 'mlima' AND clik_deal = ?", [deal.id]);
  assert.equal(k.stage, 'visited');
  assert.equal(k.plot_id, 'menengai-view-MV007');
  assert.equal((await h.db.get("SELECT name FROM customers WHERE tenant_id = 'mlima' AND id = ?", [k.customer_id])).name, 'Njeri Clik (test)');

  clik.setDeal(deal.id, { state: 'agreed' });
  await send(evt('deal.updated', mlima.clik_business, { object: 'deal', id: deal.id }));
  await drain();
  k = await h.db.get('SELECT * FROM deals WHERE id = ?', [k.id]);
  assert.equal(k.stage, 'reserved');
  assert.equal((await h.db.get("SELECT status FROM plots WHERE tenant_id = 'mlima' AND id = 'menengai-view-MV007'")).status, 'reserved');

  // An old event replayed later (new id, stale story) can't move the deal back: we read the current state.
  await send(evt('deal.created', mlima.clik_business, { object: 'deal', id: deal.id }));
  clik.setDeal(deal.id, { state: 'active' });
  clik.state.deals.get(deal.id).view.payments.find((p) => p.key === 'deposit').status = 'held'; // the deposit is paid in Clik
  await send(evt('payment.paid', mlima.clik_business, { object: 'deal_payment', id: 'dp_1', deal: deal.id, payment: 'deposit' }));
  await drain();
  k = await h.db.get('SELECT * FROM deals WHERE id = ?', [k.id]);
  assert.equal(k.stage, 'deposit_paid');
  assert.equal((await h.db.get("SELECT status FROM plots WHERE tenant_id = 'mlima' AND id = 'menengai-view-MV007'")).status, 'sold');
  const events = await h.db.all('SELECT kind, note FROM events WHERE deal_id = ? ORDER BY id', [k.id]);
  assert.ok(events.some((e) => e.note === 'Clik: payment paid (deposit)'));

  // The deal shows on Mlima's pipeline only.
  const savRefs = (await h.request(SAV, 'GET', '/api/admin/pipeline', { token: savOwner })).body.deals.map((d) => d.ref);
  assert.ok(!savRefs.includes(k.ref));
  assert.ok((await h.request(MLI, 'GET', '/api/admin/pipeline', { token: mliOwner })).body.deals.some((d) => d.ref === k.ref));
});

test('webhooks: a deal that falls through frees a reserved plot', async () => {
  const mlima = await tenant('mlima');
  const listing = await syncedPlot('mlima', 'menengai-view-MV008');
  const deal = clik.addDeal(mlima.clik_business, listing, { state: 'agreed' });
  await send(evt('deal.created', mlima.clik_business, { object: 'deal', id: deal.id }));
  await drain();
  assert.equal((await h.db.get("SELECT status FROM plots WHERE tenant_id = 'mlima' AND id = 'menengai-view-MV008'")).status, 'reserved');
  clik.setDeal(deal.id, { state: 'cancelled' });
  await send(evt('deal.withdrawn', mlima.clik_business, { object: 'deal', id: deal.id }));
  await drain();
  assert.equal((await h.db.get("SELECT stage FROM deals WHERE tenant_id = 'mlima' AND clik_deal = ?", [deal.id])).stage, 'lost');
  assert.equal((await h.db.get("SELECT status FROM plots WHERE tenant_id = 'mlima' AND id = 'menengai-view-MV008'")).status, 'available');
});

test('webhooks: an event for one company can\'t reach another company\'s listing', async () => {
  const mlima = await tenant('mlima');
  const sav = await tenant('savanna');
  const savListing = await syncedPlot('savanna', 'acacia-ridge-AR010');
  // A Mlima-tagged event naming a Savanna deal: Mlima's key can't read it on Clik, so nothing happens.
  const deal = clik.addDeal(sav.clik_business, savListing, { state: 'agreed' });
  const e = evt('deal.created', mlima.clik_business, { object: 'deal', id: deal.id });
  await send(e);
  await drain();
  assert.equal((await h.db.get("SELECT status FROM plots WHERE tenant_id = 'savanna' AND id = 'acacia-ridge-AR010'")).status, 'available');
  assert.equal(await h.db.get('SELECT 1 FROM deals WHERE clik_deal = ?', [deal.id]), undefined);
  const row = await h.db.get('SELECT status, attempts FROM clik_events WHERE id = ?', [e.id]);
  assert.equal(row.status, 'pending', 'kept for retry');
  assert.ok(row.attempts >= 1);
});

test('webhooks: listing events can mark a listing taken, never put it back', async () => {
  const mlima = await tenant('mlima');
  const listing = await syncedPlot('mlima', 'menengai-view-MV009');
  listing.status = 'sold';
  await send(evt('listing.updated', mlima.clik_business, { object: 'listing', id: listing.id }));
  await drain();
  assert.equal((await h.db.get("SELECT status, clik_status FROM plots WHERE tenant_id = 'mlima' AND id = 'menengai-view-MV009'")).status, 'sold');
  listing.status = 'available';
  await send(evt('listing.updated', mlima.clik_business, { object: 'listing', id: listing.id }));
  await drain();
  const p = await h.db.get("SELECT status, clik_status FROM plots WHERE tenant_id = 'mlima' AND id = 'menengai-view-MV009'");
  assert.equal(p.status, 'sold');
  assert.equal(p.clik_status, 'available');
});

test('webhooks: a Clik deal never takes a plot a buyer on the site already reserved', async () => {
  const mlima = await tenant('mlima');
  const plotId = 'menengai-view-MV011';
  const listing = await syncedPlot('mlima', plotId);
  const res = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId, months: 0, name: 'Site Buyer (test)', phone: '0712345678' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await h.request(MLI, 'POST', `/api/mpesa/simulate/${res.body.payment.checkoutId}`, { body: { approve: true } })).status, 200);
  const plot = () => h.db.get("SELECT status FROM plots WHERE tenant_id = 'mlima' AND id = ?", [plotId]);
  assert.equal((await plot()).status, 'reserved');

  const deal = clik.addDeal(mlima.clik_business, listing, { state: 'active' });
  await send(evt('deal.created', mlima.clik_business, { object: 'deal', id: deal.id }));
  listing.status = 'sold';
  await send(evt('listing.updated', mlima.clik_business, { object: 'listing', id: listing.id }));
  await drain();
  assert.equal((await plot()).status, 'reserved', 'the site buyer keeps it');
  const site = await h.db.get('SELECT id, stage FROM deals WHERE tenant_id = ? AND ref = ?', ['mlima', res.body.ref]);
  assert.equal(site.stage, 'reserved');
  const notes = await h.db.all("SELECT note FROM events WHERE deal_id = ? AND kind = 'clik'", [site.id]);
  assert.ok(notes.some((e) => /Staff must decide/.test(e.note)), 'staff are told about the clash');

  // The Clik deal ends: the site buyer's reservation is untouched.
  clik.setDeal(deal.id, { state: 'closed' });
  await send(evt('deal.updated', mlima.clik_business, { object: 'deal', id: deal.id }));
  await drain();
  assert.equal((await plot()).status, 'reserved');
  listing.status = 'available';
});

test('webhooks: a sold plot is given back when the Clik deal that took it falls through; a paid deal is never lost', async () => {
  const mlima = await tenant('mlima');
  const plotId = 'menengai-view-MV014';
  const listing = await syncedPlot('mlima', plotId);
  const plot = () => h.db.get("SELECT status FROM plots WHERE tenant_id = 'mlima' AND id = ?", [plotId]);
  const deal = clik.addDeal(mlima.clik_business, listing, { state: 'active' });
  await send(evt('deal.created', mlima.clik_business, { object: 'deal', id: deal.id }));
  await drain();
  assert.equal((await plot()).status, 'sold');
  clik.setDeal(deal.id, { state: 'cancelled' });
  await send(evt('deal.updated', mlima.clik_business, { object: 'deal', id: deal.id }));
  await drain();
  assert.equal((await plot()).status, 'available');

  const done = clik.addDeal(mlima.clik_business, listing, { state: 'completed' });
  await send(evt('deal.created', mlima.clik_business, { object: 'deal', id: done.id }));
  await drain();
  clik.setDeal(done.id, { state: 'closed' });
  await send(evt('deal.updated', mlima.clik_business, { object: 'deal', id: done.id }));
  await drain();
  assert.equal((await h.db.get("SELECT stage FROM deals WHERE tenant_id = 'mlima' AND clik_deal = ?", [done.id])).stage, 'paid_in_full');
  assert.equal((await plot()).status, 'sold');
});

test('webhooks: a suspended company\'s events wait and are applied once it is back', async () => {
  const mlima = await tenant('mlima');
  const listing = await syncedPlot('mlima', 'menengai-view-MV013');
  await h.db.run("UPDATE tenants SET status = 'suspended', suspended_reason = 'billing' WHERE id = 'mlima'");
  const deal = clik.addDeal(mlima.clik_business, listing, { state: 'agreed' });
  const e = evt('deal.created', mlima.clik_business, { object: 'deal', id: deal.id });
  await send(e);
  await drain();
  let row = await h.db.get('SELECT status, attempts FROM clik_events WHERE id = ?', [e.id]);
  assert.deepEqual([row.status, row.attempts], ['pending', 0]);
  await h.db.run("UPDATE tenants SET status = 'active', suspended_reason = '' WHERE id = 'mlima'");
  await drain();
  row = await h.db.get('SELECT status FROM clik_events WHERE id = ?', [e.id]);
  assert.equal(row.status, 'done');
  assert.equal((await h.db.get("SELECT status FROM plots WHERE tenant_id = 'mlima' AND id = 'menengai-view-MV013'")).status, 'reserved');
});

test('owner disconnecting a platform-linked company revokes it on Clik', async () => {
  const biz = (await tenant('mlima')).clik_business;
  const r = await h.request(MLI, 'PUT', '/api/admin/clik/key', { token: mliOwner, body: { key: '' } });
  assert.equal(r.status, 200);
  assert.equal(clik.state.businesses.get(biz).status, 'revoked');
  assert.equal((await tenant('mlima')).clik_link, 'none');
});
