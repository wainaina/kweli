// Buyers signed in on a company's site: a cookie session per site. Two ways in:
//   Sign in with Clik (src/oidc.js, routes-clik.js): the person is known by their Clik customer id (sub), never
//   by a phone Clik sends; the session carries the Clik id. Clik's suspend and revoke events end it (ID-5).
//   A one-time code by SMS: the fallback while Clik can't sign people in. It needs the company's SMS
//   provider to be live (KWELI_MESSAGES_LIVE=1 and the provider on); until then it is not offered.
//   KWELI_DEMO_CODES=1 (the demo only) shows the code on screen instead of texting it.
//
// Codes: 6 digits, 10 minutes, 5 wrong tries end it, stored only as an HMAC. Sending is limited per phone
// (3 an hour) and per IP (in app.js).
import crypto from 'node:crypto';
import { db } from './db.js';
import { SalesError, normalizePhone } from './sales.js';
import * as providers from './providers.js';
import * as messages from './messages.js';
import * as secrets from './secrets.js';

export const COOKIE = 'kweli_buyer';
// Identity rule ID-5: customer sessions last at most 7 days.
export const BUYER_DAYS = 7;
const CODE_MINUTES = 10;
const MAX_TRIES = 5;
const PER_PHONE_HOUR = 3;

export const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0])
  .map(([k, ...v]) => { try { return [k, decodeURIComponent(v.join('='))]; } catch { return [k, '']; } }));

// The pepper (from KWELI_SECRET_KEY) keeps a stolen database from being enough to brute-force live codes offline.
const codeHash = (tenantId, phone, code) => crypto.createHmac('sha256', secrets.derive('buyer-codes')).update(`${tenantId}:${phone}:${code}`).digest('hex');
const PER_COMPANY_DAY = 500;
// Demo codes (shown on screen) are never allowed on a production server, nor once real SMS is on.
const demoCodes = () => process.env.KWELI_DEMO_CODES === '1' && process.env.NODE_ENV !== 'production' && !providers.liveOnServer();

/** Start a buyer's session on this site: the cookie, and the row behind it. */
export async function startSession(req, res, { customerId, clikCustomer = '' }) {
  const token = crypto.randomBytes(24).toString('base64url');
  await db.run(`INSERT INTO buyer_sessions (token_hash, tenant_id, customer_id, clik_customer, expires_at) VALUES (?, ?, ?, ?, now() + make_interval(days => ?::int))`,
    [sha(token), req.tenant.id, customerId, clikCustomer, BUYER_DAYS]);
  res.append('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${BUYER_DAYS * 86400}${req.secure ? '; Secure' : ''}`);
}

/**
 * The signed-in buyer, or null. customerIds: every customer row that is this person on this site (the same
 * Clik id, or the same verified phone), so their deals show whichever way they first came in.
 */
export async function sessionOf(req) {
  const token = cookies(req)[COOKIE];
  if (!token || !req.tenant) return null;
  const s = await db.get('SELECT * FROM buyer_sessions WHERE token_hash = ? AND tenant_id = ? AND expires_at > now()', [sha(token), req.tenant.id]);
  if (!s) return null;
  // Clik suspended this person's access: no session works until Clik restores it (the event also deletes them).
  if (s.clik_customer && (await accessSuspended(req.tenant.id, s.clik_customer))) return null;
  let ids;
  if (s.clik_customer) {
    ids = (await db.all('SELECT id FROM customers WHERE tenant_id = ? AND (clik_customer = ? OR phone = ?)', [req.tenant.id, s.clik_customer, `clik:${s.clik_customer}`])).map((r) => r.id);
  } else {
    // A session from a texted code: the customers with that verified phone.
    const c = await db.get('SELECT phone, phone_verified_at FROM customers WHERE tenant_id = ? AND id = ?', [req.tenant.id, s.customer_id]);
    ids = c?.phone_verified_at ? (await db.all('SELECT id FROM customers WHERE tenant_id = ? AND phone = ?', [req.tenant.id, c.phone])).map((r) => r.id) : [];
  }
  return { session: s, customerId: s.customer_id, customerIds: ids.length ? ids : [s.customer_id] };
}

/** Has Clik suspended this customer's access (customer.access_suspended, not yet restored)? */
export async function accessSuspended(tenantId, clikCustomer) {
  const r = await db.get("SELECT 1 FROM clik_access WHERE tenant_id = ? AND customer = ? AND state = 'suspended'", [tenantId, String(clikCustomer || '')]);
  return Boolean(r);
}

/** Can this company's site text a code now? */
export async function codesAvailable(tenantId) {
  if (demoCodes()) return true;
  if (!providers.liveOnServer()) return false;
  const s = await messages.settings(tenantId);
  return messages.isLive(s, s.textVia);
}

/** Send a sign-in code to a phone. */
export async function requestCode(tenantId, rawPhone, { brandName = '' } = {}) {
  const phone = normalizePhone(rawPhone);
  // Kenyan mobiles only: no texts to premium or foreign numbers on the company's account.
  if (!/^254[17]\d{8}$/.test(phone)) throw new SalesError('Enter a Kenyan mobile number (07… or 01…)');
  if (!(await codesAvailable(tenantId))) throw new SalesError('Codes by text are not switched on for this site. Sign in with Clik instead.', 409);
  const sentLastHour = (await db.get("SELECT count(*)::int AS n FROM outbox WHERE tenant_id = ? AND to_addr = ? AND kind = 'code' AND created_at > now() - interval '1 hour'", [tenantId, phone]))?.n || 0;
  if (sentLastHour >= PER_PHONE_HOUR) throw new SalesError('Too many codes for this number. Please wait an hour, or sign in with Clik.', 429);
  const today = (await db.get("SELECT count(*)::int AS n FROM outbox WHERE tenant_id = ? AND kind = 'code' AND created_at > now() - interval '1 day'", [tenantId]))?.n || 0;
  if (today >= PER_COMPANY_DAY) throw new SalesError('Sign-in by text is busy right now. Please try again later, or call us.', 429);
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await db.run(`INSERT INTO buyer_codes (tenant_id, phone, code_hash, tries, expires_at, created_at) VALUES (?, ?, ?, 0, now() + make_interval(mins => ?::int), now())
    ON CONFLICT (tenant_id, phone) DO UPDATE SET code_hash = EXCLUDED.code_hash, tries = 0, expires_at = EXCLUDED.expires_at, created_at = now()`,
  [tenantId, phone, codeHash(tenantId, phone, code), CODE_MINUTES]);
  const text = `${code} is your ${brandName || 'sign-in'} code. It works for ${CODE_MINUTES} minutes. Don't share it.`;
  if (demoCodes()) {
    await messages.logCode(tenantId, phone, 'simulated');
    return { sent: false, demoCode: code };
  }
  await messages.sendCode(tenantId, phone, text);
  return { sent: true };
}

/**
 * Check a code. Right: the customer for that phone (made if new, with the name given), its phone marked
 * verified. Wrong 5 times or late: the code is gone.
 */
export async function verifyCode(tenantId, rawPhone, code, { name = '' } = {}) {
  const phone = normalizePhone(rawPhone);
  // Each try is claimed before the check, so guesses sent at once still count one by one.
  const row = await db.get('UPDATE buyer_codes SET tries = tries + 1 WHERE tenant_id = ? AND phone = ? AND tries < ? AND expires_at > now() RETURNING code_hash, tries',
    [tenantId, phone, MAX_TRIES]);
  if (!row) throw new SalesError('That code has expired. Ask for a new one.', 400);
  const good = crypto.timingSafeEqual(Buffer.from(row.code_hash, 'hex'), Buffer.from(codeHash(tenantId, phone, String(code || '').replace(/\D/g, '')), 'hex'));
  if (!good) {
    if (row.tries >= MAX_TRIES) await db.run('DELETE FROM buyer_codes WHERE tenant_id = ? AND phone = ? AND code_hash = ?', [tenantId, phone, row.code_hash]);
    throw new SalesError(row.tries >= MAX_TRIES ? 'Too many wrong codes. Ask for a new one.' : 'That code is not right. Check the text and try again.', 400);
  }
  // Used once: only the request that deletes it signs in.
  const used = await db.get('DELETE FROM buyer_codes WHERE tenant_id = ? AND phone = ? AND code_hash = ? RETURNING phone', [tenantId, phone, row.code_hash]);
  if (!used) throw new SalesError('That code has expired. Ask for a new one.', 400);
  let c = await db.get('SELECT * FROM customers WHERE tenant_id = ? AND phone = ? ORDER BY id LIMIT 1', [tenantId, phone]);
  if (!c) {
    c = await db.get('INSERT INTO customers (tenant_id, name, phone, email) VALUES (?, ?, ?, ?) RETURNING *', [tenantId, String(name || '').trim().slice(0, 120) || 'Buyer', phone, '']);
  } else if (name && /^(Buyer|Clik customer)$/.test(c.name)) {
    await db.run('UPDATE customers SET name = ? WHERE tenant_id = ? AND id = ?', [String(name).trim().slice(0, 120), tenantId, c.id]);
  }
  await db.run('UPDATE customers SET phone_verified_at = now() WHERE tenant_id = ? AND phone = ?', [tenantId, phone]);
  return { customerId: c.id };
}
