// Messages: SMS and email templates, automatic messages once per event and channel, one-off messages,
// owners-only templates, opt-out, and everything simulated (nothing is sent).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as messages from '../src/messages.js';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, view, savOwner, dealId, ref;
const PHONE = '0712000801';

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  const land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 0);
  const plot = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 12, name: 'Msg Buyer (test)', phone: PHONE, email: 'msg.buyer@example.test' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  ref = r.body.ref;
  dealId = (await h.db.get('SELECT id FROM deals WHERE ref = ?', [ref])).id;
});
after(() => h.close());

test('templates: first drafts for SMS and email; owners change them; unknown {fields} are refused', async () => {
  const s = (await h.request(MLI, 'GET', '/api/admin/messages', { token: view })).body.settings;
  assert.equal(s.mode, 'simulate');
  assert.ok(s.templates.payment_received.sms && s.templates.payment_received.subject && s.templates.payment_received.email);
  const body = { templates: { payment_received: { sms: 'Got KES {amount} for {ref}. Asante {name}!', subject: 'Receipt for {ref}', email: 'Hi {name},\n\nWe got KES {amount}.\n\n{company}' } } };
  assert.equal((await h.request(MLI, 'PUT', '/api/admin/messages/settings', { token: sales, body })).status, 403);
  const ok = await h.request(MLI, 'PUT', '/api/admin/messages/settings', { token: own, body });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.templates.payment_received.sms, 'Got KES {amount} for {ref}. Asante {name}!');
  assert.equal(ok.body.templates.payment_received.email, 'Hi {name},\n\nWe got KES {amount}.\n\n{company}', 'email keeps its paragraphs');
  assert.equal(ok.body.templates.due_soon.sms, messages.DEFAULT_TEMPLATES.due_soon.sms, 'others keep the first draft');
  const bad = await h.request(MLI, 'PUT', '/api/admin/messages/settings', { token: own, body: { templates: { overdue: { sms: 'Pay {amout} now' } } } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /\{amout\}/);
  // Another company still has the first drafts
  const sav = (await h.request(SAV, 'GET', '/api/admin/messages', { token: savOwner })).body.settings;
  assert.equal(sav.templates.payment_received.sms, messages.DEFAULT_TEMPLATES.payment_received.sms);
  const sample = (await h.request(MLI, 'GET', '/api/admin/messages', { token: view })).body.sample;
  assert.equal(messages.fill('Hi {name}, {ref}', sample), 'Hi Amani, SPX7K2QM');
});

test('automatic: a payment gets one SMS and one email, never twice; all simulated', async () => {
  const pay = await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/payments`, { token: own, body: { amount: 50000, method: 'bank', receipt: 'BNK-MSG-1' } });
  assert.equal(pay.status, 200, JSON.stringify(pay.body));
  await messages.run();
  // That payment reserved the plot: the buyer gets "reservation confirmed", not a plain receipt.
  let all = (await h.request(MLI, 'GET', `/api/admin/messages?deal=${dealId}`, { token: view })).body.outbox;
  assert.deepEqual(all.filter((m) => m.kind === 'reservation_made').map((m) => m.channel).sort(), ['email', 'sms']);
  assert.equal(all.filter((m) => m.kind === 'payment_received').length, 0);
  assert.match(all.find((m) => m.kind === 'reservation_made' && m.channel === 'sms').body, /reserved for you/);
  // A later payment that completes no stage gets the receipt.
  await h.db.run("UPDATE payments SET completed_at = now() - interval '1 hour' WHERE deal_id = ?", [dealId]);
  await h.db.run("UPDATE events SET created_at = now() - interval '1 hour' WHERE deal_id = ? AND kind = 'stage'", [dealId]);
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/payments`, { token: own, body: { amount: 50000, method: 'bank', receipt: 'BNK-MSG-2' } })).status, 200);
  await messages.run();
  await messages.run();
  const box = (await h.request(MLI, 'GET', `/api/admin/messages?deal=${dealId}`, { token: view })).body.outbox.filter((m) => m.kind === 'payment_received');
  assert.equal(box.length, 2, JSON.stringify(box));
  const sms = box.find((m) => m.channel === 'sms');
  const mail = box.find((m) => m.channel === 'email');
  assert.equal(sms.body, `Got KES 50,000 for ${ref}. Asante Msg!`);
  assert.equal(sms.to_addr, '254712000801');
  assert.equal(mail.subject, `Receipt for ${ref}`);
  assert.equal(mail.to_addr, 'msg.buyer@example.test');
  assert.ok(box.every((m) => m.status === 'simulated'));
  assert.ok(await h.db.get("SELECT 1 FROM events WHERE deal_id = ? AND kind = 'message' AND note LIKE '%simulated, not sent%'", [dealId]));
});

test('automatic: overdue once a week; switched off means none; email channel off means SMS only', async () => {
  // Make the deposit overdue
  await h.db.run("UPDATE deals SET reserved_at = now() - interval '60 days', deposit_days = 14 WHERE id = ?", [dealId]);
  await h.request(MLI, 'PUT', '/api/admin/messages/settings', { token: own, body: { channels: { text: true, email: false } } });
  await messages.run();
  await messages.run();
  let od = (await messages.outbox('mlima', { dealId })).filter((m) => m.kind === 'overdue');
  assert.equal(od.length, 1);
  assert.equal(od[0].channel, 'sms');
  assert.match(od[0].body, /overdue/);
  // Next week: another one
  await messages.run({ now: new Date(Date.now() + 7 * 864e5) });
  od = (await messages.outbox('mlima', { dealId })).filter((m) => m.kind === 'overdue');
  assert.equal(od.length, 2);
  await h.request(MLI, 'PUT', '/api/admin/messages/settings', { token: own, body: { auto: { overdue: false } } });
  await messages.run({ now: new Date(Date.now() + 14 * 864e5) });
  assert.equal((await messages.outbox('mlima', { dealId })).filter((m) => m.kind === 'overdue').length, 2);
});

test('one-off messages from staff; opted-out buyers and other companies get nothing', async () => {
  const r = await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/messages`, { token: sales, body: { channel: 'email', subject: 'Your title', text: 'Hello,\n\nYour title is being processed.' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const m = (await messages.outbox('mlima', { dealId }))[0];
  assert.equal(m.kind, 'custom');
  assert.equal(m.subject, 'Your title');
  assert.ok(m.body.startsWith('Hello,\n\nYour title is being processed.'), 'the text part keeps the words');
  assert.match((await h.request(MLI, 'GET', `/api/admin/outbox/${m.id}/html`, { token: view })).body.html, /Your title is being processed/);
  const t = await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/messages`, { token: sales, body: { channel: 'text', kind: 'due_soon' } });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.equal((await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/messages`, { token: view, body: { channel: 'text', text: 'hi' } })).status, 403);
  assert.equal((await h.request(SAV, 'POST', `/api/admin/deals/${dealId}/messages`, { token: savOwner, body: { channel: 'text', text: 'hi' } })).status, 404);
  assert.equal((await h.request(SAV, 'GET', '/api/admin/messages', { token: savOwner })).body.outbox.some((x) => x.deal_id === dealId), false);
  await h.db.run("UPDATE customers SET no_messages = true WHERE tenant_id = 'mlima' AND phone = '254712000801'");
  const no = await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/messages`, { token: sales, body: { channel: 'text', text: 'hi' } });
  assert.equal(no.status, 400);
  assert.match(no.body.error, /not to get messages/);
});
