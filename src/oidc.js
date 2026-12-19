// Sign in with Clik (Clik PR #692): OpenID Connect, authorization code with PKCE (S256), public client.
//
// Each company has its own client on Clik (registered through the platform API, or pasted by an owner), so
// the `sub` Clik returns is the company's own customer id (cus_…): the same id its deals and Connect with
// Clik use. Buyers sign in to see their deals; staff sign in when Clik's verified email matches their account.
// Clik's phone_number is never used to link anyone (identity decision ID-1): buyers are known by `sub` only.
//
// Flow: start() stores state → PKCE verifier and nonce, and sends the browser to Clik's authorize endpoint.
// finish() checks state, swaps the code (with the verifier) for tokens, verifies the ID token (signature from
// Clik's JWKS, iss, aud, exp, nonce) and reads the profile from userinfo (Clik's ID token has no profile claims).
import crypto from 'node:crypto';
import { db } from './db.js';
import { baseUrl } from './clik.js';
import { SalesError } from './sales.js';

const b64url = (b) => Buffer.from(b).toString('base64url');
let cache = { at: 0, doc: null, jwks: null };

async function getJson(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new SalesError(`Clik sign-in: ${json.error_description || json.error?.message || json.error || `HTTP ${res.status}`}`, res.status >= 500 ? 502 : 400);
    e.oidcError = json.error;
    throw e;
  }
  return json;
}

/** Clik's discovery document (cached five minutes). Fails plainly when Clik has no Sign in with Clik yet. */
export async function discovery() {
  if (cache.doc && Date.now() - cache.at < 300e3) return cache.doc;
  if (!baseUrl()) throw new SalesError('Clik is not set up on this server', 503);
  let doc;
  try {
    doc = await getJson(`${baseUrl()}/.well-known/openid-configuration`, { redirect: 'error' });
  } catch {
    throw new SalesError('Sign in with Clik is not available on this Clik yet.', 503);
  }
  const trim = (u) => String(u || '').replace(/\/+$/, '');
  if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri || !doc.userinfo_endpoint || trim(doc.issuer) !== trim(baseUrl())
    || !(doc.code_challenge_methods_supported || []).includes('S256')) {
    throw new SalesError('Clik sign-in: unexpected discovery document', 502);
  }
  cache = { at: Date.now(), doc, jwks: null };
  return doc;
}
async function jwks(force = false) {
  const doc = await discovery();
  if (!cache.jwks || force) cache.jwks = (await getJson(doc.jwks_uri)).keys || [];
  return cache.jwks;
}

/**
 * Identity rule ID-5: Sign in with Clik only for a company linked through Kweli. Clik's revoke and suspend events
 * reach Kweli tagged with the business, so without that link a person could keep a session after Clik stopped them.
 */
export const linked = (tenant) => Boolean(tenant?.oidc_client_id && tenant.clik_link === 'platform' && /^biz_[0-9a-f]{24}$/.test(String(tenant.clik_business || '')));

/** Can this company offer Sign in with Clik? (a client id, linked through Kweli, and Clik answers discovery) */
export async function available(tenant) {
  if (!linked(tenant)) return false;
  try {
    await discovery();
    return true;
  } catch {
    return false;
  }
}

/** Identity rule ID-5: `openid profile phone` everywhere, plus `email` only for staff (matched by verified email). */
export const scopesFor = (purpose) => (purpose === 'staff' ? 'openid profile phone email' : 'openid profile phone');

/** Where to send the browser. `purpose` is buyer or staff; `returnTo` a path on the same site. */
export async function start(tenant, { purpose, redirectUri, returnTo = '' }) {
  if (!linked(tenant)) throw new SalesError('Sign in with Clik is not set up for this company yet', 404);
  const doc = await discovery();
  const state = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));
  const nonce = b64url(crypto.randomBytes(18));
  await db.run("DELETE FROM oidc_requests WHERE created_at < now() - interval '15 minutes'");
  await db.run('INSERT INTO oidc_requests (state, tenant_id, verifier, nonce, purpose, redirect_uri, return_to) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [state, tenant.id, verifier, nonce, purpose, redirectUri, safePath(returnTo)]);
  const q = new URLSearchParams({
    response_type: 'code', client_id: tenant.oidc_client_id, redirect_uri: redirectUri, scope: scopesFor(purpose), state, nonce,
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  });
  return `${doc.authorization_endpoint}?${q}`;
}

/** Back from Clik: returns { purpose, returnTo, claims: { sub, name, email, email_verified, phone_number } }. */
export async function finish(tenant, query) {
  const state = String(query.state || '');
  const req = await db.get("DELETE FROM oidc_requests WHERE state = ? AND tenant_id = ? AND created_at > now() - interval '10 minutes' RETURNING *", [state, tenant.id]);
  if (!req) throw new SalesError('This sign-in link has expired. Please try again.', 400);
  if (query.error) throw new SalesError(query.error === 'access_denied' ? 'Sign-in was cancelled.' : `Clik sign-in: ${query.error}`, 400);
  const doc = await discovery();
  if (query.iss && query.iss !== doc.issuer) throw new SalesError('Clik sign-in: wrong issuer', 400);
  const tokens = await getJson(doc.token_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: String(query.code || ''), redirect_uri: req.redirect_uri, client_id: tenant.oidc_client_id, code_verifier: req.verifier }),
  });
  const id = await verifyIdToken(tokens.id_token, { issuer: doc.issuer, audience: tenant.oidc_client_id, nonce: req.nonce, accessToken: tokens.access_token });
  const info = await getJson(doc.userinfo_endpoint, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
  if (info.sub !== id.sub) throw new SalesError('Clik sign-in: the profile is for someone else', 400);
  // We keep no Clik tokens: the session is Kweli's own, so there is no refresh token to re-check every 24 hours
  // or to revoke at sign-out or unlink (identity rule ID-5). Revoke the one Clik issued now, before going on.
  if (doc.revocation_endpoint && tokens.refresh_token) {
    await fetch(doc.revocation_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: tokens.refresh_token, token_type_hint: 'refresh_token', client_id: tenant.oidc_client_id }), signal: AbortSignal.timeout(5000) })
      .catch((e) => console.error(`[clik sign-in] ${tenant.id}: could not revoke the refresh token:`, e.message));
  }
  return { purpose: req.purpose, returnTo: req.return_to, claims: { sub: id.sub, name: info.name || '', email: info.email || '', email_verified: info.email_verified === true, phone_number: info.phone_number || '' } };
}

/** Verify a compact JWS ID token: ES256 or RS256 key from Clik's JWKS, then the claims. */
export async function verifyIdToken(token, { issuer, audience, nonce, accessToken }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new SalesError('Clik sign-in: no ID token', 400);
  const [h, p, s] = parts;
  const head = JSON.parse(Buffer.from(h, 'base64url').toString());
  if (!['ES256', 'RS256'].includes(head.alg)) throw new SalesError('Clik sign-in: unsupported signature', 400);
  let key = (await jwks()).find((k) => k.kid === head.kid);
  if (!key) key = (await jwks(true)).find((k) => k.kid === head.kid);
  if (!key) throw new SalesError('Clik sign-in: unknown signing key', 400);
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: crypto.createPublicKey({ key, format: 'jwk' }), ...(head.alg === 'ES256' && { dsaEncoding: 'ieee-p1363' }) }, Buffer.from(s, 'base64url'));
  if (!ok) throw new SalesError('Clik sign-in: bad signature', 400);
  const c = JSON.parse(Buffer.from(p, 'base64url').toString());
  const t = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (c.iss !== issuer || !aud.includes(audience) || !(c.exp > t - 30) || c.nonce !== nonce || !/^cus_[0-9a-f]{24}$/.test(String(c.sub))) {
    throw new SalesError('Clik sign-in: the ID token does not check out', 400);
  }
  if (c.at_hash && accessToken) {
    const want = b64url(crypto.createHash('sha256').update(accessToken).digest().subarray(0, 16));
    if (c.at_hash !== want) throw new SalesError('Clik sign-in: token mismatch', 400);
  }
  return c;
}

/** Only a path on this site (no scheme, no //host), so a return address can't send anyone elsewhere. */
export const safePath = (p) => (/^\/(?![/\\])[\w\-./?=&#%]*$/.test(String(p || '')) ? String(p) : '');
