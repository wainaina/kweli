// npm run demo:setup (with `npm run demo` running): link both demo companies to the Clik sandbox and play a
// few deals into place, so the demo opens on a live pipeline. Safe to run again: it skips what is done.
//
//   Mlima Estates (test):   a house sale at the deposit stage (with chat), a lease waiting on the landlord,
//                           a stay booked and paid, a plot a buyer just committed to.
//   Savanna Homes (test):   linked, listings synced, an apartment sale with its terms under review.
// All people are the simulator's test customers; nothing is paid.
import http from 'node:http';
import crypto from 'node:crypto';

const KWELI = Number(process.env.DEMO_KWELI_PORT || 4300);
const CLIK = `http://clik.localhost:${Number(process.env.DEMO_CLIK_PORT || 4400)}`;
const PW_FILE = new URL('../data/demo/staff-password', import.meta.url);
const PASSWORD = process.env.DEMO_STAFF_PASSWORD || (await import('node:fs')).readFileSync(PW_FILE, 'utf8').trim();

/** A request to Kweli as a browser on <host> would make it. */
function kweli(host, method, path, { body, token } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: KWELI, method, path, headers: {
      Host: `${host}:${KWELI}`, ...(data && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...(token && { Authorization: `Bearer ${token}` }),
    } }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        let parsed = buf;
        try { parsed = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, body: parsed, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}
const form = (path, fields) => fetch(`${CLIK}${path}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
const simState = () => fetch(`${CLIK}/sim/api/state`).then((r) => r.json());
const act = (deal, action, body = {}) => fetch(`${CLIK}/sim/api/deals/${deal}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

async function link(slug) {
  const host = `${slug}.localhost`;
  const login = await kweli(host, 'POST', '/api/admin/login', { body: { email: `owner@${slug}.test`, password: PASSWORD } });
  if (login.status !== 200) throw new Error(`Sign-in as owner@${slug}.test failed (${login.status}). Is \`npm run demo\` running?`);
  const token = login.body.token;
  const state = (await kweli(host, 'GET', '/api/admin/clik/state', { token })).body;
  if (state.state !== 'connected') {
    const start = await kweli(host, 'POST', '/api/admin/clik/link', { token });
    if (start.status !== 200) throw new Error(`Link ${slug}: ${JSON.stringify(start.body)}`);
    const back = new URL((await form(new URL(start.body.url).pathname, { decision: 'approve' })).headers.get('location'));
    await kweli(host, 'GET', `${back.pathname}${back.search}`);
    console.log(`${slug}: connected to the Clik sandbox`);
  } else console.log(`${slug}: already connected`);
  await kweli(host, 'POST', '/api/admin/clik/sync', { token });
  // A staff member who signs in with Clik (their Clik email matches): the demo's way into the staff area.
  const staff = { mlima: ['Njeri Mwangi (test)', 'njeri@mlima.test'], savanna: ['Baraka Mutua (test)', 'baraka@savanna.test'] }[slug];
  const added = await kweli(host, 'POST', '/api/admin/staff', { token, body: { name: staff[0], email: staff[1], role: 'owner', password: crypto.randomBytes(18).toString('base64url') } });
  if (added.status === 200) console.log(`${slug}: ${staff[1]} can sign in with Clik`);
  return token;
}

const listing = (s, ext) => s.listings.map(([, l]) => l).find((l) => l.external_id === ext);
/** A test customer commits (or books) on the simulator's page, as a buyer would; returns the deal. */
async function commit(ext, pid, extra = {}) {
  const l = listing(await simState(), ext);
  if (!l) throw new Error(`No listing ${ext} on the sandbox`);
  const where = (await form(`/${l.book_url ? 'book' : 'commit'}/${l.id}`, { pid, ...extra })).headers.get('location');
  const id = where.match(/deal_[0-9a-f]{24}/)[0];
  const d = (await simState()).deals.find(([k]) => k === id)[1].view;
  return { id, fresh: d.state === 'draft' && d.terms_version === 1 && !d.approvals.parties.some((p) => p.approved) };
}

const mli = await link('mlima');
const sav = await link('savanna');
await sleep(500);

// Mlima: a house sale running, at the deposit stage, with a chat.
const house = await commit('lanet-gardens-H03', 'p1');
if (house.fresh) {
  await act(house.id, 'message', { text: 'Habari! Is H03 still available? I would like to buy it. (test)', from: 'customer' });
  await act(house.id, 'approve', { side: 'customer' });
  await act(house.id, 'approve', { side: 'business' });
  await act(house.id, 'advance'); // title search: clear
  await act(house.id, 'advance'); // sale agreement
  await act(house.id, 'document', { title: 'Signed sale agreement (test)' });
}
// A lease: the tenant agreed, the landlord's turn.
const lease = await commit('lanet-gardens-H04', 'p2', { start_date: day(14) });
if (lease.fresh) {
  await act(lease.id, 'approve', { side: 'customer' });
  await act(lease.id, 'message', { text: 'I have agreed the lease. Can I move in on the 1st? (test)', from: 'customer' });
}
// A stay, booked and paid.
const stay = await commit('lanet-gardens-H07', 'p3', { check_in: day(10), check_out: day(13), guests: '2' });
if (stay.fresh) {
  await act(stay.id, 'approve', { side: 'customer' });
  await act(stay.id, 'approve', { side: 'business' });
  await act(stay.id, 'pay');
}
// A plot a buyer just committed to.
const plot = await commit('menengai-view-MV006', 'p4');
if (plot.fresh) await act(plot.id, 'message', { text: 'Can I see the beacons before I agree? (test)', from: 'customer' });

// Savanna: an apartment sale with new terms under review.
const flat = await commit('jacaranda-court-1D', 'p1');
if (flat.fresh) {
  await act(flat.id, 'propose', { price: 17_600_000, by: 'customer' });
}

await sleep(1500); // let the webhooks land
const pipe = (await kweli('mlima.localhost', 'GET', '/api/admin/pipeline', { token: mli })).body;
const onClik = pipe.deals.filter((d) => /^CK/.test(d.ref)).length;
console.log(`Mlima: ${onClik} Clik deals in the pipeline. Savanna token ok: ${Boolean(sav)}.`);
console.log(`Open http://mlima.localhost:${KWELI}/admin.html (owner@mlima.test), the buyer view at http://mlima.localhost:${KWELI}/account.html (Sign in with Clik), and ${CLIK}/sim.`);
