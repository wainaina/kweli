// Lettings: a tenancy on a unit to let, a rent ledger (a charge each month on the due day, payments
// recorded by staff), arrears, and repairs (maintenance requests from staff or the tenant). Tenants see
// their ledger and report repairs with their tenancy reference and phone. No money moves through Kweli.
import { db } from './db.js';
import { SalesError, getPlot, normalizePhone, newRef, upsertCustomerFor } from './sales.js';
import * as clik from './clik.js';

const tx = (fn) => db.tx(fn);
const dayOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const money = (v, what, { zero = false } = {}) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 0 || (!zero && n === 0) || n > 100_000_000) throw new SalesError(`Enter the ${what} in KES`);
  return n;
};
const nairobiDay = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
const kes = (n) => `KES ${Math.round(n).toLocaleString('en-KE')}`;
export const REPAIR_STATUS = ['open', 'in_progress', 'done'];

/** Rent due date for a month: the due day, or the month's last day if shorter. */
function dueIn(period, dueDay) {
  const [y, m] = period.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${period}-${String(Math.min(dueDay, last)).padStart(2, '0')}`;
}
const nextPeriod = (p) => { const [y, m] = p.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };

/** A charge for every month of the tenancy up to this month (idempotent). */
async function charge(q, t, ten, today = nairobiDay()) {
  if (ten.status !== 'active') return;
  let period = ten.start_on.slice(0, 7);
  const end = (ten.end_on && ten.end_on < today ? ten.end_on : today).slice(0, 7);
  while (period <= end) {
    // The first month's rent is due on the start day if the usual due day has already passed.
    const due = dueIn(period, ten.due_day);
    await q.run(`INSERT INTO rent_charges (tenant_id, tenancy_id, period, amount, due_on) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenancy_id, period) DO NOTHING`,
      [t, ten.id, period, ten.rent, due < ten.start_on ? ten.start_on : due]);
    period = nextPeriod(period);
  }
}

export async function chargeAll(today = nairobiDay()) {
  const all = await db.all("SELECT id, tenant_id, rent, due_day, status, to_char(start_on, 'YYYY-MM-DD') AS start_on, to_char(end_on, 'YYYY-MM-DD') AS end_on FROM tenancies WHERE status = 'active'");
  for (const ten of all) await charge(db, ten.tenant_id, ten, today);
  return all.length;
}

const TEN = `SELECT x.*, to_char(x.start_on, 'YYYY-MM-DD') AS start_day, to_char(x.end_on, 'YYYY-MM-DD') AS end_day, c.name AS tenant_name, c.phone, c.email,
  pl.number AS unit, pr.name AS project,
  COALESCE((SELECT sum(amount) FROM rent_charges r WHERE r.tenancy_id = x.id), 0)::bigint AS charged,
  COALESCE((SELECT sum(amount) FROM rent_charges r WHERE r.tenancy_id = x.id AND r.due_on <= (now() AT TIME ZONE 'Africa/Nairobi')::date), 0)::bigint AS due_now,
  COALESCE((SELECT sum(amount) FROM rent_payments p WHERE p.tenancy_id = x.id), 0)::bigint AS paid,
  (SELECT count(*) FROM repairs m WHERE m.tenancy_id = x.id AND m.status <> 'done')::int AS open_repairs
  FROM tenancies x JOIN customers c ON c.tenant_id = x.tenant_id AND c.id = x.customer_id
  JOIN plots pl ON pl.tenant_id = x.tenant_id AND pl.id = x.plot_id JOIN projects pr ON pr.tenant_id = pl.tenant_id AND pr.id = pl.project_id`;
const shape = (x) => ({
  id: x.id, ref: x.ref, status: x.status, unit: x.unit, project: x.project, plotId: x.plot_id, tenant: x.tenant_name, phone: x.phone, email: x.email,
  rent: x.rent, deposit: x.deposit, dueDay: x.due_day, start: x.start_day, end: x.end_day,
  charged: Number(x.charged), paid: Number(x.paid), balance: Number(x.charged) - Number(x.paid), arrears: Math.max(0, Number(x.due_now) - Number(x.paid)), openRepairs: x.open_repairs,
});

export async function list(t) {
  return (await db.all(`${TEN} WHERE x.tenant_id = ? ORDER BY (x.status = 'active') DESC, x.id DESC`, [t])).map(shape);
}

/** Units that can be let now: on sale or off sale, with a monthly rent, nobody in them, no sale under way. */
export const lettable = (t, q = db) => q.all(
  `SELECT pl.id, pl.number, pl.rent_monthly, pr.name AS project FROM plots pl JOIN projects pr ON pr.tenant_id = pl.tenant_id AND pr.id = pl.project_id
   WHERE pl.tenant_id = ? AND pl.rent_monthly IS NOT NULL AND pl.status IN ('available', 'not_for_sale')
     AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.tenant_id = pl.tenant_id AND d.plot_id = pl.id AND d.stage NOT IN ('enquiry', 'visit_booked', 'visited', 'lost'))
   ORDER BY pr.seq, pl.number`, [t]);

export async function create(t, b = {}, by = '') {
  const r = await tx(async (q) => {
    const plot = await getPlot(q, t, b.plotId);
    const ok = (await lettable(t, q)).some((u) => u.id === plot.id);
    if (!ok) throw new SalesError(`Unit ${plot.number} can't be let now: it needs a monthly rent, nobody in it and no sale under way`);
    const rent = b.rent === undefined || b.rent === '' ? plot.rent_monthly : money(b.rent, 'monthly rent');
    const deposit = money(b.deposit ?? 0, 'deposit', { zero: true });
    const dueDay = Number(b.dueDay ?? 1);
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28) throw new SalesError('Rent due day: 1 to 28');
    if (!dayOk(b.start)) throw new SalesError('Pick the day the tenancy starts');
    if (b.end && (!dayOk(b.end) || b.end <= b.start)) throw new SalesError('The end date must be after the start');
    const customerId = await upsertCustomerFor(q, t, { name: b.name, phone: normalizePhone(b.phone), email: b.email }, { rename: false });
    const ten = await q.get(
      `INSERT INTO tenancies (tenant_id, ref, plot_id, customer_id, rent, deposit, due_day, start_on, end_on, status, created_by, plot_status_before)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?) RETURNING id, ref, rent, due_day, status, to_char(start_on, 'YYYY-MM-DD') AS start_on, to_char(end_on, 'YYYY-MM-DD') AS end_on`,
      [t, newRef('TN'), plot.id, customerId, rent, deposit, dueDay, b.start, b.end || null, by, plot.status]);
    await q.run("UPDATE plots SET status = 'let' WHERE tenant_id = ? AND id = ?", [t, plot.id]);
    await charge(q, t, ten);
    return ten;
  });
  clik.nudge(t);
  return { id: r.id, ref: r.ref };
}

async function getTen(q, t, id) {
  const x = await q.get(`${TEN} WHERE x.tenant_id = ? AND x.id = ?`, [t, Number(id) || 0]);
  if (!x) throw new SalesError('Tenancy not found', 404);
  return x;
}

export async function ledger(t, id) {
  const x = await getTen(db, t, id);
  const charges = await db.all("SELECT period, amount, to_char(due_on, 'YYYY-MM-DD') AS due FROM rent_charges WHERE tenancy_id = ? ORDER BY period", [x.id]);
  const payments = await db.all("SELECT id, amount, method, receipt, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, created_by FROM rent_payments WHERE tenancy_id = ? ORDER BY paid_on, id", [x.id]);
  // One running list: charges and payments by date.
  const lines = [
    ...charges.map((c) => ({ date: c.due, what: `Rent for ${new Date(`${c.period}-01T00:00:00Z`).toLocaleDateString('en-KE', { month: 'long', year: 'numeric', timeZone: 'UTC' })}`, charge: c.amount, paid: 0 })),
    ...payments.map((p) => ({ date: p.paid_on, what: `Payment (${{ bank: 'bank', cash: 'cash', mpesa_paybill: 'M-Pesa Paybill', mpesa: 'M-Pesa' }[p.method] || p.method}, ${p.receipt})`, charge: 0, paid: p.amount })),
  ].sort((a, b) => a.date.localeCompare(b.date) || b.charge - a.charge);
  let bal = 0;
  for (const l of lines) l.balance = bal += l.charge - l.paid;
  const repairs = await db.all("SELECT id, title, details, status, priority, reported_by, created_at, updated_at, note FROM repairs WHERE tenancy_id = ? ORDER BY (status = 'done'), id DESC", [x.id]);
  return { ...shape(x), lines, repairs };
}

export async function recordPayment(t, id, { amount, method, receipt, paidOn } = {}, by = '') {
  const x = await getTen(db, t, id);
  const a = money(amount, 'amount');
  if (!['bank', 'cash', 'mpesa_paybill', 'mpesa'].includes(method)) throw new SalesError('Pick how it was paid');
  receipt = String(receipt || '').trim().slice(0, 60);
  if (!receipt) throw new SalesError('Enter the receipt or transaction reference');
  const day = paidOn || nairobiDay();
  if (!dayOk(day) || day > nairobiDay()) throw new SalesError('Pick the day it was paid (not in the future)');
  if (await db.get('SELECT 1 FROM rent_payments WHERE tenant_id = ? AND receipt = ?', [t, receipt])) throw new SalesError('That receipt is already recorded');
  await db.run('INSERT INTO rent_payments (tenant_id, tenancy_id, amount, method, receipt, paid_on, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)', [t, x.id, a, method, receipt, day, by]);
  return { ok: true, words: `${kes(a)} from ${x.tenant_name}` };
}

export async function end(t, id, { endOn } = {}) {
  return tx(async (q) => {
    const x = await getTen(q, t, id);
    if (x.status !== 'active') throw new SalesError('This tenancy has already ended');
    const day = endOn || nairobiDay();
    if (!dayOk(day) || day < x.start_day) throw new SalesError('Pick the day it ended');
    if (day > nairobiDay()) throw new SalesError('End a tenancy on the day the tenant leaves (today or earlier); until then rent keeps being charged');
    await charge(q, t, { ...x, start_on: x.start_day, end_on: day });
    // Months after the one it ended in were charged in advance of the end: take them off.
    await q.run('DELETE FROM rent_charges WHERE tenancy_id = ? AND period > ?', [x.id, day.slice(0, 7)]);
    await q.run("UPDATE tenancies SET status = 'ended', end_on = ? WHERE id = ?", [day, x.id]);
    // The unit goes back to how it was before it was let (on sale, or not for sale).
    await q.run("UPDATE plots SET status = ? WHERE tenant_id = ? AND id = ? AND status = 'let'", [x.plot_status_before || 'available', t, x.plot_id]);
    return { ok: true };
  }).then((r) => { clik.nudge(t); return r; });
}

// ---------- repairs ----------
export async function reportRepair(t, tenancyId, { title, details, priority } = {}, by) {
  const x = await getTen(db, t, tenancyId);
  title = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (title.length < 3) throw new SalesError('Say what needs fixing');
  details = String(details || '').trim().slice(0, 2000);
  priority = ['low', 'normal', 'urgent'].includes(priority) ? priority : 'normal';
  const r = await db.get("INSERT INTO repairs (tenant_id, tenancy_id, plot_id, title, details, priority, status, reported_by) VALUES (?, ?, ?, ?, ?, ?, 'open', ?) RETURNING id",
    [t, x.id, x.plot_id, title, details, priority, by]);
  return { id: r.id };
}

export async function updateRepair(t, id, { status, note } = {}) {
  if (status !== undefined && !REPAIR_STATUS.includes(status)) throw new SalesError('Pick a status');
  const r = await db.get(`UPDATE repairs SET status = COALESCE(?, status), note = COALESCE(?, note), updated_at = now() WHERE tenant_id = ? AND id = ? RETURNING id`,
    [status ?? null, note === undefined ? null : String(note).trim().slice(0, 1000), t, Number(id) || 0]);
  if (!r) throw new SalesError('Repair not found', 404);
  return { ok: true };
}

export const repairs = (t) => db.all(
  `SELECT m.id, m.title, m.details, m.status, m.priority, m.reported_by, m.note, m.created_at, m.updated_at, m.tenancy_id, pl.number AS unit, pr.name AS project, c.name AS tenant
   FROM repairs m JOIN plots pl ON pl.tenant_id = m.tenant_id AND pl.id = m.plot_id JOIN projects pr ON pr.tenant_id = pl.tenant_id AND pr.id = pl.project_id
   LEFT JOIN tenancies x ON x.id = m.tenancy_id LEFT JOIN customers c ON c.tenant_id = x.tenant_id AND c.id = x.customer_id
   WHERE m.tenant_id = ? ORDER BY (m.status = 'done'), (m.priority = 'urgent') DESC, m.id DESC LIMIT 300`, [t]);

/** The tenant's own view: tenancy reference and the phone on it. */
export async function forTenant(t, ref, phone) {
  const x = await db.get(`${TEN} WHERE x.tenant_id = ? AND x.ref = ?`, [t, String(ref || '').toUpperCase().trim()]);
  let p = '';
  try { p = normalizePhone(phone); } catch { /* no match below */ }
  if (!x || x.phone !== p) throw new SalesError('Tenancy reference and phone number do not match', 404);
  const l = await ledger(t, x.id);
  return { ref: l.ref, unit: l.unit, project: l.project, rent: l.rent, dueDay: l.dueDay, start: l.start, end: l.end, status: l.status, balance: l.balance, arrears: l.arrears,
    lines: l.lines, repairs: l.repairs.map(({ id, title, status, created_at, note }) => ({ id, title, status, created_at, note })), _id: x.id };
}
