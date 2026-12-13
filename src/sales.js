import crypto from 'node:crypto';
import { db } from './db.js'; // live binding: set once db.init() has run
import { cleanCampaign } from './campaign.js';

const tx = (fn) => db.tx(fn);

/** Pipeline stages, in order. `checkout` is the short hold while the booking fee is being paid. */
export const STAGES = [
  { id: 'enquiry', label: 'Enquiry' },
  { id: 'visit_booked', label: 'Site visit booked' },
  { id: 'visited', label: 'Visited site' },
  { id: 'checkout', label: 'Paying booking fee' },
  { id: 'reserved', label: 'Reserved (deposit due)' },
  { id: 'deposit_paid', label: 'Deposit paid / installments' },
  { id: 'paid_in_full', label: 'Paid in full' },
  { id: 'title_processing', label: 'Title processing' },
  { id: 'title_issued', label: 'Title issued' },
  { id: 'lost', label: 'Lost / expired' },
];
const STAGE_IDS = new Set(STAGES.map((s) => s.id));
export const isStage = (s) => STAGE_IDS.has(s);
/** Leads: nothing chosen or paid yet. */
export const LEAD_STAGES = ['enquiry', 'visit_booked', 'visited'];

export const CHECKOUT_HOLD_MIN = 15;
export const CASH_DAYS = 30;

export class SalesError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newRef(prefix = 'SP') {
  const bytes = crypto.randomBytes(6);
  let s = prefix;
  for (const b of bytes) s += REF_ALPHABET[b % REF_ALPHABET.length];
  return s; // 8 chars: fits M-Pesa's 12-char AccountReference
}

/** Normalise to digits with country code. Kenyan local forms become 254XXXXXXXXX. */
export function normalizePhone(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (/^0[17]\d{8}$/.test(d)) d = '254' + d.slice(1);
  if (/^[17]\d{8}$/.test(d)) d = '254' + d;
  if (!/^\d{9,15}$/.test(d)) throw new SalesError('Enter a valid phone number, e.g. 0712 345 678');
  return d;
}
export const isMpesaPhone = (p) => /^254[17]\d{8}$/.test(p);

const roundUp = (n, step) => Math.ceil(n / step) * step;
const addDays = (iso, days) => new Date(Date.parse(iso) + days * 86400000).toISOString();
const addMonths = (iso, m) => {
  const d = new Date(iso);
  d.setUTCMonth(d.getUTCMonth() + m);
  return d.toISOString();
};

export async function getProject(q, t, id) {
  const p = await q.get('SELECT * FROM projects WHERE tenant_id = ? AND id = ?', [t, String(id ?? '')]);
  if (!p) throw new SalesError('Project not found', 404);
  return { ...p, amenities: JSON.parse(p.amenities), boundary: JSON.parse(p.boundary), roads: JSON.parse(p.roads), plans: JSON.parse(p.plans), building: JSON.parse(p.building || 'null') };
}
export async function getPlot(q, t, id) {
  const p = await q.get('SELECT * FROM plots WHERE tenant_id = ? AND id = ?', [t, String(id ?? '')]);
  if (!p) throw new SalesError('Listing not found', 404);
  return { ...p, polygon: JSON.parse(p.polygon) };
}
const iso = (d) => (d instanceof Date ? d.toISOString() : d);
const tagOf = (c) => { const x = cleanCampaign(c); return x ? JSON.stringify(x) : ''; };

/** Payment schedule from fixed amounts. Each row carries the cumulative total due by then. */
export function buildSchedule({ price, deposit, bookingFee, titleFee, months, startIso, depositDays, depositPct }) {
  const depositDue = addDays(startIso, depositDays);
  const schedule = [{ label: 'Booking fee (reserves it)', amount: bookingFee, due: startIso }];
  if (deposit > bookingFee)
    schedule.push({ label: months === 0 ? 'Balance of purchase price' : `Deposit balance (${depositPct}% deposit)`, amount: deposit - bookingFee, due: depositDue });
  if (months > 0) {
    const rest = price - deposit;
    const each = Math.floor(rest / months / 100) * 100;
    for (let i = 1; i <= months; i++) {
      const amount = i === months ? rest - each * (months - 1) : each;
      schedule.push({ label: `Installment ${i} of ${months}`, amount, due: addMonths(startIso, i) });
    }
  }
  schedule.push({ label: 'Title processing fee', amount: titleFee, due: schedule.at(-1).due });
  // In date order: a long deposit window can fall due after the first installments.
  schedule.sort((a, b) => Date.parse(a.due) - Date.parse(b.due));
  let cumulative = 0;
  for (const row of schedule) row.cumulative = cumulative += row.amount;
  return { schedule, depositDue };
}

/** Price, deposit and payment schedule for a plot on a plan (months; 0 = cash). */
export function quote(project, plot, months, startIso = new Date().toISOString()) {
  months = Number(months);
  if (!project.plans.includes(months)) throw new SalesError('That payment plan is not offered for this project');
  const price = months === 0 ? plot.price : roundUp(plot.price * (1 + project.instalment_markup_pct / 100), 1000);
  const deposit = months === 0 ? price : roundUp((price * project.deposit_pct) / 100, 1000);
  const bookingFee = Math.min(project.booking_fee, deposit);
  const { schedule, depositDue } = buildSchedule({
    price, deposit, bookingFee, titleFee: project.title_fee, months,
    startIso, depositDays: months === 0 ? CASH_DAYS : project.reservation_days, depositPct: project.deposit_pct,
  });
  return {
    months,
    price,
    cashPrice: plot.price,
    deposit,
    bookingFee,
    titleFee: project.title_fee,
    total: price + project.title_fee,
    monthly: months > 0 ? schedule.find((r) => r.label.startsWith('Installment'))?.amount : 0,
    depositDue,
    schedule,
  };
}

async function upsertCustomer(q, t, { name, phone, email }, { rename = true } = {}) {
  name = String(name || '').trim().slice(0, 120);
  if (name.length < 2) throw new SalesError('Enter your full name');
  email = String(email || '').trim().slice(0, 200);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new SalesError('Enter a valid email address');
  const existing = await q.get('SELECT * FROM customers WHERE tenant_id = ? AND phone = ?', [t, phone]);
  if (existing) {
    // Staff adding a known phone (a move or a tenancy) keep the name the person gave; the person's own forms update it.
    if (rename) await q.run("UPDATE customers SET name = ?, email = COALESCE(NULLIF(?, ''), email) WHERE tenant_id = ? AND id = ?", [name, email, t, existing.id]);
    else await q.run("UPDATE customers SET email = COALESCE(NULLIF(email, ''), ?) WHERE tenant_id = ? AND id = ?", [email, t, existing.id]);
    return existing.id;
  }
  return (await q.get('INSERT INTO customers (tenant_id, name, phone, email) VALUES (?, ?, ?, ?) RETURNING id', [t, name, phone, email])).id;
}

export async function logEvent(q, t, dealId, kind, note = '') {
  await q.run('INSERT INTO events (tenant_id, deal_id, kind, note) VALUES (?, ?, ?, ?)', [t, dealId, kind, note]);
}

async function setStage(q, deal, stage, note) {
  await q.run('UPDATE deals SET stage = ?, updated_at = now() WHERE tenant_id = ? AND id = ?', [stage, deal.tenant_id, deal.id]);
  await logEvent(q, deal.tenant_id, deal.id, 'stage', `${deal.stage} → ${stage}${note ? ': ' + note : ''}`);
  deal.stage = stage;
}

const getDeal = (q, t, id) => q.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ?', [t, Number(id) || 0]);

/** Book a free site visit. Creates (or reuses) a lead in the pipeline. */
export async function bookSiteVisit(t, { projectId, plotId, name, phone, email, date, pickup, campaign }, brand) {
  const project = await getProject(db, t, projectId);
  phone = normalizePhone(phone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new SalesError('Pick a visit date');
  const day = new Date(date + 'T00:00:00Z');
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  if (day < today || day - today > 60 * 86400000) throw new SalesError('Pick a date within the next 60 days');
  if (!brand.siteVisitDays.includes(day.getUTCDay())) throw new SalesError('Site visits are not run on that day of the week');
  if (!brand.siteVisitPickupPoints.includes(pickup)) throw new SalesError('Pick a pickup point');
  if (plotId) {
    const plot = await getPlot(db, t, plotId);
    if (plot.project_id !== project.id) throw new SalesError('Listing not found', 404);
  }
  return tx(async (q) => {
    const customerId = await upsertCustomer(q, t, { name, phone, email });
    let deal = await q.get(
      "SELECT * FROM deals WHERE tenant_id = ? AND customer_id = ? AND project_id = ? AND stage IN ('enquiry','visit_booked','visited') ORDER BY id DESC",
      [t, customerId, project.id],
    );
    if (deal?.stage === 'enquiry') await setStage(q, deal, 'visit_booked', 'Booked a site visit');
    if (!deal) {
      deal = await q.get(
        "INSERT INTO deals (tenant_id, ref, customer_id, project_id, plot_id, stage, source, campaign, assigned_to) VALUES (?, ?, ?, ?, ?, 'visit_booked', 'site_visit_form', ?, ?) RETURNING *",
        [t, newRef(), customerId, project.id, plotId || null, tagOf(campaign), project.agent_id ?? null],
      );
      await logEvent(q, t, deal.id, 'created', 'Lead from site-visit form');
    } else if (!deal.campaign && tagOf(campaign)) {
      await q.run("UPDATE deals SET campaign = ? WHERE tenant_id = ? AND id = ? AND campaign = ''", [tagOf(campaign), t, deal.id]);
    }
    await q.run('INSERT INTO site_visits (tenant_id, deal_id, visit_date, pickup) VALUES (?, ?, ?, ?)', [t, deal.id, date, pickup]);
    await logEvent(q, t, deal.id, 'site_visit', `Booked for ${date}, pickup ${pickup}`);
    return { ref: deal.ref, date, pickup, project: project.name };
  });
}

/** Start an online reservation: holds the plot while the buyer pays the booking fee. */
export async function startReservation(t, { plotId, months, name, phone, email, campaign }) {
  const plot = await getPlot(db, t, plotId);
  const project = await getProject(db, t, plot.project_id);
  if (project.status !== 'for_sale') throw new SalesError('This project is not open for sale');
  if (plot.rent_monthly || plot.nightly_rate) throw new SalesError('This one is to let, not for sale. Book a viewing or take it on Clik.');
  if (!(project.booking_fee > 0)) throw new SalesError('This one is reserved by talking to us: book a viewing or send a question.');
  phone = normalizePhone(phone);
  if (!isMpesaPhone(phone)) throw new SalesError('Enter a Safaricom M-Pesa number (07… or 01…) to pay the booking fee');
  const now = new Date().toISOString();
  const q0 = quote(project, plot, months, now);
  return tx(async (q) => {
    // Take the plot atomically: only one checkout can move it from available to held.
    const took = await q.get("UPDATE plots SET status = 'held' WHERE tenant_id = ? AND id = ? AND status = 'available' RETURNING id", [t, plot.id]);
    if (!took) throw new SalesError('Sorry, this one was just taken. Please pick another.', 409);
    const customerId = await upsertCustomer(q, t, { name, phone, email });
    const holdUntil = new Date(Date.now() + CHECKOUT_HOLD_MIN * 60000).toISOString();
    // Reuse the buyer's open lead for this project so the pipeline shows one deal.
    const lead = await q.get(
      "SELECT * FROM deals WHERE tenant_id = ? AND customer_id = ? AND project_id = ? AND stage IN ('enquiry','visit_booked','visited') ORDER BY id DESC",
      [t, customerId, project.id],
    );
    let deal;
    if (lead) {
      deal = await q.get(
        `UPDATE deals SET plot_id = ?, plan_months = ?, price = ?, deposit = ?, booking_fee = ?, title_fee = ?,
         stage = 'checkout', hold_until = ?, campaign = CASE WHEN campaign = '' THEN ? ELSE campaign END, updated_at = now() WHERE tenant_id = ? AND id = ? RETURNING *`,
        [plot.id, q0.months, q0.price, q0.deposit, q0.bookingFee, q0.titleFee, holdUntil, tagOf(campaign), t, lead.id],
      );
      await logEvent(q, t, deal.id, 'stage', `${lead.stage} → checkout: chose plot ${plot.number}`);
    } else {
      deal = await q.get(
        `INSERT INTO deals (tenant_id, ref, customer_id, project_id, plot_id, plan_months, price, deposit, booking_fee, title_fee, stage, hold_until, source, campaign, assigned_to)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'checkout', ?, 'online_reservation', ?, ?) RETURNING *`,
        [t, newRef(), customerId, project.id, plot.id, q0.months, q0.price, q0.deposit, q0.bookingFee, q0.titleFee, holdUntil, tagOf(campaign), project.agent_id ?? null],
      );
      await logEvent(q, t, deal.id, 'created', `Online reservation of plot ${plot.number}`);
    }
    return { ref: deal.ref, dealId: deal.id, phone, holdUntil, quote: q0, plot: { id: plot.id, number: plot.number }, project: project.name };
  });
}

export async function getDealByRef(t, ref) {
  const deal = await db.get('SELECT * FROM deals WHERE tenant_id = ? AND ref = ?', [t, String(ref || '').toUpperCase().trim()]);
  if (!deal) throw new SalesError('Booking reference not found', 404);
  return deal;
}

export async function paidTotal(q, t, dealId) {
  return (await q.get("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE tenant_id = ? AND deal_id = ? AND status = 'success'", [t, dealId])).t;
}

/**
 * A deal's payment schedule in date order, with approved late-payment charges (each joins on the day it
 * was approved plus its own days to pay). Rows carry the cumulative total due by then. Pure, so reports
 * can build many at once.
 */
export function dealSchedule(deal, project, charges = []) {
  const s = buildSchedule({
    price: deal.price, deposit: deal.deposit, bookingFee: deal.booking_fee, titleFee: deal.title_fee,
    months: deal.plan_months, startIso: iso(deal.plan_start || deal.reserved_at || deal.created_at),
    depositDays: deal.deposit_days ?? (deal.plan_months === 0 ? CASH_DAYS : project.reservation_days), depositPct: project.deposit_pct,
  });
  if (charges.length) {
    for (const c of charges) {
      const days = JSON.parse(c.detail || '{}').dueInDays ?? 0;
      s.schedule.push({ label: 'Late-payment charge', amount: c.amount, due: iso(new Date(Date.parse(iso(c.decided_at)) + days * 864e5)) });
    }
    s.schedule.sort((a, b) => Date.parse(a.due) - Date.parse(b.due));
    let cum = 0;
    for (const r of s.schedule) r.cumulative = cum += r.amount;
  }
  return s.schedule;
}

/** Full account view of a deal: plot, schedule with paid/arrears, payments, events. */
export async function dealSummary(deal, q = db) {
  const t = deal.tenant_id;
  const project = await getProject(q, t, deal.project_id);
  const plot = deal.plot_id ? await getPlot(q, t, deal.plot_id) : null;
  const customer = await q.get('SELECT * FROM customers WHERE tenant_id = ? AND id = ?', [t, deal.customer_id]);
  const paid = await paidTotal(q, t, deal.id);
  let schedule = [];
  let arrears = 0;
  let nextDue = null;
  if (plot && deal.plan_months != null) {
    const charges = await q.all("SELECT amount, decided_at, detail FROM deal_changes WHERE tenant_id = ? AND deal_id = ? AND kind = 'charge' AND status = 'approved' ORDER BY decided_at", [t, deal.id]);
    const s = { schedule: dealSchedule(deal, project, charges) };
    const now = Date.now();
    schedule = s.schedule.map((r) => {
      const status = paid >= r.cumulative ? 'paid' : paid > r.cumulative - r.amount ? 'part_paid' : Date.parse(r.due) < now ? 'overdue' : 'due';
      return { ...r, status };
    });
    const dueByNow = s.schedule.filter((r) => Date.parse(r.due) <= now).at(-1)?.cumulative || 0;
    arrears = deal.stage === 'checkout' ? 0 : Math.max(0, dueByNow - paid);
    nextDue = schedule.find((r) => r.status !== 'paid') || null;
  }
  const total = (deal.price || 0) + (deal.title_fee || 0) + (deal.charges || 0);
  return {
    ref: deal.ref,
    stage: deal.stage,
    stageLabel: STAGES.find((s) => s.id === deal.stage)?.label,
    customer: { name: customer.name, phone: customer.phone, email: customer.email },
    project: { id: project.id, name: project.name, location: project.location, titleDays: project.title_days },
    plot: plot && { id: plot.id, number: plot.number, sizeLabel: plot.size_label, status: plot.status, floor: plot.floor, tour: plot.tour },
    noun: { apartments: 'Apartment', houses: 'House', commercial: 'Unit' }[project.kind] || 'Plot',
    planMonths: deal.plan_months,
    price: deal.price,
    deposit: deal.deposit,
    bookingFee: deal.booking_fee,
    titleFee: deal.title_fee,
    charges: deal.charges || 0,
    total,
    paid,
    balance: Math.max(0, total - paid),
    arrears,
    nextDue,
    holdUntil: deal.hold_until,
    reservedUntil: deal.reserved_until,
    lostReason: deal.lost_reason,
    schedule,
    payments: await q.all(
      'SELECT amount, method, status, receipt, created_at, completed_at, result_desc FROM payments WHERE tenant_id = ? AND deal_id = ? ORDER BY id DESC',
      [t, deal.id],
    ),
    visits: await q.all('SELECT visit_date, pickup, status FROM site_visits WHERE tenant_id = ? AND deal_id = ? ORDER BY visit_date DESC', [t, deal.id]),
  };
}

/** Move a deal forward after money arrives. Runs inside a transaction. */
/** For changes to a sale (plans.js): move the stage on if what is paid now covers it. */
export async function advanceForPaymentsFor(q, t, dealId) {
  await advanceForPayments(q, await getDeal(q, t, dealId));
}
export const upsertCustomerFor = (q, t, c, o) => upsertCustomer(q, t, c, o);

async function advanceForPayments(q, deal) {
  const t = deal.tenant_id;
  const paid = await paidTotal(q, t, deal.id);
  const project = await getProject(q, t, deal.project_id);
  if (deal.stage === 'lost') {
    await logEvent(q, t, deal.id, 'attention', `Payment received on a lost deal (total paid KES ${paid}). Review: refund or reinstate.`);
    return;
  }
  if (deal.stage === 'checkout' && paid >= deal.booking_fee) {
    const now = new Date().toISOString();
    const until = addDays(now, deal.plan_months === 0 ? CASH_DAYS : project.reservation_days);
    const depositDays = deal.plan_months === 0 ? CASH_DAYS : project.reservation_days;
    await q.run('UPDATE deals SET reserved_at = ?, reserved_until = ?, hold_until = NULL, deposit_days = ?, sold_by = COALESCE(sold_by, assigned_to) WHERE tenant_id = ? AND id = ?', [now, until, depositDays, t, deal.id]);
    deal.deposit_days = depositDays;
    await q.run("UPDATE plots SET status = 'reserved' WHERE tenant_id = ? AND id = ?", [t, deal.plot_id]);
    await setStage(q, deal, 'reserved', 'booking fee paid');
  }
  if (deal.stage === 'reserved' && paid >= deal.deposit) {
    await q.run("UPDATE plots SET status = 'sold' WHERE tenant_id = ? AND id = ?", [t, deal.plot_id]);
    await setStage(q, deal, 'deposit_paid', 'deposit paid, issue sale agreement');
  }
  if (deal.stage === 'deposit_paid' && paid >= deal.price + deal.title_fee + (deal.charges || 0)) {
    await setStage(q, deal, 'paid_in_full', 'start title transfer');
  }
}

/** Record a pending STK request against a deal. */
export async function addPendingPayment(t, { dealId, amount, phone, checkoutId }) {
  await db.run("INSERT INTO payments (tenant_id, deal_id, amount, method, phone, checkout_id) VALUES (?, ?, ?, 'mpesa_stk', ?, ?)", [t, dealId, amount, phone, checkoutId]);
}

/**
 * Record a completed STK payment (from Daraja's callback). The callback is platform-wide, so the
 * tenant comes from the payment row it names. Idempotent: a repeated callback changes nothing.
 */
export async function recordPaymentResult({ checkoutId, ok, receipt, amount, phone, resultDesc }) {
  return tx(async (q) => {
    const pay = await q.get('SELECT * FROM payments WHERE checkout_id = ? FOR UPDATE', [String(checkoutId || '')]);
    if (!pay) throw new SalesError('Unknown payment request', 404);
    const t = pay.tenant_id;
    if (pay.status !== 'pending') return pay; // duplicate callback
    if (!ok) {
      await q.run("UPDATE payments SET status = 'failed', result_desc = ?, completed_at = now() WHERE id = ?", [resultDesc || 'Failed', pay.id]);
      await logEvent(q, t, pay.deal_id, 'payment_failed', resultDesc || '');
      return { ...pay, status: 'failed' };
    }
    await q.run(
      "UPDATE payments SET status = 'success', receipt = ?, amount = ?, phone = COALESCE(NULLIF(?, ''), phone), result_desc = ?, completed_at = now() WHERE id = ?",
      [receipt, amount ?? pay.amount, phone || '', resultDesc || 'Success', pay.id],
    );
    await logEvent(q, t, pay.deal_id, 'payment', `KES ${amount ?? pay.amount} via M-Pesa, receipt ${receipt}`);
    await advanceForPayments(q, await getDeal(q, t, pay.deal_id));
    return q.get('SELECT * FROM payments WHERE id = ?', [pay.id]);
  });
}

/** Paybill (C2B) payment where the buyer typed the booking reference as the account number. Refs are unique across tenants. */
export async function recordPaybillPayment({ ref, amount, receipt, phone }) {
  return tx(async (q) => {
    const deal = await q.get('SELECT * FROM deals WHERE ref = ? FOR UPDATE', [String(ref || '').toUpperCase().trim()]);
    if (!deal) return { unmatched: true }; // keep for manual reconciliation in production
    if (await q.get('SELECT 1 FROM payments WHERE tenant_id = ? AND receipt = ?', [deal.tenant_id, receipt])) return { duplicate: true };
    await q.run(
      "INSERT INTO payments (tenant_id, deal_id, amount, method, status, phone, receipt, result_desc, completed_at) VALUES (?, ?, ?, 'mpesa_paybill', 'success', ?, ?, 'Paybill', now())",
      [deal.tenant_id, deal.id, amount, phone || '', receipt],
    );
    await logEvent(q, deal.tenant_id, deal.id, 'payment', `KES ${amount} via Paybill, receipt ${receipt}`);
    await advanceForPayments(q, deal);
    return { ok: true, ref: deal.ref };
  });
}

/** Manual payment entered by staff (bank transfer, cheque, cash at office). */
export async function recordManualPayment(t, dealId, { amount, method, receipt }) {
  amount = Math.round(Number(amount));
  if (!(amount > 0)) throw new SalesError('Enter an amount');
  if (!['bank', 'cash', 'mpesa_paybill'].includes(method)) throw new SalesError('Pick a payment method');
  receipt = String(receipt || '').trim().slice(0, 60);
  if (!receipt) throw new SalesError('Enter the receipt or transaction reference');
  return tx(async (q) => {
    const deal = await getDeal(q, t, dealId);
    if (!deal) throw new SalesError('Deal not found', 404);
    if (!deal.plot_id) throw new SalesError('Assign a plot before recording payments');
    if (await q.get('SELECT 1 FROM payments WHERE tenant_id = ? AND receipt = ?', [t, receipt])) throw new SalesError('That receipt is already recorded');
    await q.run(
      "INSERT INTO payments (tenant_id, deal_id, amount, method, status, receipt, result_desc, completed_at) VALUES (?, ?, ?, ?, 'success', ?, 'Recorded by staff', now())",
      [t, deal.id, amount, method, receipt],
    );
    await logEvent(q, t, deal.id, 'payment', `KES ${amount} via ${method} (staff), ref ${receipt}`);
    await advanceForPayments(q, deal);
  });
}

/** Staff stage changes that are not driven by money (visit attended, title steps, mark lost). */
export async function staffSetStage(t, dealId, stage, note) {
  if (!isStage(stage)) throw new SalesError('Unknown stage');
  const allowed = {
    visited: ['visit_booked', 'enquiry'],
    visit_booked: ['visited', 'lost'],
    title_processing: ['paid_in_full'],
    title_issued: ['title_processing'],
    lost: ['enquiry', 'visit_booked', 'visited', 'reserved'],
  };
  return tx(async (q) => {
    const deal = await getDeal(q, t, dealId);
    if (!deal) throw new SalesError('Deal not found', 404);
    if (!allowed[stage]?.includes(deal.stage)) throw new SalesError(`Can't move from "${deal.stage}" to "${stage}" by hand`);
    if (stage === 'lost') {
      await q.run('UPDATE deals SET lost_reason = ? WHERE tenant_id = ? AND id = ?', [note || 'Marked lost by staff', t, deal.id]);
      if (deal.plot_id && deal.stage === 'reserved') await q.run("UPDATE plots SET status = 'available' WHERE tenant_id = ? AND id = ?", [t, deal.plot_id]);
    }
    if (stage === 'visited') await q.run("UPDATE site_visits SET status = 'attended' WHERE tenant_id = ? AND deal_id = ? AND status = 'booked'", [t, deal.id]);
    await setStage(q, deal, stage, note);
  });
}

/** A question from the site: a lead at the Enquiry stage (or a note on the buyer's open lead). */
export async function enquire(t, { projectId, plotId, name, phone, email, message, campaign }) {
  const project = await getProject(db, t, projectId);
  phone = normalizePhone(phone);
  message = String(message ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (plotId) {
    const plot = await getPlot(db, t, plotId);
    if (plot.project_id !== project.id) throw new SalesError('Listing not found', 404);
  }
  return tx(async (q) => {
    const customerId = await upsertCustomer(q, t, { name, phone, email });
    let deal = await q.get(
      "SELECT * FROM deals WHERE tenant_id = ? AND customer_id = ? AND project_id = ? AND stage IN ('enquiry','visit_booked','visited') ORDER BY id DESC",
      [t, customerId, project.id]);
    if (!deal) {
      deal = await q.get(
        "INSERT INTO deals (tenant_id, ref, customer_id, project_id, plot_id, stage, source, campaign, assigned_to) VALUES (?, ?, ?, ?, ?, 'enquiry', 'enquiry_form', ?, ?) RETURNING *",
        [t, newRef(), customerId, project.id, plotId || null, tagOf(campaign), project.agent_id ?? null]);
      await logEvent(q, t, deal.id, 'created', 'Lead from the enquiry form');
    }
    await logEvent(q, t, deal.id, 'enquiry', message || '(no message)');
    return { ref: deal.ref, project: project.name };
  });
}

/**
 * A signed-in buyer opened a full walk-through: their open lead for the project (one is made if they have
 * none, looked after by the project's agent), with a note in its history. Returns the deal id.
 */
export async function tourLead(t, { customerId, customerIds = [customerId], projectId, plotId = null, title = '' }) {
  const project = await getProject(db, t, projectId);
  return tx(async (q) => {
    // One buyer at a time (the row lock), so two tours opened at once make one lead.
    await q.get('SELECT id FROM customers WHERE tenant_id = ? AND id = ? FOR UPDATE', [t, customerId]);
    let deal = await q.get(
      `SELECT * FROM deals WHERE tenant_id = ? AND customer_id IN (${customerIds.map(() => '?').join(',')}) AND project_id = ? AND stage IN ('enquiry','visit_booked','visited') ORDER BY id DESC`,
      [t, ...customerIds, project.id]);
    if (!deal) {
      deal = await q.get(
        "INSERT INTO deals (tenant_id, ref, customer_id, project_id, plot_id, stage, source, assigned_to) VALUES (?, ?, ?, ?, ?, 'enquiry', 'tour', ?) RETURNING *",
        [t, newRef(), customerId, project.id, plotId, project.agent_id ?? null]);
      await logEvent(q, t, deal.id, 'created', `Lead from the walk-through${title ? `: ${title}` : ''}`);
    } else {
      await logEvent(q, t, deal.id, 'tour', `Opened the full walk-through${title ? `: ${title}` : ''}`);
    }
    return deal.id;
  });
}

/** Who looks after a lead, and when to call them next. */
export async function setFollowUp(t, dealId, { assignedTo, followUpOn, followUpNote } = {}, by = '', role = 'owner') {
  const deal = await getDeal(db, t, dealId);
  if (!deal) throw new SalesError('Deal not found', 404);
  const next = {};
  if (assignedTo !== undefined) {
    if (assignedTo === null || assignedTo === '') next.assigned_to = null;
    else {
      const u = await db.get("SELECT id, name, email FROM staff_users WHERE tenant_id = ? AND id = ? AND role <> 'viewer'", [t, Number(assignedTo) || 0]);
      if (!u) throw new SalesError('Pick someone on your team');
      next.assigned_to = u.id;
    }
    if (String(next.assigned_to ?? '') !== String(deal.assigned_to ?? '') && !LEAD_STAGES.includes(deal.stage) && deal.stage !== 'lost') {
      // Past the lead stages the person also gets the sale's commission: only an owner moves it.
      if (role !== 'owner') throw new SalesError('Only an owner can move a sale to someone else', 403);
      if (!['checkout'].includes(deal.stage)) next.sold_by = next.assigned_to;
    }
  }
  if (followUpOn !== undefined) {
    if (followUpOn === null || followUpOn === '') next.follow_up_on = null;
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(String(followUpOn)) || Number.isNaN(Date.parse(followUpOn)) || new Date(`${followUpOn}T00:00:00Z`).toISOString().slice(0, 10) !== followUpOn) throw new SalesError('Pick a follow-up date');
    else next.follow_up_on = followUpOn;
  }
  if (followUpNote !== undefined) next.follow_up_note = String(followUpNote ?? '').trim().slice(0, 300);
  const keys = Object.keys(next);
  if (!keys.length) return { ok: true };
  await db.run(`UPDATE deals SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = now() WHERE tenant_id = ? AND id = ?`, [...keys.map((k) => next[k]), t, deal.id]);
  const who = next.assigned_to !== undefined ? (next.assigned_to ? (await db.get('SELECT name, email FROM staff_users WHERE id = ?', [next.assigned_to])) : null) : undefined;
  const parts = [];
  if (who !== undefined) parts.push(who ? `assigned to ${who.name || who.email}` : 'unassigned');
  if (next.follow_up_on !== undefined) parts.push(next.follow_up_on ? `follow up on ${next.follow_up_on}${next.follow_up_note ? `: ${next.follow_up_note}` : ''}` : 'follow-up cleared');
  if (parts.length) await logEvent(db, t, deal.id, 'follow_up', `${parts.join('; ')}${by ? ` (by ${by})` : ''}`);
  return { ok: true };
}

/** Calls to make: leads and buyers with a follow-up date up to `days` ahead, overdue first. */
export async function followUps(t, { userId, days = 7 } = {}) {
  return db.all(
    `SELECT d.id, d.ref, d.stage, to_char(d.follow_up_on, 'YYYY-MM-DD') AS follow_up_on, d.follow_up_note, d.assigned_to, c.name AS customer, c.phone, p.name AS project, p.kind, pl.number AS plot, s.name AS assignee
     FROM deals d JOIN customers c ON c.tenant_id = d.tenant_id AND c.id = d.customer_id
     JOIN projects p ON p.tenant_id = d.tenant_id AND p.id = d.project_id
     LEFT JOIN plots pl ON pl.tenant_id = d.tenant_id AND pl.id = d.plot_id
     LEFT JOIN staff_users s ON s.tenant_id = d.tenant_id AND s.id = d.assigned_to
     WHERE d.tenant_id = ? AND d.follow_up_on IS NOT NULL AND d.follow_up_on <= (now() AT TIME ZONE 'Africa/Nairobi')::date + make_interval(days => ?::int)
       AND d.stage NOT IN ('lost', 'title_issued') ${userId ? 'AND d.assigned_to = ?' : ''}
     ORDER BY d.follow_up_on, d.id`,
    userId ? [t, Math.min(60, Number(days) || 7), userId] : [t, Math.min(60, Number(days) || 7)]);
}

/** Staff note on a deal. */
export async function addNote(t, dealId, note) {
  note = String(note || '').trim().slice(0, 1000);
  if (!note) throw new SalesError('Write a note');
  if (!(await getDeal(db, t, dealId))) throw new SalesError('Deal not found', 404);
  await logEvent(db, t, Number(dealId), 'note', note);
}

/** Release abandoned checkouts and reservations whose deposit deadline has passed (all tenants). */
export async function sweepExpired() {
  return tx(async (q) => {
    let released = 0;
    for (const d of await q.all("SELECT * FROM deals WHERE stage = 'checkout' AND hold_until < now() FOR UPDATE")) {
      if (await q.get("SELECT 1 FROM payments WHERE tenant_id = ? AND deal_id = ? AND status = 'pending' AND created_at > now() - interval '2 minutes'", [d.tenant_id, d.id])) continue;
      await q.run("UPDATE plots SET status = 'available' WHERE tenant_id = ? AND id = ? AND status = 'held'", [d.tenant_id, d.plot_id]);
      await q.run("UPDATE deals SET lost_reason = 'Booking fee not paid in time', hold_until = NULL WHERE tenant_id = ? AND id = ?", [d.tenant_id, d.id]);
      await setStage(q, d, 'lost', 'checkout expired');
      released++;
    }
    for (const d of await q.all("SELECT * FROM deals WHERE stage = 'reserved' AND reserved_until < now() FOR UPDATE")) {
      await q.run("UPDATE plots SET status = 'available' WHERE tenant_id = ? AND id = ? AND status = 'reserved'", [d.tenant_id, d.plot_id]);
      await q.run("UPDATE deals SET lost_reason = 'Deposit not paid by the deadline' WHERE tenant_id = ? AND id = ?", [d.tenant_id, d.id]);
      await setStage(q, d, 'lost', 'reservation expired; booking fee refund per policy');
      released++;
    }
    return released;
  });
}
