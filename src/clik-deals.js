// What Kweli shows about a deal that runs on Clik: the timeline for staff and buyers, "what happens next",
// and notifications when Clik reports a change.
//
// Clik's partner deal JSON (GET /api/v1/deals/:id) gives the template, state, terms version and approvals,
// each stage's key and status, the payment legs and the documents. It gives no stage names or gates, so the
// words below are Kweli's, written from Clik's templates (lib/listings/*-template.ts in v0-clik).
// Money is display only: Clik runs payments, and while Clik's staged deal money is off nothing moves at all.
import { db } from './db.js';
import { baseUrl } from './clik.js';

export const TEMPLATES = {
  land_sale_ke_v1: {
    label: 'Land sale', sides: { customer: 'Buyer', business: 'Seller' },
    stages: {
      reservation: ['Reservation', 'The buyer pays the 10% deposit; Clik holds it until the sale agreement.', 'buyer'],
      land_search: ['Official land search', 'A clear official search of the title, recorded and confirmed.', 'seller'],
      sale_agreement: ['Sale agreement', 'The buyer confirms the signed sale agreement.', 'buyer'],
      installments: ['Installments', 'The balance, in three installments.', 'buyer'],
      lcb_consent: ['Land Control Board consent', 'The seller confirms the Board has consented.', 'seller'],
      transfer: ['Transfer', 'The title is transferred and the buyer confirms.', 'buyer'],
    },
  },
  property_sale_ke_v1: {
    label: 'Property sale', sides: { customer: 'Buyer', business: 'Seller' },
    stages: {
      title_search: ['Title search', 'A clear official search of the title. Nothing is paid before it.', 'seller'],
      sale_agreement: ['Sale agreement', 'The buyer confirms the signed sale agreement.', 'buyer'],
      deposit: ['Deposit', 'The buyer pays the 10% deposit; Clik holds it until completion.', 'buyer'],
      completion: ['Completion', 'The balance is paid, the transfer registered and the keys handed over.', 'buyer'],
    },
  },
  lease_ke_v1: {
    label: 'Lease', sides: { customer: 'Tenant', business: 'Landlord' },
    stages: {
      move_in: ['Move in', 'The deposit and first month’s rent, then the tenant confirms moving in.', 'tenant'],
      rent: ['Rent', 'Monthly rent through the term.', 'tenant'],
      move_out: ['Move out', 'Both confirm the move-out and agree the deposit return.', 'both'],
    },
  },
  short_stay_v1: {
    label: 'Stay', sides: { customer: 'Guest', business: 'Host' },
    stages: {
      booking: ['Booking', 'The guest pays for the nights; Clik holds it.', 'guest'],
      stay: ['Stay', 'Clik pays the host 24 hours after check-in.', 'clik'],
    },
  },
};

const STATE_WORDS = {
  draft: 'Draft', in_review: 'Terms under review', agreed: 'Agreed', closed: 'Closed', active: 'Running', completed: 'Completed',
  cancelled: 'Cancelled', expired: 'Expired', withdrawn: 'Withdrawn',
};
const PAY_WORDS = {
  not_started: 'Not started', pending: 'Later', awaiting_amount: 'Amount to agree', due: 'Due', held: 'Paid, held by Clik', paid_through: 'Paid',
  recorded: 'Recorded, to confirm', confirmed: 'Paid', disputed: 'Disputed', released: 'Paid out', refunded: 'Refunded', cancelled: 'Cancelled',
};
export const PAID = ['held', 'released', 'paid_through', 'confirmed'];
const STAGE_WORDS = { not_started: 'Not started', locked: 'Waiting', open: 'In progress', complete: 'Done', failed: 'Failed' };
export const MONEY_NOTE = 'Payments for this deal run in Clik, not on this site. They show here as Clik reports them.';

const parse = (s) => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

/** The deal as the timeline shows it, for staff (`side: 'business'`) or the buyer (`side: 'customer'`). */
export function timeline(deal, { side = 'business', events = [], entries = null } = {}) {
  if (!deal) return null;
  const t = TEMPLATES[deal.template] || { label: deal.template || 'Deal', sides: { customer: 'Customer', business: 'Company' }, stages: {} };
  const stages = (deal.stages || []).map((s) => {
    const [label, about, who] = t.stages[s.key] || [s.key.replace(/_/g, ' '), '', ''];
    return { key: s.key, label, about, who, status: s.status, statusLabel: STAGE_WORDS[s.status] || s.status, openedAt: s.opened_at, completedAt: s.completed_at };
  });
  const payments = (deal.payments || []).map((p) => ({
    key: p.key, label: p.label || p.key, kind: p.kind, amount: p.amount, currency: p.currency || 'KES', status: p.status,
    statusLabel: PAY_WORDS[p.status] || p.status, paid: PAID.includes(p.status), paidVia: p.paid_via, paidAt: p.paid_at, dueAt: p.due_at,
    dueStage: (t.stages[p.due_stage] || [])[0] || p.due_stage || '',
  }));
  const parties = (deal.approvals?.parties || []).map((p) => ({ role: t.sides[p.side] || p.role, side: p.side, approved: p.approved, at: p.approved_at }));
  const documents = (deal.documents || []).map((d) => ({
    id: d.id, type: d.type, title: d.type === 'official_search' && deal.template === 'property_sale_ke_v1' ? 'Official title search' : d.title || d.type,
    addedAt: d.added_at, outcome: d.outcome || null, searchedOn: d.searched_on || null, recordedBy: d.recorded_by || null, confirmedBy: d.confirmed_by || null,
    url: d.url || null,
  }));
  const state = deal.withdrawn_at ? 'withdrawn' : deal.state;
  return {
    id: deal.id, template: deal.template, templateLabel: t.label, state, stateLabel: STATE_WORDS[state] || state, createdVia: deal.created_via,
    price: deal.price, terms: { version: deal.terms_version, status: deal.terms_status, approvals: deal.approvals?.status || 'not_sent', parties },
    readyToSend: deal.ready_to_send, stages, payments, totals: deal.totals || { paid: 0, due_now: 0 }, documents,
    booking: deal.booking || null, depositReturn: deal.deposit_return || null,
    next: nextStep(deal, t, side), moneyNote: MONEY_NOTE, clikUrl: baseUrl() ? `${baseUrl()}/deals` : '',
    progress: stages.length ? Math.round((stages.filter((s) => s.status === 'complete').length / stages.length) * 100) : 0,
    events,
    // Clik's own record of the deal, when it could be read (live Clik and the sandbox both have it).
    history: entries ? history(entries, deal.template, { side }) : null,
  };
}

/**
 * Clik's deal timeline (GET /api/v1/deals/:id/timeline, #696) in plain words, newest first.
 * Rebuilt by Clik from its records: a stage or payment shows only its latest time.
 */
export function history(entries, template, { side = 'business' } = {}) {
  const t = TEMPLATES[template] || { sides: { customer: 'Buyer', business: 'Company' }, stages: {} };
  const stage = (k) => (t.stages[k] || [])[0] || String(k || '').replace(/_/g, ' ');
  const who = (a) => (a?.side === 'clik' ? 'Clik' : a?.side === side ? (side === 'customer' ? 'You' : t.sides.business) : t.sides[a?.side] || '');
  const money = (p) => (p?.amount != null ? ` (${p.currency || 'KES'} ${Number(p.amount).toLocaleString('en-KE')})` : '');
  const say = {
    'deal.created': () => 'Deal created',
    'terms.version': (e) => `Terms version ${e.terms?.version ?? ''}`.trim(),
    'terms.proposed': () => 'New terms proposed',
    'terms.changes_requested': () => 'Changes asked for',
    'terms.declined': () => 'Terms declined',
    'terms.approved': () => 'Agreed the terms',
    'terms.agreed': () => 'Terms agreed by both sides',
    'deal.started': () => 'Deal started',
    'stage.opened': (e) => `${stage(e.stage?.key)} opened`,
    'stage.completed': (e) => `${stage(e.stage?.key)} complete`,
    'gate.satisfied': (e) => `${String(e.gate?.kind || 'Check').replace(/_/g, ' ')} done${e.gate?.stage ? ` (${stage(e.gate.stage)})` : ''}`,
    'document.added': (e) => `Document added: ${e.document?.title || String(e.document?.type || '').replace(/_/g, ' ')}`,
    'payment.paid': (e) => `${e.payment?.label || 'Payment'} paid${money(e.payment)}`,
    'payment.released': (e) => `${e.payment?.label || 'Payment'} released${money(e.payment)}`,
    'payment.refunded': (e) => `${e.payment?.label || 'Payment'} refunded${money(e.payment)}`,
    'deal.withdrawn': () => 'Offer withdrawn',
    'deal.completed': () => 'Deal completed',
  };
  return (entries || []).filter((e) => say[e.kind]).map((e) => ({ id: e.id, at: e.at, kind: e.kind, who: who(e.actor), text: say[e.kind](e) })).reverse();
}

/** One sentence on what happens next, from the point of view of `side`. */
export function nextStep(deal, t = TEMPLATES[deal.template] || { sides: {}, stages: {} }, side = 'business') {
  const you = (s) => s === side;
  const state = deal.withdrawn_at ? 'withdrawn' : deal.state;
  if (state === 'withdrawn') return 'The offer was withdrawn.';
  if (['cancelled', 'expired', 'closed'].includes(state)) return 'This deal has ended.';
  if (state === 'completed') return 'Done: every stage is complete.';
  if (state === 'draft') {
    if (!deal.ready_to_send) return side === 'business'
      ? 'Draft saved on Clik. It can be sent once Clik switches on staged deal money; until then the customer can already discuss it in the chat.'
      : 'The company is preparing the terms on Clik. You’ll agree them in Clik, step by step.';
    return side === 'business' ? 'Draft ready: send it to the customer to agree.' : 'The company is preparing the terms.';
  }
  if (state === 'in_review' || state === 'agreed') {
    const waiting = (deal.approvals?.parties || []).filter((p) => !p.approved).map((p) => p.side);
    if (!waiting.length) return 'Agreed. Clik starts the deal once both sides are ready.';
    if (waiting.includes(side)) return `Your turn: read and agree terms v${deal.terms_version} in Clik${side === 'business' ? ' (the business owner approves there)' : ''}.`;
    return `Waiting for the ${(t.sides[waiting[0]] || 'other side').toLowerCase()} to agree terms v${deal.terms_version}.`;
  }
  const open = (deal.stages || []).find((s) => s.status === 'open');
  if (!open) return 'Running on Clik.';
  const [label, about, who] = t.stages[open.key] || [open.key, '', ''];
  const due = (deal.payments || []).filter((p) => p.status === 'due');
  const mine = side === 'customer' ? ['buyer', 'tenant', 'guest'].includes(who) : ['seller', 'landlord', 'host'].includes(who);
  if (side === 'customer' && (mine || who === 'both')) {
    return `${label}. ${about}${due.length ? ` Due now: ${due.map((p) => `${p.label || p.key}, KES ${Number(p.amount).toLocaleString('en-KE')}`).join('; ')}.` : ''} It's your step: do it in Clik.`;
  }
  return `${label}. ${about}${due.length ? ` Due now: ${due.map((p) => `${p.label || p.key} (KES ${Number(p.amount).toLocaleString('en-KE')})`).join(', ')}.` : ''}${mine || who === 'both' ? ' This step is yours, in Clik.' : ''}`;
}

/** Kweli pipeline stage for a Clik deal: sales move on once the deposit is paid; leases and stays once they run. */
export function pipelineStage(deal) {
  const state = deal.withdrawn_at ? 'withdrawn' : deal.state;
  if (['cancelled', 'expired', 'closed', 'withdrawn'].includes(state)) return 'lost';
  if (state === 'completed') return 'paid_in_full';
  if (state === 'active') {
    const deposit = (deal.payments || []).find((p) => p.kind === 'deposit' || p.key === 'booking');
    return deposit && PAID.includes(deposit.status) ? 'deposit_paid' : 'reserved';
  }
  if (state === 'agreed') return 'reserved';
  return 'visited';
}

// ---------------- notifications ----------------
/** Record a notification once (dedupe), for staff or one customer. Never throws. */
export async function notify(q, { tenantId, audience, customerId = null, dealId = null, kind, title, body = '', dedupe = null }) {
  try {
    await q.run(`INSERT INTO notifications (tenant_id, audience, customer_id, deal_id, kind, title, body, dedupe) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`, [tenantId, audience, customerId, dealId, kind, String(title).replace(/: ([a-z])/, (_, c) => `: ${c.toUpperCase()}`).replace(/^[a-z]/, (c) => c.toUpperCase()).slice(0, 200), String(body).slice(0, 500), dedupe]);
  } catch (e) {
    console.error('[notify]', e.message);
  }
}

/** Notifications for what changed between two reports of the same Clik deal. */
export async function notifyChanges(q, { tenantId, kweliDeal, customerId, label, prev, next }) {
  const t = TEMPLATES[next.template] || { stages: {}, sides: {} };
  const base = { tenantId, dealId: kweliDeal, customerId };
  const both = async (n) => {
    await notify(q, { ...base, audience: 'staff', ...n, title: `${label}: ${n.title}`, dedupe: n.dedupe && `${kweliDeal}:${n.dedupe}` });
    if (customerId) {
      const c = { ...n, ...(n.forCustomer || {}) };
      await notify(q, { ...base, audience: 'customer', ...c, title: `${label.replace(/ \(.*\)$/, '')}: ${c.title}`, dedupe: n.dedupe && `${kweliDeal}:${n.dedupe}` });
    }
  };
  const state = next.withdrawn_at ? 'withdrawn' : next.state;
  const was = prev ? (prev.withdrawn_at ? 'withdrawn' : prev.state) : null;
  if (!prev) {
    // The first time Kweli sees a deal (new, or already under way): one notice, not one per step already taken.
    await notify(q, { ...base, audience: 'staff', kind: 'deal', title: `${label}: new deal on Clik`, body: next.created_via === 'customer' ? 'The customer started it with Clik.' : 'Offer saved on Clik.', dedupe: `${kweliDeal}:created` });
    return;
  }
  if (prev && state !== was) await both({ kind: 'deal', title: `deal ${STATE_WORDS[state]?.toLowerCase() || state}`, body: nextStep(next, t, 'customer'), dedupe: `state:${was}>${state}:v${next.terms_version || 0}` });
  if (prev && next.terms_version > prev.terms_version) await both({ kind: 'deal', title: `new terms (v${next.terms_version}) proposed`, body: 'Read them and agree, or reply, in Clik.', dedupe: `terms:${next.terms_version}` });
  const before = new Map((prev?.stages || []).map((s) => [s.key, s.status]));
  for (const s of next.stages || []) {
    if (before.get(s.key) === s.status || !['open', 'complete'].includes(s.status)) continue;
    const [name, about] = t.stages[s.key] || [s.key];
    await both({ kind: 'stage', title: s.status === 'complete' ? `${name} done` : `${name} started`, body: s.status === 'open' ? about : '', dedupe: `stage:${s.key}:${s.status}` });
  }
  const pays = new Map((prev?.payments || []).map((p) => [p.key, p.status]));
  for (const p of next.payments || []) {
    if (pays.get(p.key) === p.status || !['due', ...PAID].includes(p.status)) continue;
    const amount = `KES ${Number(p.amount).toLocaleString('en-KE')}`;
    await both({ kind: 'payment', title: p.status === 'due' ? `${p.label || p.key} due` : `${p.label || p.key} ${PAY_WORDS[p.status].toLowerCase().replace('clik', 'Clik')}`, body: `${amount}, in Clik.`, dedupe: `pay:${p.key}:${PAID.includes(p.status) ? 'paid' : p.status}` });
  }
  const docs = new Set((prev?.documents || []).map((d) => d.id));
  for (const d of next.documents || []) {
    if (docs.has(d.id)) continue;
    await both({ kind: 'document', title: d.type === 'official_search' ? `official search recorded${d.outcome ? `: ${d.outcome}` : ''}` : `document added: ${d.title || d.type}`, dedupe: `doc:${d.id}` });
  }
}

/** A Kweli deal's Clik snapshot (parsed), or null. */
export const snapshotOf = (row) => parse(row?.clik_snapshot);

/** Feed of notifications for staff or a customer, newest first. */
export async function feed(tenantId, { audience, customerIds = null, limit = 30 }) {
  const ids = customerIds ? customerIds.map(Number).filter(Number.isFinite) : null;
  const where = ids ? `AND customer_id IN (${ids.map(() => '?').join(',') || 'NULL'})` : '';
  const rows = await db.all(`SELECT id, deal_id, kind, title, body, created_at, read_at FROM notifications WHERE tenant_id = ? AND audience = ? ${where} ORDER BY id DESC LIMIT ?`,
    [tenantId, audience, ...(ids || []), limit]);
  const unread = await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE tenant_id = ? AND audience = ? ${where} AND read_at IS NULL`, [tenantId, audience, ...(ids || [])]);
  return { unread: Number(unread.n), items: rows };
}
export async function markRead(tenantId, { audience, customerIds = null, upTo = null }) {
  const ids = customerIds ? customerIds.map(Number).filter(Number.isFinite) : null;
  const where = ids ? `AND customer_id IN (${ids.map(() => '?').join(',') || 'NULL'})` : '';
  await db.run(`UPDATE notifications SET read_at = now() WHERE tenant_id = ? AND audience = ? ${where} AND read_at IS NULL ${upTo ? 'AND id <= ?' : ''}`,
    [tenantId, audience, ...(ids || []), ...(upTo ? [upTo] : [])]);
}
