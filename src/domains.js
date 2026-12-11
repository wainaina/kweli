// Custom domains: a company points its own address (homes.example.co.ke) at Kweli and proves it controls
// it with a TXT record. Only verified domains route to the company. Kweli does no DNS changes and issues
// no certificates itself: in production a proxy with on-demand TLS (e.g. Caddy's `ask`) calls
// GET /api/platform/domain-check?domain=… and gets 200 only for a verified domain.
import crypto from 'node:crypto';
import dns from 'node:dns';
import { db } from './db.js';
import { SalesError } from './sales.js';
import { BASE_DOMAIN, PLATFORM_HOST } from './tenants.js';
import * as billing from './billing.js';

export const TXT_PREFIX = '_kweli-verify';
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

// Looked up through this so tests (and a staging box with no DNS) can swap it.
let resolveTxt = (name) => dns.promises.resolveTxt(name);
export const setResolver = (fn) => (resolveTxt = fn);

/** A hostname a company may claim: a real-looking public name that isn't Kweli's own. */
export function cleanDomain(input) {
  const host = String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^\d+$/.test(labels.at(-1))) {
    throw new SalesError('Enter a domain like homes.example.co.ke');
  }
  if (host === BASE_DOMAIN || host.endsWith('.' + BASE_DOMAIN) || host === PLATFORM_HOST || labels.at(-1) === 'localhost') {
    throw new SalesError(`Addresses under ${BASE_DOMAIN} are given by Kweli; add your own domain instead`);
  }
  return host;
}

/** What the company must set at its DNS provider. */
export const instructions = (tenantId, row) => ({
  txt: { name: `${TXT_PREFIX}.${row.host}`, value: `kweli-verify=${row.token}` },
  cname: { name: row.host, value: `${tenantId}.${BASE_DOMAIN}` },
});

export async function list(tenantId) {
  const rows = await db.all('SELECT host, kind, verified, token, created_at, verified_at, checked_at, last_error FROM tenant_hosts WHERE tenant_id = ? ORDER BY kind DESC, host', [tenantId]);
  return rows.map((r) => ({ ...r, token: undefined, ...(r.kind === 'custom' && { dns: instructions(tenantId, r) }) }));
}

export async function add(tenantId, input) {
  const host = cleanDomain(input);
  await billing.check(tenantId, 'custom_domains');
  const token = crypto.randomBytes(16).toString('hex');
  // An unproven claim can't block the real owner for long: after 7 days anyone may claim it again.
  await db.run("DELETE FROM tenant_hosts WHERE host = ? AND kind = 'custom' AND NOT verified AND created_at < now() - interval '7 days'", [host]);
  const row = await db.get(
    "INSERT INTO tenant_hosts (host, tenant_id, kind, verified, token) VALUES (?, ?, 'custom', false, ?) ON CONFLICT (host) DO NOTHING RETURNING host, token",
    [host, tenantId, token],
  );
  if (!row) throw new SalesError('That domain is already added to Kweli. If it is yours, ask Kweli support (or wait 7 days if it was never verified).', 409);
  return { host, verified: false, dns: instructions(tenantId, row) };
}

/** Look for the TXT record; mark the domain verified when it matches. */
export async function verify(tenantId, input) {
  const host = cleanDomain(input);
  const row = await db.get("SELECT * FROM tenant_hosts WHERE host = ? AND tenant_id = ? AND kind = 'custom'", [host, tenantId]);
  if (!row) throw new SalesError('Not found', 404);
  if (row.verified) return { host, verified: true };
  let records = [];
  let error = '';
  try {
    records = (await resolveTxt(`${TXT_PREFIX}.${host}`)).map((chunks) => [].concat(chunks).join(''));
  } catch (e) {
    error = e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? 'No TXT record found yet. DNS changes can take up to an hour.' : `DNS lookup failed (${e.code || e.message})`;
  }
  const want = `kweli-verify=${row.token}`;
  const ok = records.some((r) => r.trim() === want);
  if (!ok && !error) error = records.length ? 'A TXT record is there but its value does not match.' : 'No TXT record found yet.';
  await db.run(`UPDATE tenant_hosts SET verified = ?, verified_at = CASE WHEN ? THEN now() ELSE verified_at END, checked_at = now(), last_error = ? WHERE host = ?`,
    [ok, ok, ok ? '' : error, host]);
  return { host, verified: ok, error: ok ? '' : error, dns: instructions(tenantId, row) };
}

export async function remove(tenantId, input) {
  const host = cleanDomain(input);
  const r = await db.get("DELETE FROM tenant_hosts WHERE host = ? AND tenant_id = ? AND kind = 'custom' RETURNING host", [host, tenantId]);
  if (!r) throw new SalesError('Not found', 404);
  return { ok: true };
}

/** Super-admin override (e.g. verified by hand over the phone). */
export async function forceVerify(host) {
  const r = await db.get("UPDATE tenant_hosts SET verified = true, verified_at = now(), last_error = '' WHERE host = ? AND kind = 'custom' RETURNING host, tenant_id", [String(host || '').toLowerCase()]);
  if (!r) throw new SalesError('Not found', 404);
  return r;
}

/** Super-admin: remove any company's custom domain (a wrong claim, a lapsed domain). */
export async function forceRemove(host) {
  const r = await db.get("DELETE FROM tenant_hosts WHERE host = ? AND kind = 'custom' RETURNING host, tenant_id", [String(host || '').toLowerCase()]);
  if (!r) throw new SalesError('Not found', 404);
  return r;
}

/** For the TLS proxy: may a certificate be issued for this name? */
export async function tlsAllowed(host) {
  host = String(host || '').toLowerCase();
  const r = await db.get('SELECT 1 FROM tenant_hosts h JOIN tenants t ON t.id = h.tenant_id WHERE h.host = ? AND h.verified', [host]);
  return Boolean(r) || host === PLATFORM_HOST;
}
