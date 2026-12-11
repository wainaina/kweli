// Listing pages for sharing and ads: one page per project and unit with what WhatsApp, Facebook and X read,
// a share card that stays in step with prices, ad links whose tags follow the lead into the pipeline.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kweli-media-'));

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
const P = 'kweli.localhost';
let h, own, view, savOwner, land;

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  view = await h.login(MLI, 'viewer@mlima.test');
  savOwner = await h.login(SAV, 'owner@savanna.test');
  land = (await h.request(MLI, 'GET', '/api/projects')).body.find((p) => p.kind === 'land' && p.available > 0);
});
after(() => h.close());

const meta = (html, prop) => html.match(new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)"`))?.[1];
const jpeg = (n = 3000, fill = 1) => { const b = Buffer.alloc(n, fill); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return b; };
async function visitDay() {
  const day = new Date(Date.now() + 86400000 * 2);
  while (![1, 3, 5].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

test('a project page carries what share previews and search engines read', async () => {
  const r = await h.request(MLI, 'GET', `/p/${land.id}`);
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /html/);
  const html = r.body;
  assert.equal(meta(html, 'og:url'), `http://${MLI}:${h.port}/p/${land.id}`);
  assert.equal(meta(html, 'og:title'), land.name);
  assert.match(meta(html, 'og:description'), /^From KES [\d,]+/);
  assert.equal(meta(html, 'og:site_name'), 'Mlima Estates (test)');
  assert.ok(meta(html, 'twitter:card'));
  assert.match(html, /<link rel="canonical" href="http:\/\/mlima\.localhost:\d+\/p\//);
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(ld['@type'], 'RealEstateListing');
  assert.equal(ld.offers.priceCurrency, 'KES');
  assert.equal(ld.offers.offerCount, land.available);
  assert.match(html, /Book a free site visit/);
  assert.match(html, /wa\.me\/254700000111\?text=/);
  assert.match(html, new RegExp(`href="/\\?project=${land.id}"`));

  // A unit's page, and a page for something not there
  const { body: proj } = await h.request(MLI, 'GET', `/api/projects/${land.id}`);
  const unit = proj.plots.find((x) => x.status === 'available');
  const u = await h.request(MLI, 'GET', `/p/${land.id}/${encodeURIComponent(unit.number)}`);
  assert.equal(u.status, 200);
  assert.match(meta(u.body, 'og:title'), new RegExp(`Plot ${unit.number}`));
  assert.equal(JSON.parse(u.body.match(/application\/ld\+json">(.*?)<\/script>/s)[1]).offers.price, unit.price);
  assert.equal((await h.request(MLI, 'GET', `/p/${land.id}/nope`)).status, 404);
  assert.equal((await h.request(MLI, 'GET', '/p/no-such-project')).status, 404);
  // Each company's pages only on its own address; none on the platform's.
  assert.equal((await h.request(SAV, 'GET', `/p/${land.id}`)).status, 404);
  assert.equal((await h.request(P, 'GET', `/p/${land.id}`)).status, 404);

  const map = await h.request(MLI, 'GET', '/sitemap.xml');
  assert.match(map.body, new RegExp(`<loc>http://mlima\\.localhost:\\d+/p/${land.id}</loc>`));
  assert.match(map.body, new RegExp(`/p/${land.id}/${encodeURIComponent(unit.number)}</loc>`));
  assert.match((await h.request(MLI, 'GET', '/robots.txt')).body, /Sitemap: http:\/\/mlima\.localhost:\d+\/sitemap\.xml/);
});

test('names and words staff type are escaped on the page and in its data', async () => {
  await h.request(MLI, 'PUT', `/api/admin/projects/${land.id}/share`, { token: own,
    body: { headline: 'Plots "now" <script>alert(1)</script>', summary: 'Near </script><b>town</b>' } });
  const html = (await h.request(MLI, 'GET', `/p/${land.id}`)).body;
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(!/<\/script><b>/.test(html));
  assert.equal(meta(html, 'og:title'), 'Plots &quot;now&quot; &lt;script&gt;alert(1)&lt;/script&gt;');
  const ld = JSON.parse(html.match(/application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(ld.name, 'Plots "now" <script>alert(1)</script>');
  await h.request(MLI, 'PUT', `/api/admin/projects/${land.id}/share`, { token: own, body: { headline: '', summary: '' } });
});

test('the share card is used while it matches the listing, and only the company\'s own pictures are allowed', async () => {
  const up = async (buf) => (await h.request(MLI, 'POST', '/api/admin/media', { token: own, raw: buf, headers: { 'Content-Type': 'image/jpeg' } })).body.url;
  const photo = await up(jpeg(3000, 1));
  const card = await up(jpeg(3000, 2));
  const savPic = (await h.request(SAV, 'POST', '/api/admin/media', { token: savOwner, raw: jpeg(3000, 3), headers: { 'Content-Type': 'image/jpeg' } })).body.url;

  assert.match((await h.request(MLI, 'PUT', `/api/admin/projects/${land.id}/share`, { token: own, body: { photo: savPic } })).body.error, /uploaded to this site/);
  assert.match((await h.request(MLI, 'PUT', `/api/admin/projects/${land.id}/share`, { token: own, body: { photo: 'https://evil.example/x.jpg' } })).body.error, /uploaded to this site/);
  assert.equal((await h.request(MLI, 'PUT', `/api/admin/projects/${land.id}/share`, { token: view, body: { headline: 'x' } })).status, 403);

  await h.request(MLI, 'PUT', `/api/admin/projects/${land.id}/share`, { token: own, body: { photo } });
  let s = (await h.request(MLI, 'GET', '/api/admin/share', { token: own })).body.projects.find((x) => x.id === land.id);
  assert.equal(s.cardFresh, false);
  assert.ok(s.image.endsWith(photo), 'no card yet: the cover photo is the picture');
  await h.request(MLI, 'PUT', `/api/admin/projects/${land.id}/share`, { token: own, body: { card, cardKey: s.cardKey } });
  let html = (await h.request(MLI, 'GET', `/p/${land.id}`)).body;
  assert.ok(meta(html, 'og:image').endsWith(card));
  assert.equal(meta(html, 'og:image:width'), '1200');

  // The lowest price changes: the card's price is wrong now, so the photo is shown until staff open the panel again.
  const { body: proj } = await h.request(MLI, 'GET', `/api/projects/${land.id}`);
  const cheapest = proj.plots.filter((x) => x.status === 'available').sort((a, b) => a.price - b.price)[0];
  await h.db.run('UPDATE plots SET price = price - 1000 WHERE tenant_id = ? AND id = ?', ['mlima', cheapest.id]);
  html = (await h.request(MLI, 'GET', `/p/${land.id}`)).body;
  assert.ok(meta(html, 'og:image').endsWith(photo));
  s = (await h.request(MLI, 'GET', '/api/admin/share', { token: own })).body.projects.find((x) => x.id === land.id);
  assert.equal(s.cardFresh, false);
  await h.db.run('UPDATE plots SET price = price + 1000 WHERE tenant_id = ? AND id = ?', ['mlima', cheapest.id]);
});

test('the ad a lead came from follows it into the pipeline, cleaned', async () => {
  const { body: brand } = await h.request(MLI, 'GET', '/api/brand');
  const visit = await h.request(MLI, 'POST', '/api/site-visits', { body: { consent: '1',
    projectId: land.id, name: 'Ad Visitor (test)', phone: '0712000101', date: await visitDay(), pickup: brand.siteVisitPickupPoints[0],
    campaign: { source: 'facebook', medium: 'paid_social', campaign: 'december-plots<img src=x>', click: 'facebook', landing: `/p/${land.id}`, extra: 'dropped' } } });
  assert.equal(visit.status, 200, JSON.stringify(visit.body));
  const row = await h.db.get('SELECT campaign FROM deals WHERE ref = ?', [visit.body.ref]);
  assert.deepEqual(JSON.parse(row.campaign), { source: 'facebook', medium: 'paid_social', campaign: 'december-plotsimg srcx', click: 'facebook', landing: `/p/${land.id}` });

  // Reserving later from a different link keeps the ad that first brought them.
  const { body: proj } = await h.request(MLI, 'GET', `/api/projects/${land.id}`);
  const plot = proj.plots.find((x) => x.status === 'available');
  const res = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: plot.id, months: 0, name: 'Ad Visitor (test)', phone: '0712000101', campaign: { source: 'google' } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(JSON.parse((await h.db.get('SELECT campaign FROM deals WHERE ref = ?', [res.body.ref])).campaign).source, 'facebook');

  const pipe = (await h.request(MLI, 'GET', '/api/admin/pipeline', { token: own })).body;
  const d = pipe.deals.find((x) => x.ref === res.body.ref);
  assert.equal(d.cameFrom, 'facebook · paid_social · december-plotsimg srcx');
  const share = (await h.request(MLI, 'GET', '/api/admin/share', { token: view })).body;
  const src = share.sources.find((x) => x.label.startsWith('facebook'));
  assert.equal(src.leads, 1);
  assert.equal(src.bookings, 1);
  assert.equal(share.company, 'Mlima Estates (test)');
  // A lead with no tags at all
  const plain = await h.request(MLI, 'POST', '/api/site-visits', { body: { consent: '1',
    projectId: land.id, name: 'Walk-in (test)', phone: '0712000102', date: await visitDay(), pickup: brand.siteVisitPickupPoints[0], campaign: 'nonsense' } });
  assert.equal((await h.db.get('SELECT campaign FROM deals WHERE ref = ?', [plain.body.ref])).campaign, '');
});

test('review fixes: public addresses are https; by-the-night listings show a nightly price; a returning lead gets its ad', async () => {
  // Behind the TLS proxy the request arrives as http, but a real domain's links must be https.
  await h.db.run("INSERT INTO tenant_hosts (host, tenant_id, kind, verified) VALUES ('homes.mlima-test.example', 'mlima', 'custom', true) ON CONFLICT DO NOTHING");
  const real = await h.request('homes.mlima-test.example', 'GET', `/p/${land.id}`);
  assert.equal(real.status, 200);
  assert.match(meta(real.body, 'og:url'), /^https:\/\/homes\.mlima-test\.example:\d+\/p\//);
  assert.match((await h.request('homes.mlima-test.example', 'GET', '/sitemap.xml')).body, /<loc>https:\/\//);

  // Every available unit only by the night: priced per night, and no purchase offer for search engines.
  const ids = (await h.db.all("SELECT id FROM plots WHERE tenant_id = 'mlima' AND project_id = ? AND status = 'available'", [land.id])).map((r) => r.id);
  const marks = ids.map(() => '?').join(',');
  await h.db.run(`UPDATE plots SET nightly_rate = 4500 WHERE tenant_id = 'mlima' AND id IN (${marks})`, ids);
  try {
    const html = (await h.request(MLI, 'GET', `/p/${land.id}`)).body;
    assert.match(meta(html, 'og:description'), /^From KES 4,500 a night/);
    assert.equal(JSON.parse(html.match(/application\/ld\+json">(.*?)<\/script>/s)[1]).offers, undefined);
  } finally {
    await h.db.run(`UPDATE plots SET nightly_rate = NULL WHERE tenant_id = 'mlima' AND id IN (${marks})`, ids);
  }

  // Someone who first came with no tag, then books again from an ad: the ad is kept.
  const { body: brand } = await h.request(MLI, 'GET', '/api/brand');
  const book = (campaign) => h.request(MLI, 'POST', '/api/site-visits', { body: { consent: '1',
    projectId: land.id, name: 'Returning (test)', phone: '0712000201', date: visitOn, pickup: brand.siteVisitPickupPoints[0], campaign } });
  const visitOn = await visitDay();
  const first = await book(undefined);
  const again = await book({ source: 'tiktok', medium: 'paid_social' });
  assert.equal(first.body.ref, again.body.ref);
  assert.equal(JSON.parse((await h.db.get('SELECT campaign FROM deals WHERE ref = ?', [first.body.ref])).campaign).source, 'tiktok');
});
