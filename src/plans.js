// Changes to a sale after it is agreed: a discount, a late-payment charge, a new payment plan, a refund,
// or moving the sale to another unit or another buyer. Sales staff ask; an owner approves (an owner's own
// request applies at once). Each change is checked again when it is applied, logged on the deal and in
// the audit log. Kweli moves no money: a refund is recorded after the company has paid it out itself.
import { db } from './db.js';
const tx = (fn) => db.tx(fn);
import { SalesError, logEvent, getPlot, getProject, normalizePhone, paidTotal, advanceForPaymentsFor, upsertCustomerFor, LEAD_STAGES } from './sales.js';
import * as clik from './clik.js';

export const KINDS = {
  discount: 'Discount',
  charge: 'Late-payment charge',
  plan: 'New payment plan',
  refund: 'Refund (already paid out)',
  move_unit: 'Move to another unit',
  move_buyer: 'Move to another buyer',
};
const money = (v, what) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0 || n > 2_000_000_000) throw new SalesError(`Enter the ${what} in KES`);
  return n;
};
const kes = (n) => `KES ${Math.round(n).toLocaleString('en-KE')}`;
const dayOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d)) && !Number.isNaN(Date.parse(d)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** Check a request and say in words what it does. Throws when it can't be done now. */
async function check(q, deal, kind, b) {
  if (!KINDS[kind]) throw new SalesError('Pick a change');
  if (deal.clik_deal) throw new SalesError('This sale is run on Clik: change it there');
  if (!deal.plot_id || LEAD_STAGES.includes(deal.stage) || deal.stage === 'checkout') throw new SalesError('Only a reserved or sold unit can be changed here');
  if (deal.stage === 'lost') throw new SalesError('This sale is closed: its unit may be with someone else now. Start a new sale instead');
  if (deal.stage === 'title_issued' && kind === 'move_unit') throw new SalesError('The title is issued: this unit can no longer be swapped');
  const paid = await paidTotal(q, deal.tenant_id, deal.id);
  const total = deal.price + deal.title_fee + (deal.charges || 0);
  if (kind === 'discount') {
    const amount = money(b.amount, 'discount');
    if (deal.price - amount < 0 || total - amount < paid) throw new SalesError('That discount is more than what is left to pay: record a refund instead');
    return { amount, detail: {}, words: `Discount of ${kes(amount)}: price ${kes(deal.price)} → ${kes(deal.price - amount)}` };
  }
  if (kind === 'charge') {
    const amount = money(b.amount, 'charge');
    if (amount > deal.price) throw new SalesError('That charge is larger than the price');
    // Due a while after it is approved, so it is not overdue (and no overdue message goes) the moment it is added.
    const days = b.dueInDays === undefined || b.dueInDays === '' ? 14 : Number(b.dueInDays);
    if (!Number.isInteger(days) || days < 0 || days > 180) throw new SalesError('Due in: 0 to 180 days');
    return { amount, detail: { dueInDays: days }, words: `Late-payment charge of ${kes(amount)}, due ${days ? `${days} days after it is approved` : 'when approved'}` };
  }
  if (kind === 'plan') {
    const months = Number(b.months);
    if (!Number.isInteger(months) || months < 0 || months > 120) throw new SalesError('Months: a whole number from 0 (pay the rest at once) to 120');
    if (!dayOk(b.start)) throw new SalesError('Pick the date the new plan starts');
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
    if (b.start < today) throw new SalesError('The new plan can start today or later, not in the past');
    return { amount: 0, detail: { months, start: b.start, from: { months: deal.plan_months, start: deal.plan_start || deal.reserved_at } },
      words: `New plan: the balance over ${months ? `${months} months` : 'one payment'}, starting ${b.start} (was ${deal.plan_months} months)` };
  }
  if (kind === 'refund') {
    const amount = money(b.amount, 'refund');
    if (amount > paid) throw new SalesError(`The buyer has paid ${kes(paid)}: the refund can't be more`);
    const receipt = String(b.receipt || '').trim().slice(0, 60);
    if (!receipt) throw new SalesError('Enter the reference of the refund you paid (bank or M-Pesa)');
    if (await q.get('SELECT 1 FROM payments WHERE tenant_id = ? AND receipt = ?', [deal.tenant_id, receipt])) throw new SalesError('That reference is already recorded');
    const cancel = b.cancel === true || b.cancel === '1' || b.cancel === 'true';
    return { amount, detail: { receipt, cancel }, words: `Refund of ${kes(amount)} paid out, ref ${receipt}${cancel ? '; the sale is cancelled and the unit freed' : ''}` };
  }
  if (kind === 'move_unit') {
    const plot = await getPlot(q, deal.tenant_id, b.plotId);
    if (plot.id === deal.plot_id) throw new SalesError('Pick a different unit');
    if (plot.status !== 'available') throw new SalesError(`Unit ${plot.number} is not available`);
    if (await q.get("SELECT 1 FROM deals WHERE tenant_id = ? AND plot_id = ? AND stage NOT IN ('enquiry', 'visit_booked', 'visited', 'lost')", [deal.tenant_id, plot.id])) throw new SalesError(`Unit ${plot.number} has a sale under way`);
    const price = b.price === undefined || b.price === '' ? deal.price : money(b.price, 'new price');
    if (price + deal.title_fee + (deal.charges || 0) < paid) throw new SalesError('The new price is less than what the buyer has paid: record a refund too');
    const old = await getPlot(q, deal.tenant_id, deal.plot_id);
    return { amount: 0, detail: { plotId: plot.id, price, from: { plotId: old.id, number: old.number, price: deal.price } },
      words: `Move from unit ${old.number} to ${plot.number}, price ${kes(deal.price)} → ${kes(price)}` };
  }
  if (kind === 'move_buyer') {
    const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (name.length < 2) throw new SalesError("Enter the new buyer's name");
    const phone = normalizePhone(b.phone);
    const email = String(b.email || '').trim().slice(0, 120);
    return { amount: 0, detail: { name, phone, email }, words: `Move the sale to ${name} (+${phone})` };
  }
  throw new SalesError('Pick a change');
}

async function apply(q, deal, adj) {
  const t = deal.tenant_id;
  const d = JSON.parse(adj.detail || '{}');
  if (adj.kind === 'discount') {
    const price = deal.price - adj.amount;
    await q.run('UPDATE deals SET price = ?, deposit = LEAST(deposit, ?), updated_at = now() WHERE tenant_id = ? AND id = ?', [price, price, t, deal.id]);
  } else if (adj.kind === 'charge') {
    await q.run('UPDATE deals SET charges = charges + ?, updated_at = now() WHERE tenant_id = ? AND id = ?', [adj.amount, t, deal.id]);
  } else if (adj.kind === 'plan') {
    await q.run('UPDATE deals SET plan_months = ?, plan_start = ?, updated_at = now() WHERE tenant_id = ? AND id = ?', [d.months, `${d.start}T00:00:00+03:00`, t, deal.id]);
    // The deposit now falls due counting from the new start: keep the reservation open until then.
    if (deal.stage === 'reserved') {
      const project = await getProject(q, t, deal.project_id);
      await q.run(`UPDATE deals SET reserved_until = GREATEST(reserved_until, ?::timestamptz + make_interval(days => COALESCE(deposit_days, ?)::int)) WHERE tenant_id = ? AND id = ?`,
        [`${d.start}T23:59:59+03:00`, project.reservation_days, t, deal.id]);
    }
  } else if (adj.kind === 'refund') {
    await q.run("INSERT INTO payments (tenant_id, deal_id, amount, method, status, receipt, result_desc, completed_at) VALUES (?, ?, ?, 'refund', 'success', ?, 'Refund recorded by staff', now())",
      [t, deal.id, -adj.amount, d.receipt]);
    if (d.cancel) {
      await q.run("UPDATE plots SET status = 'available' WHERE tenant_id = ? AND id = ? AND status IN ('reserved', 'sold')", [t, deal.plot_id]);
      await q.run("UPDATE deals SET stage = 'lost', lost_reason = 'Refunded and cancelled', updated_at = now() WHERE tenant_id = ? AND id = ?", [t, deal.id]);
      await logEvent(q, t, deal.id, 'stage', `${deal.stage} → lost: refunded and cancelled`);
      deal.stage = 'lost';
    }
  } else if (adj.kind === 'move_unit') {
    const old = await getPlot(q, t, deal.plot_id);
    const plot = await getPlot(q, t, d.plotId);
    // Free the old unit only if it is still held for this sale.
    await q.run("UPDATE plots SET status = 'available' WHERE tenant_id = ? AND id = ? AND status IN ('reserved', 'sold')", [t, old.id]);
    await q.run('UPDATE plots SET status = ? WHERE tenant_id = ? AND id = ?', [old.status === 'available' ? 'reserved' : old.status, t, plot.id]);
    await q.run('UPDATE deals SET plot_id = ?, project_id = ?, price = ?, deposit = LEAST(deposit, ?), updated_at = now() WHERE tenant_id = ? AND id = ?', [plot.id, plot.project_id, d.price, d.price, t, deal.id]);
  } else if (adj.kind === 'move_buyer') {
    const customerId = await upsertCustomerFor(q, t, d, { rename: false });
    await q.run('UPDATE deals SET customer_id = ?, updated_at = now() WHERE tenant_id = ? AND id = ?', [customerId, t, deal.id]);
  }
  await logEvent(q, t, deal.id, 'change', `${KINDS[adj.kind]} applied: ${adj.words}`);
  // A discount or refund can change what is paid against what is due.
  if (deal.stage !== 'lost') await advanceForPaymentsFor(q, t, deal.id);
}

const getDeal = (q, t, id) => q.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ? FOR UPDATE', [t, Number(id) || 0]);

/** Ask for a change. An owner's request is applied at once; anyone else's waits for an owner. */
export async function request(t, dealId, { kind, note, ...b } = {}, user) {
  const r = await tx(async (q) => {
    const deal = await getDeal(q, t, dealId);
    if (!deal) throw new SalesError('Deal not found', 404);
    const c = await check(q, deal, kind, b);
    const owner = user.role === 'owner';
    const adj = await q.get(
      `INSERT INTO deal_changes (tenant_id, deal_id, kind, amount, detail, words, note, status, asked_by, decided_by, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${owner ? 'now()' : 'NULL'}) RETURNING *`,
      [t, deal.id, kind, c.amount, JSON.stringify(c.detail), c.words, String(note || '').trim().slice(0, 300), owner ? 'approved' : 'pending', user.name || user.email, owner ? user.name || user.email : '']);
    await logEvent(q, t, deal.id, 'change', `${KINDS[kind]} ${owner ? 'made' : 'asked for'} by ${user.name || user.email}: ${c.words}${adj.note ? ` (${adj.note})` : ''}`);
    if (owner) await apply(q, deal, adj);
    return adj;
  });
  if (r.status === 'approved' && ['move_unit'].includes(r.kind)) clik.nudge(t);
  return { id: r.id, status: r.status, words: r.words };
}

/** An owner approves or turns down a waiting change. It is checked again first. */
export async function decide(t, changeId, approve, user, reason = '') {
  if (user.role !== 'owner') throw new SalesError('Only an owner can approve changes to a sale', 403);
  const r = await tx(async (q) => {
    const adj = await q.get("SELECT * FROM deal_changes WHERE tenant_id = ? AND id = ? AND status = 'pending' FOR UPDATE", [t, Number(changeId) || 0]);
    if (!adj) throw new SalesError('Nothing waiting with that number', 404);
    const deal = await getDeal(q, t, adj.deal_id);
    if (approve) {
      const c = await check(q, deal, adj.kind, { ...JSON.parse(adj.detail), amount: adj.amount, plotId: JSON.parse(adj.detail).plotId });
      adj.words = c.words;
      await apply(q, deal, adj);
    }
    await q.run('UPDATE deal_changes SET status = ?, decided_by = ?, decided_at = now(), words = ?, reason = ? WHERE id = ?',
      [approve ? 'approved' : 'rejected', user.name || user.email, adj.words, String(reason || '').trim().slice(0, 300), adj.id]);
    await logEvent(q, t, deal.id, 'change', `${KINDS[adj.kind]} ${approve ? 'approved' : 'turned down'} by ${user.name || user.email}${reason ? `: ${reason}` : ''}`);
    return adj;
  });
  if (approve && r.kind === 'move_unit') clik.nudge(t);
  return { id: r.id, status: approve ? 'approved' : 'rejected' };
}

export const list = (t, { dealId, status } = {}) => db.all(
  `SELECT x.id, x.deal_id, x.kind, x.amount, x.words, x.note, x.status, x.asked_by, x.decided_by, x.reason, x.created_at, x.decided_at, d.ref, c.name AS customer
   FROM deal_changes x JOIN deals d ON d.tenant_id = x.tenant_id AND d.id = x.deal_id JOIN customers c ON c.tenant_id = d.tenant_id AND c.id = d.customer_id
   WHERE x.tenant_id = ? ${dealId ? 'AND x.deal_id = ?' : ''} ${status ? 'AND x.status = ?' : ''} ORDER BY x.id DESC LIMIT 200`,
  [t, ...(dealId ? [Number(dealId)] : []), ...(status ? [status] : [])]);

export { getProject };
