// The wizard's place search goes through Kweli (one request a second, cached, an identifying User-Agent),
// only on the platform host. A stand-in for Nominatim answers here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const seen = [];
const nominatim = http.createServer((req, res) => {
  seen.push({ url: req.url, agent: req.headers['user-agent'] });
  const u = new URL(req.url, 'http://x');
  res.setHeader('Content-Type', 'application/json');
  if (u.pathname === '/search') {
    return res.end(JSON.stringify(u.searchParams.get('q') === 'broken' ? 'nope' : [{ display_name: 'Isinya, Kajiado County, Kenya', lat: '-1.6712345', lon: '36.8412345',
      address: { road: 'Isinya Road', town: 'Isinya', county: 'Kajiado East', state: 'Kajiado County', country_code: 'ke' } }]));
  }
  if (u.pathname === '/reverse') return res.end(JSON.stringify({ display_name: 'Kitengela, Kajiado County, Kenya', address: { suburb: 'Kitengela', state: 'Kajiado County', country_code: 'ke' } }));
  res.statusCode = 404;
  res.end('{}');
});
await new Promise((r) => nominatim.listen(0, '127.0.0.1', r));
process.env.GEOCODER_URL = `http://127.0.0.1:${nominatim.address().port}`;
process.env.GEOCODER_SPACING_MS = '0';
const { start } = await import('./helpers.js');

const P = 'kweli.localhost';
let h;
before(async () => (h = await start()));
after(async () => (await h.close(), nominatim.close()));

test('a place name finds the site, with its area and county filled in', async () => {
  const r = await h.request(P, 'GET', '/api/platform/geocode?q=Isinya');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body[0], { name: 'Isinya, Kajiado County, Kenya', lon: 36.841235, lat: -1.671234, location: 'Isinya Road, Isinya', county: 'Kajiado', country: 'KE' });
  assert.match(seen.at(-1).agent, /^Kweli\//);
  // The same search again comes from the cache.
  const before = seen.length;
  await h.request(P, 'GET', '/api/platform/geocode?q=Isinya');
  assert.equal(seen.length, before);
});

test('pasted coordinates or a maps link go straight to the pin, named by a reverse lookup', async () => {
  for (const q of ['-1.4512, 36.9781', 'https://www.google.com/maps/place/x/@-1.4512,36.9781,17z']) {
    const r = await h.request(P, 'GET', `/api/platform/geocode?q=${encodeURIComponent(q)}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.length, 1);
    assert.deepEqual([r.body[0].lon, r.body[0].lat, r.body[0].location, r.body[0].county], [36.9781, -1.4512, 'Kitengela', 'Kajiado']);
  }
  assert.equal((await h.request(P, 'GET', '/api/platform/reverse?lon=36.84&lat=-1.67')).body.county, 'Kajiado');
  assert.equal((await h.request(P, 'GET', '/api/platform/reverse?lon=abc&lat=-1.67')).status, 400);
});

test('short or odd queries are harmless, and the search only answers on the platform host', async () => {
  assert.deepEqual((await h.request(P, 'GET', '/api/platform/geocode?q=ab')).body, []);
  assert.deepEqual((await h.request(P, 'GET', '/api/platform/geocode?q=broken')).body, []);
  assert.equal((await h.request('savanna.localhost', 'GET', '/api/platform/geocode?q=Isinya')).status, 404);
});
