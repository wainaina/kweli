// Email and SMS providers: each provider's request, secrets kept encrypted and never shown, owners only,
// the branded email layout and its HTML cleaning, live delivery with retries (with a fake provider), tests
// from the settings screen, and messages for stages and tenancies. Nothing leaves the machine here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as providers from '../src/providers.js';
import * as messages from '../src/messages.js';
import { cleanHtml, wrap } from '../src/email-layout.js';

const MLI = 'mlima.localhost';
let h, own, sales, view;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
});
after(() => { delete process.env.KWELI_MESSAGES_LIVE; h.close(); });

const msgEmail = { channel: 'email', to: 'a@example.test', subject: 'Hi', text: 'Body', html: '<p>Body</p>', fromName: 'Co (test)', replyTo: 'r@example.test', kind: 'k', ref: 'R1' };
const msgSms = { channel: 'sms', to: '254712000001', text: 'Hello', kind: 'k', ref: 'R1' };
const P = (type, config = {}, from = 'hello@example.test') => ({ type, enabled: true, from, config });

test('each provider gets the request it expects', () => {
  let r = providers.buildRequest(P('sendgrid'), { apiKey: 'SG.x' }, msgEmail);
  assert.equal(r.url, 'https://api.sendgrid.com/v3/mail/send');
  assert.equal(r.headers.Authorization, 'Bearer SG.x');
  assert.equal(JSON.parse(r.body).content.length, 2);
  r = providers.buildRequest(P('mailgun', { domain: 'mg.example.test', region: 'eu' }), { apiKey: 'k' }, msgEmail);
  assert.equal(r.url, 'https://api.eu.mailgun.net/v3/mg.example.test/messages');
  assert.match(new URLSearchParams(r.body).get('from'), /"Co \(test\)" <hello@example.test>/);
  r = providers.buildRequest(P('postmark'), { serverToken: 't' }, msgEmail);
  assert.equal(JSON.parse(r.body).MessageStream, 'outbound');
  r = providers.buildRequest(P('resend'), { apiKey: 're_x' }, msgEmail);
  assert.deepEqual(JSON.parse(r.body).to, ['a@example.test']);
  r = providers.buildRequest(P('ses', { region: 'eu-west-1', accessKeyId: 'AKIDTEST' }), { secretAccessKey: 's' }, msgEmail);
  assert.equal(r.url, 'https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails');
  assert.match(r.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/eu-west-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
  // Webhook: signed so the company's service can check it came from Kweli
  r = providers.buildRequest(P('webhook', { url: 'https://hooks.example.test/mail' }), { signingSecret: 'whsec' }, msgEmail);
  const ts = r.headers['X-Kweli-Timestamp'];
  assert.equal(r.headers['X-Kweli-Signature'], `sha256=${crypto.createHmac('sha256', 'whsec').update(`${ts}.${r.body}`).digest('hex')}`);
  // SMS
  r = providers.buildRequest(P('africastalking', { username: 'sandbox' }, 'KWELI'), { apiKey: 'atk' }, msgSms);
  assert.equal(r.url, 'https://api.sandbox.africastalking.com/version1/messaging');
  assert.equal(new URLSearchParams(r.body).get('to'), '+254712000001');
  assert.equal(r.headers.apiKey, 'atk');
  r = providers.buildRequest(P('twilio', { accountSid: 'AC1' }, '+15550001'), { authToken: 'tok' }, { ...msgSms, channel: 'whatsapp' });
  assert.equal(new URLSearchParams(r.body).get('To'), 'whatsapp:+254712000001');
  assert.equal(new URLSearchParams(r.body).get('From'), 'whatsapp:+15550001');
  r = providers.buildRequest(P('vonage', { apiKey: 'vk' }, 'KWELI'), { apiSecret: 'vs' }, msgSms);
  assert.equal(new URLSearchParams(r.body).get('to'), '254712000001');
  r = providers.buildRequest(P('infobip', { baseUrl: 'abc.api.infobip.com' }, 'KWELI'), { apiKey: 'ib' }, msgSms);
  assert.equal(r.url, 'https://abc.api.infobip.com/sms/2/text/advanced');
  assert.throws(() => providers.buildRequest(P('vonage', { apiKey: 'vk' }, 'KWELI'), { apiSecret: 'vs' }, { ...msgSms, channel: 'whatsapp' }), /SMS only/);
});

test('email HTML is cleaned; filled values are escaped; the layout carries the brand', () => {
  const dirty = '<p onclick="x()">Hi <script>alert(1)</script><a href="javascript:alert(1)">x</a><a href="https://ok.test">ok</a><img src="http://x.test/a.png" onerror="y()"><iframe src="https://e.test"></iframe><b style="background:url(javascript:1)">b</b></p>';
  const c = cleanHtml(dirty);
  assert.ok(!/script|onclick|onerror|javascript|iframe|url\(/i.test(c), c);
  assert.match(c, /href="https:\/\/ok.test"/);
  const out = wrap({ brand: { primaryColor: '#123456' }, layout: {}, body: { text: 'Hello <b>{name}</b>' }, values: { company: 'Co & Sons', link: 'https://x.test/account.html', project: 'P' } });
  assert.match(out.html, /#123456/);
  assert.match(out.html, /Co &amp; Sons/);
  assert.match(out.html, /Hello &lt;b&gt;/);
  assert.match(out.text, /Open my account: https:\/\/x.test\/account.html/);
});

test('providers: owners only; secrets encrypted, never shown, kept when left blank', async () => {
  const body = { type: 'sendgrid', enabled: true, from: 'hello@mlima.test', config: { apiKey: 'SG.supersecretvalue123' } };
  assert.equal((await h.request(MLI, 'PUT', '/api/admin/messages/providers/email', { token: sales, body })).status, 403);
  const r = await h.request(MLI, 'PUT', '/api/admin/messages/providers/email', { token: own, body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const stored = (await h.db.get("SELECT messaging FROM tenants WHERE id = 'mlima'")).messaging;
  assert.ok(!stored.includes('supersecret'), 'encrypted at rest');
  const seen = JSON.stringify((await h.request(MLI, 'GET', '/api/admin/messages', { token: view })).body);
  assert.ok(!seen.includes('supersecretvalue'), 'never sent to the browser');
  assert.ok(r.body.providers.email.saved.apiKey);
  // Change the from address only: the key stays
  const r2 = await h.request(MLI, 'PUT', '/api/admin/messages/providers/email', { token: own, body: { ...body, from: 'sales@mlima.test', config: {} } });
  assert.equal(r2.status, 200);
  assert.ok(r2.body.providers.email.saved.apiKey);
  // Bad input
  assert.equal((await h.request(MLI, 'PUT', '/api/admin/messages/providers/email', { token: own, body: { type: 'webhook', enabled: true, from: 'a@b.test', config: { url: 'http://evil.test/x', signingSecret: 's' } } })).status, 400);
  assert.equal((await h.request(MLI, 'PUT', '/api/admin/messages/providers/sms', { token: own, body: { type: 'twilio', enabled: true, from: '+1555', config: {} } })).status, 400);
  // The audit log names the provider, not the key
  const a = await h.db.get("SELECT * FROM audit_log WHERE action = 'messages.provider' ORDER BY id DESC LIMIT 1").catch(() => null);
  if (a) assert.ok(!JSON.stringify(a).includes('supersecret'));
});

test('a test message: simulated, showing the request with the key hidden', async () => {
  const r = await h.request(MLI, 'POST', '/api/admin/messages/test', { token: own, body: { channel: 'email', to: 'owner@mlima.test', kind: 'deposit_paid' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.sent, false);
  assert.match(r.body.why, /off on this server/);
  assert.equal(r.body.request.url, 'https://api.sendgrid.com/v3/mail/send');
  assert.equal(r.body.request.headers.Authorization, 'Bearer •••');
  assert.ok(!JSON.stringify(r.body).includes('supersecret'));
  assert.equal((await h.request(MLI, 'POST', '/api/admin/messages/test', { token: sales, body: { channel: 'email', to: 'x@y.test' } })).status, 403);
});

test('live: queued, handed to the provider, retried when it is down, failed when it refuses', async () => {
  process.env.KWELI_MESSAGES_LIVE = '1';
  const land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 0);
  const plot = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const res = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 12, name: 'Live Buyer (test)', phone: '0712000901', email: 'live@example.test', consent: '1' } });
  const dealId = (await h.db.get('SELECT id FROM deals WHERE ref = ?', [res.body.ref])).id;
  const r = await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/messages`, { token: sales, body: { channel: 'email', subject: 'Hello', text: 'A real one' } });
  assert.equal(r.body.mode, 'live');
  let row = await h.db.get('SELECT * FROM outbox WHERE id = ?', [r.body.ids[0]]);
  assert.equal(row.status, 'queued');
  const calls = [];
  let answer = { status: 503, body: 'down' };
  const fake = async (url, opts) => { calls.push({ url, opts }); return new Response(answer.body, { status: answer.status }); };
  await messages.deliver({ fetchImpl: fake });
  row = await h.db.get('SELECT * FROM outbox WHERE id = ?', [row.id]);
  assert.equal(row.status, 'queued', 'tried again later');
  assert.equal(row.attempts, 1);
  assert.match(row.error, /503/);
  await h.db.run('UPDATE outbox SET next_try_at = NULL WHERE id = ?', [row.id]);
  answer = { status: 202, body: '' };
  await messages.deliver({ fetchImpl: fake });
  row = await h.db.get('SELECT * FROM outbox WHERE id = ?', [row.id]);
  assert.equal(row.status, 'sent');
  assert.equal(calls.at(-1).url, 'https://api.sendgrid.com/v3/mail/send');
  assert.match(calls.at(-1).opts.headers.Authorization, /^Bearer SG\.supersecretvalue123$/);
  const sentBody = JSON.parse(calls.at(-1).opts.body);
  assert.equal(sentBody.personalizations[0].to[0].email, 'live@example.test');
  assert.match(sentBody.content[1].value, /A real one/);
  // A refusal fails at once; staff can try again
  const r2 = await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/messages`, { token: sales, body: { channel: 'email', subject: 'Again', text: 'Two' } });
  answer = { status: 401, body: '{"errors":[{"message":"bad key"}]}' };
  await messages.deliver({ fetchImpl: fake });
  assert.equal((await h.db.get('SELECT status FROM outbox WHERE id = ?', [r2.body.ids[0]])).status, 'failed');
  assert.equal((await h.request(MLI, 'POST', `/api/admin/outbox/${r2.body.ids[0]}/retry`, { token: sales })).status, 200);
  assert.equal((await h.db.get('SELECT status FROM outbox WHERE id = ?', [r2.body.ids[0]])).status, 'queued');
  // Switched off: what is queued stays simulated
  await h.request(MLI, 'PUT', '/api/admin/messages/providers/email', { token: own, body: { type: 'sendgrid', enabled: false, from: 'sales@mlima.test', config: {} } });
  await messages.deliver({ fetchImpl: fake });
  assert.equal((await h.db.get('SELECT status FROM outbox WHERE id = ?', [r2.body.ids[0]])).status, 'simulated');
  delete process.env.KWELI_MESSAGES_LIVE;
});

test('stage and tenancy messages; questions get a reply only with consent', async () => {
  const land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land');
  const no = await h.request(MLI, 'POST', '/api/enquiries', { body: { projectId: land.id, name: 'No Consent (test)', phone: '0712000911', message: 'Hi' } });
  assert.equal(no.status, 400, 'no consent, no question (and no message to that number)');
  assert.match(no.body.error, /agree/);
  await h.request(MLI, 'POST', '/api/enquiries', { body: { projectId: land.id, name: 'Yes Consent (test)', phone: '0712000912', message: 'Hi', consent: '1' } });
  await messages.run();
  const to = (await h.db.all("SELECT to_addr FROM outbox WHERE kind = 'enquiry' AND tenant_id = 'mlima'")).map((x) => x.to_addr);
  assert.ok(to.includes('254712000912'));
  assert.ok(!to.includes('254712000911'));
  // A tenancy: welcome, then rent received
  const u = await h.db.get("SELECT id FROM plots WHERE tenant_id = 'mlima' AND status = 'available' ORDER BY number DESC LIMIT 1");
  await h.db.run("UPDATE plots SET rent_monthly = 20000 WHERE tenant_id = 'mlima' AND id = ?", [u.id]);
  const t = await h.request(MLI, 'POST', '/api/admin/lettings', { token: sales, body: { plotId: u.id, name: 'Tenant Msg (test)', phone: '0712000921', email: 'tenant@example.test', start: new Date().toISOString().slice(0, 10) } });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  await h.request(MLI, 'POST', `/api/admin/lettings/${t.body.id}/payments`, { token: sales, body: { amount: 20000, method: 'cash', receipt: 'CASH-T1' } });
  await messages.run();
  const tm = await h.db.all('SELECT kind, channel, body FROM outbox WHERE tenancy_id = ? ORDER BY id', [t.body.id]);
  assert.deepEqual([...new Set(tm.map((m) => m.kind))].sort(), ['rent_received', 'tenancy_started']);
  assert.match(tm.find((m) => m.kind === 'tenancy_started' && m.channel === 'sms').body, /Rent KES 20,000 is due on day 1/);
  const box = (await h.request(MLI, 'GET', '/api/admin/messages', { token: view })).body.outbox;
  assert.ok(box.some((m) => m.customer === 'Tenant Msg (test)'));
});

test("Africa's Talking: sender ID optional; sent, then a delivery report marks it delivered or not", async () => {
  process.env.KWELI_MESSAGES_LIVE = '1';
  const r = await h.request(MLI, 'PUT', '/api/admin/messages/providers/sms', { token: own, body: { type: 'africastalking', enabled: true, from: '', config: { username: 'sandbox', apiKey: 'atsk_fake_test_key' } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const path = r.body.providers.sms.deliveryPath;
  assert.match(path, /^\/api\/messages\/delivery\/africastalking\/mlima\/[\w-]{20,}$/);
  // Viewers don't see the report address
  assert.equal((await h.request(MLI, 'GET', '/api/admin/messages', { token: view })).body.settings.providers.sms.deliveryPath, undefined);
  const land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.available > 0);
  const plot = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const res = await (await import('../src/sales.js')).startReservation('mlima', { plotId: plot.id, months: 12, name: 'Text Buyer (test)', phone: '0712000931' });
  const dealId = (await h.db.get('SELECT id FROM deals WHERE ref = ?', [res.ref])).id;
  const sent = await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/messages`, { token: sales, body: { channel: 'text', text: 'Habari' } });
  const id = sent.body.ids[0];
  const calls = [];
  await messages.deliver({ fetchImpl: async (url, opts) => { calls.push({ url, opts }); return new Response(JSON.stringify({ SMSMessageData: { Recipients: [{ statusCode: 101, messageId: 'ATXid_123', status: 'Success' }] } }), { status: 201 }); } });
  assert.equal(calls[0].url, 'https://api.sandbox.africastalking.com/version1/messaging');
  const sentBody = new URLSearchParams(calls[0].opts.body);
  assert.equal(sentBody.get('to'), '+254712000931');
  assert.equal(sentBody.get('from'), null, 'no sender ID: Africa\'s Talking uses its shared number');
  let row = await h.db.get('SELECT status, provider_id FROM outbox WHERE id = ?', [id]);
  assert.deepEqual([row.status, row.provider_id], ['sent', 'ATXid_123']);
  // Wrong token: ignored. Right token: delivered.
  const post = (p, form) => h.request(MLI, 'POST', p, { raw: new URLSearchParams(form).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  await post(path.replace(/[\w-]+$/, 'wrongtokenwrongtokenwrong'), { id: 'ATXid_123', status: 'Success' });
  assert.equal((await h.db.get('SELECT delivery FROM outbox WHERE id = ?', [id])).delivery, '');
  assert.equal((await post(path, { id: 'ATXid_123', status: 'Failed', failureReason: 'AbsentSubscriber' })).status, 200);
  row = await h.db.get('SELECT delivery, delivery_note FROM outbox WHERE id = ?', [id]);
  assert.equal(row.delivery, 'failed');
  await post(path, { id: 'ATXid_123', status: 'Success' });
  assert.equal((await h.db.get('SELECT delivery FROM outbox WHERE id = ?', [id])).delivery, 'delivered');
  delete process.env.KWELI_MESSAGES_LIVE;
});

test('review fixes: key hints, regions, private addresses, attribute escaping, opt-out and stuck sends', async () => {
  const providers = await import('../src/providers.js');
  const { cleanHtml } = await import('../src/email-layout.js');
  // Short secrets show nothing; long ones only the last 4. Viewers see only the type.
  const r = await h.request(MLI, 'PUT', '/api/admin/messages/providers/email', { token: own, body: { type: 'webhook', enabled: false, from: 'hi@mlima.test', config: { url: 'https://mail.example.test/send', signingSecret: 'hunter12' } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.providers.email.saved.signingSecret, 'saved');
  const v = (await h.request(MLI, 'GET', '/api/admin/messages', { token: view })).body.settings.providers.email;
  assert.deepEqual(Object.keys(v).sort(), ['enabled', 'type']);
  // Region names only
  const ses = await h.request(MLI, 'PUT', '/api/admin/messages/providers/email', { token: own, body: { type: 'ses', from: 'hi@mlima.test', config: { region: '10.0.0.5.nip.io:6443/#', accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake-secret-for-test-only' } } });
  assert.equal(ses.status, 400);
  // Private addresses, including IPv4 written as IPv6
  for (const a of ['::ffff:169.254.169.254', '::ffff:172.16.0.1', '::', '100.64.0.1', '10.1.2.3', 'fd00::1']) assert.ok(providers.isPrivate(a), a);
  for (const a of ['41.90.64.1', '2c0f:fe38::1']) assert.ok(!providers.isPrivate(a), a);
  // Attributes escaped once; encoded javascript: still refused
  assert.match(cleanHtml('<a href="https://x.co/?a=1&amp;b=2">x</a>'), /href="https:\/\/x\.co\/\?a=1&amp;b=2"/);
  assert.doesNotMatch(cleanHtml('<a href="&#106;avascript:alert(1)">x</a>'), /href/);
  assert.doesNotMatch(cleanHtml('<a href="java&#9;script:alert(1)">x</a>'), /href/);
});

test('review fixes: no send after opting out; a send cut off mid-way is marked for staff', async () => {
  process.env.KWELI_MESSAGES_LIVE = '1';
  await h.request(MLI, 'PUT', '/api/admin/messages/providers/sms', { token: own, body: { type: 'africastalking', enabled: true, config: { username: 'sandbox', apiKey: 'atsk_fake_test_key' } } });
  const land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.available > 0);
  const plot = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const res = await (await import('../src/sales.js')).startReservation('mlima', { plotId: plot.id, months: 12, name: 'Opt Out (test)', phone: '0712000941' });
  const deal = await h.db.get('SELECT id, customer_id FROM deals WHERE ref = ?', [res.ref]);
  const sent = await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/messages`, { token: sales, body: { channel: 'text', text: 'Habari' } });
  await h.db.run('UPDATE customers SET no_messages = true WHERE id = ?', [deal.customer_id]);
  let calls = 0;
  await messages.deliver({ fetchImpl: async () => { calls++; return new Response('{}', { status: 201 }); } });
  assert.equal(calls, 0);
  assert.equal((await h.db.get('SELECT status FROM outbox WHERE id = ?', [sent.body.ids[0]])).status, 'simulated');
  await h.db.run("UPDATE outbox SET status = 'sending', next_try_at = now() - interval '1 hour' WHERE id = ?", [sent.body.ids[0]]);
  await messages.deliver({ fetchImpl: async () => new Response('{}', { status: 201 }) });
  const row = await h.db.get('SELECT status, error FROM outbox WHERE id = ?', [sent.body.ids[0]]);
  assert.equal(row.status, 'failed');
  assert.match(row.error, /stopped while sending/);
  delete process.env.KWELI_MESSAGES_LIVE;
});
