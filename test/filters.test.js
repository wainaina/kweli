// Filters on staff pages: the shared search matching, and the server filters behind the activity log,
// site visits and the pipeline (property type on every deal).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as salesMod from '../src/sales.js';
import { matchesText, inDates, typeOf, optionsOf } from '../public/filters.js';

const MLI = 'mlima.localhost';
let h, own;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
});
after(() => h.close());

test('search matches every word, any case, accents and phone numbers written the Kenyan way', () => {
  assert.ok(matchesText('', 'anything'));
  assert.ok(matchesText('wanjiru acacia', 'Wanjiru Kamau (test)', 'Acacia Ridge'));
  assert.ok(!matchesText('wanjiru jacaranda', 'Wanjiru Kamau (test)', 'Acacia Ridge'));
  assert.ok(matchesText('jose', 'José (test)'));
  assert.ok(matchesText('0712 009', '254712009501'));
  assert.ok(matchesText('+254712009501', '254712009501'));
  assert.ok(!matchesText('0799', '254712009501'));
  assert.ok(!matchesText('12', 'AR011'), 'two digits are too short to match a phone');
  assert.ok(matchesText('AR01', 'AR011'));
});

test('dates, property types and options', () => {
  assert.ok(inDates('2026-12-10', '', ''));
  assert.ok(inDates('2026-12-10T08:00:00Z', '2026-12-10', '2026-12-10'));
  assert.ok(!inDates('2026-12-09', '2026-12-10', ''));
  assert.ok(!inDates('', '2026-12-10', ''));
  assert.equal(typeOf('apartments'), 'apartments');
  assert.equal(typeOf(null), 'land');
  assert.deepEqual(optionsOf([{ p: 'B' }, { p: 'A' }, { p: 'B' }, { p: '' }], (x) => x.p), [['A', 'A'], ['B', 'B']]);
});

test('pipeline deals carry their property type', async () => {
  const r = await h.request(MLI, 'GET', '/api/admin/pipeline', { token: own });
  assert.equal(r.status, 200);
  const kinds = new Set((await h.db.all("SELECT kind FROM projects WHERE tenant_id = 'mlima'")).map((x) => x.kind));
  for (const d of r.body.deals) assert.ok(kinds.has(d.kind), `deal ${d.ref} has kind ${d.kind}`);
});

test('site visits: older ones come back when an earlier day is asked for', async () => {
  const p = (await h.request(MLI, 'GET', '/api/projects')).body[0];
  const unit = (await h.request(MLI, 'GET', `/api/projects/${p.id}`)).body.plots.find((x) => x.status === 'available' && x.price);
  const r = await salesMod.startReservation('mlima', { plotId: unit.id, months: p.plans.at(-1), name: 'Filter Buyer (test)', phone: '0712009777' });
  const d = await h.db.get('SELECT id FROM deals WHERE ref = ?', [r.ref]);
  await h.db.run("INSERT INTO site_visits (tenant_id, deal_id, visit_date, pickup, status) VALUES ('mlima', ?, '2025-01-15', 'Town (test)', 'attended')", [d.id]);
  const recent = (await h.request(MLI, 'GET', '/api/admin/site-visits', { token: own })).body;
  assert.ok(!recent.some((v) => v.visit_date === '2025-01-15'));
  const old = (await h.request(MLI, 'GET', '/api/admin/site-visits?from=2025-01-01', { token: own })).body;
  const v = old.find((x) => x.visit_date === '2025-01-15');
  assert.ok(v && v.kind, 'the old visit, with its property type');
  const bad = (await h.request(MLI, 'GET', '/api/admin/site-visits?from=nonsense', { token: own })).body;
  assert.equal(bad.length, recent.length, 'a bad date is ignored');
});

test('activity log filters by words, kind and Nairobi day, and only the own company', async () => {
  await h.db.run("INSERT INTO audit_log (tenant_id, actor_kind, actor, action, target, detail, created_at) VALUES ('mlima', 'staff', 'filter-probe@mlima.test', 'deal.stage', 'FILTER-REF-1', '{\"to\":\"lost\"}', '2026-03-01T22:30:00Z')");
  await h.db.run("INSERT INTO audit_log (tenant_id, actor_kind, actor, action, target, detail) VALUES ('savanna', 'staff', 'filter-probe@savanna.test', 'deal.stage', 'FILTER-REF-1', '{}')");
  const get = async (q) => (await h.request(MLI, 'GET', `/api/admin/audit?${q}`, { token: own })).body;
  const hits = await get('q=filter-ref-1');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].actor, 'filter-probe@mlima.test');
  assert.equal((await get('q=filter-ref-1%20lost')).length, 1, 'words in the details match');
  assert.equal((await get('q=filter-ref-1&action=billing.')).length, 0);
  // 22:30 UTC on 1 March is 01:30 on 2 March in Nairobi.
  assert.equal((await get('q=filter-ref-1&from=2026-03-02&to=2026-03-02')).length, 1);
  assert.equal((await get('q=filter-ref-1&to=2026-03-01')).length, 0);
  assert.equal((await get('q=%25')).length, 0, 'a % is matched as itself, not as "anything"');
  assert.equal((await get('q=filter_ref')).length, 0, 'an _ is matched as itself');
});
