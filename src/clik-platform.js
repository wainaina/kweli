// "Connect your business to Clik": the seam for Clik's platform-partner provisioning.
//
// Kweli is (will be) a *platform partner* on Clik. Instead of an owner pasting an API key, Kweli asks
// Clik to link the tenant's business; the business owner approves on Clik; Clik hands Kweli a key scoped
// to that business. That API is being built in v0-clik (plan section B1) and its exact shape is not
// final. Everything that depends on it is in this file, so wiring it in means changing only this file.
//
// Until CLIK_PLATFORM_KEY is set, available() is false, the staff Settings tab shows the button as
// "coming soon", and owners use the manual test-key path (clik.setManualKey).
//
// ASSUMED shape (to be aligned with the Clik session's design):
//   POST {CLIK_URL}/api/v1/platform/link-sessions      Bearer CLIK_PLATFORM_KEY
//        { external_id, business_name, contact_email, return_url }  →  { id, url }
//   GET  {CLIK_URL}/api/v1/platform/link-sessions/:id   →  { id, status: open|completed|cancelled|expired,
//        business: 'biz_…', api_key: 'clik_test_…' (only once, when completed) }
import { db } from './db.js';
import * as secrets from './secrets.js';
import { baseUrl } from './clik.js';
import { SalesError } from './sales.js';

const platformKey = () => String(process.env.CLIK_PLATFORM_KEY || '');
export const available = () => Boolean(baseUrl() && /^clik_(test|live)_/.test(platformKey()));

async function call(method, path, body) {
  const res = await fetch(baseUrl() + path, {
    method,
    headers: { Authorization: `Bearer ${platformKey()}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new SalesError(`Clik: ${json?.error?.message || `HTTP ${res.status}`}`, res.status >= 500 ? 502 : 400);
  return json;
}

/** Start linking a tenant's business. Returns the Clik URL the owner approves the link on. */
export async function startLink(tenant, { returnUrl, contactEmail }) {
  if (!available()) throw new SalesError('Connecting to Clik in one click is coming soon. Paste a Clik test key for now.', 501);
  const s = await call('POST', '/api/v1/platform/link-sessions', { external_id: tenant.id, business_name: tenant.name, contact_email: contactEmail, return_url: returnUrl });
  await db.run('UPDATE tenants SET clik_link_session = ? WHERE id = ?', [s.id, tenant.id]);
  return { url: s.url };
}

/** Check the tenant's open link request; when Clik reports it completed, store the scoped key (encrypted). */
export async function completeLink(tenant) {
  if (!available() || !tenant.clik_link_session) return { status: tenant.clik_link === 'platform' ? 'completed' : 'none' };
  const s = await call('GET', `/api/v1/platform/link-sessions/${encodeURIComponent(tenant.clik_link_session)}`);
  if (s.status === 'completed' && /^clik_(test|live)_/.test(String(s.api_key || ''))) {
    await db.run("UPDATE tenants SET clik_key_enc = ?, clik_link = 'platform', clik_business = ?, clik_link_session = '' WHERE id = ?",
      [secrets.seal(tenant.id, s.api_key), String(s.business || ''), tenant.id]);
  } else if (s.status !== 'open') {
    await db.run("UPDATE tenants SET clik_link_session = '' WHERE id = ?", [tenant.id]);
  }
  return { status: s.status };
}
