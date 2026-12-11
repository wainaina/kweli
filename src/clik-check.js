// What the Clik that CLIK_URL points at can do for Kweli right now, feature by feature.
// Read-only: every probe is a GET. No key or secret is ever returned, only what Clik answered.
// Kweli switches each feature on by itself once its probe passes; this says which and why not.
import { baseUrl } from './clik.js';

const KEY = /^clik_(test|live)_[A-Za-z0-9_-]{8,200}$/;

async function get(path, key) {
  try {
    const res = await fetch(baseUrl() + path, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json, retryAfter: res.headers.get('retry-after') };
  } catch (e) {
    return { status: 0, json: null, error: e.name === 'TimeoutError' ? 'no answer in 15 s' : 'unreachable' };
  }
}
const errType = (r) => r.json?.error?.type || r.json?.error || '';

/**
 * @param {{ businessKey?: string, platformKey?: string }} keys
 * @returns {Promise<{ clik: string, checkedAt: string, features: { id: string, label: string, state: 'live'|'waiting'|'missing', detail: string, needs?: string }[] }>}
 */
export async function check({ businessKey = '', platformKey = String(process.env.CLIK_PLATFORM_KEY || '') } = {}) {
  const host = baseUrl() ? new URL(baseUrl()).host : '';
  const features = [];
  const add = (id, label, state, detail, needs) => features.push({ id, label, state, detail, ...(needs && { needs }) });
  if (!baseUrl()) {
    add('clik', 'Clik', 'waiting', 'CLIK_URL is not set.', 'Set CLIK_URL.');
    return { clik: '', checkedAt: new Date().toISOString(), features };
  }
  const biz = KEY.test(businessKey) ? businessKey : '';
  const plat = KEY.test(platformKey) ? platformKey : '';

  // Business-key features: listing sync, deals (Commit/Rent/Book, offers, timeline), chat.
  if (!biz) {
    for (const [id, label] of [['listings', 'Listing sync'], ['deals', 'Deals, offers and timeline'], ['chat', 'Deal chat']]) add(id, label, 'waiting', 'No company has a Clik key here yet.', 'Connect a company (or set CLIK_API_KEY).');
  } else {
    const l = await get('/api/v1/listings?limit=1', biz);
    add('listings', 'Listing sync', l.status === 200 ? 'live' : 'waiting', l.status === 200 ? 'Clik answers the listings API.' : `Listings API: ${l.status || l.error} ${errType(l)}`.trim());
    // Kweli reads deals per listing (GET /api/v1/listings/:id/deals); Clik has no list of all deals.
    const lid = l.json?.data?.[0]?.id;
    const d = lid ? await get(`/api/v1/listings/${encodeURIComponent(lid)}/deals?limit=5`, biz) : { status: 0, error: 'no listing to read deals from' };
    add('deals', 'Deals, offers and timeline', d.status === 200 ? 'live' : 'waiting', d.status === 200 ? 'Clik answers the deals API.' : `Deals API: ${d.status || d.error} ${errType(d)}`.trim());
    const first = d.json?.data?.[0]?.id;
    if (first) {
      const m = await get(`/api/v1/deals/${encodeURIComponent(first)}/messages?limit=1`, biz);
      add('chat', 'Deal chat', m.status === 200 ? 'live' : 'waiting', m.status === 200 ? 'Clik answers the deal messages API.' : `Messages API: ${m.status || m.error} ${errType(m)}`.trim());
    } else {
      add('chat', 'Deal chat', d.status === 200 ? 'live' : 'waiting', d.status === 200 ? 'Same key and API as deals; no deal yet to read messages from.' : 'Needs the deals API.');
    }
    add('money', 'Payments in deals', 'missing', 'Shown, never taken: staged money is off on Clik (staged_money_enabled), so deals stay drafts until Clik turns it on.', 'Clik: staged_money_enabled for the business.');
  }

  // Platform features: Connect your business to Clik, status, usage.
  if (!plat) {
    add('platform', 'Connect your business to Clik', 'waiting', 'No platform key (CLIK_PLATFORM_KEY). Owners paste a Clik test key instead.',
      "Clik ops marks Kweli's Clik account as a platform (ops console, Build · Platforms); then make a key with the platform:manage scope on that account and set CLIK_PLATFORM_KEY.");
    add('usage', 'Clik usage per company', 'waiting', 'Needs the platform key.', 'As above.');
  } else {
    const b = await get('/api/v1/platform/businesses?limit=1', plat);
    const t = errType(b);
    add('platform', 'Connect your business to Clik', b.status === 200 ? 'live' : 'waiting',
      b.status === 200 ? 'Clik answers the platform API with Kweli\'s key.' : `Platform API: ${b.status || b.error} ${t}`.trim(),
      t === 'not_a_platform' ? "Clik ops marks Kweli's account as a platform." : t === 'insufficient_scope' ? 'The key needs the platform:manage scope.' : undefined);
    const u = await get('/api/v1/platform/usage', plat);
    add('usage', 'Clik usage per company', u.status === 200 ? 'live' : 'waiting', u.status === 200 ? 'Clik answers the usage API.' : `Usage API: ${u.status || u.error} ${errType(u)}`.trim());
  }

  // Sign in with Clik (OIDC): discovery is public.
  const o = await get('/.well-known/openid-configuration');
  const trim = (s) => String(s || '').replace(/\/+$/, '');
  if (o.status === 200 && o.json?.authorization_endpoint && trim(o.json.issuer) === trim(baseUrl())) {
    add('signin', 'Sign in with Clik', 'live', 'Clik publishes its OpenID Connect discovery document.');
  } else {
    const notConfigured = (o.status === 503 || o.status === 504) && o.retryAfter;
    add('signin', 'Sign in with Clik', 'waiting',
      notConfigured ? 'Clik answers "not configured": it has no signing key yet.' : `Discovery: ${o.status || o.error}${o.status === 200 ? ' (issuer does not match CLIK_URL)' : ''}`,
      notConfigured ? 'Clik sets CLIK_OIDC_SIGNING_KEY (an EC P-256 PKCS#8 key) on its server.' : undefined);
  }

  // Things Kweli asked Clik for (docs/clik-integration.md, "What Kweli needs from Clik next"). Probed where a GET can tell.
  const w = plat || biz ? await get('/api/v1/webhook-endpoints', plat || biz) : { status: 0 };
  add('webhook-endpoints', 'Webhook endpoints set up by API', w.status === 200 ? 'live' : 'missing',
    w.status === 200 ? 'Clik answers GET /api/v1/webhook-endpoints.' : 'Not in Clik yet: Kweli\'s endpoint is set up by hand on Clik.', w.status === 200 ? undefined : 'Clik gap 5.');
  for (const [id, label, gap] of [
    ['media', 'Listing photos on Clik', 1], ['return-url', 'Back to Kweli after Commit/Book', 2], ['timeline-events', 'Stage and document events', 3],
    ['chat-text', 'Chat text in webhooks, attachments', 4], ['business-status', 'Business disconnected/suspended event', 6], ['customer-events', 'customer.* events for platforms', 7],
  ]) add(id, label, 'missing', 'Not in Clik yet; Kweli works around it.', `Clik gap ${gap} (docs/clik-integration.md).`);

  return { clik: host, checkedAt: new Date().toISOString(), features };
}
