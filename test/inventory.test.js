// Projects and prices after onboarding: terms, unit edits, off-sale and back, bulk price changes with a
// preview, the price list as a CSV out and back in, a new project or phase, and who may do what.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, view, savOwner, land;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  land = (await h.request(MLI, 'GET', '/api/admin/stock', { token: own })).body.find((p) => p.kind === 'land');
});
after(() => h.close());
const req = (method, path, body, token = own) => h.request(MLI, method, path, { token, body });

test('owners edit terms and units; sales and viewers can only look; other companies see nothing', async () => {
  const stock = (await req('GET', '/api/admin/stock', undefined, view)).body;
  assert.ok(stock.length >= 1 && stock.every((p) => Array.isArray(p.units)));
  assert.equal((await req('PATCH', `/api/admin/projects/${land.id}`, { deposit_pct: 20 }, sales)).status, 403);
  assert.equal((await req('PATCH', `/api/admin/projects/${land.id}`, { deposit_pct: 20 }, view)).status, 403);
  assert.equal((await h.request(SAV, 'PATCH', `/api/admin/projects/${land.id}`, { token: savOwner, body: { deposit_pct: 20 } })).status, 404);

  const dep = land.deposit_pct === 25 ? 15 : 25;
  const r = await req('PATCH', `/api/admin/projects/${land.id}`, { deposit_pct: dep, plans: '0, 6, 24, 6', amenities: 'Water\nPower\n\n', status: 'coming_soon' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.changed.deposit_pct, { from: land.deposit_pct, to: dep });
  const p = (await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body;
  assert.deepEqual(p.plans, [0, 6, 24]);
  assert.deepEqual(p.amenities, ['Water', 'Power']);
  assert.equal(p.status, 'coming_soon');
  assert.match((await req('PATCH', `/api/admin/projects/${land.id}`, { plans: 'abc' })).body.error, /payment plans/);
  assert.match((await req('PATCH', `/api/admin/projects/${land.id}`, { status: 'gone' })).body.error, /for sale/);
  await req('PATCH', `/api/admin/projects/${land.id}`, { status: 'for_sale', deposit_pct: land.deposit_pct, plans: land.plans });

  // A unit: price, then off sale and back. The audit log keeps before and after.
  const u = land.units.find((x) => x.status === 'available');
  assert.equal((await req('PATCH', `/api/admin/units/${u.id}`, { price: '1,234,000' })).body.changed.price.to, 1234000);
  assert.equal((await req('PATCH', `/api/admin/units/${u.id}`, { status: 'not_for_sale' })).status, 200);
  assert.equal((await h.request(MLI, 'GET', `/api/projects/${land.id}`)).body.plots.find((x) => x.id === u.id).status, 'not_for_sale');
  assert.match((await req('PATCH', `/api/admin/units/${u.id}`, { status: 'sold' })).body.error, /taken off sale or put back/);
  await req('PATCH', `/api/admin/units/${u.id}`, { status: 'available', price: u.price });
  const log = await h.db.get("SELECT detail FROM audit_log WHERE tenant_id = 'mlima' AND action = 'unit.update' AND target = ? ORDER BY id LIMIT 1", [u.id]);
  assert.match(log.detail, /1234000/);
});

test('a unit with a sale under way cannot be taken off sale', async () => {
  const u = (await req('GET', '/api/admin/stock')).body.find((p) => p.id === land.id).units.filter((x) => x.status === 'available')[1];
  const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: u.id, months: 0, name: 'Buyer (test)', phone: '0712000301' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match((await req('PATCH', `/api/admin/units/${u.id}`, { status: 'not_for_sale' })).body.error, /taken off sale or put back|sale under way/);
});

test('bulk price change: a preview first, then only on-sale units change, rounded', async () => {
  const before = (await req('GET', '/api/admin/stock')).body.find((p) => p.id === land.id).units;
  const prev = await req('POST', `/api/admin/projects/${land.id}/prices`, { change: { by: 'pct', value: 5, round: 1000 } });
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  assert.equal(prev.body.applied, false);
  const onSale = before.filter((u) => ['available', 'not_for_sale'].includes(u.status));
  assert.equal(prev.body.rows.length, onSale.filter((u) => Math.round(u.price * 1.05 / 1000) * 1000 !== u.price).length);
  assert.ok(prev.body.rows.every((r) => r.to % 1000 === 0));
  // Nothing changed yet
  assert.deepEqual((await req('GET', '/api/admin/stock')).body.find((p) => p.id === land.id).units.map((u) => u.price), before.map((u) => u.price));
  const done = await req('POST', `/api/admin/projects/${land.id}/prices`, { change: { by: 'pct', value: 5, round: 1000 }, apply: true });
  assert.equal(done.body.applied, true);
  const after = (await req('GET', '/api/admin/stock')).body.find((p) => p.id === land.id).units;
  for (const u of after) {
    const b = before.find((x) => x.id === u.id);
    if (['reserved', 'sold', 'let'].includes(b.status)) assert.equal(u.price, b.price, `${u.number} is in a sale and keeps its price`);
  }
  // Only some units, by an amount
  const two = onSale.slice(0, 2).map((u) => u.id);
  const r = await req('POST', `/api/admin/projects/${land.id}/prices`, { which: { ids: two }, change: { by: 'amount', value: -10000 }, apply: true });
  assert.equal(r.body.rows.length, 2);
  assert.match((await req('POST', `/api/admin/projects/${land.id}/prices`, { change: { by: 'pct', value: -95 } })).body.error, /amount/);
  assert.equal((await req('POST', `/api/admin/projects/${land.id}/prices`, { change: { by: 'pct', value: 5 }, apply: true }, sales)).status, 403);
});

test('price list CSV: download, edit, preview the changes, load', async () => {
  const dl = await h.request(MLI, 'GET', `/api/admin/projects/${land.id}/price-list.csv`, { token: view });
  assert.equal(dl.status, 200);
  assert.match(dl.headers['content-type'], /text\/csv/);
  const lines = dl.body.trim().split(/\r\n/);
  assert.equal(lines[0], 'number,unit_type,size_label,area_m2,price,rent_monthly,nightly_rate,status,title_no');
  const cols = lines[0].split(',');
  const rows = lines.slice(1).map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
  const target = rows.find((r) => r.status === 'available');
  const csv = `number,price,title_no,status\n${target.number},"2,500,000",IR 9999/1,not_for_sale\nNOPE,1,,\n`;
  const prev = await req('POST', `/api/admin/projects/${land.id}/price-list`, { csv });
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  assert.equal(prev.body.problems.length, 1);
  assert.match(prev.body.problems[0], /no unit "NOPE"/);
  assert.deepEqual(prev.body.changes[0].diff.price.to, 2500000);
  assert.match((await req('POST', `/api/admin/projects/${land.id}/price-list`, { csv, apply: true })).body.error, /Fix the CSV first/);
  const ok = await req('POST', `/api/admin/projects/${land.id}/price-list`, { csv: csv.replace('NOPE,1,,\n', ''), apply: true });
  assert.equal(ok.body.applied, true);
  const u = (await req('GET', '/api/admin/stock')).body.find((p) => p.id === land.id).units.find((x) => x.number === target.number);
  assert.equal(u.price, 2500000);
  assert.equal(u.title_no, 'IR 9999/1');
  assert.equal(u.status, 'not_for_sale');
  // A formula in a cell is made harmless when downloaded again
  await req('PATCH', `/api/admin/units/${u.id}`, { title_no: '=HYPERLINK("x")' });
  assert.match((await h.request(MLI, 'GET', `/api/admin/projects/${land.id}/price-list.csv`, { token: own })).body, /"'=HYPERLINK\(""x""\)"/);
});

test('a new project or phase from a CSV: preview, add, and the plan limits apply', async () => {
  const body = { name: 'Acacia Phase 2 (test)', kind: 'land', location: 'Kitengela', county: 'Kajiado', lat: -1.47, lon: 36.96, source: 'csv',
    csv: 'number,size_label,area_m2,price\nP2-1,1/8 acre,465,1500000\nP2-2,1/8 acre,465,1550000\n' };
  const prev = await req('POST', '/api/admin/projects', { ...body, preview: true });
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  assert.equal(prev.body.units, 2);
  assert.equal((await h.request(MLI, 'GET', '/api/projects')).body.some((p) => p.name === body.name), false);
  assert.equal((await req('POST', '/api/admin/projects', body, sales)).status, 403);
  const r = await req('POST', '/api/admin/projects', body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const again = await req('POST', '/api/admin/projects', body);
  assert.notEqual(again.body.id, r.body.id, 'a second one gets its own id');
  const pub = (await h.request(MLI, 'GET', `/api/projects/${r.body.id}`)).body;
  assert.equal(pub.plots.length, 2);
  assert.match((await req('POST', '/api/admin/projects', { ...body, lat: 40 })).body.error, /latitude/);
});

test('review fixes: a CSV import or rent edit leaves sold, reserved and let units alone; the deposit window is fixed at reservation', async () => {
  const p = (await req('GET', '/api/admin/stock', undefined, view)).body.find((x) => x.id === land.id);
  const avail = p.units.find((u) => u.status === 'available' && !u.in_deal);
  const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: avail.id, months: 12, name: 'Locked Buyer (test)', phone: '0712000701' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const deal = await h.db.get('SELECT * FROM deals WHERE ref = ?', [r.body.ref]);
  // Pay the booking fee by hand so the unit is reserved
  const fee = await h.request(MLI, 'POST', `/api/admin/deals/${deal.id}/payments`, { token: own, body: { amount: deal.booking_fee, method: 'bank', receipt: 'BNK-LOCK-1' } });
  assert.equal(fee.status, 200, JSON.stringify(fee.body));
  const reserved = await h.db.get('SELECT stage, deposit_days FROM deals WHERE id = ?', [deal.id]);
  assert.equal(reserved.stage, 'reserved');
  assert.ok(reserved.deposit_days > 0);
  const csv = `number,price\n${avail.number},${avail.price + 100000}\n`;
  const prev = await req('POST', `/api/admin/projects/${land.id}/price-list`, { csv });
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  assert.equal(prev.body.changes.length, 0);
  assert.match(prev.body.problems.join(' '), /reserved, sold or let/);
  assert.equal((await req('PATCH', `/api/admin/units/${avail.id}`, { rent_monthly: 30000 })).status, 400);
  // Shortening the project's window later doesn't make this buyer's deposit overdue
  const sum1 = (await req('GET', `/api/admin/deals/${deal.id}`, undefined, view)).body;
  await req('PATCH', `/api/admin/projects/${land.id}`, { reservation_days: 1 });
  await h.db.run("UPDATE deals SET reserved_at = now() - interval '3 days' WHERE id = ?", [deal.id]);
  const sum2 = (await req('GET', `/api/admin/deals/${deal.id}`, undefined, view)).body;
  assert.equal(sum2.arrears, 0, 'deposit still within the window agreed at reservation');
  void sum1;
});
