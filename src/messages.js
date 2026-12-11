// Messages to buyers by SMS (or WhatsApp) and email: templates each company edits, automatic messages
// (payment received, an installment due soon, overdue, a site visit tomorrow, a question received) and
// one-off messages from staff. Every message goes to an outbox. There is no SMS or email provider yet:
// MODE is 'simulate', so nothing leaves Kweli and nothing is paid for; the outbox shows exactly what
// would have been sent, to whom, by which channel.
import { db } from './db.js';
import { SalesError, dealSummary, logEvent } from './sales.js';

export const MODE = 'simulate';
export const KINDS = {
  payment_received: { label: 'Payment received', when: 'When a payment comes in' },
  due_soon: { label: 'Installment due soon', when: '3 days before each installment is due' },
  overdue: { label: 'Overdue', when: 'When a buyer falls behind, then once a week while they are' },
  visit_tomorrow: { label: 'Site visit tomorrow', when: 'The day before a booked site visit' },
  enquiry: { label: 'Question received', when: 'When someone asks a question on the site' },
};
// First drafts, for each company to change. {fields} are filled in per buyer.
export const DEFAULT_TEMPLATES = {
  payment_received: {
    sms: '{company}: we have received KES {amount} for {ref} on {date}. Balance KES {balance}. Thank you, {name}.',
    subject: 'Payment received: KES {amount} for {ref}',
    email: 'Dear {name},\n\nThank you. We have received KES {amount} for {unit} at {project} (booking reference {ref}) on {date}.\n\nYour balance is now KES {balance}. You can see your statement and receipts on your account page.\n\n{company}',
  },
  due_soon: {
    sms: '{company}: hi {name}, KES {amount} for {ref} is due on {due}. {howToPay}',
    subject: 'Your installment of KES {amount} is due on {due}',
    email: 'Dear {name},\n\nA reminder that KES {amount} for {unit} at {project} (booking reference {ref}) is due on {due}.\n\n{howToPay}\n\nIf you have already paid, thank you, and please ignore this message.\n\n{company}',
  },
  overdue: {
    sms: '{company}: hi {name}, KES {amount} for {ref} is now overdue. {howToPay} Call us if you need help.',
    subject: 'KES {amount} is overdue on {ref}',
    email: 'Dear {name},\n\nOur records show KES {amount} overdue for {unit} at {project} (booking reference {ref}).\n\n{howToPay}\n\nIf something has changed, please call us so we can agree a way forward.\n\n{company}',
  },
  visit_tomorrow: {
    sms: '{company}: a reminder of your site visit to {project} tomorrow, {date}. Pickup: {pickup}.',
    subject: 'Your site visit to {project} tomorrow',
    email: 'Dear {name},\n\nA reminder of your site visit to {project} tomorrow, {date}.\n\nPickup: {pickup}.\n\nSee you there,\n{company}',
  },
  enquiry: {
    sms: '{company}: thank you for your question about {project}. We will call you back soon.',
    subject: 'Thank you for your question about {project}',
    email: 'Dear {name},\n\nThank you for your question about {project}. Someone from our team will call you back soon.\n\n{company}',
  },
};
export const FIELDS = ['name', 'company', 'ref', 'amount', 'balance', 'date', 'due', 'project', 'unit', 'pickup', 'howToPay'];
const LIMITS = { sms: 480, subject: 150, email: 4000 };

const nairobiDay = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
const nice = (d) => new Date(d).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' });
const money = (n) => Math.round(Number(n) || 0).toLocaleString('en-KE');
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const multiLine = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

export async function settings(tenantId) {
  const t = await db.get('SELECT messaging FROM tenants WHERE id = ?', [tenantId]);
  const s = JSON.parse(t?.messaging || '{}');
  return {
    mode: MODE,
    textVia: s.textVia === 'whatsapp' ? 'whatsapp' : 'sms',
    channels: { text: s.channels?.text ?? true, email: s.channels?.email ?? true },
    auto: Object.fromEntries(Object.keys(KINDS).map((k) => [k, s.auto?.[k] ?? true])),
    templates: Object.fromEntries(Object.keys(KINDS).map((k) => [k, { ...DEFAULT_TEMPLATES[k], ...(s.templates?.[k] || {}) }])),
    defaults: DEFAULT_TEMPLATES,
    kinds: KINDS,
    fields: FIELDS,
  };
}

export async function saveSettings(tenantId, input = {}) {
  const cur = await settings(tenantId);
  const next = {
    textVia: ['sms', 'whatsapp'].includes(input.textVia) ? input.textVia : cur.textVia,
    channels: { text: input.channels?.text ?? cur.channels.text, email: input.channels?.email ?? cur.channels.email },
    auto: { ...cur.auto },
    templates: {},
  };
  next.channels = { text: Boolean(next.channels.text), email: Boolean(next.channels.email) };
  for (const k of Object.keys(KINDS)) {
    if (input.auto && k in input.auto) next.auto[k] = Boolean(input.auto[k]);
    const own = {};
    for (const part of ['sms', 'subject', 'email']) {
      const raw = input.templates?.[k]?.[part];
      const tpl = raw === undefined ? cur.templates[k][part] : part === 'email' ? multiLine(raw) : oneLine(raw);
      const name = `"${KINDS[k].label}" ${part === 'sms' ? 'text message' : part === 'subject' ? 'email subject' : 'email'}`;
      if (!tpl) throw new SalesError(`Write the ${name}`);
      if (tpl.length > LIMITS[part]) throw new SalesError(`The ${name} is too long (up to ${LIMITS[part]} characters)`);
      const unknown = [...tpl.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((f) => !FIELDS.includes(f));
      if (unknown.length) throw new SalesError(`The ${name} uses {${unknown[0]}}, which isn't one of: ${FIELDS.map((f) => `{${f}}`).join(' ')}`);
      if (tpl !== DEFAULT_TEMPLATES[k][part]) own[part] = tpl;
    }
    if (Object.keys(own).length) next.templates[k] = own;
  }
  await db.run('UPDATE tenants SET messaging = ? WHERE id = ?', [JSON.stringify(next), tenantId]);
  return settings(tenantId);
}

/** Fill {fields}. Unknown {fields} are left as typed. */
export function fill(tpl, v, { lines = false, max = LIMITS.sms } = {}) {
  const out = tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k] ?? '') : m));
  return (lines ? multiLine(out) : oneLine(out)).slice(0, max);
}

async function brandOf(tenantId) {
  const t = await db.get('SELECT name, brand FROM tenants WHERE id = ?', [tenantId]);
  return { company: t.name, ...JSON.parse(t.brand || '{}') };
}

/** Values for a deal's templates, and the buyer's contacts. */
async function values(deal, brand, extra = {}) {
  const c = await db.get('SELECT name, phone, email, no_messages FROM customers WHERE tenant_id = ? AND id = ?', [deal.tenant_id, deal.customer_id]);
  const p = await db.get('SELECT name, kind FROM projects WHERE tenant_id = ? AND id = ?', [deal.tenant_id, deal.project_id]);
  const u = deal.plot_id ? await db.get('SELECT number FROM plots WHERE tenant_id = ? AND id = ?', [deal.tenant_id, deal.plot_id]) : null;
  const noun = { apartments: 'apartment', houses: 'house', commercial: 'unit' }[p?.kind] || 'plot';
  return {
    customer: c,
    v: {
      name: String(c.name).split(/\s+/)[0], company: brand.company, ref: deal.ref, project: p?.name || '', unit: u ? `${noun} ${u.number}` : 'your booking',
      howToPay: brand.paybill ? `Pay with M-Pesa Paybill ${brand.paybill}, account ${deal.ref}.` : 'Pay from your account page or call us.',
      date: nice(new Date()), due: '', amount: '', balance: '', pickup: '', ...extra,
    },
  };
}

/** Where a buyer can be reached: text (not for Clik-only buyers), email if they gave one. */
const reach = (c, s) => ({
  text: s.channels.text && Boolean(c.phone) && !/^(clik|erased):/.test(String(c.phone)),
  email: s.channels.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email || ''),
});

/** Put one message in the outbox. Null when it was a repeat (same key) or the buyer opted out. */
async function queue(tenantId, deal, c, { channel, kind, subject = '', body, key, by = '' }) {
  if (c.no_messages) return null;
  const to = channel === 'email' ? c.email : c.phone;
  const row = await db.get(
    `INSERT INTO outbox (tenant_id, deal_id, channel, to_addr, kind, subject, body, status, dedupe, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, dedupe) DO NOTHING RETURNING id`,
    [tenantId, deal.id, channel, to, kind, subject, body, MODE === 'simulate' ? 'simulated' : 'queued', key ? `${key}:${channel}` : null, by]);
  if (!row) return null;
  const label = { sms: 'SMS', whatsapp: 'WhatsApp', email: 'Email' }[channel];
  await logEvent(db, tenantId, deal.id, 'message', `${label}${MODE === 'simulate' ? ' (simulated, not sent)' : ''}: ${channel === 'email' ? subject : body}`);
  return row.id;
}

/** Send a kind of message on every channel the buyer can be reached on. */
async function sendKind(tenantId, deal, kind, extra, { key, by, only } = {}) {
  const s = await settings(tenantId);
  const { customer: c, v } = await values(deal, await brandOf(tenantId), extra);
  const r = reach(c, s);
  const t = s.templates[kind];
  const ids = [];
  if (r.text && (!only || only === 'text')) ids.push(await queue(tenantId, deal, c, { channel: s.textVia, kind, body: fill(t.sms, v), key, by }));
  if (r.email && (!only || only === 'email')) ids.push(await queue(tenantId, deal, c, { channel: 'email', kind, subject: fill(t.subject, v, { max: LIMITS.subject }), body: fill(t.email, v, { lines: true, max: LIMITS.email }), key, by }));
  return ids.filter(Boolean);
}

/** A message from staff: one of the templates, or their own words, by text or email. */
export async function sendOne(tenantId, dealId, { kind, channel = 'text', subject, text } = {}, by = '') {
  const deal = await db.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ?', [tenantId, Number(dealId) || 0]);
  if (!deal) throw new SalesError('Deal not found', 404);
  if (!['text', 'email'].includes(channel)) throw new SalesError('Pick text or email');
  const s = await settings(tenantId);
  const c = await db.get('SELECT name, phone, email, no_messages FROM customers WHERE tenant_id = ? AND id = ?', [tenantId, deal.customer_id]);
  if (c.no_messages) throw new SalesError('This buyer asked not to get messages');
  const r = reach(c, { channels: { text: true, email: true } });
  if (channel === 'text' && !r.text) throw new SalesError(String(c.phone).startsWith('clik:') ? 'This buyer is on Clik: message them in the Clik chat' : 'No phone number for this buyer');
  if (channel === 'email' && !r.email) throw new SalesError('No email address for this buyer');
  let ids;
  if (kind && kind !== 'custom') {
    if (!KINDS[kind]) throw new SalesError('Pick a message');
    const sum = await dealSummary(deal);
    const due = sum.nextDue ? Math.max(0, sum.nextDue.cumulative - sum.paid) : 0;
    ids = await sendKind(tenantId, deal, kind, { amount: money(kind === 'overdue' ? sum.arrears : due), balance: money(sum.balance), due: sum.nextDue ? nice(sum.nextDue.due) : '' }, { by, only: channel });
  } else {
    const body = channel === 'email' ? multiLine(text) : oneLine(text);
    if (!body) throw new SalesError('Write the message');
    if (body.length > LIMITS[channel === 'email' ? 'email' : 'sms']) throw new SalesError('That message is too long');
    const subj = oneLine(subject) || `A message from ${(await brandOf(tenantId)).company}`;
    ids = [await queue(tenantId, deal, c, { channel: channel === 'email' ? 'email' : s.textVia, kind: 'custom', subject: channel === 'email' ? subj.slice(0, LIMITS.subject) : '', body, by })];
  }
  return { ids, mode: MODE };
}

export async function outbox(tenantId, { dealId, limit = 100 } = {}) {
  return db.all(
    `SELECT o.id, o.deal_id, o.channel, o.to_addr, o.kind, o.subject, o.body, o.status, o.created_at, o.created_by, d.ref, c.name AS customer
     FROM outbox o JOIN deals d ON d.tenant_id = o.tenant_id AND d.id = o.deal_id JOIN customers c ON c.tenant_id = d.tenant_id AND c.id = d.customer_id
     WHERE o.tenant_id = ? ${dealId ? 'AND o.deal_id = ?' : ''} ORDER BY o.id DESC LIMIT ?`,
    dealId ? [tenantId, Number(dealId), Math.min(500, Number(limit) || 100)] : [tenantId, Math.min(500, Number(limit) || 100)]);
}

/** Sample values for previews on the settings screen. */
export function sample(brand) {
  return { name: 'Amani', company: brand.company, ref: 'SPX7K2QM', amount: '93,300', balance: '1,150,000', date: nice(new Date()), due: nice(new Date(Date.now() + 3 * 864e5)),
    project: 'Acacia Ridge Gardens', unit: 'plot AR014', pickup: 'At the property', howToPay: brand.paybill ? `Pay with M-Pesa Paybill ${brand.paybill}, account SPX7K2QM.` : 'Pay from your account page or call us.' };
}

/** The automatic messages, for every company (run every few minutes). Each goes once per channel (dedupe key). */
export async function run({ now = new Date() } = {}) {
  let n = 0;
  const today = nairobiDay(now);
  const tomorrow = nairobiDay(new Date(now.getTime() + 864e5));
  const soon = nairobiDay(new Date(now.getTime() + 3 * 864e5));
  for (const t of await db.all("SELECT id FROM tenants WHERE status = 'active'")) {
    const s = await settings(t.id);
    if (!s.channels.text && !s.channels.email) continue;
    const send = async (deal, kind, key, extra) => { n += (await sendKind(t.id, deal, kind, extra, { key, by: 'automatic' })).length; };
    if (s.auto.payment_received) {
      const pays = await db.all(`SELECT p.id, p.amount, p.completed_at, p.deal_id FROM payments p WHERE p.tenant_id = ? AND p.status = 'success' AND p.amount > 0
        AND p.completed_at > now() - interval '2 days' AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.tenant_id = p.tenant_id AND o.dedupe LIKE 'pay:' || p.id || ':%')`, [t.id]);
      for (const p of pays) {
        const deal = await db.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ?', [t.id, p.deal_id]);
        const sum = await dealSummary(deal);
        await send(deal, 'payment_received', `pay:${p.id}`, { amount: money(p.amount), date: nice(p.completed_at), balance: money(sum.balance) });
      }
    }
    if (s.auto.due_soon || s.auto.overdue) {
      const deals = await db.all("SELECT * FROM deals WHERE tenant_id = ? AND stage IN ('reserved', 'deposit_paid') AND plan_months IS NOT NULL", [t.id]);
      for (const deal of deals) {
        const sum = await dealSummary(deal);
        if (s.auto.overdue && sum.arrears > 0) {
          // Once when they fall behind, then once a week (the key changes each week).
          const week = Math.floor(Date.parse(`${today}T00:00:00Z`) / (7 * 864e5));
          await send(deal, 'overdue', `overdue:${deal.id}:${week}`, { amount: money(sum.arrears), balance: money(sum.balance) });
        } else if (s.auto.due_soon) {
          const row = sum.schedule.find((r) => r.status !== 'paid' && nairobiDay(r.due) > today && nairobiDay(r.due) <= soon);
          if (row) await send(deal, 'due_soon', `due:${deal.id}:${nairobiDay(row.due)}`, { amount: money(Math.max(0, row.cumulative - sum.paid)), due: nice(row.due), balance: money(sum.balance) });
        }
      }
    }
    if (s.auto.visit_tomorrow) {
      const visits = await db.all("SELECT id, pickup, visit_date, deal_id FROM site_visits WHERE tenant_id = ? AND status = 'booked' AND visit_date = ?", [t.id, tomorrow]);
      for (const vis of visits) {
        const deal = await db.get('SELECT * FROM deals WHERE tenant_id = ? AND id = ?', [t.id, vis.deal_id]);
        await send(deal, 'visit_tomorrow', `visit:${vis.id}`, { date: nice(`${vis.visit_date}T09:00:00+03:00`), pickup: vis.pickup });
      }
    }
    if (s.auto.enquiry) {
      const deals = await db.all("SELECT * FROM deals WHERE tenant_id = ? AND source = 'enquiry_form' AND created_at > now() - interval '1 day'", [t.id]);
      for (const deal of deals) await send(deal, 'enquiry', `enquiry:${deal.id}`);
    }
  }
  return n;
}
