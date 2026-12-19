// Platform webhooks from Clik (Clik PR #686, /developers/platforms#webhooks).
//
// Kweli registers ONE endpoint on its own Clik account: POST /api/clik/webhooks on the platform.
// Clik sends it the events of every linked business, each tagged `business: biz_…`:
//   listing.created|updated, deal.created|updated|sent|withdrawn, payment.due|paid|released|refunded,
//   chat.message.created (with the message itself when the link grants chat:read, #698),
//   customer.connected|updated|revoked (#693), customer.access_suspended|access_restored (identity ID-2/ID-5:
//   a frozen Clik account, then unfrozen; only the customer id comes, never a reason).
// Plus platform.business.updated (#699) on Kweli's own account: a link was made, suspended, resumed or
// revoked. It has no `business` tag; data.id is the business. The endpoint is registered by API
// (src/clik-endpoints.js) or in Clik's developer settings.
// Payloads are thin ({ id, type, livemode, business, occurred_at, data: { object, id, … } }): we
// read the current state from Clik with that business's own key, so an old or reordered event can
// never move anything backwards on its own.
//
// Safety:
//   - Signature: header `Clik-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`,
//     keyed with the endpoint secret (CLIK_WEBHOOK_SECRET; several comma-separated during rotation).
//     Older than 5 minutes (or more than 5 minutes ahead) is refused, so a captured delivery can't be
//     replayed later.
//   - Idempotent: each event id is stored once; a repeat is acknowledged and ignored.
//   - Routing: the tenant is the one whose clik_business matches `business`. Unknown → stored, ignored.
//   - Work happens after we answer (Clik waits 5 s); failures retry up to 5 times.
import crypto from 'node:crypto';
import { db } from './db.js';
import * as clik from './clik.js';
import { getTenant, SESSION_HOURS } from './tenants.js';
import { newRef, logEvent } from './sales.js';
import * as clikDeals from './clik-deals.js';
import * as clikPlatform from './clik-platform.js';
import * as billing from './billing.js';
import { storedSecrets, pushes, loadSecrets } from './clik-endpoints.js';
import * as audit from './audit.js';

export const TOLERANCE_SECONDS = 300;
// Events that end or allow a person's sign-in. They need no call to Clik, so they apply even while the
// company's Clik key is missing (a session must never outlive a revoke because a key went stale).
export const IDENTITY_EVENTS = ['customer.revoked', 'customer.access_suspended', 'customer.access_restored'];
const MAX_ATTEMPTS = 5;
// From .env, and the one Kweli stored when it registered its endpoint by API (both work during a rotation).
const secretsList = () => [...String(process.env.CLIK_WEBHOOK_SECRET || '').split(',').map((s) => s.trim()).filter(Boolean), ...storedSecrets()];
export const configured = () => secretsList().length > 0;

/** Check a Clik-Signature header against the raw body. */
export function verify(rawBody, header, now = Date.now()) {
  const parts = String(header || '').split(',').map((p) => p.trim().split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  const sigs = parts.filter(([k, v]) => k === 'v1' && /^[0-9a-f]{64}$/.test(v || '')).map(([, v]) => v);
  if (!Number.isInteger(t) || !sigs.length) return { ok: false, reason: 'malformed_header' };
  if (Math.abs(now / 1000 - t) > TOLERANCE_SECONDS) return { ok: false, reason: 'timestamp_out_of_tolerance' };
  for (const secret of secretsList()) {
    const want = Buffer.from(crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex'));
    if (sigs.some((s) => crypto.timingSafeEqual(Buffer.from(s), want))) return { ok: true };
  }
  return { ok: false, reason: 'signature_mismatch' };
}

/**
 * Take one delivery. Returns { status, body } for the HTTP reply. Stores the event, then processes it
 * in the background (call drain() to wait for it, as the tests do).
 */
// The endpoint's secret can change in another process (npm run clik:webhooks -- --resubscribe or --rotate):
// on a signature that doesn't match, read the stored secrets again, at most every 30 seconds.
let reloadedAt = 0;
export async function receive(rawBody, headers) {
  if (!configured() && Date.now() - reloadedAt > 30e3) {
    reloadedAt = Date.now();
    await loadSecrets().catch(() => {});
  }
  if (!configured()) return { status: 404, body: { error: 'Not found' } };
  let v = verify(rawBody, headers['clik-signature']);
  if (!v.ok && v.reason === 'signature_mismatch' && Date.now() - reloadedAt > 30e3) {
    reloadedAt = Date.now();
    await loadSecrets().catch(() => {});
    v = verify(rawBody, headers['clik-signature']);
  }
  if (!v.ok) return { status: 400, body: { error: v.reason } };
  let ev;
  try {
    ev = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { status: 400, body: { error: 'invalid_json' } };
  }
  if (!/^evt_[A-Za-z0-9]{6,64}$/.test(String(ev.id || '')) || typeof ev.type !== 'string') return { status: 400, body: { error: 'invalid_event' } };
  const tagged = ev.type === 'platform.business.updated' ? ev.data?.id : ev.business;
  const business = /^biz_[0-9a-f]{24}$/.test(String(tagged || '')) ? tagged : '';
  const tenant = business ? await db.get('SELECT id FROM tenants WHERE clik_business = ?', [business]) : null;
  const row = await db.get(
    `INSERT INTO clik_events (id, tenant_id, business, type, livemode, payload, status, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [ev.id, tenant?.id ?? null, business, ev.type.slice(0, 60), ev.livemode === true, rawBody.toString('utf8'),
      tenant ? 'pending' : 'ignored', ev.occurred_at && !Number.isNaN(Date.parse(ev.occurred_at)) ? ev.occurred_at : null],
  );
  if (!row) return { status: 200, body: { received: true, duplicate: true } };
  if (tenant) schedule();
  return { status: 200, body: { received: true } };
}

// One worker at a time, so events for a deal are applied in the order they were received: one at a time in
// this process, and one process at a time (an advisory lock). If another process holds it, it applies what is
// pending; anything it missed is picked up by the next run (the worker drains every minute).
let running = Promise.resolve();
const schedule = () => (running = running.then(() => db.tryLock('clik-webhooks', processPending)).catch((e) => console.error('[clik webhooks]', e.message)));
/** Wait for every stored event to be processed (tests; also run every minute to retry failures). */
export const drain = () => schedule();

async function processPending() {
  // A suspended company's events wait (uncounted) until it is active again; they are not dropped.
  const rows = await db.all(
    `SELECT e.* FROM clik_events e JOIN tenants t ON t.id = e.tenant_id
     WHERE e.status = 'pending' AND e.attempts < ? AND t.status = 'active' ORDER BY e.received_at, e.id LIMIT 200`, [MAX_ATTEMPTS]);
  for (const row of rows) {
    try {
      const tenant = await getTenant(row.tenant_id);
      if (!tenant || tenant.status !== 'active') continue;
      const ev = JSON.parse(row.payload);
      const note = clik.enabled(tenant) || IDENTITY_EVENTS.includes(ev.type) ? await handle(tenant, ev, row.received_at) : 'tenant not connected';
      await db.run("UPDATE clik_events SET status = ?, error = ?, attempts = attempts + 1, done_at = now() WHERE id = ?",
        [note === true ? 'done' : 'ignored', note === true ? '' : String(note), row.id]);
    } catch (e) {
      await db.run("UPDATE clik_events SET attempts = attempts + 1, error = ?, status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END WHERE id = ?",
        [String(e.message).slice(0, 300), MAX_ATTEMPTS, row.id]);
    }
  }
}

/** Apply one event for its tenant. Returns true, or a reason it was ignored. */
async function handle(tenant, ev, receivedAt) {
  const d = ev.data || {};
  if (ev.type === 'platform.business.updated') {
    // Thin: read the business back (the order of events can't move it the wrong way).
    const b = await clikPlatform.refreshBusiness(tenant);
    return b ? true : 'not a platform link';
  }
  // When it happened, as Clik says; else when it reached Kweli (never when it happens to be processed).
  const at = ev.occurred_at && !Number.isNaN(Date.parse(ev.occurred_at)) ? new Date(ev.occurred_at) : new Date(receivedAt || Date.now());
  if (ev.type.startsWith('customer.')) return customerEvent(tenant, ev.type, d, at.toISOString());
  if (ev.type.startsWith('listing.')) return d.id ? syncListing(tenant, await clik.getListing(tenant, d.id)) : 'no listing id';
  if (ev.type.startsWith('deal.') || ev.type.startsWith('payment.') || ev.type.startsWith('chat.')) {
    const dealId = d.object === 'deal' ? d.id : d.deal;
    if (!/^deal_[0-9a-f]{24}$/.test(String(dealId || ''))) return 'no deal id';
    if (ev.type === 'chat.message.created') return chatMessage(tenant, dealId, d);
    const deal = await clik.getDeal(tenant, dealId);
    const why = { stage: 'a stage moved', document: 'a document was added', terms: 'the terms changed', approval: 'an approval', state: 'the deal state changed' }[d.reason] || d.reason;
    const note = ev.type.startsWith('payment.') ? `Clik: ${ev.type.replace('.', ' ')}${d.payment ? ` (${d.payment})` : ''}` : ev.type === 'deal.updated' && d.reason ? `Clik: deal updated (${why})` : ev.type !== 'deal.updated' ? `Clik: ${ev.type.replace('.', ' ')}` : '';
    return syncDeal(tenant, deal, note);
  }
  return `unhandled type ${ev.type}`;
}

/** Where a plot can go when Clik's listing changes. Kweli stays the source of truth for its listings:
 * Clik can mark one taken (it ran the deal), never put a taken one back on the market. */
async function syncListing(tenant, l) {
  const t = tenant.id;
  const plot = await db.get('SELECT * FROM plots WHERE tenant_id = ? AND (clik_listing = ? OR id = ?)', [t, String(l.id || ''), String(l.external_id || '')]);
  if (!plot) return 'unknown listing';
  const url = l.commit_url || l.book_url || '';
  await db.run('UPDATE plots SET clik_listing = ?, clik_url = ?, clik_status = ? WHERE tenant_id = ? AND id = ?', [l.id, url, String(l.status || ''), t, plot.id]);
  const next = { sold: 'sold', let: 'let', reserved: 'reserved' }[l.status];
  const rank = { available: 0, held: 1, reserved: 2, let: 3, sold: 3, not_for_sale: 3 };
  if (next && rank[next] > rank[plot.status]) {
    // A buyer on Kweli's own site holds it: keep their hold; staff see the clash in the deal's history.
    const held = await db.get("SELECT id FROM deals WHERE tenant_id = ? AND plot_id = ? AND source <> 'clik' AND stage IN ('checkout','reserved','deposit_paid','paid_in_full','title_processing','title_issued')", [t, plot.id]);
    if (held) {
      await logEvent(db, t, held.id, 'clik', `Clik marked ${plot.number} ${l.status}; this deal still holds it. Check with the Clik side.`);
      return 'held by a Kweli deal';
    }
    await db.run('UPDATE plots SET status = ? WHERE tenant_id = ? AND id = ?', [next, t, plot.id]);
  }
  return true;
}

/** A message on a deal's chat. Clik sends one event per deal sharing the thread, so notify once per message. */
async function chatMessage(tenant, dealId, d) {
  const t = tenant.id;
  const k = await db.get('SELECT id, customer_id, ref FROM deals WHERE tenant_id = ? AND clik_deal = ?', [t, dealId]);
  if (!k) return syncDeal(tenant, await clik.getDeal(tenant, dealId), '');
  // #698: the message comes with the event when Kweli may read it; else read the chat.
  const m = d.message?.id === d.id ? d.message : ((await clik.listMessages(tenant, dealId, { limit: 20 }).catch(() => ({ data: [] }))).data || []).find((x) => x.id === d.id);
  const text = m?.text || (m?.attachment ? `Sent a file: ${m.attachment.name}` : '');
  const from = d.from || m?.from;
  if (from === 'customer') {
    const c = await db.get('SELECT name FROM customers WHERE tenant_id = ? AND id = ?', [t, k.customer_id]);
    await clikDeals.notify(db, { tenantId: t, audience: 'staff', dealId: k.id, customerId: k.customer_id, kind: 'message', title: `Message from ${c?.name || 'the customer'}`, body: text, dedupe: `msg:${d.id}` });
  } else if (from === 'business') {
    await clikDeals.notify(db, { tenantId: t, audience: 'customer', dealId: k.id, customerId: k.customer_id, kind: 'message', title: `New message from ${tenant.name}`, body: text, dedupe: `msg:${d.id}` });
  }
  return true;
}

/**
 * A customer connected to the business, changed what they share, or disconnected (#693; the link must
 * grant customers:read). Keeps New offer's list of connected buyers in step. Only field names come with
 * the event, so the name is read from Clik.
 *
 * Identity rule ID-5: on customer.revoked or customer.access_suspended the person's sessions here end and
 * their link is undone (buyer and staff). While suspended they can't sign in with Clik here; after
 * customer.access_restored they can, and the next sign-in links them again by their Clik id.
 */
async function customerEvent(tenant, type, d, at) {
  const t = tenant.id;
  if (!/^cus_[0-9a-f]{24}$/.test(String(d.id || ''))) return 'no customer id';
  if (type === 'customer.access_suspended' || type === 'customer.access_restored') {
    const state = type === 'customer.access_suspended' ? 'suspended' : 'restored';
    // In the order Clik says they happened: a late suspend can't undo a newer restore, nor the other way round.
    const w = await db.get(
      `INSERT INTO clik_access (tenant_id, customer, state, changed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (tenant_id, customer) DO UPDATE SET state = EXCLUDED.state, changed_at = EXCLUDED.changed_at
       WHERE clik_access.changed_at <= EXCLUDED.changed_at RETURNING state`, [t, d.id, state, at]);
    if (!w) return 'stale';
    // A suspension ends every session, whenever made (the ordering above already drops a stale one).
    if (state === 'suspended') await endPerson(t, d.id, 'suspended');
    else {
      // Their password works again; their Clik link comes back at their next Sign in with Clik.
      await db.run("UPDATE staff_users SET clik_hold = '' WHERE tenant_id = ? AND clik_hold = ?", [t, d.id]);
      await audit.record({ tenantId: t, actor: { kind: 'system', name: 'Clik' }, action: 'clik.customer_restored', target: d.id });
    }
    return true;
  }
  if (type === 'customer.revoked') {
    await db.run("UPDATE clik_customers SET status = 'revoked' WHERE tenant_id = ? AND customer = ?", [t, d.id]);
    await endPerson(t, d.id, 'revoked', at);
    return true;
  }
  const c = await clik.getCustomer(tenant, d.id).catch(() => null);
  const name = String(c?.name || '').slice(0, 120);
  const known = await db.get('SELECT session_id FROM clik_customers WHERE tenant_id = ? AND customer = ? ORDER BY created_at DESC LIMIT 1', [t, d.id]);
  if (known) await db.run("UPDATE clik_customers SET status = 'completed', name = CASE WHEN ? <> '' THEN ? ELSE name END WHERE tenant_id = ? AND session_id = ?", [name, name, t, known.session_id]);
  else await db.run("INSERT INTO clik_customers (session_id, tenant_id, status, customer, name) VALUES (?, ?, 'completed', ?, ?) ON CONFLICT (session_id) DO NOTHING", [`event:${d.id}`, t, d.id, name]);
  return true;
}

/**
 * End what this Clik person has open on the company's site and undo their Clik link (identity rule ID-5):
 *   - buyer sessions made before a revoke's time `at` (a late revoke can't end a session made after they connected
 *     again); every session on a suspension;
 *   - the Clik id on their customer rows. Rows Clik made carry phone `clik:<id>`, which only that same Clik
 *     person can ever sign in as: their deals stay theirs if they connect again;
 *   - a staff member's Clik link and their sessions made before `at`, password ones too. On a suspension the
 *     staff account is also held (clik_hold): no password sign-in until Clik restores access.
 * Kweli holds no Clik tokens to revoke (oidc.finish revokes the refresh token at sign-in).
 */
export async function endPerson(tenantId, cus, why, at = null) {
  // A revoke ends what was made before it, with two minutes' allowance for Clik's and Kweli's clocks differing
  // (a session can't be kept by a clock that runs ahead). A suspension (at = null) ends everything.
  const cut = at ? new Date(Date.parse(at) + SKEW_MS).toISOString() : '9999-12-31T00:00:00Z';
  const buyers = await db.all('DELETE FROM buyer_sessions WHERE tenant_id = ? AND clik_customer = ? AND created_at <= ? RETURNING customer_id', [tenantId, cus, cut]);
  const newer = await db.get('SELECT 1 FROM buyer_sessions WHERE tenant_id = ? AND clik_customer = ?', [tenantId, cus]);
  if (!newer) await db.run("UPDATE customers SET clik_customer = '' WHERE tenant_id = ? AND clik_customer = ?", [tenantId, cus]);
  const hold = why === 'suspended';
  // Staff sessions last SESSION_HOURS, so one made after `cut` ends after `cut` + that. A staff member who signed
  // in again after a late revoke keeps their link and that session.
  const linked = await db.all('SELECT id, email FROM staff_users WHERE tenant_id = ? AND clik_sub = ?', [tenantId, cus]);
  const staff = [];
  for (const u of linked) {
    const later = !hold && await db.get("SELECT 1 FROM staff_sessions WHERE tenant_id = ? AND user_id = ? AND kind = 'session' AND expires_at > ?::timestamptz + make_interval(hours => ?::int)", [tenantId, u.id, cut, SESSION_HOURS]);
    if (later) continue;
    await db.run(`UPDATE staff_users SET clik_sub = ''${hold ? ', clik_hold = ?' : ''} WHERE tenant_id = ? AND id = ? AND clik_sub = ?`, hold ? [cus, tenantId, u.id, cus] : [tenantId, u.id, cus]);
    await db.run('DELETE FROM staff_sessions WHERE tenant_id = ? AND user_id = ?', [tenantId, u.id]);
    staff.push(u);
  }
  await audit.record({ tenantId, actor: { kind: 'system', name: 'Clik' }, action: `clik.customer_${why}`, target: cus,
    detail: { buyerSessions: buyers.length, staff: staff.map((u) => u.email) } });
  return { buyerSessions: buyers.length, staff: staff.length };
}
const SKEW_MS = 120e3;

// Clik deal state → Kweli pipeline stage: see clikDeals.pipelineStage (deposit paid moves a running sale on).
const ORDER = ['enquiry', 'visit_booked', 'visited', 'checkout', 'reserved', 'deposit_paid', 'paid_in_full', 'title_processing', 'title_issued'];

/** Create or move the Kweli pipeline deal that mirrors a Clik deal. */
export async function syncDeal(tenant, deal, note) {
  const t = tenant.id;
  if (!['draft', 'in_review', 'agreed', 'closed', 'active', 'completed', 'cancelled', 'expired', 'withdrawn'].includes(deal.state)) return `unknown deal state ${deal.state}`;
  const stage = clikDeals.pipelineStage(deal);
  const dealState = deal.withdrawn_at ? 'withdrawn' : deal.state;
  const plot = await db.get('SELECT * FROM plots WHERE tenant_id = ? AND (clik_listing = ? OR id = ?)', [t, String(deal.listing || ''), String(deal.listing_external_id || '')]);
  if (!plot) return 'unknown listing';
  const who = deal.customer ? await clik.getCustomer(tenant, deal.customer).catch(() => null) : null;
  const name = who?.name || '';
  return db.tx(async (q) => {
    let k = await q.get('SELECT * FROM deals WHERE tenant_id = ? AND clik_deal = ? FOR UPDATE', [t, deal.id]);
    if (!k) {
      // Customers who come through Clik are known by their Clik id; Clik holds their details.
      const phone = `clik:${deal.customer || deal.id}`;
      let c = await q.get('SELECT id FROM customers WHERE tenant_id = ? AND (phone = ? OR (clik_customer <> \'\' AND clik_customer = ?))', [t, phone, String(deal.customer || '')]);
      if (!c) c = await q.get('INSERT INTO customers (tenant_id, name, phone, email, clik_customer) VALUES (?, ?, ?, ?, ?) RETURNING id',
        [t, String(name || 'Clik customer').slice(0, 120), phone, String(who?.email || '').slice(0, 200), String(deal.customer || '')]);
      k = await q.get(
        `INSERT INTO deals (tenant_id, ref, customer_id, project_id, plot_id, price, stage, source, clik_deal, clik_state)
         VALUES (?, ?, ?, ?, ?, ?, 'visited', 'clik', ?, '') RETURNING *`,
        [t, newRef('CK'), c.id, plot.project_id, plot.id, plot.rent_monthly || plot.price, deal.id],
      );
      await logEvent(q, t, k.id, 'created', `Deal ${deal.id} started on Clik for ${plot.number}`);
    }
    if (note) await logEvent(q, t, k.id, 'clik', note);
    // Keep Clik's latest picture of the deal (stages, payments, documents, approvals) and tell people what changed.
    const prev = clikDeals.snapshotOf(k);
    // A slow read that finishes after a newer one must not take the deal back in time. Clik's deal has no
    // updated_at, so compare what only moves forward: the terms version, stages done, payments made.
    if (prev && isBehind(deal, prev)) return 'stale';
    await q.run('UPDATE deals SET clik_snapshot = ?, clik_synced_at = now() WHERE tenant_id = ? AND id = ?', [JSON.stringify(deal), t, k.id]);
    await clikDeals.notifyChanges(q, { tenantId: t, kweliDeal: k.id, customerId: k.customer_id, label: `${plot.number} (${k.ref})`, prev, next: deal });
    // On a change of Clik state, or a step on within the same state (the deposit paid while active).
    // A deal staff closed as lost stays lost until Clik's state itself changes.
    const stateChanged = k.clik_state !== dealState;
    if (stateChanged || (stage !== k.stage && k.stage !== 'lost')) {
      await q.run('UPDATE deals SET clik_state = ?, updated_at = now() WHERE tenant_id = ? AND id = ?', [dealState, t, k.id]);
      // Move forward only, or to lost before the money is in; stages staff set later (title steps) are kept.
      const done = ORDER.indexOf(k.stage) >= ORDER.indexOf('paid_in_full');
      const forward = stage === 'lost' ? k.stage !== 'lost' && !done : ORDER.indexOf(stage) > ORDER.indexOf(k.stage);
      if (forward) {
        await q.run('UPDATE deals SET stage = ?, lost_reason = ?, updated_at = now() WHERE tenant_id = ? AND id = ?',
          [stage, stage === 'lost' ? `Clik deal ${dealState}` : '', t, k.id]);
        await logEvent(q, t, k.id, 'stage', `${k.stage} → ${stage}: Clik deal ${dealState}`);
        // The first sale on Clik (a deposit held or confirmed) ends the company's free trial.
        // Only real money (a live Clik key) and a sale or let, not a night's stay.
        if (ORDER.indexOf(stage) >= ORDER.indexOf('deposit_paid') && !plot.nightly_rate && /^clik_live_/.test(clik.keyFor(tenant) || '')) await billing.endTrial(q, t, 'first_sale');
      }
      // The plot follows the deal: held while agreed, taken once it runs, free again if it falls through.
      // Only when no other live deal (site reservation or another Clik deal) holds the plot.
      // A stay books nights, not the unit: like Clik, it never changes the listing's status.
      if (!stateChanged) return true; // the plot only follows changes of Clik's state
      const rental = Boolean(plot.rent_monthly);
      const other = await q.get("SELECT id, ref FROM deals WHERE tenant_id = ? AND plot_id = ? AND id <> ? AND stage NOT IN ('lost','enquiry','visit_booked','visited')", [t, plot.id, k.id]);
      const takes = !plot.nightly_rate && (deal.state === 'agreed' ? plot.status === 'available' : ['active', 'completed'].includes(deal.state) && ['available', 'reserved'].includes(plot.status));
      if (takes && other) {
        await logEvent(q, t, k.id, 'clik', `Clik deal ${deal.state}, but ${plot.number} is held by deal ${other.ref}. Staff must decide which goes ahead.`);
        await logEvent(q, t, other.id, 'clik', `A Clik deal for ${plot.number} is ${deal.state} while this deal holds it. Staff must decide which goes ahead.`);
      } else if (takes && !other) {
        await q.run('UPDATE plots SET status = ? WHERE tenant_id = ? AND id = ?', [deal.state === 'agreed' ? 'reserved' : rental ? 'let' : 'sold', t, plot.id]);
        await q.run('UPDATE deals SET clik_took_plot = true WHERE tenant_id = ? AND id = ?', [t, k.id]);
      }
      // Fell through: give the plot back, if this deal took it and nobody else holds it.
      if (stage === 'lost' && forward && !other && ['reserved', 'sold', 'let'].includes(plot.status)) {
        const took = (await q.get('SELECT clik_took_plot FROM deals WHERE tenant_id = ? AND id = ?', [t, k.id])).clik_took_plot;
        if (took) await q.run("UPDATE plots SET status = 'available' WHERE tenant_id = ? AND id = ?", [t, plot.id]);
      }
    }
    return true;
  });
}

/** For the super-admin console: recent deliveries. */
export const recent = (limit = 50) =>
  db.all('SELECT id, tenant_id, business, type, status, attempts, error, received_at FROM clik_events ORDER BY received_at DESC LIMIT ?', [limit]);

/**
 * Where Clik can't reach Kweli's webhook (Kweli on a laptop, or no endpoint set up on Clik yet),
 * find deals by reading them: each connected tenant's Clik listings, a few at a time, so a
 * whole pass stays well under Clik's 120 requests a minute per key. Clik has no list of all
 * deals and no events API, so this is the only way to see a deal a buyer started on Clik.
 * On when CLIK_POLL_DEALS=on, or when no webhook secret is set (CLIK_POLL_DEALS=off stops it).
 */
const envSecret = () => Boolean(String(process.env.CLIK_WEBHOOK_SECRET || '').trim());
// Deal events arrive by webhook only from an endpoint that subscribes to them (an API-registered one may
// not: Clik limits it to the platform key's scopes).
export const pollWanted = () => process.env.CLIK_POLL_DEALS === 'on' || (process.env.CLIK_POLL_DEALS !== 'off' && !envSecret() && !pushes('deal.updated'));
const cursor = new Map(); // tenant id -> offset into its listings
export async function pollDeals({ perTenant = 20 } = {}) {
  let seen = 0;
  for (const { id } of await db.all("SELECT id FROM tenants WHERE status = 'active' AND clik_key_enc <> ''")) {
    const tenant = await getTenant(id);
    if (!tenant || !clik.enabled(tenant)) continue;
    const plots = await db.all("SELECT id, clik_listing FROM plots WHERE tenant_id = ? AND clik_listing <> '' ORDER BY id", [id]);
    if (!plots.length) continue;
    const from = (cursor.get(id) || 0) % plots.length;
    const batch = plots.slice(from, from + perTenant);
    cursor.set(id, from + batch.length >= plots.length ? 0 : from + batch.length);
    for (const p of batch) {
      try {
        const list = await clik.listingDeals(tenant, p.clik_listing);
        for (const deal of list?.data || []) {
          if (/^deal_[0-9a-f]{24}$/.test(String(deal.id || ''))) {
            await syncDeal(tenant, deal, '');
            seen++;
          }
        }
      } catch (e) {
        if (e.clikStatus === 429) break; // over Clik's rate: try the rest next minute
      }
    }
  }
  return seen;
}
/** One pass of the deal poll, when it is wanted (the worker runs this every minute). */
export const pollTick = () => (pollWanted() ? pollDeals() : null);
export function startDealPoll(everyMs = 60000) {
  const tick = () => pollTick()?.catch((e) => console.error('[clik deal poll]', e.message));
  tick();
  return setInterval(tick, everyMs).unref();
}

/** Is this read of a deal older than the one Kweli already has? (only-forward counters) */
export function isBehind(next, prev) {
  const done = (d) => (d.stages || []).filter((s) => s.status === 'complete').length;
  const paid = (d) => (d.payments || []).filter((p) => clikDeals.PAID.includes(p.status)).length; // held, released, paid_through, confirmed
  return Number(next.terms_version || 0) < Number(prev.terms_version || 0) || done(next) < done(prev) || paid(next) < paid(prev)
    || (Boolean(prev.withdrawn_at) && !next.withdrawn_at && next.state === prev.state);
}
