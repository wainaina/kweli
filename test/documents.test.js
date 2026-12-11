// Buyer documents: receipts, statement, allotment letter. Buyers need their booking reference and phone;
// staff need to be signed in to that company. Nothing is shown for another deal or another company.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { inWords } from '../src/documents.js';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, view, savOwner, ref, dealId;
const PHONE = '0712000601';

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  const land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 0);
  const plot = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.status === 'available');
  const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 0, name: 'Doc Buyer <b>(test)</b>', phone: PHONE } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  ref = r.body.ref;
  dealId = (await h.db.get('SELECT id FROM deals WHERE ref = ?', [ref])).id;
});
after(() => h.close());

test('amounts in words', () => {
  assert.equal(inWords(1250000), 'One million, two hundred and fifty thousand shillings only');
  assert.equal(inWords(15), 'Fifteen shillings only');
  assert.equal(inWords(2_000_101), 'Two million, one hundred and one shillings only');
});

test('buyer: statement and receipts with the right reference and phone only; allotment once the deposit is paid', async () => {
  const bad = await h.request(MLI, 'POST', '/api/account/documents', { body: { ref, phone: '0712999999' } });
  assert.equal(bad.status, 404);
  // Record a payment by hand (bank)
  const pay = await h.request(MLI, 'POST', `/api/admin/deals/${dealId}/payments`, { token: own, body: { amount: 50000, method: 'bank', receipt: 'BNK-DOC-1' } });
  assert.equal(pay.status, 200, JSON.stringify(pay.body));
  const docs = (await h.request(MLI, 'POST', '/api/account/documents', { body: { ref, phone: PHONE } })).body;
  assert.equal(docs.statement, true);
  assert.ok(docs.receipts.length >= 1);
  const rc = docs.receipts.at(-1);
  assert.equal(rc.no, `${ref}-${docs.receipts.length}`);
  const html = (await h.request(MLI, 'POST', '/api/account/documents/receipt', { body: { ref, phone: PHONE, payment: rc.id } })).body;
  assert.match(html, /Payment receipt/);
  assert.match(html, /BNK-DOC-1/);
  assert.match(html, /Doc Buyer &lt;b&gt;\(test\)&lt;\/b&gt;/, 'names are escaped');
  assert.ok(!/<b>\(test\)<\/b>/.test(html));
  const st = (await h.request(MLI, 'POST', '/api/account/documents/statement', { body: { ref, phone: PHONE } }));
  assert.equal(st.status, 200);
  assert.match(st.headers['content-type'], /text\/html/);
  assert.match(st.body, /Statement of account/);
  // Another deal's payment id is not this deal's receipt
  const other = await h.db.get("SELECT id FROM payments WHERE tenant_id = 'mlima' AND deal_id <> ? AND status = 'success' LIMIT 1", [dealId]);
  if (other) assert.equal((await h.request(MLI, 'POST', '/api/account/documents/receipt', { body: { ref, phone: PHONE, payment: other.id } })).status, 404);
  const allot = await h.request(MLI, 'POST', '/api/account/documents/allotment', { body: { ref, phone: PHONE } });
  const stage = (await h.db.get('SELECT stage FROM deals WHERE id = ?', [dealId])).stage;
  if (['deposit_paid', 'paid_in_full', 'title_processing', 'title_issued'].includes(stage)) assert.match(allot.body, /Letter of allotment/);
  else assert.equal(allot.status, 404);
  await h.db.run("UPDATE deals SET stage = 'deposit_paid' WHERE id = ?", [dealId]);
  const allot2 = await h.request(MLI, 'POST', '/api/account/documents/allotment', { body: { ref, phone: PHONE } });
  assert.equal(allot2.status, 200);
  assert.match(allot2.body, /has been allotted to you/);
  assert.equal((await h.request(MLI, 'POST', '/api/account/documents/secret', { body: { ref, phone: PHONE } })).status, 404);
});

test('staff: any signed-in role can print; not another company\'s deal', async () => {
  assert.equal((await h.request(MLI, 'GET', `/api/admin/deals/${dealId}/documents`, { token: view })).status, 200);
  const st = await h.request(MLI, 'GET', `/api/admin/deals/${dealId}/documents/statement`, { token: view });
  assert.equal(st.status, 200);
  assert.match(st.body, /Statement of account/);
  assert.equal((await h.request(SAV, 'GET', `/api/admin/deals/${dealId}/documents/statement`, { token: savOwner })).status, 404);
  assert.equal((await h.request(MLI, 'GET', `/api/admin/deals/${dealId}/documents/statement`)).status, 401);
});
