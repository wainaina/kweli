// A company that hasn't paid has no DNS record for its own subdomain, so its site lives on the platform host
// under /s/<slug>/ until the super-admin switches it over. Production-like hostnames (not *.localhost) here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.KWELI_BASE_DOMAIN = 'kweli.example.com';
process.env.KWELI_PLATFORM_HOST = 'kweli.example.com';
process.env.KWELI_TRUST_PROXY = '1';
process.env.KWELI_CLIENT_IP_HEADER = 'do-connecting-ip';
const { start, SUPER } = await import('./helpers.js');

const P = 'kweli.example.com';
let h;
before(async () => (h = await start()));
after(() => h.close());

const owner = { name: 'Amina (test)', email: 'amina@baraka.test', password: 'baraka-pass-123' };
let handoff = '';

test('sign-up sends the new owner to /s/<slug>/ over https, not to a subdomain with no DNS record', async () => {
  const r = await h.request(P, 'POST', '/api/platform/signup', { headers: { 'X-Forwarded-Proto': 'https' }, body: {
    company: { name: 'Baraka Land (test)', slug: 'baraka', phone: '+254 700 000 222', email: 'sales@baraka.test' },
    owner,
    project: { kind: 'land', name: 'Baraka Gardens', location: 'Isinya', county: 'Kajiado', lat: -1.67, lon: 36.84, rows: 2, perRow: 4, price: 900000 },
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.site, `https://kweli.example.com:${h.port}/s/baraka`);
  assert.ok(r.body.admin.startsWith(`${r.body.site}/admin.html#handoff=`), r.body.admin);
  handoff = r.body.admin.split('#handoff=')[1];
  // The subdomain isn't served yet: it has no DNS record until the company pays.
  assert.equal((await h.request('baraka.kweli.example.com', 'GET', '/api/brand')).status, 404);
});

test('the site and the staff area work under /s/<slug>/; asset and API calls follow the page', async () => {
  assert.equal((await h.request(P, 'GET', '/s/baraka')).headers.location, '/s/baraka/');
  const home = await h.request(P, 'GET', '/s/baraka/');
  assert.equal(home.status, 200);
  assert.match(home.headers['set-cookie']?.join(';') || '', /kweli_site=baraka/);
  assert.equal((await h.request(P, 'GET', '/s/baraka/api/brand')).body.companyName, 'Baraka Land (test)');
  // The page asks for /api/… without the prefix: the Referer names the company.
  const page = { Referer: `http://${P}:${h.port}/s/baraka/admin.html` };
  assert.equal((await h.request(P, 'GET', '/api/brand', { headers: page })).body.companyName, 'Baraka Land (test)');
  // …or, without a Referer, the cookie set by the page.
  assert.equal((await h.request(P, 'GET', '/api/brand', { headers: { Cookie: 'kweli_site=baraka' } })).body.companyName, 'Baraka Land (test)');
  // The one-use handoff signs the owner in there.
  const s = await h.request(P, 'POST', '/api/admin/handoff', { headers: page, body: { code: handoff } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal((await h.request(P, 'GET', '/api/admin/pipeline', { headers: page, token: s.body.token })).status, 200);
  // A link to /admin.html from one of its pages opens at its own address.
  const nav = await h.request(P, 'GET', '/admin.html', { headers: { ...page, 'Sec-Fetch-Mode': 'navigate' } });
  assert.equal(nav.status, 302);
  assert.equal(nav.headers.location, '/s/baraka/admin.html');
});

test('the platform keeps its own pages, whatever cookie or page a request comes from', async () => {
  const cookie = { Cookie: 'kweli_site=baraka', Referer: `http://${P}:${h.port}/s/baraka/` };
  assert.equal((await h.request(P, 'GET', '/', { headers: { Cookie: 'kweli_site=baraka' } })).headers.location, '/start.html');
  assert.equal((await h.request(P, 'GET', '/start.html', { headers: cookie })).status, 200);
  assert.equal((await h.request(P, 'GET', '/api/platform/slug?slug=new-co', { headers: cookie })).status, 200);
  assert.equal((await h.request(P, 'GET', '/api/super/tenants', { headers: cookie })).status, 401);
  // …and a company's address can't reach platform pages.
  assert.equal((await h.request(P, 'GET', '/s/baraka/super.html')).status, 404);
  assert.equal((await h.request(P, 'GET', '/s/baraka/api/platform/slug?slug=x')).status, 404);
  assert.equal((await h.request(P, 'GET', '/s/nobody/')).status, 404);
});

test('once paid and its DNS record exists, the super-admin moves a company to its own subdomain', async () => {
  const auth = { Authorization: `Bearer ${SUPER}` };
  const row = (await h.request(P, 'GET', '/api/super/tenants', { headers: auth })).body.find((r) => r.id === 'baraka');
  assert.equal(row.subdomain_live, false);
  // Not before Clik has verified the business.
  const early = await h.request(P, 'POST', '/api/super/tenants/baraka/subdomain', { headers: auth, body: { live: true } });
  assert.equal(early.status, 400);
  assert.match(early.body.error, /not verified/);
  await (await import('../src/billing.js')).markVerified('baraka');
  const on = await h.request(P, 'POST', '/api/super/tenants/baraka/subdomain', { headers: auth, body: { live: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal((await h.request('baraka.kweli.example.com', 'GET', '/api/brand')).body.companyName, 'Baraka Land (test)');
  // The old address forwards to the new one.
  const old = await h.request(P, 'GET', '/s/baraka/admin.html?x=1');
  assert.equal(old.status, 301);
  assert.equal(old.headers.location, 'https://baraka.kweli.example.com/admin.html?x=1');
  // A cookie or page from before no longer takes over platform requests.
  assert.equal((await h.request(P, 'GET', '/api/brand', { headers: { Cookie: 'kweli_site=baraka' } })).status, 404);
});

test('behind the proxy, visitors are told apart by their own address, not the proxy\'s', async () => {
  // The slug check allows 60 a minute per visitor: one visitor using it up leaves another unaffected.
  const ask = (ip) => h.request(P, 'GET', '/api/platform/slug?slug=abc', { headers: { 'do-connecting-ip': ip } });
  for (let i = 0; i < 60; i++) await ask('203.0.113.7');
  assert.equal((await ask('203.0.113.7')).status, 429);
  assert.equal((await ask('198.51.100.9')).status, 200);
});
