// Shared set-up for the identity tests (decision ID-5): the Clik sandbox simulator, Mlima linked through Kweli
// with its Sign in with Clik client, and helpers that sign in as a browser would. Sign-ins are limited to 20
// requests a minute per address, so the identity tests are split over files (each its own server).
import assert from 'node:assert/strict';
import { startMockClik, signWebhook } from './mock-clik.js';

const SECRET = 'whsec_test_' + 'e'.repeat(24);
export const P = 'kweli.localhost';
export const MLI = 'mlima.localhost';

export async function setup() {
  const clik = await startMockClik({ propertySale: true });
  const { start } = await import('./helpers.js');
  process.env.CLIK_URL = clik.url;
  process.env.CLIK_PLATFORM_KEY = clik.platformKey;
  process.env.CLIK_WEBHOOK_SECRET = SECRET;
  const h = await start();
  clik.setWebhook({ url: `http://${P}:${h.port}/api/clik/webhooks`, connect: '127.0.0.1', secret: SECRET });
  const own = await h.login(MLI, 'owner@mlima.test');
  const drain = async () => {
    for (let i = 0; i < 200 && !clik.events().every((e) => e.delivered !== false); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 150)); // webhooks are delivered over HTTP
    await (await import('../src/clik-webhooks.js')).drain();
  };
  // Link Mlima through Kweli: the link registers its Sign in with Clik client.
  const r = await h.request(MLI, 'POST', '/api/admin/clik/link', { token: own });
  const sid = r.body.url.split('/').pop();
  const biz = clik.approve(sid);
  await h.request(MLI, 'GET', `/clik/platform/return?session_id=${sid}&status=connected`);
  assert.equal((await h.request(MLI, 'GET', '/api/admin/clik/state', { token: own })).body.signIn, true);
  await drain();

  const cookieOf = (res) => (res.headers['set-cookie'] || []).find((c) => c.startsWith('kweli_buyer='))?.split(';')[0];
  const me = (cookie) => h.request(MLI, 'GET', '/api/me', { headers: { Cookie: cookie } });
  /** Follow Sign in with Clik as a browser would, choosing a test person on the simulator's consent page. */
  async function signIn(forWhom, pid) {
    const s = await h.request(MLI, 'GET', `/clik/auth/start?for=${forWhom}&return=/account.html`);
    assert.equal(s.status, 303, JSON.stringify(s.body));
    const tie = s.headers['set-cookie'][0].split(';')[0];
    const authorize = new URL(s.headers.location);
    const consent = await fetch(`${clik.url}/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(authorize.searchParams), pid }) });
    const back = new URL(consent.headers.get('location'));
    return h.request(MLI, 'GET', `${back.pathname}${back.search}`, { headers: { Cookie: tie } });
  }
  async function staffSignIn(pid) {
    const res = await signIn('staff', pid);
    const m = /#handoff=(.+)$/.exec(res.headers.location);
    if (!m) return { error: decodeURIComponent(res.headers.location) };
    return { token: (await h.request(MLI, 'POST', '/api/admin/handoff', { body: { code: m[1] } })).body.token };
  }
  const cusOf = (pid) => [...clik.state.customers.values()].find((c) => c.business === biz && c.pid === pid);
  /** A signed delivery, as Clik sends it. */
  async function deliver(type, cus, occurredAt) {
    const raw = JSON.stringify({ id: 'evt_' + Math.random().toString(16).slice(2).padEnd(12, '0'), type, livemode: false, business: biz, occurred_at: occurredAt, data: { object: 'customer', id: cus } });
    const res = await h.request(P, 'POST', '/api/clik/webhooks', { raw, headers: { 'Clik-Signature': signWebhook(raw, SECRET), 'Content-Type': 'application/json' } });
    assert.equal(res.status, 200);
    await drain();
  }
  const close = async () => {
    await h.close();
    await clik.close();
  };
  return { clik, h, own, biz, drain, cookieOf, me, signIn, staffSignIn, cusOf, deliver, close };
}
