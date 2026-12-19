// "Connect your business to Clik": Kweli as a Clik platform partner (Clik PR #686, /developers/platforms).
//
// Kweli's own Clik account is marked a platform by Clik ops, and Kweli holds a key on it with the
// `platform:manage` scope (CLIK_PLATFORM_KEY). That key manages links only; it reads no business data.
//
//   1. POST /api/v1/platform/link-sessions  { external_id: <tenant slug>, business_name, contact_email, return_url }
//        → { id: 'pls_…', url, status: 'open', expires_at, livemode }   (link works for 60 minutes)
//   2. The owner approves on Clik and comes back to return_url?session_id=…&status=connected|cancelled.
//      We never trust that query string: we read the session.
//   3. GET /api/v1/platform/link-sessions/:id → { status, business: 'biz_…', api_key, key_prefix }
//        api_key is present ONLY on the first read after approval. We encrypt and store it at once.
//        If that read is lost (crash, timeout), later reads never return it: we call
//   4. POST /api/v1/platform/businesses/:biz/rotate-key → { business, api_key, key_prefix } (old key stops).
//   5. Manage: GET /api/v1/platform/businesses[?status&limit&starting_after], GET …/:biz,
//      POST …/:biz/{suspend|resume|revoke}. Errors: { error: { type, message } }.
//
// Until CLIK_PLATFORM_KEY is set, available() is false and owners can still paste a test key by hand.
import { db } from './db.js';
import * as secrets from './secrets.js';
import { baseUrl } from './clik.js';
import { SalesError } from './sales.js';
import * as billing from './billing.js';

const platformKey = () => String(process.env.CLIK_PLATFORM_KEY || '');
export const GRANTABLE = ['listings:read', 'listings:write', 'deals:read', 'deals:write', 'chat:read', 'chat:write', 'customers:connect', 'customers:read'];
// Ask for identity:sign_in unless switched off (live Clik before #692 refuses the scope as invalid).
const signInWanted = () => process.env.CLIK_SIGN_IN !== 'off';
export const available = () => Boolean(baseUrl() && /^clik_(test|live)_/.test(platformKey()));
const BIZ = /^biz_[0-9a-f]{24}$/;
const PLS = /^pls_[0-9a-f]{32}$/;
const KEY = /^clik_(test|live)_[A-Za-z0-9_-]{8,200}$/;

// Clik's error types, in words for a Kweli owner or operator.
const WORDS = {
  not_a_platform: "Kweli isn't set up as a Clik platform yet. Kweli support needs to finish this with Clik.",
  platform_suspended: 'Kweli is suspended on Clik. Contact Kweli support.',
  live_not_enabled: 'Live connections are not enabled yet. Connect in test mode for now.',
  insufficient_scope: "Kweli's Clik platform key is missing the platform:manage scope.",
  key_revoked: 'The business owner disconnected Kweli on Clik. Connect again to approve it.',
  revoked: 'This business was disconnected from Kweli on Clik. Connect again to approve it.',
  not_active: 'This business is suspended on Clik.',
  already_connected: 'This business is already connected to Kweli on Clik. Disconnect it first to connect again.',
};

async function call(method, path, body) {
  if (!available()) throw new SalesError('Connecting to Clik in one click is not switched on yet. Paste a Clik test key for now.', 501);
  const res = await fetch(baseUrl() + path, {
    method,
    headers: { Authorization: `Bearer ${platformKey()}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const type = json?.error?.type || '';
    const err = new SalesError(`Clik: ${WORDS[type] || json?.error?.message || `HTTP ${res.status}`}`, res.status >= 500 ? 502 : res.status === 404 ? 404 : 400);
    err.clikType = type;
    err.clikStatus = res.status;
    err.events = json?.error?.events || json?.events || [];
    throw err;
  }
  return json;
}
/** The platform key's own calls, for the other platform modules (webhook endpoints). */
export const platformCall = call;

/** Store a business key Clik handed us (encrypted, bound to the tenant). */
async function storeKey(tenantId, business, apiKey) {
  if (!KEY.test(String(apiKey || ''))) throw new SalesError('Clik returned no usable key', 502);
  // A business belongs to one company here: a stale link elsewhere (revoked, re-linked) lets go of it.
  // Its sign-in client goes too: Clik's events for that business no longer reach the old company (identity ID-5).
  await db.run("UPDATE tenants SET clik_business = '', oidc_client_id = '', oidc_redirects = '[]' WHERE clik_business = ? AND id <> ?", [business, tenantId]);
  // Linked to a different Clik business than before: its old Sign in with Clik client doesn't belong to this one.
  await db.run("UPDATE tenants SET oidc_client_id = '', oidc_redirects = '[]' WHERE id = ? AND clik_business <> '' AND clik_business <> ?", [tenantId, business]);
  await db.run("UPDATE tenants SET clik_key_enc = ?, clik_link = 'platform', clik_business = ?, clik_link_session = '' WHERE id = ?",
    [secrets.seal(tenantId, apiKey), business, tenantId]);
}

/** Start linking a tenant's business. Returns the Clik URL the owner approves the link on. */
export async function startLink(tenant, { returnUrl, contactEmail }) {
  let s;
  try {
    s = await call('POST', '/api/v1/platform/link-sessions', {
    external_id: tenant.id, business_name: tenant.name, ...(contactEmail && { contact_email: contactEmail }), return_url: returnUrl,
    // Everything a platform may hold, and Sign in with Clik (#692: opt-in, so it must be named).
    scopes: [...GRANTABLE, ...(signInWanted() ? ['identity:sign_in'] : [])],
    });
  } catch (e) {
    if (e.clikType !== 'already_connected') throw e;
    return existingLink(tenant);
  }
  if (!PLS.test(String(s.id || '')) || !/^https?:\/\//.test(String(s.url || ''))) throw new SalesError('Clik returned an unexpected link session', 502);
  await db.run('UPDATE tenants SET clik_link_session = ? WHERE id = ?', [s.id, tenant.id]);
  return { id: s.id, url: s.url, expiresAt: s.expires_at };
}

/**
 * Clik says this company is already linked to Kweli: show that connection rather than a new session.
 * If Kweli no longer holds its key (lost, or linked from another copy of Kweli), ask Clik for a new one.
 */
async function existingLink(tenant) {
  const b = (await listBusinesses()).find((x) => x.external_id === tenant.id && x.status !== 'revoked');
  if (!b) throw new SalesError(`Clik: ${WORDS.already_connected}`, 409);
  if (tenant.clik_business === b.id && tenant.clik_link === 'platform' && tenant.clik_key_enc) return { connected: true, business: b.id, status: b.status };
  const r = await call('POST', `/api/v1/platform/businesses/${b.id}/rotate-key`);
  await storeKey(tenant.id, r.business || b.id, r.api_key);
  await db.run("UPDATE tenants SET clik_biz_status = ?, clik_revoked_by = '', clik_biz_checked_at = now() WHERE id = ?", [b.status, tenant.id]);
  return { connected: true, business: b.id, status: b.status, recovered: true };
}

/**
 * Read the tenant's open link session. On the first read after approval Clik includes the key once;
 * if we already lost that read, rotate the key to get a new one.
 */
export async function completeLink(tenant) {
  const sid = tenant.clik_link_session;
  if (!sid) return { status: tenant.clik_link === 'platform' ? 'completed' : 'none' };
  const s = await call('GET', `/api/v1/platform/link-sessions/${encodeURIComponent(sid)}`);
  if (s.status === 'open') return { status: 'open' };
  if (s.status !== 'completed') {
    await db.run("UPDATE tenants SET clik_link_session = '' WHERE id = ? AND clik_link_session = ?", [tenant.id, sid]);
    return { status: s.status };
  }
  if (!BIZ.test(String(s.business || ''))) throw new SalesError('Clik returned an unexpected business id', 502);
  // Two completions at once (the return link and the Check button): only one may store or rotate a key.
  const mine = await db.get("UPDATE tenants SET clik_link_session = '' WHERE id = ? AND clik_link_session = ? RETURNING id", [tenant.id, sid]);
  if (!mine) return { status: 'completed', business: s.business };
  if (s.api_key) {
    await storeKey(tenant.id, s.business, s.api_key);
    return { status: 'completed', business: s.business };
  }
  // Completed without a key: either Clik hasn't minted it yet (platform suspended, link not active, live not
  // enabled, business not verified) or the one-time key was read and lost. Ask for a new one; if Clik
  // can't give one yet, keep the session so a later look can still collect the key.
  let r;
  try {
    r = await call('POST', `/api/v1/platform/businesses/${s.business}/rotate-key`);
  } catch (e) {
    if (['key_revoked', 'not_active', 'platform_suspended', 'live_not_enabled', 'revoked'].includes(e.clikType)) {
      await db.run("UPDATE tenants SET clik_link_session = ? WHERE id = ? AND clik_link_session = ''", [sid, tenant.id]);
      return { status: 'open', waitingFor: e.clikType };
    }
    throw e;
  }
  await storeKey(tenant.id, r.business || s.business, r.api_key);
  return { status: 'completed', business: s.business, rotated: true };
}

const bizOf = (tenant) => {
  if (!BIZ.test(String(tenant.clik_business || ''))) throw new SalesError('This company is not linked to Clik through Kweli', 404);
  return tenant.clik_business;
};

/** New key for a linked business (the old one stops at once). */
export async function rotateKey(tenant) {
  const r = await call('POST', `/api/v1/platform/businesses/${bizOf(tenant)}/rotate-key`);
  await storeKey(tenant.id, r.business || tenant.clik_business, r.api_key);
  return { business: tenant.clik_business, keyPrefix: r.key_prefix };
}

export const getBusiness = (tenant) => call('GET', `/api/v1/platform/businesses/${bizOf(tenant)}`);

/** suspend | resume | revoke the tenant's business link on Clik. */
export async function setBusinessStatus(tenant, action) {
  if (!['suspend', 'resume', 'revoke'].includes(action)) throw new SalesError('Unknown action');
  const r = await call('POST', `/api/v1/platform/businesses/${bizOf(tenant)}/${action}`);
  if (action === 'revoke') await db.run("UPDATE tenants SET clik_key_enc = '', clik_link = 'none', clik_business = '', oidc_client_id = '', oidc_redirects = '[]' WHERE id = ?", [tenant.id]);
  return r;
}

/** The tenant's link as Clik sees it now; also remembered on the tenant (suspended or revoked by the owner, say). */
export async function refreshBusiness(tenant) {
  if (!BIZ.test(String(tenant.clik_business || '')) || !available()) return null;
  const started = new Date();
  const b = await call('GET', `/api/v1/platform/businesses/${tenant.clik_business}`);
  // Only if nothing newer was learnt meanwhile (a slow read must not undo a later one).
  const w = await db.get('UPDATE tenants SET clik_biz_status = ?, clik_revoked_by = ?, clik_biz_checked_at = now() WHERE id = ? AND (clik_biz_checked_at IS NULL OR clik_biz_checked_at <= ?) RETURNING id',
    [b.status, b.revoked_by || '', tenant.id, started.toISOString()]);
  if (!w) return b;
  // Disconnected on Clik's side (Clik sends no event for it): the stored key is dead, so drop it.
  if (b.status === 'revoked') await db.run("UPDATE tenants SET clik_key_enc = '', clik_link = 'none', oidc_client_id = '', oidc_redirects = '[]' WHERE id = ?", [tenant.id]);
  // Clik verified the business (KYB): it may publish, and its free trial starts (once; never taken back here).
  if (b.verified === true) await billing.markVerified(tenant.id);
  return b;
}

/** Leaving a platform link (Disconnect, or a pasted key instead): revoke it on Clik, so Clik stops the key
 *  and a later Connect isn't refused as already_connected. Returns whether Clik was asked to revoke. */
export async function leavePlatformLink(tenant) {
  if (tenant.clik_link !== 'platform' || !available() || !BIZ.test(String(tenant.clik_business || ''))) return false;
  await call('POST', `/api/v1/platform/businesses/${tenant.clik_business}/revoke`).catch((e) => {
    if (!['revoked', 'key_revoked', 'not_found'].includes(e.clikType) && e.status !== 404) throw e; // already gone on Clik
  });
  return true;
}

/** Register (once) the company's Sign in with Clik client for its own addresses (#692). Public client, PKCE. */
export async function registerSignIn(tenant, redirectUris) {
  const r = await call('POST', `/api/v1/platform/businesses/${bizOf(tenant)}/sign-in-clients`, {
    name: String(tenant.name).slice(0, 80), redirect_uris: redirectUris,
    // The client may ask for email (staff are matched by verified email); buyers' sign-ins ask without it (oidc.scopesFor).
    scopes: ['profile', 'email', 'phone'], confidential: false,
  });
  if (!/^oc_(test|live)_[0-9a-f]{24}$/.test(String(r.client_id || ''))) throw new SalesError('Clik returned an unexpected sign-in client', 502);
  await db.run('UPDATE tenants SET oidc_client_id = ?, oidc_redirects = ? WHERE id = ?', [r.client_id, JSON.stringify(r.redirect_uris || redirectUris), tenant.id]);
  return r;
}

/**
 * Identity rule ID-5: a pasted Sign in with Clik client id is taken only if it belongs to the Clik business this
 * company is linked to. Clik's platform API lists the clients registered for that business through Kweli
 * (GET /api/v1/platform/businesses/:biz/sign-in-clients); one the owner made on Clik itself is not listed
 * there, so it can't be checked and is refused. A client that isn't active is refused too.
 */
export async function checkSignInClient(tenant, clientId) {
  if (tenant.clik_link !== 'platform' || !BIZ.test(String(tenant.clik_business || '')) || !available()) {
    throw new SalesError('Connect this company to Clik through Kweli first: a client id can only be checked against the business it is linked to.', 409);
  }
  const list = await call('GET', `/api/v1/platform/businesses/${tenant.clik_business}/sign-in-clients`);
  const c = (list.data || []).find((x) => x.client_id === clientId);
  if (!c || c.status !== 'active') throw new SalesError("That client id doesn't belong to the Clik business this company is linked to. Leave the box empty and Kweli sets up Sign in with Clik for you.", 400);
  return c;
}

/** Usage counts per linked business for a period (#691): listings live, deals started, enacted, completed. */
export async function usage({ from, to } = {}) {
  const rows = [];
  let after = null;
  let first;
  do {
    const q = new URLSearchParams({ limit: '99', ...(from && { from }), ...(to && { to }), ...(after && { starting_after: after }) });
    const page = await call('GET', `/api/v1/platform/usage?${q}`);
    first ||= page;
    rows.push(...(page.businesses || []));
    after = page.has_more ? page.businesses.at(-1)?.business : null;
  } while (after);
  return { period: first.period, totals: first.totals, businesses: rows };
}

/** Every business linked to Kweli on Clik (all pages), for the super-admin console. */
export async function listBusinesses({ status } = {}) {
  const out = [];
  let after = null;
  do {
    const q = new URLSearchParams({ limit: '99', // Clik fetches limit+1 capped at 100, so 100 would never report has_more
       ...(status && { status }), ...(after && { starting_after: after }) });
    const page = await call('GET', `/api/v1/platform/businesses?${q}`);
    out.push(...(page.data || []));
    after = page.has_more ? page.data.at(-1)?.id : null;
  } while (after);
  return out;
}
