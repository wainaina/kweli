// Listing types: land, apartments, houses and commercial units, each for sale, to let or by the night,
// and the Clik button each one gets (Commit, Rent or Book), against a mock Clik.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockClik } from './mock-clik.js';

let clik, h;
const P = 'kweli.localhost';
const MLI = 'mlima.localhost';

before(async () => {
  clik = await startMockClik();
  const { start } = await import('./helpers.js');
  process.env.CLIK_URL = clik.url;
  process.env.CLIK_PLATFORM_KEY = clik.platformKey;
  h = await start();
});
after(async () => {
  await h.close();
  await clik.close();
});

test('feed items: each kind of listing goes to Clik with the right class and terms', async () => {
  const { feedItem } = await import('../src/clik.js');
  const land = { kind: 'land', county: 'Nakuru', location: 'Bahati', name: 'Menengai View' };
  const houses = { ...land, kind: 'houses', name: 'Lanet Gardens' };
  const shops = { ...land, kind: 'commercial', name: 'Plaza' };
  const apt = { ...land, kind: 'apartments', name: 'Terraces' };
  const base = { id: 'x', number: '1', status: 'available', price: 1000000, area_m2: 100, unit_type: '3 bedroom', property_type: '' };
  assert.equal(feedItem(base, land).listing_class, 'land_sale');
  assert.equal(feedItem({ ...base, property_type: 'house' }, houses).listing_class, 'property_sale');
  assert.equal(feedItem({ ...base, property_type: 'house' }, houses).attributes.property_type, 'house');
  assert.equal(feedItem(base, apt).attributes.property_type, 'apartment');
  const rent = feedItem({ ...base, property_type: 'shop', unit_type: 'Shop', rent_monthly: 85000 }, shops);
  assert.equal(rent.listing_class, 'long_rental');
  assert.equal(rent.price, 85000);
  assert.equal(rent.attributes.notice_days, 90); // commercial leases: longer notice
  const stay = feedItem({ ...base, property_type: 'house', nightly_rate: 9500 }, houses);
  assert.equal(stay.listing_class, 'short_stay');
  assert.equal(stay.price, 9500);
  assert.equal(feedItem({ ...base, status: 'let' }, houses).status, 'let');
});

test('demo company has houses and commercial units, for sale, to let and by the night', async () => {
  const list = (await h.request(MLI, 'GET', '/api/projects')).body;
  assert.deepEqual(list.map((p) => p.kind).sort(), ['apartments', 'commercial', 'houses', 'land']);
  const lanet = (await h.request(MLI, 'GET', '/api/projects/lanet-gardens')).body;
  const byNo = Object.fromEntries(lanet.plots.map((p) => [p.number, p]));
  assert.equal(byNo.H01.property_type, 'house');
  assert.equal(byNo.H04.rent_monthly, 75000);
  assert.equal(byNo.H07.nightly_rate, 9500);
  const plaza = (await h.request(MLI, 'GET', '/api/projects/kenyatta-avenue-plaza')).body;
  assert.deepEqual([...new Set(plaza.plots.map((p) => p.property_type))].sort(), ['office', 'shop']);
});

test('a unit to let or by the night cannot be reserved for sale', async () => {
  for (const id of ['lanet-gardens-H04', 'lanet-gardens-H07']) {
    const r = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: id, months: 0, name: 'Wanjiru (test)', phone: '0712345678' } });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /to let/);
  }
  const ok = await h.request(MLI, 'POST', '/api/reservations', { body: { plotId: 'lanet-gardens-H01', months: 0, name: 'Wanjiru (test)', phone: '0712345678' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('Clik buttons: Commit on land and (after #687) resale houses, Rent on lets, Book by the night', async () => {
  const { syncListings, links } = await import('../src/clik.js');
  // A manual key on the mock Clik for Mlima.
  const r = await h.request(MLI, 'POST', '/api/admin/clik/link', { token: await h.login(MLI, 'owner@mlima.test') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sid = r.body.url.split('/').pop();
  clik.approve(sid);
  await h.request(MLI, 'GET', `/clik/platform/return?session_id=${sid}&status=connected`);
  const tenant = await h.db.get("SELECT * FROM tenants WHERE id = 'mlima'");

  clik.state.propertySale = false; // before #687: Clik can't run a property sale yet
  await syncListings(tenant);
  let l = await links(tenant);
  assert.equal(l['menengai-view-MV001'].action, 'commit');
  assert.equal(l['lanet-gardens-H04'].action, 'rent');
  assert.equal(l['kenyatta-avenue-plaza-O02'].action, 'rent');
  assert.equal(l['lanet-gardens-H07'].action, 'book');
  assert.match(l['lanet-gardens-H07'].url, /\/book\//);
  assert.equal(l['lanet-gardens-H01'], undefined); // no button until Clik gives a commit_url

  clik.state.propertySale = true; // #687 merged: Clik sends commit_url for property_sale
  await syncListings(tenant);
  l = await links(tenant);
  assert.equal(l['lanet-gardens-H01'].action, 'commit');
  assert.equal(l['kenyatta-avenue-plaza-S01'].action, 'commit');

  // The site's brand carries the links for the buttons.
  const brand = (await h.request(MLI, 'GET', '/api/brand')).body;
  assert.deepEqual(brand.clik['lanet-gardens-H07'], l['lanet-gardens-H07']);
});

test('wizard: a houses project from CSV with lets and a nightly unit', async () => {
  const site = { name: 'Baraka Close', location: 'Isinya', county: 'Kajiado', lat: -1.67, lon: 36.84 };
  const r = await h.request(P, 'POST', '/api/platform/preview', { body: { ...site, kind: 'houses', source: 'csv',
    csv: 'number,unit_type,property_type,area_m2,price,rent_monthly,nightly_rate,polygon\nH1,3 bedroom,house,160,9000000,,,\nH2,3 bedroom,house,160,9000000,60000,,\nH3,2 bedroom,,120,7000000,,7000,' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.project.kind, 'houses');
  assert.deepEqual(r.body.plots.map((p) => [p.property_type, p.rent_monthly, p.nightly_rate]), [['house', null, null], ['house', 60000, null], ['house', null, 7000]]);
  const bad = await h.request(P, 'POST', '/api/platform/preview', { body: { ...site, kind: 'commercial', source: 'csv', csv: 'number,property_type,area_m2,price\nS1,castle,50,100000' } });
  assert.equal(bad.status, 400);
  // Land never carries rents.
  const land = await h.request(P, 'POST', '/api/platform/preview', { body: { ...site, kind: 'land', source: 'csv', csv: 'number,area_m2,price,rent_monthly\nB1,465,900000,5000' } });
  assert.equal(land.body.plots[0].rent_monthly, null);
});
