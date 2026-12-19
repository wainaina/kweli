// Tenants (the companies that license Kweli), their hostnames, branding and staff.
//
// A request's tenant comes from its hostname:
//   1. an exact match in tenant_hosts (custom domains, and <slug>.<KWELI_BASE_DOMAIN> added at sign-up)
//   2. <slug>.<KWELI_BASE_DOMAIN> (default base domain: localhost, so savanna.localhost works in a browser)
//   3. localhost / 127.0.0.1 → KWELI_DEFAULT_TENANT (default: savanna), so the old single-site URLs keep working
// KWELI_PLATFORM_HOST (default kweli.localhost) is Kweli's own site: onboarding and the super-admin console.
import * as fx from './fx.js';
import crypto from 'node:crypto';
import { db } from './db.js';
import { SalesError } from './sales.js';

export const BASE_DOMAIN = String(process.env.KWELI_BASE_DOMAIN || 'localhost').toLowerCase();
export const PLATFORM_HOST = String(process.env.KWELI_PLATFORM_HOST || `kweli.${BASE_DOMAIN}`).toLowerCase();
export const DEFAULT_TENANT = String(process.env.KWELI_DEFAULT_TENANT || 'savanna');
const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
// A company's own <slug>.<KWELI_BASE_DOMAIN> only works once it has paid and its DNS record exists. Until then
// its site lives on the platform host under /s/<slug>/; the super-admin switches it over (subdomain_live).
// On a laptop (*.localhost, *.test) every subdomain already resolves, so it is always live.
const LOCAL_BASE = BASE_DOMAIN === 'localhost' || BASE_DOMAIN.endsWith('.localhost') || BASE_DOMAIN.endsWith('.test');
export const SITE_PATH = /^\/s\/([a-z0-9-]{1,63})(\/.*)?$/;
export const subdomainLive = (t) => LOCAL_BASE || Boolean(t?.subdomain_live);
export const RESERVED = new Set(['www', 'admin', 'app', 'api', 'kweli', 'platform', 'super', 'static', 'mail', 'cdn', 'clik', 'support', 'help', 'status', 'private', 'media']);
export const ROLES = ['owner', 'sales', 'viewer'];

export const isPlatformHost = (host) => String(host || '').toLowerCase() === PLATFORM_HOST;

/** The tenant for a hostname, or null. Suspended tenants are returned too (callers decide). */
export async function resolveHost(host) {
  host = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!host || isPlatformHost(host)) return null;
  const mapped = await db.get('SELECT t.*, h.kind AS host_kind FROM tenant_hosts h JOIN tenants t ON t.id = h.tenant_id WHERE h.host = ? AND h.verified', [host]);
  if (mapped) {
    const { host_kind: kind, ...t } = mapped;
    return kind === 'subdomain' && !subdomainLive(t) ? null : withBrand(t);
  }
  const suffix = '.' + BASE_DOMAIN;
  if (host.endsWith(suffix)) {
    const slug = host.slice(0, -suffix.length);
    if (slug.includes('.')) return null;
    const t = await getTenant(slug);
    return t && subdomainLive(t) ? t : null;
  }
  // Plain localhost shows the default tenant only in local setups (or when one is named explicitly).
  if (LOCAL.has(host) && (BASE_DOMAIN === 'localhost' || process.env.KWELI_DEFAULT_TENANT)) return getTenant(DEFAULT_TENANT);
  return null;
}

/**
 * Where a company's public site lives, for links Clik shows (listing media, "Back to <company>"):
 * its verified custom domain, else <slug>.<KWELI_BASE_DOMAIN> (https), or http://<slug>.localhost:<PORT>
 * on a laptop. `public` is false for a local address, which Clik's customers can't open.
 */
export async function siteOrigin(tenantId) {
  const custom = await db.get("SELECT host FROM tenant_hosts WHERE tenant_id = ? AND kind = 'custom' AND verified ORDER BY host LIMIT 1", [tenantId]);
  if (custom) return { url: `https://${custom.host}`, public: true };
  const local = BASE_DOMAIN === 'localhost' || BASE_DOMAIN.endsWith('.localhost') || BASE_DOMAIN.endsWith('.test');
  if (local) return { url: `http://${tenantId}.${BASE_DOMAIN}:${Number(process.env.PORT || 4300)}`, public: false };
  const t = await db.get('SELECT subdomain_live FROM tenants WHERE id = ?', [tenantId]);
  if (t?.subdomain_live) return { url: `https://${tenantId}.${BASE_DOMAIN}`, public: true };
  return { url: `https://${PLATFORM_HOST}/s/${tenantId}`, public: true };
}

/** The super-admin switches a paid company to its own subdomain once its DNS record (and certificate) exist. */
export async function setSubdomainLive(id, live) {
  const t = await db.get('SELECT kyb_verified, billing_state FROM tenants WHERE id = ?', [id]);
  if (live && t && !t.kyb_verified && t.billing_state !== 'comp') throw new SalesError('Clik has not verified this business yet: it goes live once it is verified');
  const r = await db.get('UPDATE tenants SET subdomain_live = ? WHERE id = ? RETURNING id, subdomain_live', [Boolean(live), id]);
  if (!r) throw new SalesError('Tenant not found', 404);
  return r;
}

export async function getTenant(id) {
  const t = await db.get('SELECT * FROM tenants WHERE id = ?', [String(id)]);
  return t ? withBrand(t) : null;
}

const withBrand = (t) => ({ ...t, brand: { ...DEFAULT_BRAND, ...JSON.parse(t.brand || '{}'), companyName: t.name } });

// ---------- branding ----------
export const DEFAULT_BRAND = {
  tagline: 'Walk through it in 3D before you visit. Reserve it with Clik.',
  logoText: '',
  logoUrl: '',
  primaryColor: '#1f7a4d',
  accentColor: '#f2b632',
  phone: '',
  whatsapp: '',
  email: '',
  paybill: '',
  currency: 'KES',
  legalFooter: '',
  siteVisitDays: [1, 2, 3, 4, 5, 6],
  siteVisitPickupPoints: ['At the property (I\'ll make my own way)'],
  demoBanner: '',
};

const HEX = /^#[0-9a-f]{6}$/i;
const LOGO = /^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const str = (v, max) => String(v ?? '').trim().slice(0, max);

/** Validate brand fields from a form. Unknown keys are dropped. */
export function cleanBrand(input = {}, base = DEFAULT_BRAND, { ownLogo = () => false } = {}) {
  const b = { ...DEFAULT_BRAND, ...base };
  const set = (k, v) => (input[k] !== undefined ? (b[k] = v) : null);
  set('tagline', str(input.tagline, 160));
  set('logoText', str(input.logoText, 3).toUpperCase());
  if (input.logoUrl !== undefined) {
    const u = String(input.logoUrl || '');
    // A small image inline, or a file this company stored with Kweli (see media.js).
    if (u && !ownLogo(u) && (!LOGO.test(u) || u.length > 200_000)) throw new SalesError('Upload the logo as a PNG, JPEG, WebP or SVG under 150 KB');
    b.logoUrl = u;
  }
  for (const k of ['primaryColor', 'accentColor']) {
    if (input[k] === undefined) continue;
    if (!HEX.test(String(input[k]))) throw new SalesError('Colours must look like #1f7a4d');
    b[k] = String(input[k]).toLowerCase();
  }
  set('phone', str(input.phone, 30));
  set('whatsapp', str(input.whatsapp, 15).replace(/\D/g, ''));
  if (input.email !== undefined) {
    const e = str(input.email, 200);
    if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new SalesError('Enter a valid contact email');
    b.email = e;
  }
  set('paybill', str(input.paybill, 10).replace(/\D/g, ''));
  set('legalFooter', str(input.legalFooter, 500));
  if (input.fx !== undefined) {
    try { b.fx = fx.parse(input.fx, new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' }), b.fx); } catch (e) { throw new SalesError(e.message); }
  }
  if (input.privacyNotice !== undefined) b.privacyNotice = String(input.privacyNotice ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 6000);
  if (Array.isArray(input.siteVisitPickupPoints)) {
    const pts = input.siteVisitPickupPoints.map((p) => str(p, 80)).filter(Boolean).slice(0, 12);
    if (pts.length) b.siteVisitPickupPoints = pts;
  }
  if (Array.isArray(input.siteVisitDays)) {
    const days = [...new Set(input.siteVisitDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))];
    if (days.length) b.siteVisitDays = days;
  }
  if (!b.logoText) b.logoText = '';
  return b;
}

/** Initials for a company name: "Mlima Estates (test)" → "ME". */
export const initials = (name) =>
  String(name).replace(/\(.*?\)/g, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || 'K';

/** What the public site may know about a tenant. Secrets never leave the server. */
export const publicBrand = (t) => {
  const b = { ...t.brand };
  if (!b.logoText) b.logoText = initials(t.name);
  return b;
};

// ---------- slugs ----------
export function cleanSlug(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (!/^[a-z][a-z0-9-]{1,28}[a-z0-9]$/.test(s) || s.includes('--')) throw new SalesError('Pick a web address of 3–30 letters, numbers or dashes, starting with a letter');
  if (RESERVED.has(s)) throw new SalesError('That web address is reserved. Pick another.');
  return s;
}
export const suggestSlug = (name) =>
  String(name).toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'company';

// ---------- staff ----------
const SCRYPT = { N: 16384, r: 8, p: 1 };
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 32, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
export function checkPassword(pw, stored) {
  const [alg, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, SCRYPT);
  return crypto.timingSafeEqual(got, want);
}
export function validPassword(pw) {
  if (String(pw || '').length < 10) throw new SalesError('Use a password of at least 10 characters');
  return String(pw);
}
export function cleanEmail(e) {
  e = String(e || '').trim().toLowerCase().slice(0, 200);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new SalesError('Enter a valid email address');
  return e;
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
// Identity rule ID-5: staff and back-office sessions last at most 12 hours.
export const SESSION_HOURS = 12;

// A staff member whose Clik access Clik suspended (customer.access_suspended): held until Clik restores it.
// No reason is given: Clik shares none (identity decision ID-2).
export const HELD_WORDS = 'Sign-in to your staff account is paused because your Clik account is on hold. Open the Clik app for help, or ask an owner.';

/** Create a session (or one-use handoff) token for a staff user. Returns the bearer token. */
export async function issueToken(q, tenantId, userId, kind = 'session') {
  const token = crypto.randomBytes(24).toString('base64url');
  const minutes = kind === 'handoff' ? 5 : SESSION_HOURS * 60;
  await q.run(`INSERT INTO staff_sessions (token_hash, tenant_id, user_id, kind, expires_at) VALUES (?, ?, ?, ?, now() + make_interval(mins => ?::int))`,
    [sha(token), tenantId, userId, kind, minutes]);
  return token;
}

// A fixed hash to compare against when the email is unknown, so timing doesn't reveal which emails exist.
const DUMMY = hashPassword(crypto.randomBytes(8).toString('hex'));

export async function login(tenantId, email, password) {
  const u = await db.get('SELECT * FROM staff_users WHERE tenant_id = ? AND email = ?', [tenantId, String(email || '').trim().toLowerCase()]);
  const ok = checkPassword(password, u?.password_hash || DUMMY);
  if (!u || !ok) throw new SalesError('Wrong email or password', 401);
  if (await held(u)) throw new SalesError(HELD_WORDS, 403);
  return { token: await issueToken(db, tenantId, u.id), user: { name: u.name, email: u.email, role: u.role } };
}

/**
 * Is this staff member held? Only while Clik still has their access suspended here and the company is still
 * linked through Kweli (else no restore could ever reach Kweli). An owner can also lift a hold (liftHold).
 */
const HELD_SQL = `u.clik_hold <> '' AND EXISTS (SELECT 1 FROM clik_access a JOIN tenants t ON t.id = a.tenant_id
  WHERE a.tenant_id = u.tenant_id AND a.customer = u.clik_hold AND a.state = 'suspended' AND t.clik_link = 'platform' AND t.clik_business <> '')`;
async function held(u) {
  if (!u?.clik_hold) return false;
  return Boolean(await db.get(`SELECT 1 FROM staff_users u WHERE u.tenant_id = ? AND u.id = ? AND ${HELD_SQL}`, [u.tenant_id, u.id]));
}
/** An owner lets a held staff member sign in with their password again. Returns whether there was a hold. */
export async function liftHold(tenantId, userId) {
  return Boolean(await db.get("UPDATE staff_users SET clik_hold = '' WHERE tenant_id = ? AND id = ? AND clik_hold <> '' RETURNING id", [tenantId, userId]));
}

/** Swap a one-use handoff token (from onboarding) for a normal session on the tenant's own host. */
export async function redeemHandoff(tenantId, handoff) {
  const row = await db.get(`DELETE FROM staff_sessions WHERE token_hash = ? AND tenant_id = ? AND kind = 'handoff' AND expires_at > now() RETURNING user_id`,
    [sha(String(handoff || '')), tenantId]);
  if (!row) throw new SalesError('That sign-in link has expired. Sign in with your email and password.', 401);
  const u = await db.get('SELECT * FROM staff_users WHERE id = ? AND tenant_id = ?', [row.user_id, tenantId]);
  if (!u) throw new SalesError('That sign-in link has expired. Sign in with your email and password.', 401);
  if (await held(u)) throw new SalesError(HELD_WORDS, 403);
  return { token: await issueToken(db, tenantId, u.id), user: { name: u.name, email: u.email, role: u.role } };
}

/** The staff user behind a bearer token, for this tenant only. */
export async function authenticate(tenantId, token) {
  if (!token) return null;
  return db.get(
    `SELECT u.id, u.tenant_id, u.email, u.name, u.role FROM staff_sessions s JOIN staff_users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
     WHERE s.token_hash = ? AND s.tenant_id = ? AND s.kind = 'session' AND s.expires_at > now() AND NOT (${HELD_SQL})`,
    [sha(token), tenantId],
  );
}

export const logout = (tenantId, token) => db.run('DELETE FROM staff_sessions WHERE token_hash = ? AND tenant_id = ?', [sha(String(token || '')), tenantId]);

export async function addStaff(q, tenantId, { email, name, role, password }) {
  if (!ROLES.includes(role)) throw new SalesError('Pick a role: owner, sales or viewer');
  email = cleanEmail(email);
  const exists = await q.get('SELECT 1 FROM staff_users WHERE tenant_id = ? AND email = ?', [tenantId, email]);
  if (exists) throw new SalesError('Someone with that email is already on the team', 409);
  const row = await q.get('INSERT INTO staff_users (tenant_id, email, name, role, password_hash) VALUES (?, ?, ?, ?, ?) RETURNING id',
    [tenantId, email, str(name, 120), role, hashPassword(validPassword(password))]);
  return row.id;
}

// ---------- creating tenants ----------
/** Create a tenant with its default host. Runs inside the caller's transaction. */
export async function createTenant(q, { id, name, brand }) {
  id = cleanSlug(id);
  name = str(name, 120);
  if (name.length < 2) throw new SalesError('Enter the company name');
  if (await q.get('SELECT 1 FROM tenants WHERE id = ?', [id])) throw new SalesError('That web address is taken. Pick another.', 409);
  await q.run('INSERT INTO tenants (id, name, brand) VALUES (?, ?, ?)', [id, name, JSON.stringify(cleanBrand(brand))]);
  await q.run('INSERT INTO tenant_hosts (host, tenant_id) VALUES (?, ?) ON CONFLICT (host) DO NOTHING', [`${id}.${BASE_DOMAIN}`, id]);
  return id;
}

/** Usage counts for the super-admin console. */
export function usage() {
  return db.all(`
    SELECT t.id, t.name, t.status, t.suspended_reason, t.subdomain_live, t.clik_link, t.created_at, t.plan, t.billing_state, t.trial_ends_at,
      (SELECT COUNT(*) FROM invoices i WHERE i.tenant_id = t.id AND i.status = 'open') AS open_invoices,
      (SELECT string_agg(host, ' ' ORDER BY host) FROM tenant_hosts h WHERE h.tenant_id = t.id) AS hosts,
      (SELECT COUNT(*) FROM projects p WHERE p.tenant_id = t.id) AS projects,
      (SELECT COUNT(*) FROM plots p WHERE p.tenant_id = t.id) AS listings,
      (SELECT COUNT(*) FROM plots p WHERE p.tenant_id = t.id AND p.status = 'available') AS available,
      (SELECT COUNT(*) FROM deals d WHERE d.tenant_id = t.id) AS deals,
      (SELECT COUNT(*) FROM deals d WHERE d.tenant_id = t.id AND d.created_at > now() - interval '30 days') AS deals_30d,
      (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.tenant_id = t.id AND p.status = 'success') AS collected,
      (SELECT COUNT(*) FROM staff_users s WHERE s.tenant_id = t.id) AS staff,
      (SELECT MAX(d.updated_at) FROM deals d WHERE d.tenant_id = t.id) AS last_activity
    FROM tenants t ORDER BY t.created_at, t.name`);
}

export async function setStatus(id, status) {
  if (!['active', 'suspended'].includes(status)) throw new SalesError('Status must be active or suspended');
  // Suspended by hand ('admin') or for an unpaid invoice ('billing', set by billing.js); resuming clears either.
  const r = await db.get('UPDATE tenants SET status = ?, suspended_reason = ? WHERE id = ? RETURNING id, status', [status, status === 'suspended' ? 'admin' : '', id]);
  if (!r) throw new SalesError('Tenant not found', 404);
  if (status === 'suspended') await db.run('DELETE FROM staff_sessions WHERE tenant_id = ?', [id]);
  return r;
}
