// Reports and exports: sales and collections by month and project, and CSV downloads of deals, payments,
// arrears and customers for Excel, auditors and banks. Figures come straight from the deals and payments
// tables; arrears from each deal's payment schedule (sales.dealSummary), as the pipeline shows them.
import { db } from './db.js';
import { SalesError, dealSummary, dealSchedule, getProject, STAGES } from './sales.js';
import { toCsv } from './inventory.js';
import { campaignLabel } from './campaign.js';
import { page } from './documents.js';
import * as mpesa from './mpesa.js';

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
export async function agents(tenantId, months = 12, { type = '', project = '' } = {}) {
  months = Math.min(36, Math.max(1, Number(months) || 12));
  if (type && !TYPES[type]) throw new SalesError('Unknown property type');
  const since0 = `date_trunc('month', now()) - make_interval(months => ${months - 1})`;
  // One property type or project: only deals in those projects count (ids are from the database, quoted).
  let scope = '';
  if (type || project) {
    const ids = (await db.all('SELECT id, kind FROM projects WHERE tenant_id = ?', [tenantId])).filter((p) => (!type || typeOf(p.kind) === type) && (!project || p.id === project)).map((p) => p.id);
    scope = ` AND d.project_id IN (${ids.length ? ids.map((i) => `'${String(i).replace(/'/g, "''")}'`).join(',') : "''"})`;
  }
  const since = `${since0}${scope}`;
  const rows = await db.all(
    `SELECT s.id, s.name, s.email, s.role, s.commission_pct::float AS rate,
       (SELECT count(*) FROM deals d WHERE d.tenant_id = s.tenant_id AND d.assigned_to = s.id AND d.created_at >= ${since})::int AS leads,
       (SELECT count(*) FROM deals d WHERE d.tenant_id = s.tenant_id AND d.sold_by = s.id AND d.reserved_at >= ${since} AND d.stage IN (${SOLD.map(() => '?').join(',')}))::int AS sales,
       (SELECT COALESCE(sum(d.price), 0) FROM deals d WHERE d.tenant_id = s.tenant_id AND d.sold_by = s.id AND d.reserved_at >= ${since} AND d.stage IN (${SOLD.map(() => '?').join(',')}))::bigint AS sold,
       (SELECT COALESCE(sum(d.price), 0) FROM deals d WHERE d.tenant_id = s.tenant_id AND d.sold_by = s.id AND d.reserved_at >= ${since} AND d.stage IN (${EARNED.map(() => '?').join(',')}))::bigint AS earned_on
     FROM staff_users s WHERE s.tenant_id = ? AND s.role <> 'viewer' ORDER BY s.name, s.email`,
    [...SOLD, ...SOLD, ...EARNED, tenantId]);
  const none = await db.get(
    `SELECT count(*) FILTER (WHERE created_at >= ${since0})::int AS leads,
       count(*) FILTER (WHERE reserved_at >= ${since0} AND stage IN (${SOLD.map(() => '?').join(',')}))::int AS sales
     FROM deals d WHERE tenant_id = ? AND assigned_to IS NULL${scope}`, [...SOLD, tenantId]);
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

// ---------------- Overview: by property type, money expected, stock, lead sources, lettings ----------------
export const TYPES = { land: 'Land', apartments: 'Apartments', houses: 'Houses', commercial: 'Commercial' };
const typeOf = (kind) => (TYPES[kind] ? kind : 'land');
const monthKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' }).slice(0, 7);
// Months are Nairobi months: at 01:00 on the 1st in Nairobi it is already the new month.
const shift = (k) => { const [y, m] = monthKey(Date.now()).split('-').map(Number); return new Date(Date.UTC(y, m - 1 + k, 1)).toISOString().slice(0, 7); };
const monthKeys = (n, from = 0) => Array.from({ length: n }, (_, i) => shift(-(n - 1 + from - i))); // n months ending `from` months back
const nextKeys = (n) => Array.from({ length: n }, (_, i) => shift(i));
const nairobiStart = "(?::date)::timestamp AT TIME ZONE 'Africa/Nairobi'";
const AGE = [['1–30 days', 30], ['31–60 days', 60], ['61–90 days', 90], ['Over 90 days', Infinity]];
const ageBucket = (days) => AGE.findIndex(([, max]) => days <= max);
const sourceOf = (d) => {
  const c = (() => { try { return JSON.parse(d.campaign || 'null'); } catch { return null; } })();
  const s = c?.source || (c?.click ? `${c.click} ad` : '');
  if (s) return s.charAt(0).toUpperCase() + s.slice(1);
  const known = { clik: 'Clik', web: 'Website (direct)', online_reservation: 'Website (reserved online)', enquiry_form: 'Website (question form)', tour: 'Website (walk-through)', site_visit_form: 'Website (site-visit form)', staff: 'Added by staff', walk_in: 'Walk-in', phone: 'Phone call' }[d.source];
  if (known) return known;
  const raw = String(d.source || '').replace(/_/g, ' ');
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Not known';
};

/**
 * Everything on the Reports screen, for all property or one type (land, apartments, houses, commercial)
 * and optionally one project. Figures: sales from deals and payments (refunds netted off), rent from the
 * lettings ledger, money expected from each sale's payment plan and each tenancy's rent.
 */
export async function overview(tenantId, { months = 12, type = '', project = '', endOffset = 0 } = {}) {
  months = Math.min(36, Math.max(1, Number(months) || 12));
  endOffset = endOffset ? 1 : 0; // 1: the period ends with last month (a finished month, for the summary)
  if (type && !TYPES[type]) throw new SalesError('Unknown property type');
  const allProjects = await db.all('SELECT id, name, kind FROM projects WHERE tenant_id = ? ORDER BY seq', [tenantId]);
  for (const p of allProjects) p.kind = typeOf(p.kind);
  const projects = allProjects.filter((p) => (!type || p.kind === type) && (!project || p.id === project));
  const kindOf = Object.fromEntries(allProjects.map((p) => [p.id, p.kind]));
  const inScope = new Set(projects.map((p) => p.id));
  const keys = monthKeys(months, endOffset);
  const prevKeys = monthKeys(months, months + endOffset);
  const first = `${prevKeys[0]}-01`;

  // Sales side
  const deals = (await db.all(`SELECT * FROM deals WHERE tenant_id = ? AND (created_at >= ${nairobiStart} OR reserved_at >= ${nairobiStart} OR stage IN (${SOLD.map(() => '?').join(',')}))`,
    [tenantId, first, first, ...SOLD])).filter((d) => inScope.has(d.project_id));
  const pays = (await db.all(`SELECT p.amount, p.completed_at, d.project_id FROM payments p JOIN deals d ON d.tenant_id = p.tenant_id AND d.id = p.deal_id
    WHERE p.tenant_id = ? AND p.status = 'success' AND p.completed_at >= ${nairobiStart}`, [tenantId, first])).filter((p) => inScope.has(p.project_id));
  const visited = new Set((await db.all('SELECT DISTINCT deal_id FROM site_visits WHERE tenant_id = ? AND status <> \'cancelled\'', [tenantId])).map((v) => Number(v.deal_id)));

  // Lettings side
  const tenancies = (await db.all(`SELECT x.id, x.rent, x.status, to_char(x.end_on, 'YYYY-MM') AS end_month, to_char(x.start_on, 'YYYY-MM') AS start_month, pl.project_id, c.name,
      COALESCE((SELECT sum(amount) FROM rent_payments p WHERE p.tenancy_id = x.id), 0)::bigint AS paid
    FROM tenancies x JOIN plots pl ON pl.tenant_id = x.tenant_id AND pl.id = x.plot_id JOIN customers c ON c.tenant_id = x.tenant_id AND c.id = x.customer_id
    WHERE x.tenant_id = ?`, [tenantId])).filter((x) => inScope.has(x.project_id));
  const tenIds = tenancies.map((x) => x.id);
  const charges = tenIds.length ? await db.all(`SELECT tenancy_id, period, amount, to_char(due_on, 'YYYY-MM-DD') AS due FROM rent_charges WHERE tenancy_id IN (${tenIds.map(() => '?').join(',')}) ORDER BY due_on`, tenIds) : [];
  const rentPays = tenIds.length ? await db.all(`SELECT tenancy_id, amount, to_char(paid_on, 'YYYY-MM-DD') AS day FROM rent_payments WHERE tenancy_id IN (${tenIds.map(() => '?').join(',')})`, tenIds) : [];
  const tenProject = Object.fromEntries(tenancies.map((x) => [x.id, x.project_id]));

  // Month by month
  const blankRow = (m) => ({ month: m, leads: 0, sales: 0, sold: 0, collected: 0, rent: 0 });
  const rows = Object.fromEntries([...prevKeys, ...keys].map((m) => [m, blankRow(m)]));
  const byType = Object.fromEntries(Object.keys(TYPES).map((k) => [k, { type: k, label: TYPES[k], projects: 0, leads: 0, sales: 0, sold: 0, collected: 0, rent: 0, overdue: 0, units: 0, available: 0, unsoldValue: 0 }]));
  const cur = new Set(keys);
  for (const d of deals) {
    const lm = monthKey(d.created_at);
    if (rows[lm]) rows[lm].leads++;
    if (cur.has(lm)) byType[kindOf[d.project_id]].leads++;
    if (d.reserved_at && SOLD.includes(d.stage)) {
      const sm = monthKey(d.reserved_at);
      if (rows[sm]) { rows[sm].sales++; rows[sm].sold += d.price || 0; }
      if (cur.has(sm)) { byType[kindOf[d.project_id]].sales++; byType[kindOf[d.project_id]].sold += d.price || 0; }
    }
  }
  for (const p of pays) {
    const m = monthKey(p.completed_at);
    if (rows[m]) rows[m].collected += p.amount;
    if (cur.has(m)) byType[kindOf[p.project_id]].collected += p.amount;
  }
  for (const p of rentPays) {
    const m = p.day.slice(0, 7);
    if (rows[m]) rows[m].rent += p.amount;
    if (cur.has(m)) byType[kindOf[tenProject[p.tenancy_id]]].rent += p.amount;
  }
  const sumOf = (ks) => ks.reduce((t, m) => { for (const f of ['leads', 'sales', 'sold', 'collected', 'rent']) t[f] += rows[m][f]; return t; }, { leads: 0, sales: 0, sold: 0, collected: 0, rent: 0 });

  // Money expected (next 6 months) and how long overdue money has been owed
  const ahead = nextKeys(6);
  const expected = Object.fromEntries(ahead.map((m) => [m, { month: m, sales: 0, rent: 0 }]));
  const aging = AGE.map(([label]) => ({ label, sales: 0, rent: 0, people: 0 }));
  const today = Date.now();
  const owing = [];
  // Each sale's schedule built here in bulk (dealSummary one by one is ~7 queries a sale).
  const open = deals.filter((x) => SOLD.includes(x.stage) && x.plot_id && x.plan_months != null);
  const projById = new Map();
  for (const p of projects) projById.set(p.id, await getProject(db, tenantId, p.id));
  const paidBy = new Map((await db.all("SELECT deal_id, COALESCE(sum(amount), 0)::bigint AS t FROM payments WHERE tenant_id = ? AND status = 'success' GROUP BY deal_id", [tenantId])).map((r) => [Number(r.deal_id), Number(r.t)]));
  const chargesBy = new Map();
  for (const c of await db.all("SELECT deal_id, amount, decided_at, detail FROM deal_changes WHERE tenant_id = ? AND kind = 'charge' AND status = 'approved' ORDER BY decided_at", [tenantId])) {
    if (!chargesBy.has(Number(c.deal_id))) chargesBy.set(Number(c.deal_id), []);
    chargesBy.get(Number(c.deal_id)).push(c);
  }
  const names = new Map((await db.all('SELECT id, name FROM customers WHERE tenant_id = ?', [tenantId])).map((c) => [Number(c.id), c.name]));
  const unitNo = new Map((await db.all('SELECT id, number FROM plots WHERE tenant_id = ?', [tenantId])).map((u) => [u.id, u.number]));
  const projName = new Map(projects.map((p) => [p.id, p.name]));
  for (const d of open) {
    const paid = paidBy.get(Number(d.id)) || 0;
    const sched = dealSchedule(d, projById.get(d.project_id), chargesBy.get(Number(d.id)) || []);
    if (paid >= (sched.at(-1)?.cumulative || 0)) continue; // paid up
    let left = paid;
    let oldest = null;
    let owed = 0;
    for (const r of sched) {
      const unpaid = Math.max(0, r.amount - Math.max(0, left));
      left -= r.amount;
      if (!unpaid) continue;
      const due = Date.parse(r.due);
      if (due < today) {
        const days = Math.ceil((today - due) / 864e5);
        aging[ageBucket(days)].sales += unpaid;
        owed += unpaid;
        oldest = Math.max(oldest ?? 0, days);
      } else if (expected[monthKey(due)]) expected[monthKey(due)].sales += unpaid;
    }
    if (oldest != null) aging[ageBucket(oldest)].people++;
    if (owed > 0) { byType[kindOf[d.project_id]].overdue += owed; owing.push({ kind: 'sale', ref: d.ref, name: names.get(Number(d.customer_id)) || '', project: projName.get(d.project_id) || '', unit: unitNo.get(d.plot_id) || '', amount: owed, days: oldest || 0 }); }
  }
  const chargesOf = new Map();
  for (const c of charges) { if (!chargesOf.has(c.tenancy_id)) chargesOf.set(c.tenancy_id, []); chargesOf.get(c.tenancy_id).push(c); }
  const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
  for (const x of tenancies) {
    let left = Number(x.paid);
    let oldest = null;
    let owed = 0;
    const own = chargesOf.get(x.id) || [];
    for (const c of own) {
      const unpaid = Math.max(0, c.amount - Math.max(0, left));
      left -= c.amount;
      if (!unpaid) continue;
      if (c.due <= todayIso) {
        const days = Math.max(1, Math.ceil((today - Date.parse(`${c.due}T00:00:00+03:00`)) / 864e5));
        aging[ageBucket(days)].rent += unpaid;
        owed += unpaid;
        oldest = Math.max(oldest ?? 0, days);
      } else if (expected[c.period]) expected[c.period].rent += unpaid;
    }
    // Months not charged yet: the rent, while the tenancy runs.
    // Months not charged yet: the rent, while the tenancy runs, less anything paid in advance.
    if (x.status === 'active') {
      const end = x.end_month || '9999-12';
      let credit = Math.max(0, left);
      for (const m of ahead) {
        if (m < x.start_month || m > end || own.some((c) => c.period === m)) continue;
        const use = Math.min(credit, x.rent);
        credit -= use;
        expected[m].rent += x.rent - use;
      }
    }
    if (oldest != null) aging[ageBucket(oldest)].people++;
    if (owed > 0) { byType[kindOf[x.project_id]].overdue += owed; owing.push({ kind: 'rent', ref: '', name: x.name, project: projName.get(x.project_id) || '', unit: '', amount: owed, days: oldest || 0 }); }
  }

  // Stock
  const plots = (await db.all('SELECT project_id, status, price, rent_monthly, nightly_rate FROM plots WHERE tenant_id = ?', [tenantId])).filter((u) => inScope.has(u.project_id));
  const recent = new Map();
  for (const d of deals) if (d.reserved_at && SOLD.includes(d.stage) && Date.parse(d.reserved_at) >= today - 91 * 864e5) recent.set(d.project_id, (recent.get(d.project_id) || 0) + 1);
  const recentSales = (pid) => recent.get(pid) || 0;
  const stock = projects.map((p) => {
    const units = plots.filter((u) => u.project_id === p.id);
    // A unit with a rent can still be sold while it isn't let (Lettings shows it as to let too).
    const forSale = units.filter((u) => u.nightly_rate == null && (u.rent_monthly == null || u.status !== 'let'));
    const toLet = units.filter((u) => u.rent_monthly != null);
    const count = (list, ...st) => list.filter((u) => st.includes(u.status)).length;
    const available = count(forSale, 'available');
    const pace = recentSales(p.id) / 3;
    const row = {
      id: p.id, name: p.name, type: p.kind, typeLabel: TYPES[p.kind], units: units.length,
      forSale: forSale.length, available, held: count(forSale, 'held', 'reserved'), sold: count(forSale, 'sold'), off: count(units, 'not_for_sale'),
      toLet: toLet.length, let: count(toLet, 'let'), vacant: count(toLet, 'available'),
      unsoldValue: forSale.filter((u) => u.status === 'available').reduce((s, u) => s + (u.price || 0), 0),
      salesPerMonth: Math.round(pace * 10) / 10, monthsLeft: pace > 0 ? Math.round((available / pace) * 10) / 10 : null,
    };
    const t = byType[p.kind];
    t.projects++; t.units += units.length; t.available += available; t.unsoldValue += row.unsoldValue;
    return row;
  });

  // Where leads came from (leads created in the period)
  const periodDeals = deals.filter((d) => cur.has(monthKey(d.created_at)));
  const src = {};
  for (const d of periodDeals) {
    const k = sourceOf(d);
    const s = (src[k] ||= { source: k, leads: 0, visits: 0, reserved: 0, deposit: 0, lost: 0, sold: 0 });
    s.leads++;
    if (visited.has(Number(d.id))) s.visits++;
    if (d.reserved_at && d.stage !== 'lost') s.reserved++;
    if (EARNED.includes(d.stage)) { s.deposit++; s.sold += d.price || 0; }
    if (d.stage === 'lost') s.lost++;
  }
  const lostWhy = {};
  for (const d of periodDeals.filter((x) => x.stage === 'lost')) {
    const k = (d.lost_reason || 'No reason given').trim().replace(/\s+/g, ' ').slice(0, 80);
    lostWhy[k] = (lostWhy[k] || 0) + 1;
  }

  // Lettings
  const units = plots.filter((u) => u.rent_monthly != null);
  const lettings = {
    units: units.length, let: units.filter((u) => u.status === 'let').length,
    rentRoll: tenancies.filter((x) => x.status === 'active').reduce((s, x) => s + x.rent, 0),
    months: keys.map((m) => ({ month: m, charged: charges.filter((c) => c.period === m).reduce((s, c) => s + c.amount, 0), collected: rows[m].rent })),
  };

  const typesHere = [...new Set(allProjects.map((p) => p.kind))];
  return {
    months: keys, filter: { type, project, months },
    types: Object.keys(TYPES).filter((k) => typesHere.includes(k)).map((k) => ({ id: k, label: TYPES[k] })),
    projects: allProjects.filter((p) => !type || p.kind === type).map((p) => ({ id: p.id, name: p.name, type: p.kind })),
    totals: sumOf(keys), before: sumOf(prevKeys),
    rows: keys.map((m) => rows[m]),
    byType: Object.values(byType).filter((t) => t.projects > 0),
    expected: { months: ahead.map((m) => expected[m]), overdue: aging.reduce((s, a) => s + a.sales + a.rent, 0), aging },
    owing: owing.sort((a, b) => b.amount - a.amount).slice(0, 8),
    stock,
    sources: Object.values(src).sort((a, b) => b.leads - a.leads),
    lost: Object.entries(lostWhy).map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n).slice(0, 6),
    lettings,
  };
}

/** A one-page summary for the owner (print or save as PDF). */
export async function summaryHtml(tenant, opts = {}, base = '') {
  const o = await overview(tenant.id, { ...opts, months: 1, endOffset: 1 });
  const k = (n) => `KES ${Math.round(n || 0).toLocaleString('en-KE')}`;
  const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const mon = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-KE', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const change = (now, then) => {
    if (!then) return '';
    const d = Math.round(((now - then) / then) * 100);
    return ` <span class="muted">(${d === 0 ? 'same as' : `${d > 0 ? '+' : ''}${d}% on`} the month before)</span>`;
  };
  const units = (n) => `${n} unit${n === 1 ? '' : 's'}`;
  const scope = [o.filter.type ? TYPES[o.filter.type] : 'All property', o.filter.project ? o.projects.find((p) => p.id === o.filter.project)?.name : ''].filter(Boolean).join(' · ');
  const t = o.totals; const b = o.before;
  const body = `<h1>Monthly summary: ${e(mon(o.months.at(-1)))}</h1><p class="muted">${e(scope)} · the month just ended. Overdue, money expected and stock are as of today.</p>
  <table><tbody>
    <tr><th>Leads</th><td class="num">${t.leads}${change(t.leads, b.leads)}</td></tr>
    <tr><th>Sales (reserved)</th><td class="num">${t.sales}${change(t.sales, b.sales)}</td></tr>
    <tr><th>Value sold</th><td class="num">${k(t.sold)}${change(t.sold, b.sold)}</td></tr>
    <tr><th>Collected from buyers (after refunds)</th><td class="num">${k(t.collected)}${change(t.collected, b.collected)}</td></tr>
    <tr><th>Rent collected</th><td class="num">${k(t.rent)}${change(t.rent, b.rent)}</td></tr>
    <tr><th>Owed and overdue now</th><td class="num"><b>${k(o.expected.overdue)}</b></td></tr></tbody></table>
  ${o.byType.length > 1 ? `<h3>By property type</h3><table><thead><tr><th>Type</th><th class="num">Sales</th><th class="num">Collected</th><th class="num">Rent</th><th class="num">Overdue</th><th class="num">Unsold stock</th></tr></thead><tbody>
    ${o.byType.map((x) => `<tr><td>${e(x.label)}</td><td class="num">${x.sales}</td><td class="num">${k(x.collected)}</td><td class="num">${k(x.rent)}</td><td class="num">${k(x.overdue)}</td><td class="num">${units(x.available)} · ${k(x.unsoldValue)}</td></tr>`).join('')}</tbody></table>` : ''}
  <h3>Money expected</h3><table><thead><tr><th>Month</th><th class="num">From buyers</th><th class="num">Rent</th><th class="num">Total</th></tr></thead><tbody>
    ${o.expected.months.map((x) => `<tr><td>${e(mon(x.month))}</td><td class="num">${k(x.sales)}</td><td class="num">${k(x.rent)}</td><td class="num"><b>${k(x.sales + x.rent)}</b></td></tr>`).join('')}</tbody></table>
  <h3>Overdue, by how long</h3><table><thead><tr><th>Late by</th><th class="num">Buyers</th><th class="num">Rent</th><th class="num">People</th></tr></thead><tbody>
    ${o.expected.aging.map((a) => `<tr><td>${e(a.label)}</td><td class="num">${k(a.sales)}</td><td class="num">${k(a.rent)}</td><td class="num">${a.people}</td></tr>`).join('')}</tbody></table>
  ${o.owing.length ? `<h3>Largest amounts overdue</h3><table><tbody>${o.owing.map((w) => `<tr><td>${e(w.name)}<div class="muted">${e(w.kind === 'rent' ? 'Rent' : 'Purchase')} · ${e(w.project)}${w.unit ? ` · ${e(w.unit)}` : ''}</div></td><td class="num">${k(w.amount)}<div class="muted">${w.days} days</div></td></tr>`).join('')}</tbody></table>` : ''}
  <h3>Stock</h3><table><thead><tr><th>Project</th><th>Type</th><th class="num">For sale left</th><th class="num">Unsold value</th><th class="num">Let / to let</th></tr></thead><tbody>
    ${o.stock.map((s) => `<tr><td>${e(s.name)}</td><td>${e(s.typeLabel)}</td><td class="num">${s.available} of ${s.forSale}</td><td class="num">${k(s.unsoldValue)}</td><td class="num">${s.toLet ? `${s.let} of ${s.toLet}` : '—'}</td></tr>`).join('')}</tbody></table>
  <p class="muted" style="font-size:12px">Money expected is what payment plans and rent say is due and not yet paid; it is not a promise that buyers or tenants will pay.</p>`;
  return page(mpesa.allowedFor(tenant) ? tenant.brand : { ...tenant.brand, paybill: '' }, base, `Monthly summary, ${mon(o.months.at(-1))}`, body);
}
