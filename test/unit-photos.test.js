// A unit's own photos: the company's uploaded pictures only, up to 20, on the unit's page (cover and
// gallery), in the buyer's panel, and sent to Clik as listing media when the site is public.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const MLI = 'mlima.localhost';
const SAV = 'savanna.localhost';
let h, own, sales, unit, project;

// The smallest bytes that pass as a JPEG; each call differs so each is its own file.
let n = 0;
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`kweli test photo ${n++}`), Buffer.from([0xff, 0xd9])]);
const upload = async (host, token, buf = jpeg(), type = 'image/jpeg') =>
  h.request(host, 'POST', '/api/admin/media', { token, raw: buf, headers: { 'Content-Type': type, 'Content-Length': buf.length } });

before(async () => {
  const helpers = await import('./helpers.js');
  h = await helpers.start();
  own = await h.login(MLI, 'owner@mlima.test');
  sales = await h.login(MLI, 'sales@mlima.test');
  const stock = (await h.request(MLI, 'GET', '/api/admin/stock', { token: own })).body;
  project = stock.find((p) => p.units.some((u) => u.status === 'available'));
  unit = project.units.find((u) => u.status === 'available');
});
after(() => h.close());
const patch = (body, token = own) => h.request(MLI, 'PATCH', `/api/admin/units/${unit.id}`, { token, body });

test('owners add the company\'s own photos to a unit; others are refused', async () => {
  const a = (await upload(MLI, own)).body;
  const b = (await upload(MLI, own)).body;
  assert.match(a.url, /^\/media\/mlima\/[0-9a-f]{32}\.jpg$/);
  assert.equal((await patch({ photos: [{ url: a.url }] }, sales)).status, 403);

  const r = await patch({ photos: [{ url: a.url, caption: '  Front   of the house (test) ' }, { url: b.url, caption: 'Kitchen (test)' }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.changed.photos, { from: '0 photos', to: '2 photos' });

  const pub = (await h.request(MLI, 'GET', `/api/projects/${project.id}`)).body.plots.find((x) => x.id === unit.id);
  assert.deepEqual(pub.photos, [{ url: a.url, caption: 'Front of the house (test)' }, { url: b.url, caption: 'Kitchen (test)' }]);
  assert.equal((await h.request(MLI, 'GET', `/api/units/${unit.id}`)).body.photos.length, 2);

  // Its page leads with the first photo and shows the rest.
  const page = (await h.request(MLI, 'GET', `/p/${project.id}/${encodeURIComponent(unit.number)}`)).body;
  assert.match(page, new RegExp(`og:image" content="[^"]*${a.url.replace(/\//g, '\\/')}`));
  assert.match(page, /class="l-gallery"/);
  assert.ok(page.includes(b.url));
});

test('photos must be the company\'s own JPEG, PNG or WebP, at most 20, each once', async () => {
  const sav = await h.login(SAV, 'owner@savanna.test');
  const theirs = (await upload(SAV, sav)).body;
  assert.match((await patch({ photos: [{ url: theirs.url }] })).body.error, /one you uploaded/);
  assert.match((await patch({ photos: [{ url: 'https://example.com/x.jpg' }] })).body.error, /one you uploaded/);
  const svg = (await upload(MLI, own, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image/svg+xml')).body;
  assert.match((await patch({ photos: [{ url: svg.url }] })).body.error, /JPEG, PNG or WebP/);
  const one = (await upload(MLI, own)).body;
  assert.match((await patch({ photos: [{ url: one.url }, { url: one.url }] })).body.error, /twice/);
  assert.match((await patch({ photos: Array.from({ length: 21 }, () => ({ url: one.url })) })).body.error, /Up to 20/);
  assert.match((await patch({ photos: 'nope' })).body.error, /list/);
});

test('Clik gets the photos as listing media only when the site is public', async () => {
  const { feedItem } = await import('../src/clik.js');
  const plot = { id: 'p1', number: 'H1', price: 5000000, status: 'available', area_m2: 200, unit_type: 'House', property_type: 'house',
    photos: JSON.stringify([{ url: '/media/mlima/0123456789abcdef0123456789abcdef.jpg', caption: 'Front (test)' }, { url: 'https://cdn.example.com/mlima/x.jpg', caption: '' }]) };
  const proj = { id: 'pr', name: 'Test (test)', kind: 'houses', county: 'Kajiado', location: 'Kitengela' };
  const pub = feedItem(plot, proj, { url: 'https://homes.example.co.ke', public: true }, { live: true });
  const photos = pub.media.filter((m) => m.kind === 'photo');
  assert.deepEqual(photos, [
    { url: 'https://homes.example.co.ke/media/mlima/0123456789abcdef0123456789abcdef.jpg', kind: 'photo', caption: 'Front (test)' },
    { url: 'https://cdn.example.com/mlima/x.jpg', kind: 'photo' },
  ]);
  const local = feedItem(plot, proj, { url: 'http://mlima.localhost:4300', public: false }, { live: false });
  assert.equal(local.media, undefined);
  // A bucket on plain http is skipped: Clik only fetches over https.
  const http = feedItem({ ...plot, photos: JSON.stringify([{ url: 'http://bucket.example.com/mlima/y.jpg' }]) }, proj, { url: 'https://homes.example.co.ke', public: true }, { live: true });
  assert.deepEqual(http.media.filter((m) => m.kind === 'photo'), []);
});

test('a photo a unit shows can\'t be deleted until it is taken off', async () => {
  const url = (await upload(MLI, own)).body.url;
  await patch({ photos: [{ url }] });
  const file = url.split('/').pop();
  const del = await h.request(MLI, 'DELETE', `/api/admin/media/${file}`, { token: own });
  assert.equal(del.status, 400);
  assert.match(del.body.error, new RegExp(`Unit ${unit.number}`));
  await patch({ photos: [] });
  assert.equal((await h.request(MLI, 'DELETE', `/api/admin/media/${file}`, { token: own })).status, 200);
});
