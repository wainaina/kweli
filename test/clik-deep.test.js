// Phase 3, end to end against the Clik sandbox simulator (Clik's API shapes, real signed webhooks):
// the company's link and its states, automatic listing sync, offers, a deal through every stage with the
// timeline and notifications, deal chat, Sign in with Clik for buyers and staff, buyer help, and usage.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockClik } from './mock-clik.js';

const SECRET = 'whsec_test_' + 'd'.repeat(24);
let clik, h, own, sales, view, biz;
const P = 'kweli.localhost';
const MLI = 'mlima.localhost';
const drain = async () => {
  await new Promise((r) => setTimeout(r, 150)); // webhooks are delivered over HTTP
  await (await import('../src/clik-webhooks.js')).drain();
};
const tenant = (id = 'mlima') => h.db.get('SELECT * FROM tenants WHERE id = ?', [id]);

before(async () => {
  clik = await startMockClik({ propertySale: true });
  const { start } = await import('./helpers.js');
  process.env.CLIK_URL = clik.url;
  process.env.CLIK_PLATFORM_KEY = clik.platformKey;
  process.env.CLIK_WEBHOOK_SECRET = SECRET;
  h = await start();
  clik.setWebhook({ url: `http://${P}:${h.port}/api/clik/webhooks`, connect: '127.0.0.1', secret: SECRET });
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
});
after(async () => {
  await h.close();
  await clik.close();
});

test('link states: not connected → waiting → connected (with Sign in with Clik) → suspended → revoked by the owner', async () => {
  const state = async () => (await h.request(MLI, 'GET', '/api/admin/clik/state', { token: own })).body;
  assert.equal((await state()).state, 'not_connected');
  const r = await h.request(MLI, 'POST', '/api/admin/clik/link', { token: own });
  assert.equal(r.status, 200);
  assert.equal((await state()).state, 'waiting');
  const sid = r.body.url.split('/').pop();
  assert.ok(clik.state.sessions.get(sid).scopes.includes('identity:sign_in'), 'asks for Sign in with Clik');
  biz = clik.approve(sid);
  assert.equal((await h.request(MLI, 'GET', `/clik/platform/return?session_id=${sid}&status=connected`)).status, 303);
  let s = await state();
  assert.equal(s.state, 'connected');
  assert.equal(s.how, 'platform');
  assert.equal(s.signIn, true, 'a sign-in client was registered');
  const client = [...clik.state.clients.values()].find((c) => c.business === biz);
  assert.deepEqual(client.redirect_uris.includes(`http://${MLI}:${h.port}/clik/auth/callback`), true);
  assert.equal((await h.request(MLI, 'GET', '/api/brand')).body.signInWithClik, true);

  // Let the sync the link started, and the webhooks it raised, finish first: a call still in flight while
  // suspended would answer "suspended".
  await (await import('../src/clik.js')).syncChanged('mlima');
  const hooks = await import('../src/clik-webhooks.js');
  for (let i = 0; i < 200 && !clik.events().every((e) => e.delivered); i++) await new Promise((ok) => setTimeout(ok, 10));
  await hooks.drain();
  // Suspended on Clik (ops or the platform): seen at the next look.
  clik.state.businesses.get(biz).status = 'suspended';
  await h.db.run("UPDATE tenants SET clik_biz_checked_at = now() - interval '2 minutes' WHERE id = 'mlima'");
  assert.equal((await state()).state, 'suspended');
  clik.state.businesses.get(biz).status = 'active';
  await h.db.run("UPDATE tenants SET clik_biz_checked_at = now() - interval '2 minutes' WHERE id = 'mlima'");
  assert.equal((await state()).state, 'connected');
});

test('listings: every listing syncs by itself, and a change reaches Clik', async () => {
  const c = await import('../src/clik.js');
  await c.syncChanged('mlima');
  let s = (await h.request(MLI, 'GET', '/api/admin/clik/listings', { token: own })).body;
  assert.equal(s.synced, s.total);
  assert.equal(s.errors, 0);
  assert.ok(s.projects.some((p) => p.book > 0), 'a nightly unit has Book with Clik');
  await h.db.run("UPDATE plots SET price = price + 1000 WHERE tenant_id = 'mlima' AND id = 'menengai-view-MV002'");
  const before = clik.listingFor(biz, 'menengai-view-MV002').price.amount ?? clik.listingFor(biz, 'menengai-view-MV002').price;
  const r = await c.syncChanged('mlima');
  assert.deepEqual(r, { updated: 1 });
  assert.notEqual(clik.listingFor(biz, 'menengai-view-MV002').price, before);
});

let kdeal; // the Kweli deal id
let deal; // the Clik deal id
test('offers: staff offer a house to a connected customer; Clik keeps it a draft while staged money is off', async () => {
  const cus = clik.customerFor(biz, 'p1');
  const plot = (await h.db.get("SELECT id FROM plots WHERE tenant_id = 'mlima' AND project_id = 'lanet-gardens' AND number = 'H03'")).id;
  assert.equal((await h.request(MLI, 'POST', '/api/admin/clik/offers', { token: view, body: { plotId: plot, customer: cus.id } })).status, 403);
  const r = await h.request(MLI, 'POST', '/api/admin/clik/offers', { token: sales, body: { plotId: plot, customer: cus.id, drafting_mode: 'propose' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  kdeal = r.body.deal.id;
  deal = clik.state.deals.get([...clik.state.deals.keys()].at(-1)).view.id;
  assert.equal(r.body.timeline.templateLabel, 'Property sale');
  assert.deepEqual(r.body.timeline.stages.map((s) => s.label), ['Title search', 'Sale agreement', 'Deposit', 'Completion']);
  const k = await h.db.get('SELECT * FROM deals WHERE id = ?', [kdeal]);
  assert.equal(k.stage, 'visited');
  assert.equal((await h.db.get('SELECT name FROM customers WHERE id = ?', [k.customer_id])).name, 'Wanjiru Kamau (test)');

  const send = await h.request(MLI, 'POST', `/api/admin/deals/${kdeal}/clik/send`, { token: sales });
  assert.equal(send.status, 409);
  assert.match(send.body.error, /staged deal money is not switched on/);
  const t = (await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sales })).body;
  assert.equal(t.timeline.state, 'draft');
  assert.match(t.timeline.next, /Draft saved on Clik/);
});

test('a property sale through every stage: pipeline, plot, timeline and notifications follow Clik', async () => {
  await h.request(P, 'POST', '/api/clik/webhooks'); // (no-op; deliveries are signed by the simulator)
  clik.state.stagedMoney = true;
  for (const d of clik.state.deals.values()) d.view.ready_to_send = true;
  const send = await h.request(MLI, 'POST', `/api/admin/deals/${kdeal}/clik/send`, { token: sales });
  assert.equal(send.status, 200, JSON.stringify(send.body));
  await drain();
  let t = (await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sales })).body.timeline;
  assert.equal(t.state, 'in_review');
  assert.match(t.next, /Waiting for the buyer/);

  // The buyer asks for 5% off in Clik: a new terms version; then agrees.
  clik.actions.propose(deal, { price: 11_000_000 });
  await drain();
  t = (await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sales })).body.timeline;
  assert.equal(t.terms.version, 2);
  assert.match(t.next, /Your turn/);
  clik.actions.approve(deal, { side: 'business' });
  await drain();
  const plot = (await h.db.get('SELECT plot_id FROM deals WHERE id = ?', [kdeal])).plot_id;
  const k = () => h.db.get('SELECT d.stage, p.status FROM deals d JOIN plots p ON p.tenant_id = d.tenant_id AND p.id = d.plot_id WHERE d.id = ?', [kdeal]);
  assert.deepEqual(await k(), { stage: 'reserved', status: 'sold' }, 'running: the house is taken, the deal reserved');
  t = (await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sales })).body.timeline;
  assert.equal(t.stages[0].status, 'open');
  assert.match(t.next, /^Title search/);

  clik.actions.advance(deal); // title search: recorded clear, then done
  await drain();
  clik.actions.advance(deal); // sale agreement
  await drain();
  clik.actions.advance(deal); // deposit paid
  await drain();
  assert.equal((await k()).stage, 'deposit_paid');
  t = (await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sales })).body.timeline;
  assert.equal(t.documents[0].title, 'Official title search');
  assert.equal(t.documents[0].outcome, 'clear');
  assert.ok(t.payments.find((p) => p.key === 'deposit').paid);
  assert.match(t.moneyNote, /run in Clik/);
  clik.actions.advance(deal); // completion
  await drain();
  assert.deepEqual(await k(), { stage: 'paid_in_full', status: 'sold' });
  assert.equal(clik.listingFor(biz, plot).status, 'sold', 'Clik marks the listing sold on completion');

  const n = (await h.request(MLI, 'GET', '/api/admin/notifications', { token: sales })).body;
  const titles = n.items.map((x) => x.title).join('\n');
  for (const want of [/New deal on Clik/, /New terms \(v2\)/, /Title search done/, /Official search recorded: clear/, /Deposit paid/, /Deal completed/]) assert.match(titles, want);
  assert.ok(n.unread > 0);
  await h.request(MLI, 'POST', '/api/admin/notifications/read', { token: sales, body: {} });
  assert.equal((await h.request(MLI, 'GET', '/api/admin/notifications', { token: sales })).body.unread, 0);
});

test('chat: staff reply through Kweli (shown as via Kweli on Clik); a customer message notifies staff once', async () => {
  const r = await h.request(MLI, 'POST', `/api/admin/deals/${kdeal}/clik/messages`, { token: sales, body: { text: 'Karibu! The keys are ready (test).' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.from, 'business');
  // A second deal for the same customer shares the chat thread: Clik sends two events per message.
  const l2 = clik.listingFor(biz, 'menengai-view-MV003');
  clik.addDeal(biz, l2, { pid: 'p1' });
  await drain();
  clik.actions.message(deal, { text: 'Asante! When can I collect them?', from: 'customer' });
  await drain();
  const msgs = (await h.db.all("SELECT title, body FROM notifications WHERE tenant_id = 'mlima' AND audience = 'staff' AND kind = 'message'"));
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].body, /When can I collect/);
  const t = (await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sales })).body;
  assert.deepEqual(t.messages.map((m) => m.from), ['business', 'customer']);
});

/** Follow Sign in with Clik as a browser would, choosing a test person on the simulator's consent page. */
async function signIn(forWhom, pid, host = MLI, opts = {}) {
  const start = await h.request(host, 'GET', `/clik/auth/start?for=${forWhom}&return=/account.html`);
  assert.equal(start.status, 303);
  const tie = start.headers['set-cookie'][0].split(';')[0];
  assert.match(start.headers['set-cookie'][0], /HttpOnly/);
  const authorize = new URL(start.headers.location);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  const consent = await fetch(`${clik.url}/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(authorize.searchParams), pid }) });
  const back = new URL(consent.headers.get('location'));
  assert.ok(back.searchParams.get('code'));
  if (opts.noCookie) return h.request(host, 'GET', `${back.pathname}${back.search}`);
  return h.request(host, 'GET', `${back.pathname}${back.search}`, { headers: { Cookie: tie } });
}

test('Sign in with Clik: a buyer sees their deal, its timeline and chat, and can ask the company for help', async () => {
  assert.equal((await h.request(MLI, 'GET', '/api/me')).status, 401);
  const cb = await signIn('buyer', 'p1');
  assert.equal(cb.status, 303);
  assert.equal(cb.headers.location, '/account.html');
  const session = cb.headers['set-cookie'].find((c) => c.startsWith('kweli_buyer='));
  const cookie = session.split(';')[0];
  assert.match(session, /HttpOnly; SameSite=Lax/);
  assert.ok(cb.headers['set-cookie'].some((c) => /^kweli_oidc=;.*Max-Age=0/.test(c)), 'the sign-in state is cleared');
  const me = (await h.request(MLI, 'GET', '/api/me', { headers: { Cookie: cookie } })).body;
  assert.equal(me.customer.name, 'Wanjiru Kamau (test)');
  const mine = me.deals.find((d) => d.onClik && d.timeline?.state === 'completed');
  assert.ok(mine, 'the completed house sale is listed');
  assert.equal(mine.timeline.progress, 100);
  assert.ok(me.notifications.items.some((n) => /Deposit paid/.test(n.title)), 'the buyer was notified too');
  const detail = (await h.request(MLI, 'GET', `/api/me/deals/${mine.ref}`, { headers: { Cookie: cookie } })).body;
  assert.ok(detail.messages.some((m) => m.from === 'business' && m.via === 'Kweli'));
  const help = await h.request(MLI, 'POST', `/api/me/deals/${mine.ref}/help`, { headers: { Cookie: cookie }, body: { topic: 'documents', text: 'Where do I collect the title deed? (test)' } });
  assert.equal(help.status, 200);
  assert.ok((await h.request(MLI, 'GET', '/api/admin/notifications', { token: sales })).body.items.some((n) => /Help asked/.test(n.title)));
  // Another person can't open this deal.
  const other = (await signIn('buyer', 'p2')).headers['set-cookie'].find((c) => c.startsWith('kweli_buyer=')).split(';')[0];
  assert.equal((await h.request(MLI, 'GET', `/api/me/deals/${mine.ref}`, { headers: { Cookie: other } })).status, 404);
  // Nor can a forged or replayed callback.
  const bad = await h.request(MLI, 'GET', '/clik/auth/callback?code=clik_ac_x&state=nope');
  assert.match(decodeURIComponent(bad.headers.location), /expired/);
  assert.equal((await h.request(MLI, 'POST', '/api/me/logout', { headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415, 'no form posts');
  await h.request(MLI, 'POST', '/api/me/logout', { headers: { Cookie: cookie }, body: {} });
  assert.equal((await h.request(MLI, 'GET', '/api/me', { headers: { Cookie: cookie } })).status, 401);
});

test('Sign in with Clik for staff: by Clik\'s verified email; strangers are refused', async () => {
  await h.db.run("UPDATE staff_users SET email = 'amina@example.test' WHERE tenant_id = 'mlima' AND email = 'viewer@mlima.test'");
  const ok = await signIn('staff', 'p3');
  assert.match(ok.headers.location, /^\/admin\.html#handoff=/);
  const handoff = ok.headers.location.split('=')[1];
  const r = await h.request(MLI, 'POST', '/api/admin/handoff', { body: { code: handoff } });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.email, 'amina@example.test');
  const no = await signIn('staff', 'p4');
  assert.match(decodeURIComponent(no.headers.location), /No staff account/);
});

test('super-admin: Clik usage per company, matched to Kweli companies', async () => {
  const { SUPER } = await import('./helpers.js');
  const u = (await h.request(P, 'GET', '/api/super/clik/usage', { token: SUPER })).body;
  assert.equal(u.available, true);
  const row = u.businesses.find((b) => b.external_id === 'mlima');
  assert.equal(row.tenant, 'Mlima Estates (test)');
  assert.ok(row.listings_active > 0);
  assert.ok(row.deals_started >= 2);
  assert.equal(row.deals_completed, 1);
});


test('permissions: viewers only look; another company cannot reach this deal; offer options list connected buyers', async () => {
  for (const [m, p, body] of [['POST', `/api/admin/deals/${kdeal}/clik/messages`, { text: 'hi (test)' }], ['POST', `/api/admin/deals/${kdeal}/clik/withdraw`], ['POST', '/api/admin/clik/signin', {}]]) {
    assert.equal((await h.request(MLI, m, p, { token: view, body })).status, 403, `${m} ${p}`);
  }
  assert.equal((await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: view })).status, 200, 'viewers can read');
  const sav = await h.login('savanna.localhost', 'owner@savanna.test');
  assert.equal((await h.request('savanna.localhost', 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sav })).status, 404);
  const o = (await h.request(MLI, 'GET', '/api/admin/clik/offer-options', { token: sales })).body;
  assert.ok(o.customers.some((c) => c.name === 'Wanjiru Kamau (test)' && /^cus_/.test(c.id)));
  // Buyers connected to the business on Clik itself (not through Kweli) are offered too.
  const direct = clik.customerFor(biz, 'p4');
  const o2 = (await h.request(MLI, 'GET', '/api/admin/clik/offer-options', { token: own })).body;
  assert.ok(o2.customers.some((c) => c.id === direct.id), 'a buyer connected on Clik directly');
  assert.ok(o.plots.every((p) => p.clik_action));
});

test('Sign in with Clik is tied to the browser that started it; return paths stay on the site', async () => {
  const stolen = await signIn('buyer', 'p2', MLI, { noCookie: true });
  assert.match(decodeURIComponent(stolen.headers.location), /another browser/);
  assert.equal(stolen.headers['set-cookie'], undefined, 'no session');
  for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example']) {
    const r = await h.request(MLI, 'GET', `/clik/auth/start?for=buyer&return=${encodeURIComponent(bad)}`);
    const row = await h.db.get('SELECT return_to FROM oidc_requests WHERE state = ?', [new URL(r.headers.location).searchParams.get('state')]);
    assert.ok(!/evil/.test(row.return_to), bad);
  }
});

test('a deal staff closed as lost stays lost when Clik reports it again', async () => {
  const l = clik.listingFor(biz, 'menengai-view-MV007');
  const d = clik.addDeal(biz, l, { pid: 'p4' });
  await drain();
  const k = await h.db.get('SELECT id FROM deals WHERE clik_deal = ?', [d.id || d.view?.id]);
  assert.ok(k);
  await h.db.run("UPDATE deals SET stage = 'lost', lost_reason = 'No answer (test)' WHERE id = ?", [k.id]);
  const { syncDeal } = await import('../src/clik-webhooks.js');
  const t = await h.db.get("SELECT * FROM tenants WHERE id = 'mlima'");
  await syncDeal(t, (d.view || d));
  assert.deepEqual(await h.db.get('SELECT stage, lost_reason FROM deals WHERE id = ?', [k.id]), { stage: 'lost', lost_reason: 'No answer (test)' });
});

test('no webhooks reach Kweli (a laptop): a deal a buyer starts on Clik is found by reading Clik', async () => {
  const w = await import('../src/clik-webhooks.js');
  const saved = process.env.CLIK_WEBHOOK_SECRET;
  try {
    assert.equal(w.pollWanted(), false, 'webhooks configured: no polling');
    delete process.env.CLIK_WEBHOOK_SECRET;
    assert.equal(w.pollWanted(), true, 'no webhook secret: Kweli reads deals instead');
    process.env.CLIK_POLL_DEALS = 'off';
    assert.equal(w.pollWanted(), false);
    delete process.env.CLIK_POLL_DEALS;
  } finally {
    process.env.CLIK_WEBHOOK_SECRET = saved;
  }
  clik.setWebhook(null); // Clik can't reach this Kweli
  try {
    const plot = await h.db.get("SELECT id FROM plots WHERE tenant_id = 'mlima' AND project_id = 'menengai-view' AND number = 'MV010'");
    const view = clik.addDeal(biz, clik.listingFor(biz, plot.id), { pid: 'p3' });
    assert.equal(await h.db.get("SELECT id FROM deals WHERE tenant_id = 'mlima' AND clik_deal = ?", [view.id]), undefined);
    for (let i = 0; i < 10 && !(await h.db.get("SELECT id FROM deals WHERE tenant_id = 'mlima' AND clik_deal = ?", [view.id])); i++) await w.pollDeals({ perTenant: 25 });
    const row = await h.db.get("SELECT plot_id FROM deals WHERE tenant_id = 'mlima' AND clik_deal = ?", [view.id]);
    assert.ok(row, 'the deal reached the pipeline without a webhook');
    assert.equal(row.plot_id, plot.id);
  } finally {
    clik.setWebhook({ url: `http://${P}:${h.port}/api/clik/webhooks`, connect: '127.0.0.1', secret: SECRET });
  }
});

test('Clik check: says per feature what this Clik can do, for super-admin only, without keys', async () => {
  const { SUPER } = await import('./helpers.js');
  assert.equal((await h.request(P, 'GET', '/api/super/clik/check')).status, 401);
  const r = await h.request(P, 'GET', '/api/super/clik/check', { token: SUPER });
  assert.equal(r.status, 200);
  const st = Object.fromEntries(r.body.features.map((f) => [f.id, f.state]));
  for (const id of ['listings', 'deals', 'platform', 'usage', 'signin']) assert.equal(st[id], 'live', id);
  for (const id of ['webhook-endpoints', 'timeline', 'media', 'return-url', 'attachments']) assert.equal(st[id], 'live', id);
  // Pushed events need an endpoint, and an endpoint needs a public https address: none in the tests.
  const bs = r.body.features.find((f) => f.id === 'business-status');
  assert.equal(bs.state, 'waiting');
  assert.match(bs.needs, /PUBLIC_BASE_URL/);
  assert.equal(st.money, 'missing', 'staged money is off');
  assert.doesNotMatch(JSON.stringify(r.body), /clik_test_/, 'no key leaves the server');
  // A Clik without Sign in with Clik configured answers 503 + Retry-After: "waiting", with what Clik must do.
  const { check } = await import('../src/clik-check.js');
  const url = process.env.CLIK_URL;
  const http = await import('node:http');
  const fake = http.createServer((req, res) => {
    if (req.url.startsWith('/.well-known/')) { res.writeHead(503, { 'Retry-After': '3600', 'Content-Type': 'application/json' }); return res.end('{"error":"temporarily_unavailable"}'); }
    res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"error":{"type":"not_a_platform"}}');
  });
  await new Promise((ok) => fake.listen(0, '127.0.0.1', ok));
  try {
    process.env.CLIK_URL = `http://127.0.0.1:${fake.address().port}`;
    const c = await check({ platformKey: 'clik_test_' + 'p'.repeat(20) });
    const f = Object.fromEntries(c.features.map((x) => [x.id, x]));
    assert.equal(f.signin.state, 'waiting');
    assert.match(f.signin.needs, /CLIK_OIDC_SIGNING_KEY/);
    assert.equal(f.platform.state, 'waiting');
    assert.match(f.platform.needs, /platform/);
  } finally {
    process.env.CLIK_URL = url;
    await new Promise((ok) => fake.close(ok));
  }
});

test('listings carry the company\'s links: "Back to" on any test key, media only from a public site', async () => {
  const { siteLinks } = await import('../src/clik.js');
  const plot = { id: 'p1', number: 'A1', tour: 'two-bed' };
  const project = { id: 'proj', name: 'Proj (test)' };
  const local = siteLinks(plot, project, { url: 'http://mlima.localhost:4300', public: false });
  assert.equal(local.return_url, 'http://mlima.localhost:4300/?project=proj&unit=p1');
  assert.equal(local.media, undefined, "Clik's customers can't open a laptop's site");
  assert.deepEqual(siteLinks(plot, project, { url: 'http://mlima.localhost:4300', public: false }, { live: true }), {}, 'live keys need https');
  const pub = siteLinks(plot, project, { url: 'https://homes.example', public: true });
  assert.deepEqual(pub.media.map((m) => m.kind), ['tour', 'plan']);
  assert.equal(pub.media[0].url, 'https://homes.example/tour.html?unit=p1');
  // In the sandbox every listing now has its return link, and Clik's deal page offers "Back to".
  const l = clik.listingFor(biz, 'menengai-view-MV002');
  assert.match(l.return_url, /^http:\/\/mlima\.localhost:\d+\/\?project=menengai-view&unit=menengai-view-MV002$/);
  const page = await (await fetch(`${clik.url}/deals/${deal}?as=p1`)).text();
  assert.match(page, /Back to Mlima/);
  assert.match(page, /clik_deal=deal_[0-9a-f]{24}&amp;clik_status=started/);
});

test("Clik's own record of the deal: the timeline, in plain words, for staff and the buyer", async () => {
  const t = (await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sales })).body.timeline;
  assert.ok(t.history?.length > 5, 'timeline read from Clik');
  const texts = t.history.map((x) => x.text);
  assert.ok(texts.includes('Deal created'));
  assert.ok(texts.includes('Terms agreed by both sides'));
  assert.ok(texts.some((x) => /^Title search complete$/.test(x)), texts.join(' | '));
  assert.ok(texts.some((x) => /^Document added: /.test(x)));
  assert.ok(texts.some((x) => /^Deposit paid \(KES /.test(x)));
  assert.equal(t.history[0].text, 'Deal completed', 'newest first');
  // A document added on Clik now raises deal.updated (reason document): staff see it in the deal's history.
  clik.actions.document(deal, { title: 'Title deed copy (test)', type: 'title_deed' });
  await drain();
  const ev = await h.db.all("SELECT note FROM events WHERE deal_id = ? AND kind = 'clik' ORDER BY id DESC LIMIT 5", [kdeal]);
  assert.ok(ev.some((e) => /a document was added/.test(e.note)), JSON.stringify(ev));
});

test('chat: staff send a file (multipart to Clik), the event brings the message text, files show by name', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const send = (raw, type, name, token = sales) => h.request(MLI, 'POST', `/api/admin/deals/${kdeal}/clik/attachments`,
    { raw, token, headers: { 'Content-Type': type, 'X-File-Name': encodeURIComponent(name), 'X-Message': encodeURIComponent('Site plan attached (test)') } });
  assert.equal((await send(png, 'image/png', 'plan.png', view)).status, 403, 'viewers only look');
  assert.equal((await send(Buffer.from('MZ'), 'application/x-msdownload', 'a.exe')).status, 400);
  const r = await send(png, 'image/png', 'site plan (test).png');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const msgs = clik.state.messages.get([...clik.state.deals.values()].find((x) => x.view.id === deal).thread);
  const m = msgs.at(-1);
  assert.deepEqual([m.text, m.attachment.name, m.attachment.mime, m.attachment.size], ['Site plan attached (test)', 'site plan (test).png', 'image/png', png.length]);
  const chat = (await h.request(MLI, 'GET', `/api/admin/deals/${kdeal}/clik`, { token: sales })).body.messages;
  assert.equal(chat.at(-1).attachment.name, 'site plan (test).png');
  // A customer message: the webhook carries its text (the link grants chat:read), so no chat read is needed.
  const calls = clik.state.calls.length;
  clik.actions.message(deal, { text: 'Is the title search back? (test)' });
  await drain();
  const ev = clik.events().filter((e) => e.type === 'chat.message.created').at(-1);
  assert.equal(ev.data.message.text, 'Is the title search back? (test)');
  assert.ok(!clik.state.calls.slice(calls).some((c) => /\/messages$/.test(c)), 'Kweli did not read the chat');
  const note = await h.db.get("SELECT body FROM notifications WHERE tenant_id = 'mlima' AND kind = 'message' ORDER BY id DESC LIMIT 1");
  assert.equal(note.body, 'Is the title search back? (test)');
});

test('customer.* events keep the connected buyers in step; a buyer who disconnects is no longer offered', async () => {
  const c = clik.customerFor(biz, 'p3');
  await drain();
  const row = await h.db.get("SELECT status, name FROM clik_customers WHERE tenant_id = 'mlima' AND customer = ?", [c.id]);
  assert.equal(row?.status, 'completed', 'customer.connected reached Kweli');
  assert.ok(row.name.endsWith('(test)'), row.name);
  clik.revokeCustomer(c.id);
  await drain();
  assert.equal((await h.db.get("SELECT status FROM clik_customers WHERE tenant_id = 'mlima' AND customer = ?", [c.id])).status, 'revoked');
  const o = (await h.request(MLI, 'GET', '/api/admin/clik/offer-options', { token: own })).body;
  assert.ok(!o.customers.some((x) => x.id === c.id), 'not offered after disconnecting');
});

test('webhook endpoint by API: only events the platform key covers; the stored secret verifies deliveries; link changes are pushed', async () => {
  const ep = await import('../src/clik-endpoints.js');
  const { signWebhook } = await import('./mock-clik.js');
  delete process.env.PUBLIC_BASE_URL;
  await assert.rejects(ep.register(), /no public https address/);
  process.env.PUBLIC_BASE_URL = 'https://kweli.example';
  try {
    // Kweli's key on live Clik holds platform:manage and webhooks:manage: only platform.business.updated.
    const r = await ep.register();
    assert.deepEqual(r.endpoint.events, ['platform.business.updated']);
    assert.ok(r.leftOut.includes('deal.updated') && r.leftOut.includes('customer.connected'));
    assert.equal(r.endpoint.url, 'https://kweli.example/api/clik/webhooks');
    const saved = await h.db.get("SELECT value FROM platform_settings WHERE key = 'clik_webhook_endpoint'");
    assert.doesNotMatch(saved.value, /whsec_/, 'the secret is stored sealed');
    assert.equal((await ep.current()).hasSecret, true);
    await assert.rejects(ep.register(), /already delivers/);
    // A delivery signed with that secret is accepted (and the .env secret still is).
    const secret = clik.endpoints()[0].secret;
    clik.state.businesses.get(biz).status = 'suspended';
    const body = JSON.stringify({ id: 'evt_' + 'a'.repeat(24), type: 'platform.business.updated', livemode: false, occurred_at: new Date().toISOString(),
      data: { object: 'platform_business', id: biz, business: biz, external_id: 'mlima', status: 'suspended', revoked_by: null, changed_by: 'ops', action: 'platform_suspended' } });
    const post = (raw, sig) => h.request(P, 'POST', '/api/clik/webhooks', { raw, headers: { 'Clik-Signature': sig } });
    assert.equal((await post(body, signWebhook(body, 'whsec_wrong_' + 'x'.repeat(20)))).status, 400);
    assert.equal((await post(body, signWebhook(body, secret))).status, 200);
    await drain();
    assert.equal((await tenant()).clik_biz_status, 'suspended', 'pushed: no five-minute wait');
    clik.state.businesses.get(biz).status = 'active';
    const back = body.replace('a'.repeat(24), 'b'.repeat(24)).replace('"suspended"', '"active"');
    assert.equal((await post(back, signWebhook(back, secret))).status, 200);
    await drain();
    assert.equal((await tenant()).clik_biz_status, 'active');
    // With the scopes for them, every event is subscribed; rotating keeps Kweli's copy in step.
    const id = clik.endpoints()[0].id;
    await ep.remove(id);
    assert.equal(await ep.current(), null);
    clik.setPlatformScopes(['platform:manage', 'webhooks:manage', 'listings:read', 'deals:read', 'chat:read', 'customers:read']);
    const all = await ep.register();
    assert.deepEqual(all.leftOut, []);
    assert.equal(all.endpoint.events.length, ep.EVENTS.length);
    const before = (await ep.loadSecrets())[0];
    await ep.rotate(all.endpoint.id);
    assert.notEqual((await ep.loadSecrets())[0], before);
    assert.equal((await ep.loadSecrets())[0], clik.endpoints()[0].secret);
    await ep.remove(all.endpoint.id);
  } finally {
    delete process.env.PUBLIC_BASE_URL;
    clik.setPlatformScopes(['platform:manage', 'webhooks:manage']);
  }
});

test('the owner disconnects on Clik: Kweli notices and drops the dead key', async () => {
  const b = clik.state.businesses.get(biz);
  Object.assign(b, { status: 'revoked', revoked_by: 'business', key: null });
  await h.db.run("UPDATE tenants SET clik_biz_checked_at = now() - interval '2 minutes' WHERE id = 'mlima'");
  const s = (await h.request(MLI, 'GET', '/api/admin/clik/state', { token: own })).body;
  assert.equal(s.state, 'revoked');
  assert.match(s.words, /Disconnected by the owner/);
  assert.equal((await tenant()).clik_key_enc, '');
});

test('a slower, older read of a deal never takes it back (Clik sends no updated_at)', async () => {
  const { isBehind } = await import('../src/clik-webhooks.js');
  const d = (v, done, paid, extra = {}) => ({ terms_version: v, state: 'active', stages: [{ status: done ? 'complete' : 'open' }], payments: [{ status: paid ? 'held' : 'due' }], ...extra });
  assert.equal(isBehind(d(1, false, false), d(1, true, false)), true, 'a stage done is not undone');
  assert.equal(isBehind(d(1, true, false), d(1, true, true)), true, 'a payment made is not unmade');
  assert.equal(isBehind(d(1, true, true), d(2, true, true)), true, 'older terms');
  assert.equal(isBehind(d(2, true, true), d(1, true, true)), false, 'newer terms go through');
  assert.equal(isBehind(d(1, true, false), d(1, true, false)), false, 'the same read again is fine');
});
