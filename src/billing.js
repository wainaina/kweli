// Billing without payments: plans and limits from config/plans.json, a free trial, monthly invoices
// recorded in Kweli, and suspension when an invoice is left unpaid past its grace period.
// Money is collected outside Kweli (the invoice says how); the super-admin marks an invoice paid.
//
//   pending (signed up; Clik hasn't verified the business) ──(Clik verifies)──▶ trial
//   trial ──(day 90, or the first Clik deal whose deposit is held or confirmed)──▶ invoice for the first
//   month, due after the grace period ──▶ active
//   active ──(period ends)──▶ next month's invoice
//   any open invoice past its due date ──▶ site suspended (reason: billing) ──(marked paid)──▶ active
//   comp: never invoiced (Kweli's own demo companies)
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { SalesError } from './sales.js';
import * as audit from './audit.js';

const FILE = process.env.KWELI_PLANS_FILE || path.resolve(import.meta.dirname, '..', 'config', 'plans.json');
export const config = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const DAY = 86400000;
const SYSTEM = { kind: 'system', name: 'billing' };

export const plan = (id) => config.plans[id] || config.plans[config.default_plan];
const TRIAL_DAYS = Number(config.trial_days) || 90;
const TRIAL_PROJECTS = 'trial_projects' in config ? config.trial_projects : 1;   // null: no trial limit
/** For the sign-up page: the trial in plain words and the plans' prices. */
export const offer = () => ({
  trial: { days: TRIAL_DAYS, projects: TRIAL_PROJECTS, note: config.trial_note || '' }, currency: config.currency,
  plans: Object.entries(config.plans).map(([id, p]) => ({ id, name: p.name, price_monthly: p.price_monthly, limits: p.limits })),
});
const addMonth = (d) => {
  const x = new Date(d);
  x.setUTCMonth(x.getUTCMonth() + 1);
  return x;
};

/** What a company is using, against its plan's limits. */
export async function usage(tenantId, q = db) {
  const row = await q.get(
    `SELECT (SELECT COUNT(*) FROM projects WHERE tenant_id = ? AND NOT single) AS projects,   -- a single listing counts as a listing only
            (SELECT COUNT(*) FROM plots WHERE tenant_id = ? AND status IN ('available', 'held', 'reserved')) AS listings,
            (SELECT COUNT(*) FROM staff_users WHERE tenant_id = ?) AS staff,
            (SELECT COALESCE(SUM(bytes), 0) FROM media WHERE tenant_id = ?) AS media_bytes,
            (SELECT COUNT(*) FROM tenant_hosts WHERE tenant_id = ? AND kind = 'custom') AS custom_domains`,
    [tenantId, tenantId, tenantId, tenantId, tenantId],
  );
  return { ...row, media_mb: +(row.media_bytes / 1048576).toFixed(2) };
}

const WORDS = { projects: 'projects', listings: 'listings on offer', staff: 'team members', media_mb: 'MB of photos and files', custom_domains: 'custom domains' };

/**
 * Throw a plain-words 402 if adding `adding` more of `what` would go over the plan.
 * Suspended or comp companies are not limited here (suspension is enforced at the door).
 */
export async function check(tenantId, what, adding = 1, q = db) {
  const t = await q.get('SELECT plan, billing_state, trial_started_at FROM tenants WHERE id = ?', [tenantId]);
  if (!t || t.billing_state === 'comp') return;
  let max = plan(t.plan).limits[what];
  // The free trial (and the time before Clik verifies the business) is for one project.
  // (Trials started before these rules, with no trial_started_at, keep the plan's own limits.)
  const trial = (t.billing_state === 'pending' || (t.billing_state === 'trial' && t.trial_started_at)) && what === 'projects' && TRIAL_PROJECTS != null;
  if (trial) max = max == null ? TRIAL_PROJECTS : Math.min(max, TRIAL_PROJECTS);
  if (max === null || max === undefined) return;
  const used = (await usage(tenantId, q))[what];
  if (used + adding > max) {
    if (trial) throw new SalesError(`The free trial is for ${max} project${max === 1 ? '' : 's'}. Choose a plan in Settings → Plan to add more once the trial ends, or ask Kweli to start your plan now.`, 402);
    throw new SalesError(`Your ${plan(t.plan).name} plan allows ${max} ${WORDS[what]} (you have ${Math.round(used * 100) / 100}). Choose a bigger plan in Settings → Plan.`, 402);
  }
}

/** The owner's view: plan, trial, usage against limits, invoices and how to pay. */
export async function summary(tenantId) {
  const t = await db.get('SELECT id, plan, billing_state, trial_ends_at, trial_started_at, trial_end_reason, kyb_verified, status, suspended_reason FROM tenants WHERE id = ?', [tenantId]);
  const invoices = await db.all('SELECT * FROM invoices WHERE tenant_id = ? ORDER BY period_start DESC LIMIT 24', [tenantId]);
  return {
    plan: t.plan, planName: plan(t.plan).name, state: t.billing_state, trialEndsAt: t.trial_ends_at, status: t.status, suspendedReason: t.suspended_reason,
    verified: t.kyb_verified, trialStartedAt: t.trial_started_at, trialEndReason: t.trial_end_reason, trial: offer().trial,
    limits: plan(t.plan).limits, usage: await usage(tenantId), invoices, payTo: config.pay_to, currency: config.currency,
    plans: Object.entries(config.plans).map(([id, p]) => ({ id, name: p.name, price_monthly: p.price_monthly, limits: p.limits })),
  };
}

/** Change plan. A smaller plan only if what the company already has fits. */
export async function setPlan(tenantId, planId, actor = SYSTEM) {
  if (!config.plans[planId]) throw new SalesError('Pick one of the plans');
  const used = await usage(tenantId);
  for (const [k, max] of Object.entries(config.plans[planId].limits)) {
    if (max !== null && used[k] > max) throw new SalesError(`The ${config.plans[planId].name} plan allows ${max} ${WORDS[k]}; you have ${used[k]}.`);
  }
  const before = await db.get('SELECT plan FROM tenants WHERE id = ?', [tenantId]);
  await db.run('UPDATE tenants SET plan = ? WHERE id = ?', [planId, tenantId]);
  await audit.record({ tenantId, actor, action: 'billing.plan', target: planId, detail: { from: before?.plan } });
  return summary(tenantId);
}

// A database sequence, so two billing runs (or two servers) never hand out the same number.
async function nextNumber(q, now) {
  const row = await q.get("SELECT nextval('invoice_number_seq') AS n");
  return `KW-${now.getUTCFullYear()}-${String(row.n).padStart(6, '0')}`;
}

/** Issue the invoice for [start, start + 1 month) unless it exists already. */
async function issue(q, t, start, now) {
  const p = plan(t.plan);
  const end = addMonth(start);
  const due = new Date(Math.max(now.getTime(), start.getTime()) + config.grace_days * DAY);
  const row = await q.get(
    `INSERT INTO invoices (tenant_id, number, plan, period_start, period_end, amount, currency, due_at, issued_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, period_start) DO NOTHING RETURNING id, number, amount`,
    [t.id, await nextNumber(q, now), t.plan, start.toISOString(), end.toISOString(), p.price_monthly, config.currency, due.toISOString(), now.toISOString()],
  );
  if (row) await audit.record({ tenantId: t.id, actor: SYSTEM, action: 'billing.invoice', target: row.number, detail: { amount: row.amount, plan: t.plan } }, q);
  return row;
}

/**
 * The daily billing run: end trials, issue the next month's invoices, suspend for overdue invoices.
 * Safe to run as often as you like; `now` is injectable for tests.
 */
export async function run(now = new Date()) {
  const out = { invoiced: [], suspended: [] };
  const tenants = await db.all("SELECT * FROM tenants WHERE billing_state IN ('trial', 'active')");
  for (const t of tenants) {
    // One company's problem must not stop the others being billed (or suspended) this run.
    try { await db.tx(async (q) => {
      if (t.billing_state === 'trial') {
        if (new Date(t.trial_ends_at) > now) return;
        const inv = await endTrial(q, t.id, 'trial_days', new Date(t.trial_ends_at), now);
        if (inv) out.invoiced.push(inv.number);
        return;
      }
      const last = await q.get('SELECT period_end FROM invoices WHERE tenant_id = ? ORDER BY period_end DESC LIMIT 1', [t.id]);
      // Renew only while the last month was paid; an unpaid one leads to suspension, not a pile of invoices.
      const open = await q.get("SELECT 1 FROM invoices WHERE tenant_id = ? AND status = 'open'", [t.id]);
      if (!open && (!last || new Date(last.period_end) <= now)) {
        // No invoice yet (made active by hand, before any trial ended): bill from today.
        const inv = await issue(q, t, last ? new Date(last.period_end) : now, now);
        if (inv) out.invoiced.push(inv.number);
      }
    }); } catch (e) {
      console.error(`[billing] ${t.id}:`, e.message);
    }
  }
  // Overdue: suspend the site (staff can still sign in to see the invoice; see app.js).
  const overdue = await db.all(
    `SELECT DISTINCT t.id FROM invoices i JOIN tenants t ON t.id = i.tenant_id
     WHERE i.status = 'open' AND i.due_at < ? AND t.status = 'active' AND t.billing_state <> 'comp'`,
    [now.toISOString()],
  );
  for (const { id } of overdue) {
    await db.run("UPDATE tenants SET status = 'suspended', suspended_reason = 'billing' WHERE id = ? AND status = 'active'", [id]);
    await audit.record({ tenantId: id, actor: SYSTEM, action: 'tenant.suspend', target: id, detail: { reason: 'invoice overdue' } });
    out.suspended.push(id);
  }
  return out;
}

/**
 * End a trial (day 90, or the first sale on Clik): invoice the first month from `start` and go active.
 * Runs inside the caller's transaction; does nothing unless the company is still on trial.
 */
export async function endTrial(q, tenantId, reason, start = new Date(), now = new Date()) {
  // A first sale ends only trials under these rules (started on verification); older trials run their days.
  const t = await q.get(`UPDATE tenants SET billing_state = 'active', trial_end_reason = ?, trial_ends_at = LEAST(trial_ends_at, ?)
    WHERE id = ? AND billing_state = 'trial' ${reason === 'first_sale' ? 'AND trial_started_at IS NOT NULL' : ''} RETURNING *`, [reason, start.toISOString(), tenantId]);
  if (!t) return null;
  const inv = await issue(q, t, start, now);
  await audit.record({ tenantId, actor: SYSTEM, action: 'billing.trial_end', target: reason, detail: { invoice: inv?.number } }, q);
  return inv;
}

/** Clik has verified the business (KYB): it may publish, and its free trial starts now (once). */
export async function markVerified(tenantId, now = new Date(), actor = SYSTEM) {
  return db.tx(async (q) => {
    const before = await q.get('SELECT billing_state FROM tenants WHERE id = ? AND NOT kyb_verified FOR UPDATE', [tenantId]);
    if (!before) return false;
    const trial = before.billing_state === 'pending';
    await q.run(`UPDATE tenants SET kyb_verified = true${trial ? ", billing_state = 'trial', trial_started_at = ?, trial_ends_at = ?, trial_end_reason = ''" : ''} WHERE id = ?`,
      trial ? [now.toISOString(), new Date(now.getTime() + TRIAL_DAYS * DAY).toISOString(), tenantId] : [tenantId]);
    await audit.record({ tenantId, actor, action: 'billing.verified', target: tenantId, detail: { trial } }, q);
    return true;
  });
}

/** Record a payment made outside Kweli. Lifts a billing suspension once nothing is overdue. */
export async function markPaid(invoiceId, { ref = '', note = '' } = {}, actor = SYSTEM, now = new Date()) {
  const inv = await db.get("UPDATE invoices SET status = 'paid', paid_at = ?, paid_ref = ?, note = ? WHERE id = ? AND status = 'open' RETURNING *",
    [now.toISOString(), String(ref).slice(0, 60), String(note).slice(0, 300), Number(invoiceId)]);
  if (!inv) throw new SalesError('No open invoice with that number', 404);
  await audit.record({ tenantId: inv.tenant_id, actor, action: 'billing.paid', target: inv.number, detail: { ref: inv.paid_ref, amount: inv.amount } });
  await resumeIfSettled(inv.tenant_id, actor, now, 'invoice paid');
  return inv;
}

/** Lift a billing suspension once nothing is overdue (never one the super-admin made). */
async function resumeIfSettled(tenantId, actor, now, reason) {
  const still = await db.get("SELECT 1 FROM invoices WHERE tenant_id = ? AND status = 'open' AND due_at < ?", [tenantId, now.toISOString()]);
  if (still) return;
  const r = await db.get("UPDATE tenants SET status = 'active', suspended_reason = '' WHERE id = ? AND status = 'suspended' AND suspended_reason = 'billing' RETURNING id", [tenantId]);
  if (r) await audit.record({ tenantId, actor, action: 'tenant.resume', target: tenantId, detail: { reason } });
}

export async function voidInvoice(invoiceId, note, actor) {
  const inv = await db.get("UPDATE invoices SET status = 'void', note = ? WHERE id = ? AND status = 'open' RETURNING *", [String(note || '').slice(0, 300), Number(invoiceId)]);
  if (!inv) throw new SalesError('No open invoice with that number', 404);
  await audit.record({ tenantId: inv.tenant_id, actor, action: 'billing.void', target: inv.number, detail: { note } });
  await resumeIfSettled(inv.tenant_id, actor, new Date(), 'invoice voided');
  return inv;
}

/** Super-admin: extend or restart a trial, or make a company complimentary. */
export async function setState(tenantId, { state, trialDays }, actor) {
  // Trial or a paid plan only for a business Clik has verified (complimentary is Kweli's own call).
  if (state === 'trial' || state === 'active') {
    const t = await db.get('SELECT kyb_verified FROM tenants WHERE id = ?', [tenantId]);
    if (t && !t.kyb_verified) throw new SalesError('Clik has not verified this business yet: its trial starts when it is verified');
  }
  if (state === 'comp') await db.run("UPDATE tenants SET billing_state = 'comp' WHERE id = ?", [tenantId]);
  else if (state === 'trial') {
    const days = Math.min(Math.max(Number(trialDays) || config.trial_days, 1), 365);
    await db.run("UPDATE tenants SET billing_state = 'trial', trial_started_at = CASE WHEN billing_state = 'trial' THEN trial_started_at ELSE COALESCE(trial_started_at, now()) END, trial_end_reason = '', trial_ends_at = now() + make_interval(days => ?::int) WHERE id = ?", [days, tenantId]);
  } else if (state === 'active') await db.run("UPDATE tenants SET billing_state = 'active' WHERE id = ?", [tenantId]);
  else throw new SalesError('State must be trial, active or comp');
  await audit.record({ tenantId, actor, action: 'billing.state', target: state, detail: { trialDays } });
  return summary(tenantId);
}

export const invoices = ({ status } = {}) =>
  db.all(`SELECT i.*, t.name AS tenant_name FROM invoices i JOIN tenants t ON t.id = i.tenant_id ${status ? 'WHERE i.status = ?' : ''} ORDER BY i.issued_at DESC LIMIT 300`, status ? [status] : []);
