import crypto from 'node:crypto';
import { db, tx } from './db.js';

/** Pipeline stages, in order. `checkout` is the short hold while the booking fee is being paid. */
export const STAGES = [
  { id: 'visit_booked', label: 'Site visit booked' },
  { id: 'visited', label: 'Visited site' },
  { id: 'checkout', label: 'Paying booking fee' },
  { id: 'reserved', label: 'Reserved (deposit due)' },
  { id: 'deposit_paid', label: 'Deposit paid / instalments' },
  { id: 'paid_in_full', label: 'Paid in full' },
  { id: 'title_processing', label: 'Title processing' },
  { id: 'title_issued', label: 'Title issued' },
  { id: 'lost', label: 'Lost / expired' },
];
const STAGE_IDS = new Set(STAGES.map((s) => s.id));
export const isStage = (s) => STAGE_IDS.has(s);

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

export function getProject(id) {
  const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!p) throw new SalesError('Project not found', 404);
  return { ...p, amenities: JSON.parse(p.amenities), boundary: JSON.parse(p.boundary), roads: JSON.parse(p.roads), plans: JSON.parse(p.plans), building: JSON.parse(p.building || 'null') };
}
export function getPlot(id) {
  const p = db.prepare('SELECT * FROM plots WHERE id = ?').get(id);
  if (!p) throw new SalesError('Listing not found', 404);
  return { ...p, polygon: JSON.parse(p.polygon) };
}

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
      schedule.push({ label: `Instalment ${i} of ${months}`, amount, due: addMonths(startIso, i) });
    }
  }
  schedule.push({ label: 'Title processing fee', amount: titleFee, due: schedule.at(-1).due });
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
    monthly: months > 0 ? schedule.find((r) => r.label.startsWith('Instalment'))?.amount : 0,
    depositDue,
    schedule,
  };
}

function upsertCustomer({ name, phone, email }) {
  name = String(name || '').trim().slice(0, 120);
  if (name.length < 2) throw new SalesError('Enter your full name');
  email = String(email || '').trim().slice(0, 200);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new SalesError('Enter a valid email address');
  const existing = db.prepare('SELECT * FROM customers WHERE phone = ?').get(phone);
  if (existing) {
    db.prepare('UPDATE customers SET name = ?, email = COALESCE(NULLIF(?, \'\'), email) WHERE id = ?').run(name, email, existing.id);
    return existing.id;
  }
  return Number(db.prepare('INSERT INTO customers (name, phone, email) VALUES (?, ?, ?)').run(name, phone, email).lastInsertRowid);
}

export function logEvent(dealId, kind, note = '') {
  db.prepare('INSERT INTO events (deal_id, kind, note) VALUES (?, ?, ?)').run(dealId, kind, note);
}

function setStage(deal, stage, note) {
  db.prepare("UPDATE deals SET stage = ?, updated_at = datetime('now') WHERE id = ?").run(stage, deal.id);
  logEvent(deal.id, 'stage', `${deal.stage} → ${stage}${note ? ': ' + note : ''}`);
  deal.stage = stage;
}

/** Book a free site visit. Creates (or reuses) a lead in the pipeline. */
export function bookSiteVisit({ projectId, plotId, name, phone, email, date, pickup }, brand) {
  const project = getProject(projectId);
  phone = normalizePhone(phone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new SalesError('Pick a visit date');
  const day = new Date(date + 'T00:00:00Z');
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  if (day < today || day - today > 60 * 86400000) throw new SalesError('Pick a date within the next 60 days');
  if (!brand.siteVisitDays.includes(day.getUTCDay())) throw new SalesError('Site visits run Monday to Saturday');
  if (!brand.siteVisitPickupPoints.includes(pickup)) throw new SalesError('Pick a pickup point');
  if (plotId) getPlot(plotId);
  return tx(() => {
    const customerId = upsertCustomer({ name, phone, email });
    let deal = db
      .prepare("SELECT * FROM deals WHERE customer_id = ? AND project_id = ? AND stage IN ('visit_booked','visited') ORDER BY id DESC")
      .get(customerId, project.id);
    if (!deal) {
      const ref = newRef();
      const id = db
        .prepare("INSERT INTO deals (ref, customer_id, project_id, plot_id, stage, source) VALUES (?, ?, ?, ?, 'visit_booked', 'site_visit_form')")
        .run(ref, customerId, project.id, plotId || null).lastInsertRowid;
      deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(id);
      logEvent(deal.id, 'created', 'Lead from site-visit form');
    }
    db.prepare('INSERT INTO site_visits (deal_id, visit_date, pickup) VALUES (?, ?, ?)').run(deal.id, date, pickup);
    logEvent(deal.id, 'site_visit', `Booked for ${date}, pickup ${pickup}`);
    return { ref: deal.ref, date, pickup, project: project.name };
  });
}

/** Start an online reservation: holds the plot while the buyer pays the booking fee. */
export function startReservation({ plotId, months, name, phone, email }) {
  const plot = getPlot(plotId);
  const project = getProject(plot.project_id);
  if (project.status !== 'for_sale') throw new SalesError('This project is not open for sale');
  phone = normalizePhone(phone);
  if (!isMpesaPhone(phone)) throw new SalesError('Enter a Safaricom M-Pesa number (07… or 01…) to pay the booking fee');
  const now = new Date().toISOString();
  const q = quote(project, plot, months, now);
  return tx(() => {
    const fresh = db.prepare('SELECT status FROM plots WHERE id = ?').get(plot.id);
    if (fresh.status !== 'available') throw new SalesError('Sorry, this one was just taken. Please pick another.', 409);
    const customerId = upsertCustomer({ name, phone, email });
    db.prepare("UPDATE plots SET status = 'held' WHERE id = ?").run(plot.id);
    const holdUntil = new Date(Date.now() + CHECKOUT_HOLD_MIN * 60000).toISOString();
    // Reuse the buyer's open lead for this project so the pipeline shows one deal.
    const lead = db
      .prepare("SELECT * FROM deals WHERE customer_id = ? AND project_id = ? AND stage IN ('visit_booked','visited') ORDER BY id DESC")
      .get(customerId, project.id);
    let dealId;
    if (lead) {
      dealId = lead.id;
      db.prepare(
        `UPDATE deals SET plot_id = ?, plan_months = ?, price = ?, deposit = ?, booking_fee = ?, title_fee = ?,
         stage = 'checkout', hold_until = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(plot.id, q.months, q.price, q.deposit, q.bookingFee, q.titleFee, holdUntil, dealId);
      logEvent(dealId, 'stage', `${lead.stage} → checkout: chose plot ${plot.number}`);
    } else {
      dealId = Number(
        db
          .prepare(
            `INSERT INTO deals (ref, customer_id, project_id, plot_id, plan_months, price, deposit, booking_fee, title_fee, stage, hold_until, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'checkout', ?, 'online_reservation')`,
          )
          .run(newRef(), customerId, project.id, plot.id, q.months, q.price, q.deposit, q.bookingFee, q.titleFee, holdUntil).lastInsertRowid,
      );
      logEvent(dealId, 'created', `Online reservation of plot ${plot.number}`);
    }
    const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(dealId);
    return { ref: deal.ref, phone, holdUntil, quote: q, plot: { id: plot.id, number: plot.number }, project: project.name };
  });
}

export function getDealByRef(ref) {
  const deal = db.prepare('SELECT * FROM deals WHERE ref = ?').get(String(ref || '').toUpperCase().trim());
  if (!deal) throw new SalesError('Booking reference not found', 404);
  return deal;
}

export function paidTotal(dealId) {
  return db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE deal_id = ? AND status = 'success'").get(dealId).t;
}

/** Full account view of a deal: plot, schedule with paid/arrears, payments, events. */
export function dealSummary(deal) {
  const project = getProject(deal.project_id);
  const plot = deal.plot_id ? getPlot(deal.plot_id) : null;
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(deal.customer_id);
  const paid = paidTotal(deal.id);
  let schedule = [];
  let arrears = 0;
  let nextDue = null;
  if (plot && deal.plan_months != null) {
    const q = buildSchedule({
      price: deal.price, deposit: deal.deposit, bookingFee: deal.booking_fee, titleFee: deal.title_fee,
      months: deal.plan_months, startIso: deal.reserved_at || deal.created_at,
      depositDays: deal.plan_months === 0 ? CASH_DAYS : project.reservation_days, depositPct: project.deposit_pct,
    });
    const now = Date.now();
    schedule = q.schedule.map((r) => {
      const status = paid >= r.cumulative ? 'paid' : paid > r.cumulative - r.amount ? 'part_paid' : Date.parse(r.due) < now ? 'overdue' : 'due';
      return { ...r, status };
    });
    const dueByNow = q.schedule.filter((r) => Date.parse(r.due) <= now).at(-1)?.cumulative || 0;
    arrears = deal.stage === 'checkout' ? 0 : Math.max(0, dueByNow - paid);
    nextDue = schedule.find((r) => r.status !== 'paid') || null;
  }
  const total = (deal.price || 0) + (deal.title_fee || 0);
  return {
    ref: deal.ref,
    stage: deal.stage,
    stageLabel: STAGES.find((s) => s.id === deal.stage)?.label,
    customer: { name: customer.name, phone: customer.phone, email: customer.email },
    project: { id: project.id, name: project.name, location: project.location, titleDays: project.title_days },
    plot: plot && { id: plot.id, number: plot.number, sizeLabel: plot.size_label, status: plot.status, floor: plot.floor, tour: plot.tour },
    noun: project.kind === 'apartments' ? 'Apartment' : 'Plot',
    planMonths: deal.plan_months,
    price: deal.price,
    deposit: deal.deposit,
    bookingFee: deal.booking_fee,
    titleFee: deal.title_fee,
    total,
    paid,
    balance: Math.max(0, total - paid),
    arrears,
    nextDue,
    holdUntil: deal.hold_until,
    reservedUntil: deal.reserved_until,
    lostReason: deal.lost_reason,
    schedule,
    payments: db
      .prepare('SELECT amount, method, status, receipt, created_at, completed_at, result_desc FROM payments WHERE deal_id = ? ORDER BY id DESC')
      .all(deal.id),
    visits: db.prepare('SELECT visit_date, pickup, status FROM site_visits WHERE deal_id = ? ORDER BY visit_date DESC').all(deal.id),
  };
}

/** Move a deal forward after money arrives. Runs inside a transaction. */
function advanceForPayments(deal) {
  const paid = paidTotal(deal.id);
  const project = getProject(deal.project_id);
  if (deal.stage === 'lost') {
    logEvent(deal.id, 'attention', `Payment received on a lost deal (total paid KES ${paid}). Review: refund or reinstate.`);
    return;
  }
  if (deal.stage === 'checkout' && paid >= deal.booking_fee) {
    const now = new Date().toISOString();
    const until = addDays(now, deal.plan_months === 0 ? CASH_DAYS : project.reservation_days);
    db.prepare("UPDATE deals SET reserved_at = ?, reserved_until = ?, hold_until = NULL WHERE id = ?").run(now, until, deal.id);
    db.prepare("UPDATE plots SET status = 'reserved' WHERE id = ?").run(deal.plot_id);
    setStage(deal, 'reserved', 'booking fee paid');
  }
  if (deal.stage === 'reserved' && paid >= deal.deposit) {
    db.prepare("UPDATE plots SET status = 'sold' WHERE id = ?").run(deal.plot_id);
    setStage(deal, 'deposit_paid', 'deposit paid, issue sale agreement');
  }
  if (deal.stage === 'deposit_paid' && paid >= deal.price + deal.title_fee) {
    setStage(deal, 'paid_in_full', 'start title transfer');
  }
}

/** Record a completed payment (STK callback, Paybill confirmation, or a manual entry). Idempotent on receipt. */
export function recordPaymentResult({ checkoutId, ok, receipt, amount, phone, resultDesc }) {
  return tx(() => {
    const pay = db.prepare('SELECT * FROM payments WHERE checkout_id = ?').get(checkoutId);
    if (!pay) throw new SalesError('Unknown payment request', 404);
    if (pay.status !== 'pending') return pay; // duplicate callback
    if (!ok) {
      db.prepare("UPDATE payments SET status = 'failed', result_desc = ?, completed_at = datetime('now') WHERE id = ?").run(resultDesc || 'Failed', pay.id);
      logEvent(pay.deal_id, 'payment_failed', resultDesc || '');
      return { ...pay, status: 'failed' };
    }
    db.prepare(
      "UPDATE payments SET status = 'success', receipt = ?, amount = ?, phone = COALESCE(NULLIF(?, ''), phone), result_desc = ?, completed_at = datetime('now') WHERE id = ?",
    ).run(receipt, amount ?? pay.amount, phone || '', resultDesc || 'Success', pay.id);
    logEvent(pay.deal_id, 'payment', `KES ${amount ?? pay.amount} via M-Pesa, receipt ${receipt}`);
    const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(pay.deal_id);
    advanceForPayments(deal);
    return db.prepare('SELECT * FROM payments WHERE id = ?').get(pay.id);
  });
}

/** Paybill (C2B) payment where the buyer typed the booking reference as the account number. */
export function recordPaybillPayment({ ref, amount, receipt, phone }) {
  return tx(() => {
    if (db.prepare('SELECT 1 FROM payments WHERE receipt = ?').get(receipt)) return { duplicate: true };
    const deal = db.prepare('SELECT * FROM deals WHERE ref = ?').get(String(ref || '').toUpperCase().trim());
    if (!deal) return { unmatched: true }; // keep for manual reconciliation in production
    db.prepare(
      "INSERT INTO payments (deal_id, amount, method, status, phone, receipt, result_desc, completed_at) VALUES (?, ?, 'mpesa_paybill', 'success', ?, ?, 'Paybill', datetime('now'))",
    ).run(deal.id, amount, phone || '', receipt);
    logEvent(deal.id, 'payment', `KES ${amount} via Paybill, receipt ${receipt}`);
    advanceForPayments(deal);
    return { ok: true, ref: deal.ref };
  });
}

/** Manual payment entered by staff (bank transfer, cheque, cash at office). */
export function recordManualPayment(dealId, { amount, method, receipt }) {
  amount = Math.round(Number(amount));
  if (!(amount > 0)) throw new SalesError('Enter an amount');
  if (!['bank', 'cash', 'mpesa_paybill'].includes(method)) throw new SalesError('Pick a payment method');
  receipt = String(receipt || '').trim();
  if (!receipt) throw new SalesError('Enter the receipt or transaction reference');
  return tx(() => {
    const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(dealId);
    if (!deal) throw new SalesError('Deal not found', 404);
    if (!deal.plot_id) throw new SalesError('Assign a plot before recording payments');
    if (db.prepare('SELECT 1 FROM payments WHERE receipt = ?').get(receipt)) throw new SalesError('That receipt is already recorded');
    db.prepare(
      "INSERT INTO payments (deal_id, amount, method, status, receipt, result_desc, completed_at) VALUES (?, ?, ?, 'success', ?, 'Recorded by staff', datetime('now'))",
    ).run(deal.id, amount, method, receipt);
    logEvent(deal.id, 'payment', `KES ${amount} via ${method} (staff), ref ${receipt}`);
    advanceForPayments(deal);
  });
}

/** Staff stage changes that are not driven by money (visit attended, title steps, mark lost). */
export function staffSetStage(dealId, stage, note) {
  if (!isStage(stage)) throw new SalesError('Unknown stage');
  const allowed = {
    visited: ['visit_booked'],
    visit_booked: ['visited', 'lost'],
    title_processing: ['paid_in_full'],
    title_issued: ['title_processing'],
    lost: ['visit_booked', 'visited', 'reserved'],
  };
  return tx(() => {
    const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(dealId);
    if (!deal) throw new SalesError('Deal not found', 404);
    if (!allowed[stage]?.includes(deal.stage)) throw new SalesError(`Can't move from "${deal.stage}" to "${stage}" by hand`);
    if (stage === 'lost') {
      db.prepare('UPDATE deals SET lost_reason = ? WHERE id = ?').run(note || 'Marked lost by staff', deal.id);
      if (deal.plot_id && deal.stage === 'reserved') db.prepare("UPDATE plots SET status = 'available' WHERE id = ?").run(deal.plot_id);
    }
    if (stage === 'visited') db.prepare("UPDATE site_visits SET status = 'attended' WHERE deal_id = ? AND status = 'booked'").run(deal.id);
    setStage(deal, stage, note);
  });
}

/** Release abandoned checkouts and reservations whose deposit deadline has passed. */
export function sweepExpired() {
  const now = new Date().toISOString();
  return tx(() => {
    let released = 0;
    for (const d of db.prepare("SELECT * FROM deals WHERE stage = 'checkout' AND hold_until < ?").all(now)) {
      if (db.prepare("SELECT 1 FROM payments WHERE deal_id = ? AND status = 'pending' AND created_at > datetime('now','-2 minutes')").get(d.id)) continue;
      db.prepare("UPDATE plots SET status = 'available' WHERE id = ? AND status = 'held'").run(d.plot_id);
      db.prepare("UPDATE deals SET lost_reason = 'Booking fee not paid in time', hold_until = NULL WHERE id = ?").run(d.id);
      setStage(d, 'lost', 'checkout expired');
      released++;
    }
    for (const d of db.prepare("SELECT * FROM deals WHERE stage = 'reserved' AND reserved_until < ?").all(now)) {
      db.prepare("UPDATE plots SET status = 'available' WHERE id = ? AND status = 'reserved'").run(d.plot_id);
      db.prepare("UPDATE deals SET lost_reason = 'Deposit not paid by the deadline' WHERE id = ?").run(d.id);
      setStage(d, 'lost', 'reservation expired; booking fee refund per policy');
      released++;
    }
    return released;
  });
}
