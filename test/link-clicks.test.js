// WhatsApp taps on listing pages: counted by ad or link tag for the staff Share and ads page, with no
// personal data kept, each company seeing only its own.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, savOwner, land, savProject;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land');
  savProject = (await h.request(SAV, 'GET', '/api/projects')).body[0];
});
after(() => h.close());

const tap = (host, body) => h.request(host, 'POST', '/api/clicks', { body });
const ad = { source: 'facebook', medium: 'paid', campaign: 'whatsapp-test' };
const row = (share, label) => share.sources.find((s) => s.label === label);

test('the listing page marks both WhatsApp buttons for counting', async () => {
  const html = (await h.request(MLI, 'GET', `/p/${land.id}`)).body;
  assert.equal((html.match(/data-track="whatsapp"/g) || []).length, 2);   // the page's own button and the bar's
  assert.match(html, new RegExp(`data-project="${land.id}"`));
});

test('a tap is counted by the ad that brought the visitor and shows on Share and ads', async () => {
  const before = row((await h.request(MLI, 'GET', '/api/admin/share', { token: own })).body, 'facebook · paid · whatsapp-test');
  assert.equal(before, undefined);
  const r = await tap(MLI, { kind: 'whatsapp', projectId: land.id, campaign: { ...ad, landing: `/p/${land.id}` } });
  assert.equal(r.status, 204);
  assert.equal((await tap(MLI, { kind: 'whatsapp', projectId: land.id, campaign: ad })).status, 204);
  assert.equal((await tap(MLI, { kind: 'whatsapp', projectId: land.id })).status, 204);   // no ad tag

  const { body: share } = await h.request(MLI, 'GET', '/api/admin/share', { token: own });
  const fb = row(share, 'facebook · paid · whatsapp-test');
  assert.equal(fb.whatsapp, 2);
  assert.equal(fb.leads, 0);   // a tap is not a lead
  assert.ok(row(share, 'No ad or link tag').whatsapp >= 1);
  for (const s of share.sources) assert.equal(typeof s.whatsapp, 'number');
});

test('only a count is kept: no IP, device, name or number', async () => {
  const cols = (await h.db.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'link_clicks'")).map((c) => c.column_name).sort();
  assert.deepEqual(cols, ['clicks', 'day', 'kind', 'project_id', 'source', 'tenant_id']);
  // Anything else sent along is dropped, and the tag is cleaned the same way a lead's is.
  await tap(MLI, { kind: 'whatsapp', projectId: land.id, phone: '0700000999', name: 'Someone (test)', campaign: { source: 'x<script>', medium: 'paid' } });
  const rows = await h.db.all("SELECT source FROM link_clicks WHERE tenant_id = 'mlima'");
  assert.ok(rows.every((x) => !/0700000999|Someone|</.test(x.source)));
  assert.ok(rows.some((x) => x.source === 'xscript · paid'));
});

test('bad taps are refused and nothing is counted', async () => {
  const n = async () => (await h.db.get('SELECT coalesce(sum(clicks), 0)::int AS n FROM link_clicks')).n;
  const was = await n();
  assert.equal((await tap(MLI, { kind: 'phone', projectId: land.id })).status, 400);
  assert.equal((await tap(MLI, { kind: 'whatsapp', projectId: 'nope' })).status, 404);
  assert.equal((await tap(MLI, { kind: 'whatsapp' })).status, 404);
  // One company's site can't count a tap for another company's project.
  assert.equal((await tap(MLI, { kind: 'whatsapp', projectId: savProject.id })).status, 404);
  assert.equal((await tap('nowhere.localhost', { kind: 'whatsapp', projectId: land.id })).status, 404);
  assert.equal(await n(), was);
});

test('each company sees only its own taps', async () => {
  await tap(SAV, { kind: 'whatsapp', projectId: savProject.id, campaign: { source: 'tiktok', campaign: 'savanna-only' } });
  const mine = (await h.request(SAV, 'GET', '/api/admin/share', { token: savOwner })).body;
  assert.equal(row(mine, 'tiktok · savanna-only').whatsapp, 1);
  assert.equal(row(mine, 'facebook · paid · whatsapp-test'), undefined);
  const theirs = (await h.request(MLI, 'GET', '/api/admin/share', { token: own })).body;
  assert.equal(row(theirs, 'tiktok · savanna-only'), undefined);
});

test('a burst of taps from one address is cut off', async () => {
  let last;
  for (let i = 0; i < 40 && last !== 429; i++) last = (await tap(MLI, { kind: 'whatsapp', projectId: land.id })).status;
  assert.equal(last, 429);
});

test('made-up ad tags past the daily limit are pooled, so they cannot crowd out real sources', async () => {
  const clicks = await import('../src/clicks.js');
  const tenantId = 'mlima';
  await h.db.run(`DELETE FROM link_clicks WHERE tenant_id = ? AND day = current_date AND source <> ''`, [tenantId]);
  for (let i = 0; i < clicks.MAX_NEW_TAGS_A_DAY; i++) await clicks.count(tenantId, { kind: 'whatsapp', projectId: land.id, campaign: { source: `junk${i}` } });
  await clicks.count(tenantId, { kind: 'whatsapp', projectId: land.id, campaign: { source: 'one-too-many' } });
  await clicks.count(tenantId, { kind: 'whatsapp', projectId: land.id, campaign: { source: 'junk3' } });   // a known tag still counts as itself
  const bySource = await clicks.bySource(tenantId);
  assert.equal(bySource.get(clicks.OTHER_TAGS)?.whatsapp, 1);
  assert.equal(bySource.has('one-too-many'), false);
  assert.equal(bySource.get('junk3').whatsapp, 2);
});
