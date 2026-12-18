// Buyers' personal data (Kenya Data Protection Act, 2019): consent recorded when a form is sent, a
// privacy notice per company, a copy of their data on request, and erasure when no sale is under way.
// Payment records are kept after erasure (the company has to keep its books), with the name removed.
// The notice below is a first draft for each company and its lawyer to replace.
import { db } from './db.js';
import { SalesError, normalizePhone } from './sales.js';

export const DEFAULT_NOTICE = `{company} keeps your name, phone number, email and the details of your bookings and payments so that we can arrange site visits, sell and transfer property to you, send receipts and reminders, and keep our accounts. If you sign in to see a full walk-through, we also note which homes you looked at, so we can call or text you about them.

We do not sell your details. We share them only with the people needed to complete your purchase (for example our lawyers, the land registry, and M-Pesa or the bank for payments) and with the service providers that run this website for us.

You can ask for a copy of your details, ask us to correct them, stop reminders, or ask us to delete them, from your account page or by contacting us. We keep payment records for as long as the law requires, even after we delete the rest.

Contact: {contact}`;

const LIVE = ['checkout', 'reserved', 'deposit_paid', 'paid_in_full', 'title_processing'];

/** Note that the buyer agreed (the forms ask before sending). */
export async function recordConsent(tenantId, phone, where) {
  let p;
  try { p = normalizePhone(phone); } catch { return; }
  await db.run("UPDATE customers SET consent_at = COALESCE(consent_at, now()), consent_where = CASE WHEN consent_at IS NULL THEN ? ELSE consent_where END WHERE tenant_id = ? AND phone = ?", [String(where).slice(0, 40), tenantId, p]);
}

/** The same, for a signed-in buyer (a Clik customer has no phone number here to look them up by). */
export async function recordConsentFor(tenantId, customerId, where) {
  await db.run("UPDATE customers SET consent_at = COALESCE(consent_at, now()), consent_where = CASE WHEN consent_at IS NULL THEN ? ELSE consent_where END WHERE tenant_id = ? AND id = ?", [String(where).slice(0, 40), tenantId, customerId]);
}

export function notice(tenant) {
  const b = tenant.brand || {};
  const contact = [b.phone, b.email].filter(Boolean).join(' · ') || 'see the contact details on our website';
  return String(b.privacyNotice || DEFAULT_NOTICE).replaceAll('{company}', tenant.name).replaceAll('{contact}', contact);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export function noticePage(tenant) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Privacy · ${esc(tenant.name)}</title>
<link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/fonts/inter.css"><link rel="stylesheet" href="/listing.css"></head><body><main class="l-main"><section class="l-text"><h1>How ${esc(tenant.name)} uses your details</h1>
${notice(tenant).split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('')}
<p><a href="/account.html">Your account</a> · <a href="/">All listings</a></p></section></main></body></html>`;
}

/** Everything held about the buyer behind this deal, as JSON. */
export async function exportFor(deal) {
  const t = deal.tenant_id;
  const c = await db.get('SELECT id, name, phone, email, created_at, consent_at, consent_where, no_messages FROM customers WHERE tenant_id = ? AND id = ?', [t, deal.customer_id]);
  const deals = await db.all(`SELECT d.id, d.ref, d.stage, d.price, d.title_fee, d.plan_months, d.created_at, d.reserved_at, p.name AS project, pl.number AS unit
    FROM deals d JOIN projects p ON p.tenant_id = d.tenant_id AND p.id = d.project_id LEFT JOIN plots pl ON pl.tenant_id = d.tenant_id AND pl.id = d.plot_id
    WHERE d.tenant_id = ? AND d.customer_id = ? ORDER BY d.id`, [t, c.id]);
  const ids = deals.map((d) => d.id);
  const inIds = ids.length ? `(${ids.map(() => '?').join(',')})` : '(NULL)';
  return {
    exported: new Date().toISOString(),
    you: { name: c.name, phone: c.phone.startsWith('clik:') ? '' : c.phone, email: c.email, since: c.created_at, agreed: c.consent_at, agreedOn: c.consent_where, noMessages: c.no_messages },
    bookings: deals.map(({ id, ...d }) => d),
    payments: await db.all(`SELECT d.ref, p.amount, p.method, p.receipt, p.status, p.completed_at FROM payments p JOIN deals d ON d.tenant_id = p.tenant_id AND d.id = p.deal_id WHERE p.tenant_id = ? AND p.deal_id IN ${inIds} ORDER BY p.id`, [t, ...ids]),
    siteVisits: await db.all(`SELECT v.visit_date, v.pickup, v.status FROM site_visits v WHERE v.tenant_id = ? AND v.deal_id IN ${inIds} ORDER BY v.id`, [t, ...ids]),
    messages: await db.all(`SELECT o.channel, o.subject, o.body, o.status, o.created_at FROM outbox o WHERE o.tenant_id = ? AND o.deal_id IN ${inIds} ORDER BY o.id`, [t, ...ids]),
    savedHomes: await db.all('SELECT s.plot_id AS listing, s.created_at FROM saved_homes s WHERE s.tenant_id = ? AND s.customer_id = ? ORDER BY s.created_at', [t, c.id]),
    walkThroughsWatched: (await db.all(`SELECT v.capture_id, cp.title, v.rooms_seen, v.seconds, v.started_at FROM tour_views v LEFT JOIN captures cp ON cp.tenant_id = v.tenant_id AND cp.id = v.capture_id
      WHERE v.tenant_id = ? AND v.customer_id = ? ORDER BY v.id`, [t, c.id])).map((v) => ({ title: v.title || v.capture_id, rooms: JSON.parse(v.rooms_seen || '[]'), seconds: v.seconds, at: v.started_at })),
  };
}

export async function setNoMessages(deal, stop) {
  await db.run('UPDATE customers SET no_messages = ? WHERE tenant_id = ? AND id = ?', [Boolean(stop), deal.tenant_id, deal.customer_id]);
  return { noMessages: Boolean(stop) };
}

/** The buyer asks to be deleted. Staff erase it (or explain why not) from Follow-ups. */
export async function askErase(deal, reason = '') {
  const open = await db.get("SELECT id FROM privacy_requests WHERE tenant_id = ? AND customer_id = ? AND status = 'open'", [deal.tenant_id, deal.customer_id]);
  if (open) return { id: open.id, already: true };
  const r = await db.get("INSERT INTO privacy_requests (tenant_id, customer_id, kind, note, status) VALUES (?, ?, 'erase', ?, 'open') RETURNING id", [deal.tenant_id, deal.customer_id, String(reason).trim().slice(0, 500)]);
  return { id: r.id };
}

export const requests = (t) => db.all(
  `SELECT r.id, r.kind, r.note, r.status, r.created_at, r.closed_by, r.outcome, c.name AS customer, c.id AS customer_id,
     ((SELECT count(*) FROM deals d WHERE d.tenant_id = r.tenant_id AND d.customer_id = r.customer_id AND d.stage IN ('${LIVE.join("','")}'))
      + (SELECT count(*) FROM tenancies x WHERE x.tenant_id = r.tenant_id AND x.customer_id = r.customer_id AND x.status = 'active'))::int AS live
   FROM privacy_requests r JOIN customers c ON c.tenant_id = r.tenant_id AND c.id = r.customer_id
   WHERE r.tenant_id = ? ORDER BY (r.status = 'open') DESC, r.id DESC LIMIT 100`, [t]);

/** Owner: remove the buyer's name and contacts (payments stay, without them). Not while a sale is under way. */
export async function erase(t, requestId, user) {
  if (user.role !== 'owner') throw new SalesError('Only an owner can erase a buyer', 403);
  return db.tx(async (q) => {
    const r = await q.get("SELECT * FROM privacy_requests WHERE tenant_id = ? AND id = ? AND status = 'open' FOR UPDATE", [t, Number(requestId) || 0]);
    if (!r) throw new SalesError('No open request with that number', 404);
    if (await q.get(`SELECT 1 FROM deals WHERE tenant_id = ? AND customer_id = ? AND stage IN ('${LIVE.join("','")}')`, [t, r.customer_id])) {
      throw new SalesError('This buyer has a sale under way: their details are needed until it is finished. Tell them so and close the request when it is.');
    }
    if (await q.get("SELECT 1 FROM tenancies WHERE tenant_id = ? AND customer_id = ? AND status = 'active'", [t, r.customer_id])) {
      throw new SalesError('This person is a tenant now: their details are needed until the tenancy ends. Tell them so and close the request when it does.');
    }
    const c = await q.get('SELECT name, phone, email FROM customers WHERE tenant_id = ? AND id = ?', [t, r.customer_id]);
    await q.run("UPDATE customers SET name = 'Erased customer', phone = 'erased:' || id, email = '', no_messages = true WHERE tenant_id = ? AND id = ?", [t, r.customer_id]);
    // Messages: those on their deals and tenancies, and any sent to their phone or email (a sale moved away from them).
    await q.run(`UPDATE outbox SET to_addr = 'erased', body = '(erased)', subject = '', html = '' WHERE tenant_id = ? AND (deal_id IN (SELECT id FROM deals WHERE tenant_id = ? AND customer_id = ?)
      OR tenancy_id IN (SELECT id FROM tenancies WHERE tenant_id = ? AND customer_id = ?) OR to_addr = ? OR (to_addr = ? AND ? <> ''))`, [t, t, r.customer_id, t, r.customer_id, c.phone, c.email, c.email]);
    // The payer's phone on M-Pesa payments; the amounts and receipt numbers stay for the accounts.
    await q.run("UPDATE payments SET phone = '' WHERE tenant_id = ? AND (phone = ? OR deal_id IN (SELECT id FROM deals WHERE tenant_id = ? AND customer_id = ?))", [t, c.phone, t, r.customer_id]);
    // A sale moved to or from them names them in the change and its notes.
    const named = `%+${c.phone}%`;
    await q.run("UPDATE deal_changes SET words = '(erased)', detail = '{}', note = '' WHERE tenant_id = ? AND kind = 'move_buyer' AND (words LIKE ? OR detail LIKE ?)", [t, named, `%"phone":"${c.phone}"%`]);
    await q.run("UPDATE events SET note = '(erased)' WHERE tenant_id = ? AND kind = 'change' AND note LIKE ?", [t, named]);
    await q.run("UPDATE events SET note = '(erased)' WHERE tenant_id = ? AND deal_id IN (SELECT id FROM deals WHERE tenant_id = ? AND customer_id = ?) AND kind IN ('enquiry', 'note', 'message')", [t, t, r.customer_id]);
    // Signed-in traces: sessions (signed out at once), codes, saved homes and the walk-throughs watched.
    await q.run('DELETE FROM buyer_sessions WHERE tenant_id = ? AND customer_id = ?', [t, r.customer_id]);
    await q.run('DELETE FROM buyer_codes WHERE tenant_id = ? AND phone = ?', [t, c.phone]);
    await q.run('DELETE FROM saved_homes WHERE tenant_id = ? AND customer_id = ?', [t, r.customer_id]);
    await q.run('DELETE FROM tour_views WHERE tenant_id = ? AND customer_id = ?', [t, r.customer_id]);
    await q.run("UPDATE privacy_requests SET status = 'done', closed_by = ?, outcome = 'Erased', closed_at = now() WHERE id = ?", [user.name || user.email, r.id]);
    return { ok: true };
  });
}

export async function closeRequest(t, requestId, user, outcome) {
  if (user.role !== 'owner') throw new SalesError('Only an owner can close a privacy request', 403);
  const r = await db.get("UPDATE privacy_requests SET status = 'done', closed_by = ?, outcome = ?, closed_at = now() WHERE tenant_id = ? AND id = ? AND status = 'open' RETURNING id",
    [user.name || user.email, String(outcome || 'Closed').trim().slice(0, 300), t, Number(requestId) || 0]);
  if (!r) throw new SalesError('No open request with that number', 404);
  return { ok: true };
}
