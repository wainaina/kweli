// Reports and exports: sales and collections by month and project, and CSV downloads of deals, payments,
// arrears and customers for Excel, auditors and banks. Figures come straight from the deals and payments
// tables; arrears from each deal's payment schedule (sales.dealSummary), as the pipeline shows them.
import { db } from './db.js';
import { SalesError, dealSummary, STAGES } from './sales.js';
import { toCsv } from './inventory.js';
import { campaignLabel } from './campaign.js';

const SOLD = ['reserved', 'deposit_paid', 'paid_in_full', 'title_processing', 'title_issued'];
const day = (d) => (d ? new Date(d).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' }) : '');
const stageLabel = (s) => STAGES.find((x) => x.id === s)?.label || s;
const METHOD = { mpesa_stk: 'M-Pesa (prompt)', mpesa_paybill: 'M-Pesa Paybill', bank: 'Bank', cash: 'Cash', refund: 'Refund paid out' };

/** Month by month for the last n months: leads, sales, value sold and money collected, per project. */
export async function monthly(tenantId, months = 12) {
  months = Math.min(36, Math.max(1, Number(months) || 12));
  const since = `date_trunc('month', now()) - make_interval(months => ${months - 1})`;
  const projects = await db.all('SELECT id, name FROM projects WHERE tenant_id = ? ORDER BY seq', [tenantId]);
  const leads = await db.all(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS m, project_id, count(*)::int AS n
    FROM deals WHERE tenant_id = ? AND created_at >= ${since} GROUP BY 1, 2`, [tenantId]);
  // A sale counts in the month it was reserved (booking fee paid).
  const sales = await db.all(`SELECT to_char(date_trunc('month', reserved_at), 'YYYY-MM') AS m, project_id, count(*)::int AS n, COALESCE(sum(price), 0)::bigint AS v
    FROM deals WHERE tenant_id = ? AND reserved_at >= ${since} AND stage IN (${SOLD.map(() => '?').join(',')}) GROUP BY 1, 2`, [tenantId, ...SOLD]);
  const paid = await db.all(`SELECT to_char(date_trunc('month', p.completed_at), 'YYYY-MM') AS m, d.project_id, COALESCE(sum(p.amount), 0)::bigint AS v, count(*)::int AS n
    FROM payments p JOIN deals d ON d.tenant_id = p.tenant_id AND d.id = p.deal_id
    WHERE p.tenant_id = ? AND p.status = 'success' AND p.completed_at >= ${since} GROUP BY 1, 2`, [tenantId]);
  const keys = [];
  const start = new Date();
  start.setUTCDate(1);
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - i, 1));
    keys.push(d.toISOString().slice(0, 7));
  }
  const pick = (rows, m, pid, f) => rows.filter((r) => r.m === m && (!pid || r.project_id === pid)).reduce((s, r) => s + Number(r[f]), 0);
  const row = (m, pid) => ({ month: m, leads: pick(leads, m, pid, 'n'), sales: pick(sales, m, pid, 'n'), sold: pick(sales, m, pid, 'v'), collected: pick(paid, m, pid, 'v') });
  return {
    months: keys,
    total: keys.map((m) => row(m)),
    projects: projects.map((p) => ({ id: p.id, name: p.name, rows: keys.map((m) => row(m, p.id)) })),
  };
}

/**
 * Per person: leads they look after, sales and value in the period, and commission. Commission is the
 * person's rate on the price of each sale they look after once its deposit is paid, counted in the month
 * the booking fee was paid. Rates are set by an owner (0 = no commission).
 */
const EARNED = ['deposit_paid', 'paid_in_full', 'title_processing', 'title_issued'];
export async function agents(tenantId, months = 12) {
  months = Math.min(36, Math.max(1, Number(months) || 12));
  const since = `date_trunc('month', now()) - make_interval(months => ${months - 1})`;
  const rows = await db.all(
    `SELECT s.id, s.name, s.email, s.role, s.commission_pct::float AS rate,
       (SELECT count(*) FROM deals d WHERE d.tenant_id = s.tenant_id AND d.assigned_to = s.id AND d.created_at >= ${since})::int AS leads,
       (SELECT count(*) FROM deals d WHERE d.tenant_id = s.tenant_id AND d.sold_by = s.id AND d.reserved_at >= ${since} AND d.stage IN (${SOLD.map(() => '?').join(',')}))::int AS sales,
       (SELECT COALESCE(sum(d.price), 0) FROM deals d WHERE d.tenant_id = s.tenant_id AND d.sold_by = s.id AND d.reserved_at >= ${since} AND d.stage IN (${SOLD.map(() => '?').join(',')}))::bigint AS sold,
       (SELECT COALESCE(sum(d.price), 0) FROM deals d WHERE d.tenant_id = s.tenant_id AND d.sold_by = s.id AND d.reserved_at >= ${since} AND d.stage IN (${EARNED.map(() => '?').join(',')}))::bigint AS earned_on
     FROM staff_users s WHERE s.tenant_id = ? AND s.role <> 'viewer' ORDER BY s.name, s.email`,
    [...SOLD, ...SOLD, ...EARNED, tenantId]);
  const none = await db.get(
    `SELECT count(*) FILTER (WHERE created_at >= ${since})::int AS leads,
       count(*) FILTER (WHERE reserved_at >= ${since} AND stage IN (${SOLD.map(() => '?').join(',')}))::int AS sales
     FROM deals WHERE tenant_id = ? AND assigned_to IS NULL`, [...SOLD, tenantId]);
  // (Sales with no one credited are counted under "Not assigned" by who looks after them now.)
  return {
    people: rows.map((r) => ({ id: r.id, name: r.name || r.email, role: r.role, rate: r.rate, leads: r.leads, sales: r.sales, sold: Number(r.sold),
      commission: Math.round((Number(r.earned_on) * r.rate) / 100) })),
    unassigned: none,
  };
}

export async function setRate(tenantId, staffId, rate) {
  rate = Number(rate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 20) throw new SalesError('Commission is a % between 0 and 20');
  const r = await db.get("UPDATE staff_users SET commission_pct = ? WHERE tenant_id = ? AND id = ? AND role <> 'viewer' RETURNING email", [Math.round(rate * 100) / 100, tenantId, Number(staffId) || 0]);
  if (!r) throw new SalesError('Not found', 404);
  return { email: r.email, rate: Math.round(rate * 100) / 100 };
}

// ---------------- CSV exports ----------------
async function dealRows(tenantId) {
  const deals = await db.all('SELECT * FROM deals WHERE tenant_id = ? ORDER BY created_at', [tenantId]);
  const out = [];
  for (const d of deals) out.push({ deal: d, s: await dealSummary(d) });
  return out;
}

export async function exportCsv(tenantId, kind) {
  const stamp = new Date().toISOString().slice(0, 10);
  if (kind === 'deals') {
    const rows = (await dealRows(tenantId)).map(({ deal: d, s }) => ({
      ref: d.ref, created: day(d.created_at), customer: s.customer.name, phone: s.customer.phone.startsWith('clik:') ? '' : s.customer.phone, email: s.customer.email,
      project: s.project.name, unit: s.plot?.number || '', stage: s.stageLabel, plan_months: d.plan_months ?? '', price: d.price ?? '', title_fee: d.title_fee ?? '',
      paid: s.paid, balance: s.price ? s.balance : '', overdue: s.arrears, reserved: day(d.reserved_at), came_from: campaignLabel(JSON.parse(d.campaign || 'null')), lost_reason: d.lost_reason,
    }));
    return { name: `deals-${stamp}.csv`, csv: toCsv(rows, ['ref', 'created', 'customer', 'phone', 'email', 'project', 'unit', 'stage', 'plan_months', 'price', 'title_fee', 'paid', 'balance', 'overdue', 'reserved', 'came_from', 'lost_reason']) };
  }
  if (kind === 'payments') {
    const rows = await db.all(`SELECT p.*, d.ref, c.name AS customer, pr.name AS project, pl.number AS unit
      FROM payments p JOIN deals d ON d.tenant_id = p.tenant_id AND d.id = p.deal_id
      JOIN customers c ON c.tenant_id = d.tenant_id AND c.id = d.customer_id
      JOIN projects pr ON pr.tenant_id = d.tenant_id AND pr.id = d.project_id
      LEFT JOIN plots pl ON pl.tenant_id = d.tenant_id AND pl.id = d.plot_id
      WHERE p.tenant_id = ? ORDER BY COALESCE(p.completed_at, p.created_at)`, [tenantId]);
    const out = rows.map((p) => ({ date: day(p.completed_at || p.created_at), ref: p.ref, customer: p.customer, project: p.project, unit: p.unit || '',
      amount: p.amount, method: METHOD[p.method] || p.method, receipt: p.receipt || '', status: p.status }));
    return { name: `payments-${stamp}.csv`, csv: toCsv(out, ['date', 'ref', 'customer', 'project', 'unit', 'amount', 'method', 'receipt', 'status']) };
  }
  if (kind === 'arrears') {
    const rows = (await dealRows(tenantId)).filter(({ s }) => s.arrears > 0).map(({ deal: d, s }) => ({
      ref: d.ref, customer: s.customer.name, phone: s.customer.phone.startsWith('clik:') ? '' : s.customer.phone, project: s.project.name, unit: s.plot?.number || '',
      overdue: s.arrears, paid: s.paid, balance: s.balance, next_due: s.nextDue?.due ? day(s.nextDue.due) : '', stage: s.stageLabel,
    })).sort((a, b) => b.overdue - a.overdue);
    return { name: `arrears-${stamp}.csv`, csv: toCsv(rows, ['ref', 'customer', 'phone', 'project', 'unit', 'overdue', 'paid', 'balance', 'next_due', 'stage']) };
  }
  if (kind === 'customers') {
    const rows = await db.all(`SELECT c.name, c.phone, c.email, c.created_at, count(d.id)::int AS deals,
        COALESCE((SELECT sum(p.amount) FROM payments p JOIN deals d2 ON d2.tenant_id = p.tenant_id AND d2.id = p.deal_id WHERE d2.tenant_id = c.tenant_id AND d2.customer_id = c.id AND p.status = 'success'), 0)::bigint AS paid
      FROM customers c LEFT JOIN deals d ON d.tenant_id = c.tenant_id AND d.customer_id = c.id
      WHERE c.tenant_id = ? GROUP BY c.tenant_id, c.id ORDER BY c.created_at`, [tenantId]);
    const out = rows.map((c) => ({ name: c.name, phone: c.phone.startsWith('clik:') ? '' : c.phone, email: c.email, since: day(c.created_at), deals: c.deals, paid: c.paid }));
    return { name: `customers-${stamp}.csv`, csv: toCsv(out, ['name', 'phone', 'email', 'since', 'deals', 'paid']) };
  }
  if (kind === 'monthly') {
    const r = await monthly(tenantId, 12);
    const out = r.projects.flatMap((p) => p.rows.map((x) => ({ project: p.name, ...x })));
    return { name: `monthly-${stamp}.csv`, csv: toCsv(out, ['project', 'month', 'leads', 'sales', 'sold', 'collected']) };
  }
  if (kind === 'agents') {
    const r = await agents(tenantId, 12);
    return { name: `agents-${stamp}.csv`, csv: toCsv(r.people.map((p) => ({ ...p, rate: `${p.rate}%` })), ['name', 'role', 'leads', 'sales', 'sold', 'rate', 'commission']) };
  }
  throw new SalesError('Not found', 404);
}
export const EXPORTS = ['deals', 'payments', 'arrears', 'customers', 'monthly', 'agents'];
