// Gated walk-throughs: off by default (everyone sees everything); when an owner turns it on, a free
// preview, then the full tour after a sign-in (a code by text, here in demo mode) and an agreement to be
// contacted. Opening the full tour makes one lead for the agent, and its progress shows on the lead.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.KWELI_DEMO_CODES = '1';
const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
const PHONE = '0712 000 111';
let h, own, sales, unit, tourId;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  // A unit with the 360° demo tour (three rooms: one free, the rest locked).
  unit = await h.db.get("SELECT id, project_id FROM plots WHERE tenant_id = 'mlima' AND tour = 'two-bed' AND status = 'available' ORDER BY id LIMIT 1");
  await h.db.run("UPDATE plots SET tour = 'three-bed' WHERE tenant_id = 'mlima' AND id = ?", [unit.id]);
  unit.tour = 'three-bed';
  tourId = unit.tour;
});
after(() => h.close());

const cookieOf = (r) => (r.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('kweli_buyer='));
const as = (cookie) => ({ headers: { Cookie: cookie } });
const gate = (g, token = own) => h.request(MLI, 'PUT', '/api/admin/settings/tours', { token, body: { gate: g } });

async function signIn(phone = PHONE, name = 'Wanjiru Test (test)') {
  const code = await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone, consent: true } });
  assert.equal(code.status, 200, JSON.stringify(code.body));
  assert.match(code.body.demoCode, /^\d{6}$/);
  const v = await h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone, name, code: code.body.demoCode, consent: true } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return cookieOf(v);
}

test('off by default: everyone gets the whole tour, with nothing locked', async () => {
  const s = (await h.request(MLI, 'GET', '/api/admin/settings', { token: own })).body;
  assert.equal(s.tours.gate, 'off');
  const t = await h.request(MLI, 'GET', `/api/tours/${tourId}`);
  assert.equal(t.status, 200);
  assert.equal(t.body.full, true);
  assert.equal(t.body.locked, undefined);
});

test('only an owner changes the gate, and only to a known value', async () => {
  assert.equal((await gate('full', sales)).status, 403);
  assert.equal((await gate('everyone')).status, 400);
  assert.equal((await gate('full')).status, 200);
});

test('gated: the preview has the first room only, the rest named and locked, with no file of theirs', async () => {
  const full = (await h.request(MLI, 'GET', `/api/admin/captures/${tourId}`, { token: own })).body.manifest;
  const t = (await h.request(MLI, 'GET', `/api/tours/${tourId}`)).body;
  assert.equal(t.full, false);
  assert.equal(t.signedIn, false);
  assert.equal(t.signIn.code, true);
  if (full.kind === 'pano') {
    assert.equal(t.rooms.length, 1);
    assert.deepEqual(t.locked, full.rooms.slice(1).map((r) => r.name));
    const body = JSON.stringify(t);
    for (const r of full.rooms.slice(1)) assert.ok(!body.includes(r.file), `${r.name}'s photo is not in the preview`);
  } else {
    assert.ok(t.stations.length <= 1);
    assert.notEqual(t.file, full.file, 'the full scan is not in the preview');
  }
  // The other company's tours are untouched.
  const other = (await h.request(SAV, 'GET', `/api/tours/${tourId}`)).body;
  if (other.kind) assert.equal(other.full, true);
});

test('a code needs the agreement; a wrong code fails; the right one signs in and unlocks the tour', async () => {
  assert.equal((await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone: PHONE } })).status, 400);
  const code = (await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone: PHONE, consent: true } })).body.demoCode;
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  const bad = await h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone: PHONE, code: wrong } });
  assert.equal(bad.status, 400);
  assert.equal(cookieOf(bad), undefined);
  const ok = await h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone: PHONE, code, name: 'Wanjiru Test (test)', consent: true } });
  assert.equal(ok.status, 200);
  const cookie = cookieOf(ok);
  assert.ok(cookie);
  // The code is used up.
  assert.equal((await h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone: PHONE, code } })).status, 400);
  // The outbox keeps a note that a code went, never the code.
  const sent = await h.db.all("SELECT body FROM outbox WHERE kind = 'code'");
  assert.ok(sent.length >= 1);
  assert.ok(sent.every((m) => !m.body.includes(code)));
  const t = (await h.request(MLI, 'GET', `/api/tours/${tourId}`, as(cookie))).body;
  assert.equal(t.full, true);
  assert.equal(t.signedIn, true);
  // The cookie is this site's only.
  const there = (await h.request(SAV, 'GET', `/api/tours/${tourId}`, as(cookie))).body;
  assert.notEqual(there.signedIn, true);
});

test('five wrong codes end it', async () => {
  const phone = '0712 000 222';
  const code = (await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone, consent: true } })).body.demoCode;
  const wrong = String((Number(code) + 7) % 1_000_000).padStart(6, '0');
  for (let i = 0; i < 5; i++) await h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone, code: wrong } });
  const late = await h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone, code } });
  assert.equal(late.status, 400);
  assert.match(late.body.error, /expired|new one/);
});

test('three codes an hour per phone', async () => {
  const phone = '0712 000 333';
  for (let i = 0; i < 3; i++) assert.equal((await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone, consent: true } })).status, 200);
  assert.equal((await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone, consent: true } })).status, 429);
});

test('opening the full tour makes one lead for the agent; progress shows on it', async () => {
  const cookie = await signIn('0712 000 444', 'Otieno Test (test)');
  const v1 = await h.request(MLI, 'POST', `/api/tours/${tourId}/view`, { body: { unit: unit.id }, ...as(cookie) });
  assert.equal(v1.status, 200, JSON.stringify(v1.body));
  const v2 = await h.request(MLI, 'POST', `/api/tours/${tourId}/view`, { body: { unit: unit.id }, ...as(cookie) });
  const deals = await h.db.all("SELECT d.* FROM deals d JOIN customers c ON c.id = d.customer_id AND c.tenant_id = d.tenant_id WHERE d.tenant_id = 'mlima' AND c.name = 'Otieno Test (test)'");
  assert.equal(deals.length, 1, 'one lead, however many times they look');
  assert.equal(deals[0].source, 'tour');
  assert.equal(deals[0].stage, 'enquiry');
  const p = await h.request(MLI, 'POST', `/api/tours/${tourId}/progress`, { body: { viewId: v2.body.viewId, rooms: ['Lounge', 'Bedroom'], seconds: 99999 }, ...as(cookie) });
  assert.equal(p.status, 200);
  const d = (await h.request(MLI, 'GET', `/api/admin/deals/${deals[0].id}`, { token: sales })).body;
  assert.equal(d.tourViews.length, 2);
  assert.equal(d.tourViews[0].seen, 2);
  assert.ok(d.tourViews[0].seconds < 600, 'seconds cannot run ahead of the clock');
  // Someone else can't write to this view.
  const other = await signIn('0712 000 555', 'Akinyi Test (test)');
  assert.equal((await h.request(MLI, 'POST', `/api/tours/${tourId}/progress`, { body: { viewId: v2.body.viewId, rooms: ['x'] }, ...as(other) })).status, 404);
});

test('signed out, the view and progress routes refuse; writes must be JSON', async () => {
  assert.equal((await h.request(MLI, 'POST', `/api/tours/${tourId}/view`, { body: {} })).status, 401);
  assert.equal((await h.request(MLI, 'POST', `/api/tours/${tourId}/unlock`, { body: { consent: true } })).status, 401);
  const raw = 'phone=0712000666&consent=true';
  const form = await h.request(MLI, 'POST', '/api/buyer/code', { raw, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(raw) } });
  assert.equal(form.status, 415);
});

test('a Clik-style session without agreement must tick the box before the full tour', async () => {
  // A code session that did not agree: the tour stays a preview until /unlock with consent.
  const phone = '0712 000 777';
  const sent = await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone, consent: true } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const code = sent.body.demoCode;
  const v = await h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone, code, name: 'Njeri Test (test)' } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  const cookie = cookieOf(v);
  const before = (await h.request(MLI, 'GET', `/api/tours/${tourId}`, as(cookie))).body;
  assert.equal(before.full, false);
  assert.equal(before.signedIn, true);
  assert.equal((await h.request(MLI, 'POST', `/api/tours/${tourId}/view`, { body: {}, ...as(cookie) })).status, 403);
  assert.equal((await h.request(MLI, 'POST', `/api/tours/${tourId}/unlock`, { body: {}, ...as(cookie) })).status, 400);
  assert.equal((await h.request(MLI, 'POST', `/api/tours/${tourId}/unlock`, { body: { consent: true }, ...as(cookie) })).status, 200);
  assert.equal((await h.request(MLI, 'GET', `/api/tours/${tourId}`, as(cookie))).body.full, true);
});

test('saved homes: save, list, remove; another buyer sees none of them', async () => {
  const cookie = await signIn('0712 000 888', 'Kamau Test (test)');
  assert.equal((await h.request(MLI, 'POST', '/api/me/saved', { body: { unit: unit.id }, ...as(cookie) })).status, 200);
  assert.equal((await h.request(MLI, 'POST', '/api/me/saved', { body: { unit: unit.id }, ...as(cookie) })).status, 200, 'saving twice is fine');
  const list = (await h.request(MLI, 'GET', '/api/me/saved', as(cookie))).body;
  assert.deepEqual(list.map((x) => x.id), [unit.id]);
  assert.equal(list[0].seller, undefined);
  const other = await signIn('0712 000 999', 'Chebet Test (test)');
  assert.deepEqual((await h.request(MLI, 'GET', '/api/me/saved', as(other))).body, []);
  assert.equal((await h.request(MLI, 'POST', '/api/me/saved', { body: { unit: 'nope' }, ...as(cookie) })).status, 404);
  await h.request(MLI, 'POST', '/api/me/saved', { body: { unit: unit.id, saved: false }, ...as(cookie) });
  assert.deepEqual((await h.request(MLI, 'GET', '/api/me/saved', as(cookie))).body, []);
  assert.equal((await h.request(MLI, 'GET', '/api/me/saved')).status, 401);
});

test('gate "all": signed-out buyers get the title and picture only', async () => {
  await gate('all');
  const t = (await h.request(MLI, 'GET', `/api/tours/${tourId}`)).body;
  assert.equal(t.full, false);
  assert.equal(t.rooms, undefined);
  assert.equal(t.stations, undefined);
  assert.equal(t.file, undefined);
  assert.ok(t.locked.length >= 1);
  await gate('off');
  assert.equal((await h.request(MLI, 'GET', `/api/tours/${tourId}`)).body.full, true);
});

test('with the gate off, a signed-in buyer is not tracked and no lead is made', async () => {
  const cookie = await signIn('0712 001 111', 'Mutua Test (test)');
  const v = await h.request(MLI, 'POST', `/api/tours/${tourId}/view`, { body: { unit: unit.id }, ...as(cookie) });
  assert.equal(v.status, 200);
  assert.equal(v.body.viewId, null);
  assert.equal((await h.db.get("SELECT count(*)::int AS n FROM deals d JOIN customers c ON c.tenant_id = d.tenant_id AND c.id = d.customer_id WHERE c.name = 'Mutua Test (test)'")).n, 0);
});

test('codes go only to Kenyan mobiles', async () => {
  for (const phone of ['+44 7700 900123', '0201234567', '+254 20 1234567']) {
    const r = await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone, consent: true } });
    assert.equal(r.status, 400, phone);
  }
});

test('guesses sent at once still count one by one', async () => {
  const phone = '0712 001 222';
  const code = (await h.request(MLI, 'POST', '/api/buyer/code', { body: { phone, consent: true } })).body.demoCode;
  const wrong = String((Number(code) + 3) % 1_000_000).padStart(6, '0');
  const all = await Promise.all(Array.from({ length: 8 }, () => h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone, code: wrong } })));
  assert.ok(all.every((r) => r.status === 400 || r.status === 429), all.map((r) => r.status).join());
  assert.equal((await h.request(MLI, 'POST', '/api/buyer/verify', { body: { phone, code } })).status, 400, 'the code is gone after 5 tries');
});

test('erasing a buyer signs them out and removes their saved homes and tour views', async () => {
  const cookie = await signIn('0712 001 333', 'Wafula Test (test)');
  await h.request(MLI, 'POST', '/api/me/saved', { body: { unit: unit.id }, ...as(cookie) });
  const cust = await h.db.get("SELECT id FROM customers WHERE tenant_id = 'mlima' AND name = 'Wafula Test (test)'");
  await h.db.run("INSERT INTO tour_views (tenant_id, customer_id, capture_id) VALUES ('mlima', ?, ?)", [cust.id, tourId]);
  const req = await h.db.get("INSERT INTO privacy_requests (tenant_id, customer_id, kind, status) VALUES ('mlima', ?, 'erase', 'open') RETURNING id", [cust.id]);
  const r = await h.request(MLI, 'POST', `/api/admin/privacy/${req.id}/erase`, { token: own, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await h.request(MLI, 'GET', '/api/me/saved', as(cookie))).status, 401);
  for (const table of ['saved_homes', 'tour_views', 'buyer_sessions']) {
    assert.equal((await h.db.get(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = 'mlima' AND customer_id = ?`, [cust.id])).n, 0, table);
  }
});
