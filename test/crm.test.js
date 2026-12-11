// Leads: enquiries from the site, who looks after a lead, call-back dates and the follow-up list.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, view, savOwner, land, team;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 0);
  team = (await h.request(MLI, 'GET', '/api/admin/team', { token: sales })).body;
});
after(() => h.close());
const day = (n) => { const d = new Date(Date.now() + n * 864e5); return d.toISOString().slice(0, 10); };

test('an enquiry from the site starts a lead at the Enquiry stage; a visit booked later moves it on', async () => {
  const r = await h.request(MLI, 'POST', '/api/enquiries', { body: { consent: '1', projectId: land.id, name: 'Asker (test)', phone: '0712000501', message: 'Is the title ready?', campaign: { source: 'instagram' } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let deal = await h.db.get('SELECT * FROM deals WHERE ref = ?', [r.body.ref]);
  assert.equal(deal.stage, 'enquiry');
  assert.equal(deal.source, 'enquiry_form');
  assert.equal(JSON.parse(deal.campaign).source, 'instagram');
  assert.ok(await h.db.get("SELECT 1 FROM events WHERE deal_id = ? AND kind = 'enquiry' AND note = 'Is the title ready?'", [deal.id]));
  // Asking again adds to the same lead
  const again = await h.request(MLI, 'POST', '/api/enquiries', { body: { consent: '1', projectId: land.id, name: 'Asker (test)', phone: '0712000501', message: 'And the deposit?' } });
  assert.equal(again.body.ref, r.body.ref);
  // Booking a visit moves the same lead to Site visit booked
  const { body: brand } = await h.request(MLI, 'GET', '/api/brand');
  const d = new Date(Date.now() + 2 * 864e5);
  while (!brand.siteVisitDays.includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  const v = await h.request(MLI, 'POST', '/api/site-visits', { body: { consent: '1', projectId: land.id, name: 'Asker (test)', phone: '0712000501', date: d.toISOString().slice(0, 10), pickup: brand.siteVisitPickupPoints[0] } });
  assert.equal(v.body.ref, r.body.ref);
  deal = await h.db.get('SELECT * FROM deals WHERE ref = ?', [r.body.ref]);
  assert.equal(deal.stage, 'visit_booked');
  // Bad input
  assert.equal((await h.request(MLI, 'POST', '/api/enquiries', { body: { consent: '1', projectId: 'nope', name: 'X (test)', phone: '0712000502' } })).status, 404);
  assert.equal((await h.request(MLI, 'POST', '/api/enquiries', { body: { consent: '1', projectId: land.id, name: 'X (test)', phone: '12' } })).status, 400);
  // The pipeline knows the new stage
  const pipe = (await h.request(MLI, 'GET', '/api/admin/pipeline', { token: own })).body;
  assert.equal(pipe.stages[0].id, 'enquiry');
});

test('assign a lead and set a call-back; it shows in the follow-up list (mine and everyone\'s)', async () => {
  const r = await h.request(MLI, 'POST', '/api/enquiries', { body: { consent: '1', projectId: land.id, name: 'Caller (test)', phone: '0712000503', message: 'Call me' } });
  const deal = await h.db.get('SELECT id FROM deals WHERE ref = ?', [r.body.ref]);
  const salesUser = team.find((u) => u.role === 'sales');
  assert.ok(salesUser, 'the team list has the sales person');
  assert.ok(!team.some((u) => u.role === 'viewer'), 'viewers are not offered');
  const set = await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: own, body: { assignedTo: String(salesUser.id), followUpOn: day(0), followUpNote: 'Send the price list' } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const detail = (await h.request(MLI, 'GET', `/api/admin/deals/${deal.id}`, { token: sales })).body;
  assert.equal(detail.followUpOn, day(0));
  assert.equal(String(detail.assignedTo), String(salesUser.id));
  const mine = (await h.request(MLI, 'GET', '/api/admin/follow-ups?mine=1', { token: sales })).body;
  assert.ok(mine.some((x) => x.id === deal.id && x.follow_up_on === day(0) && x.follow_up_note === 'Send the price list'));
  const ownersOwn = (await h.request(MLI, 'GET', '/api/admin/follow-ups?mine=1', { token: own })).body;
  assert.ok(!ownersOwn.some((x) => x.id === deal.id));
  const all = (await h.request(MLI, 'GET', '/api/admin/follow-ups', { token: own })).body;
  assert.ok(all.some((x) => x.id === deal.id && x.assignee));
  const card = (await h.request(MLI, 'GET', '/api/admin/pipeline', { token: own })).body.deals.find((x) => x.id === deal.id);
  assert.equal(card.follow_up_on, day(0));
  assert.ok(await h.db.get("SELECT 1 FROM events WHERE deal_id = ? AND kind = 'follow_up'", [deal.id]));

  // Not someone from another company; not a viewer's change; other companies can't touch it.
  const savStaff = (await h.request(SAV, 'GET', '/api/admin/team', { token: savOwner })).body[0];
  assert.match((await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: own, body: { assignedTo: savStaff.id } })).body.error, /your team/);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: view, body: { followUpOn: day(1) } })).status, 403);
  assert.equal((await h.request(SAV, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: savOwner, body: { followUpOn: day(1) } })).status, 404);
  assert.match((await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: own, body: { followUpOn: 'soon' } })).body.error, /date/);
  // Cleared
  await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: own, body: { followUpOn: '' } });
  assert.ok(!(await h.request(MLI, 'GET', '/api/admin/follow-ups', { token: own })).body.some((x) => x.id === deal.id));
});

test('staff move an enquiry to visited or lost', async () => {
  // The enquiry form allows 6 a minute from one address, and the tests above used them: make the leads directly.
  const { enquire } = await import('../src/sales.js');
  const r = await enquire('mlima', { projectId: land.id, name: 'Mover (test)', phone: '0712000504' });
  const deal = await h.db.get('SELECT id FROM deals WHERE ref = ?', [r.ref]);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/stage`, { token: sales, body: { stage: 'visited' } })).status, 200);
  const r2 = await enquire('mlima', { projectId: land.id, name: 'Loser (test)', phone: '0712000505' });
  const d2 = await h.db.get('SELECT id FROM deals WHERE ref = ?', [r2.ref]);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${d2.id}/stage`, { token: sales, body: { stage: 'lost', note: 'No answer' } })).status, 200);
});

test('commission: the owner sets a rate; it is earned on sales looked after once the deposit is paid', async () => {
  const salesUser = team.find((u) => u.role === 'sales');
  assert.equal((await h.request(MLI, 'PUT', `/api/admin/staff/${salesUser.id}/commission`, { token: sales, body: { rate: 3 } })).status, 403);
  assert.equal((await h.request(MLI, 'PUT', `/api/admin/staff/${salesUser.id}/commission`, { token: own, body: { rate: 50 } })).status, 400);
  assert.equal((await h.request(MLI, 'PUT', `/api/admin/staff/${salesUser.id}/commission`, { token: own, body: { rate: 2.5 } })).status, 200);
  // A sale looked after by them with the deposit paid
  const deal = await h.db.get("SELECT id FROM deals WHERE tenant_id = 'mlima' ORDER BY id DESC LIMIT 1");
  deal.price = 1234000;
  await h.db.run("UPDATE deals SET assigned_to = ?, sold_by = ?, stage = 'deposit_paid', price = ?, reserved_at = now() WHERE id = ?", [salesUser.id, salesUser.id, deal.price, deal.id]);
  const r = (await h.request(MLI, 'GET', '/api/admin/reports/agents?months=1', { token: sales })).body;
  const me = r.people.find((p) => p.id === salesUser.id);
  assert.equal(me.rate, 2.5);
  assert.ok(me.sales >= 1);
  assert.equal(me.commission, Math.round(deal.price * 0.025));
  assert.equal((await h.request(SAV, 'PUT', `/api/admin/staff/${salesUser.id}/commission`, { token: savOwner, body: { rate: 1 } })).status, 404);
  const csv = (await h.request(MLI, 'GET', '/api/admin/exports/agents.csv', { token: own })).body;
  assert.match(csv, /^name,role,leads,sales,sold,rate,commission\r\n/);
});

test('review fixes: only owners move a sale; real dates only; CSV cells starting with - are made harmless', async () => {
  const salesUser = team.find((u) => u.role === 'sales');
  const ownerUser = team.find((u) => u.role === 'owner');
  const deal = await h.db.get("SELECT id FROM deals WHERE tenant_id = 'mlima' AND stage = 'deposit_paid' ORDER BY id DESC LIMIT 1");
  const r = await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: sales, body: { assignedTo: String(ownerUser.id) } });
  assert.equal(r.status, 403);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: sales, body: { followUpOn: day(2) } })).status, 200, 'sales can still set a call-back');
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: own, body: { assignedTo: String(ownerUser.id) } })).status, 200);
  assert.equal(String((await h.db.get('SELECT sold_by FROM deals WHERE id = ?', [deal.id])).sold_by), String(ownerUser.id), 'the sale moves with it');
  assert.match((await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/follow-up`, { token: own, body: { followUpOn: '2026-02-31' } })).body.error, /date/);
  const { toCsv } = await import('../src/inventory.js');
  const csv = toCsv([{ a: "-1+cmd|' /C calc'!A0", b: -12.5, c: '\tx', d: 'a\rb' }], ['a', 'b', 'c', 'd']);
  assert.match(csv, /^a,b,c,d\r\n'-1\+cmd/);
  assert.match(csv, /,-12\.5,/);
  assert.match(csv, /,'\tx,/);
  assert.match(csv, /,"a\rb"\r\n$/);
  void salesUser;
});
